/**
 * DeepSeek Search 工具 API 适配器（按量计费源）。
 */
import { ProviderError } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import type {
  ProviderContext,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import {
  appendDomainOperators,
  clampInt,
  toFreshnessDateString,
  truncateText,
} from "./shared.js";

const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const MAX_SNIPPET_LENGTH = 500;

function extractSnippet(item: Record<string, unknown>): string {
  for (const field of ["snippet", "summary", "content"]) {
    const value = readString(item, field)?.trim();
    if (value !== undefined && value.length > 0) {
      return truncateText(value, MAX_SNIPPET_LENGTH);
    }
  }
  return "";
}

export function createDeepseekSearchProvider(): SearchProvider {
  return {
    id: "deepseek",
    kind: "search",
    costTier: "pay_per_use",
    defaultRateLimitQps: 5,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.deepseekApiKey?.trim());
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchItem[]> {
      const apiKey = ctx.config.deepseekApiKey?.trim();
      if (!apiKey) {
        throw new ProviderError("missing_key", "deepseek API key is not configured");
      }

      const limit = clampInt(input.maxResults, 1, 50);
      // DeepSeek /v1/tools/search 无独立域名与时间字段，通过官方查询操作符透传。
      let query = appendDomainOperators(input.query, input.includeDomains, input.excludeDomains);
      const afterDate = toFreshnessDateString(input.freshness, ctx.now?.() ?? Date.now());
      if (afterDate !== undefined) {
        query = `${query} after:${afterDate}`.trim();
      }
      const response = await ctx.fetch(DEEPSEEK_SEARCH_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          query,
          count: limit,
        }),
        signal: ctx.signal,
      });

      await assertHttpOk(response, "deepseek", ctx.config.secrets);
      const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
      if (!isPlainObject(payload) || !Array.isArray(payload["results"])) {
        throw new ProviderError("invalid_response", "deepseek returned invalid search payload");
      }

      const items: ProviderSearchItem[] = [];
      for (const rawItem of payload["results"]) {
        if (!isPlainObject(rawItem)) {
          continue;
        }
        const url = parseHttpUrl(readString(rawItem, "url"));
        if (url === undefined) {
          continue;
        }

        const item: ProviderSearchItem = {
          title: readString(rawItem, "title")?.trim() ?? "",
          url,
          snippet: extractSnippet(rawItem),
        };
        const score = readNumber(rawItem, "rerank_score");
        if (score !== undefined) {
          item.score = score;
        }
        const publishedAt = readString(rawItem, "date")?.trim();
        if (publishedAt !== undefined && publishedAt.length > 0) {
          item.publishedAt = publishedAt;
        }

        items.push(item);
        if (items.length >= limit) {
          break;
        }
      }

      return items;
    },
  };
}
