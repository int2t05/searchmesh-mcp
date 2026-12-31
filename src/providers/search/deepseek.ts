/**
 * DeepSeek Search 工具 API 适配器（按量计费源）。
 */
import { z } from "zod";
import { ProviderError, redactAndTruncate } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import { MAX_PROVIDER_EXTRAS_BYTES } from "../../core/types.js";
import type {
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchBatchResult,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import {
  FULL_CONTENT_MAX_CHARS,
  readExtraUrl,
  isValidIsoDate,
  appendDomainOperators,
  clampInt,
  readNonEmptyString,
  toFreshnessDateString,
} from "./shared.js";

const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const MAX_SNIPPET_LENGTH = 500;
const DEEPSEEK_SUMMARY_MAX_CHARS = 1000;

const DEEPSEEK_OPTIONS_SCHEMA = z
  .object({
    ori_question: z.string().trim().min(1).max(10_000).optional(),
    localization: z.string().trim().min(1).max(64).optional(),
    need_content: z.boolean().optional(),
    before_date: z.string().refine(isValidIsoDate).optional(),
    lang: z.string().regex(/^[a-z]{2}(?:,[a-z]{2}){0,9}$/).optional(),
  })
  .strict();

const DEEPSEEK_CAPABILITIES: ProviderCapabilities = {
  options: Object.keys(DEEPSEEK_OPTIONS_SCHEMA.shape),
  extras: ["items"],
  defaults: ["summary", "authority", "site_name", "site_icon"],
};

function extractSnippet(item: Record<string, unknown>, secrets: readonly string[]): string {
  for (const field of ["snippet", "summary", "content"]) {
    const value = readNonEmptyString(item, field);
    if (value !== undefined) {
      return redactAndTruncate(value, MAX_SNIPPET_LENGTH, secrets) ?? "";
    }
  }
  return "";
}

async function executeDeepseekSearch(
  input: ProviderSearchInput,
  ctx: ProviderContext,
): Promise<ProviderSearchBatchResult> {
  const apiKey = ctx.config.deepseekApiKey?.trim();
  if (!apiKey) {
    throw new ProviderError("missing_key", "deepseek API key is not configured");
  }

  const options =
    input.options !== undefined ? DEEPSEEK_OPTIONS_SCHEMA.parse(input.options) : undefined;
  const limit = clampInt(input.maxResults, 1, 50);
  // DeepSeek /v1/tools/search 无独立域名与时间字段，通过官方查询操作符透传。
  let query = appendDomainOperators(input.query, input.includeDomains, input.excludeDomains);
  const afterDate = toFreshnessDateString(input.freshness, ctx.now?.() ?? Date.now());
  if (afterDate !== undefined) {
    query = `${query} after:${afterDate}`.trim();
  }

  if (options?.before_date) query += ` before:${options.before_date}`;
  if (options?.lang) query += ` lang:${options.lang}`;

  const body: Record<string, unknown> = {
    query,
    count: limit,
  };
  if (options?.ori_question !== undefined) {
    body["ori_question"] = options.ori_question;
  }
  if (options?.localization !== undefined) {
    body["localization"] = options.localization;
  }
  if (options?.need_content !== undefined) {
    body["need_content"] = options.need_content;
  }

  const response = await ctx.fetch(DEEPSEEK_SEARCH_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });

  await assertHttpOk(response, "deepseek", ctx.config.secrets);
  const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
  if (!isPlainObject(payload) || !Array.isArray(payload["results"])) {
    throw new ProviderError("invalid_response", "deepseek returned invalid search payload");
  }

  const items: ProviderSearchItem[] = [];
  const itemExtras: Record<string, unknown>[] = [];
  const includeContent = options?.need_content === true;

  for (const rawItem of payload["results"]) {
    if (!isPlainObject(rawItem)) {
      continue;
    }
    const url = parseHttpUrl(readString(rawItem, "url"));
    if (url === undefined) {
      continue;
    }

    // DeepSeek 偶发返回空 title，仅在本适配器内回退到 site_name，保留全局空标题过滤不变量。
    const title =
      readNonEmptyString(rawItem, "title") ?? readNonEmptyString(rawItem, "site_name") ?? "";
    const item: ProviderSearchItem = {
      title,
      url,
      snippet: extractSnippet(rawItem, ctx.config.secrets),
    };
    const score = readNumber(rawItem, "rerank_score");
    if (score !== undefined) {
      item.score = score;
    }
    const publishedAt = readNonEmptyString(rawItem, "date");
    if (publishedAt !== undefined) {
      item.publishedAt = publishedAt;
    }
    items.push(item);

    const extra: Record<string, unknown> = {};
    if (score !== undefined) {
      extra["rerank_score"] = score;
    }
    const authority = readNumber(rawItem, "authority");
    if (authority !== undefined && Number.isInteger(authority) && authority >= -1 && authority <= 4) {
      extra["authority"] = authority;
    }
    const siteName = redactAndTruncate(readString(rawItem, "site_name") ?? "", 200, ctx.config.secrets);
    if (siteName) extra["site_name"] = siteName;
    const icon = readExtraUrl(rawItem["site_icon"], ctx.config.secrets);
    if (icon) extra["site_icon"] = icon;
    const rawSummary = readString(rawItem, "summary");
    const summary =
      rawSummary !== undefined
        ? redactAndTruncate(rawSummary, DEEPSEEK_SUMMARY_MAX_CHARS, ctx.config.secrets)
        : undefined;
    if (summary !== undefined) {
      extra["summary"] = summary;
    }
    if (includeContent) {
      const rawContent = readString(rawItem, "content");
      const content =
        rawContent !== undefined
          ? redactAndTruncate(rawContent, FULL_CONTENT_MAX_CHARS, ctx.config.secrets)
          : undefined;
      if (content !== undefined) {
        extra["content"] = content;
      }
    }
    if (Object.keys(extra).length > 0) {
      itemExtras.push({ url, ...extra });
    }

    if (items.length >= limit) {
      break;
    }
  }

  return itemExtras.length > 0 ? { items, extras: { items: itemExtras } } : { items };
}

export function createDeepseekSearchProvider(): SearchProvider {
  return {
    id: "deepseek",
    kind: "search",
    costTier: "pay_per_use",
    defaultRateLimitQps: 5,
    optionsSchema: DEEPSEEK_OPTIONS_SCHEMA,
    capabilities: DEEPSEEK_CAPABILITIES,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.deepseekApiKey?.trim());
    },
    resolvePolicy({ options }) {
      return options?.["need_content"] === true
        ? { maxExtrasBytes: MAX_PROVIDER_EXTRAS_BYTES } : {};
    },
    search: executeDeepseekSearch,
  };
}
