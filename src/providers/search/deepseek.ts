/**
 * DeepSeek Search 工具 API 适配器（按量计费源）。
 */
import { z } from "zod";
import { ProviderError } from "../../core/errors.js";
import { redactAndTruncate, truncateText } from "../../core/extras.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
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
  appendDomainOperators,
  clampInt,
  readNonEmptyString,
  toFreshnessDateString,
} from "./shared.js";

const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const MAX_SNIPPET_LENGTH = 500;
const DEEPSEEK_SUMMARY_MAX_CHARS = 1000;
const DEEPSEEK_CONTENT_MAX_CHARS = 2000;

const DEEPSEEK_OPTIONS_SCHEMA = z
  .object({
    ori_question: z.string().trim().min(1).max(10_000).optional(),
    localization: z.string().trim().min(1).max(64).optional(),
    need_content: z.boolean().optional(),
  })
  .strict();

const DEEPSEEK_CAPABILITIES: ProviderCapabilities = {
  options: Object.keys(DEEPSEEK_OPTIONS_SCHEMA.shape),
  extras: ["items"],
  defaults: ["summary"],
};

function extractSnippet(item: Record<string, unknown>): string {
  for (const field of ["snippet", "summary", "content"]) {
    const value = readNonEmptyString(item, field);
    if (value !== undefined) {
      return truncateText(value, MAX_SNIPPET_LENGTH);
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

  // 默认平衡档不主动请求正文（need_content），仅提取内置 summary 与 rerank_score。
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
  const itemExtras: Array<Record<string, unknown>> = [];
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
      snippet: extractSnippet(rawItem),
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
          ? redactAndTruncate(rawContent, DEEPSEEK_CONTENT_MAX_CHARS, ctx.config.secrets)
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
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchItem[]> {
      return (await executeDeepseekSearch(input, ctx)).items;
    },
    searchWithExtras(
      input: ProviderSearchInput,
      ctx: ProviderContext,
    ): Promise<ProviderSearchBatchResult> {
      return executeDeepseekSearch(input, ctx);
    },
  };
}
