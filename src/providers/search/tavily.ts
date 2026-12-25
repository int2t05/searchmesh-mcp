/**
 * Tavily Search API 适配器。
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
import { clampInt, normalizeFreshness } from "./shared.js";

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";

export function createTavilySearchProvider(): SearchProvider {
  return {
    id: "tavily",
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 5,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.tavilyApiKey?.trim());
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchItem[]> {
      const apiKey = ctx.config.tavilyApiKey?.trim();
      if (!apiKey) {
        throw new ProviderError("missing_key", "tavily API key is not configured");
      }

      const limit = clampInt(input.maxResults, 1, 20);
      const body: Record<string, unknown> = {
        query: input.query,
        max_results: limit,
      };

      if (input.includeDomains !== undefined && input.includeDomains.length > 0) {
        body["include_domains"] = input.includeDomains;
      }
      if (input.excludeDomains !== undefined && input.excludeDomains.length > 0) {
        body["exclude_domains"] = input.excludeDomains;
      }

      const timeRange = normalizeFreshness(input.freshness);
      if (timeRange !== undefined) {
        body["time_range"] = timeRange;
      }

      const response = await ctx.fetch(TAVILY_SEARCH_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: ctx.signal,
      });

      await assertHttpOk(response, "tavily", ctx.config.secrets);
      const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
      if (!isPlainObject(payload) || !Array.isArray(payload["results"])) {
        throw new ProviderError("invalid_response", "tavily returned invalid search payload");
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
          snippet: readString(rawItem, "content")?.trim() ?? "",
        };
        const score = readNumber(rawItem, "score");
        if (score !== undefined) {
          item.score = score;
        }
        const publishedAt = readString(rawItem, "published_date")?.trim();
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
