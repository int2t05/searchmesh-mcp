/**
 * Brave Web Search API 适配器。
 */
import { z } from "zod";
import { ProviderError } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import type {
  Freshness,
  ProviderContext,
  ProviderSearchBatchResult,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../core/types.js";
import { matchesDomainFilter, normalizeUrl, parseHttpUrl } from "../../core/url.js";
import {
  appendDomainOperators, clampInt, extraFields, extraStrings,
  normalizeFreshness, readExtraUrl, setSearchParams,
} from "./shared.js";

const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

const FILTERS = ["discussions", "faq", "infobox", "news", "query", "summarizer", "videos", "web", "locations"] as const;
const BRAVE_OPTIONS = z.strictObject({
  country: z.string().regex(/^[a-zA-Z]{2}$/).optional(),
  search_lang: z.string().regex(/^[a-z]{2,3}(?:-[a-z]{2,4})?$/).optional(),
  ui_lang: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/).optional(),
  safesearch: z.enum(["off", "moderate", "strict"]).optional(),
  extra_snippets: z.boolean().optional(),
  result_filter: z.array(z.enum(FILTERS)).min(1).max(FILTERS.length).optional(),
});

function readVerticals(
  payload: Record<string, unknown>,
  filters: z.infer<typeof BRAVE_OPTIONS>["result_filter"],
  secrets: readonly string[],
  items: ProviderSearchItem[],
  limit: number,
  input: ProviderSearchInput,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  const rowLimit = Math.min(limit, 5);
  const fallbackUrls = items.length === 0 ? new Set<string>() : undefined;
  for (const key of new Set(filters)) {
    const block = payload[key];
    if (key === "web" || !isPlainObject(block)) continue;
    if (key === "query" || key === "summarizer") {
      const fields = extraFields(block, key === "query" ? ["original", "altered"] : ["type", "title", "summary"], secrets);
      if (Object.keys(fields).length) extras[key] = fields;
      continue;
    }
    const rows: Record<string, string>[] = [];
    if (!Array.isArray(block["results"])) continue;
    for (const entry of block["results"]) {
      if (!isPlainObject(entry)) continue;
      // 核心层仅按最终 URL 对齐 items，垂直块须在占用名额前自行筛选。
      const url = readExtraUrl(entry["url"], secrets);
      if (!matchesDomainFilter(url ?? "", input.includeDomains, input.excludeDomains)) continue;
      const fields = extraFields(entry, ["title", "description", "question", "answer", "name", "long_desc"], secrets);
      if (url) fields["url"] = url;
      const title = fields["title"] ?? fields["question"] ?? fields["name"];
      if (fallbackUrls && url && title && items.length < limit) {
        const normalized = normalizeUrl(url);
        if (!fallbackUrls.has(normalized)) {
          fallbackUrls.add(normalized);
          items.push({ title, url, snippet: fields["description"] ?? fields["answer"] ?? "" });
        }
      }
      if (rows.length < rowLimit && Object.keys(fields).length) rows.push(fields);
      // 扩展行可能重复或没有链接，回退结果未满时继续寻找有效候选。
      if (rows.length >= rowLimit && (!fallbackUrls || items.length >= limit)) break;
    }
    if (rows.length) extras[key] = rows;
  }
  return extras;
}

const BRAVE_FRESHNESS_MAP: Readonly<Record<Freshness, string>> = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
};

export function createBraveSearchProvider(): SearchProvider {
  return {
    id: "brave",
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 1,
    optionsSchema: BRAVE_OPTIONS,
    capabilities: {
      options: Object.keys(BRAVE_OPTIONS.shape),
      extras: ["items", ...FILTERS.filter((key) => key !== "web")],
      // 默认仅收集上游已返回的片段，不主动发送 extra_snippets=true。
      defaults: ["extra_snippets"],
    },
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.braveApiKey?.trim());
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchBatchResult> {
      const apiKey = ctx.config.braveApiKey?.trim();
      if (!apiKey) {
        throw new ProviderError("missing_key", "brave API key is not configured");
      }

      const limit = clampInt(input.maxResults, 1, 20);
      const endpoint = new URL(BRAVE_SEARCH_ENDPOINT);
      endpoint.searchParams.set(
        "q",
        appendDomainOperators(input.query, input.includeDomains, input.excludeDomains),
      );
      endpoint.searchParams.set("count", String(limit));

      const options = BRAVE_OPTIONS.parse(input.options ?? {});
      setSearchParams(endpoint, options);
      const normalizedFreshness = normalizeFreshness(input.freshness);
      if (normalizedFreshness !== undefined) {
        endpoint.searchParams.set("freshness", BRAVE_FRESHNESS_MAP[normalizedFreshness]);
      }

      const response = await ctx.fetch(endpoint.toString(), {
        method: "GET",
        headers: {
          "X-Subscription-Token": apiKey,
          Accept: "application/json",
        },
        signal: ctx.signal,
      });

      await assertHttpOk(response, "brave", ctx.config.secrets);
      const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
      if (!isPlainObject(payload)) {
        throw new ProviderError("invalid_response", "brave returned invalid search payload");
      }

      // Brave 无网页结果时会省略 web 或 web.results。
      const rawWeb = payload["web"];
      if (rawWeb !== undefined && !isPlainObject(rawWeb)) {
        throw new ProviderError("invalid_response", "brave returned invalid search payload");
      }

      const rawResults = rawWeb?.["results"] === undefined ? [] : rawWeb["results"];
      if (!Array.isArray(rawResults)) {
        throw new ProviderError("invalid_response", "brave returned invalid search payload");
      }

      const items: ProviderSearchItem[] = [];
      const itemExtras: Record<string, unknown>[] = [];
      for (const rawItem of rawResults) {
        if (!isPlainObject(rawItem)) {
          continue;
        }
        const url = parseHttpUrl(readString(rawItem, "url"));
        if (url === undefined || !matchesDomainFilter(url, input.includeDomains, input.excludeDomains)) {
          continue;
        }

        const item: ProviderSearchItem = {
          title: readString(rawItem, "title")?.trim() ?? "",
          url,
          snippet: readString(rawItem, "description")?.trim() ?? "",
        };
        const pageAge = readString(rawItem, "page_age")?.trim();
        const publishedAt = pageAge?.length ? pageAge : readString(rawItem, "age")?.trim();
        if (publishedAt !== undefined && publishedAt.length > 0) {
          item.publishedAt = publishedAt;
        }

        items.push(item);
        const snippets = extraStrings(rawItem["extra_snippets"], ctx.config.secrets, 500);
        if (snippets.length) itemExtras.push({ url, extra_snippets: snippets });
        if (items.length >= limit) {
          break;
        }
      }

      const extras = readVerticals(payload, options.result_filter, ctx.config.secrets, items, limit, input);
      if (itemExtras.length) extras["items"] = itemExtras;
      return Object.keys(extras).length ? { items, extras } : { items };
    },
  };
}
