/**
 * 自托管 SearXNG JSON 搜索适配器。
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
  ProviderSearchBatchResult,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import { appendDomainOperators, normalizeFreshness, normalizeLimit } from "./shared.js";

export function createSearxngSearchProvider(): SearchProvider {
  return {
    id: "searxng",
    kind: "search",
    costTier: "free_keyless",
    defaultRateLimitQps: 5,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.searxngBaseUrl?.trim());
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchBatchResult> {
      const rawBaseUrl = ctx.config.searxngBaseUrl?.trim();
      if (!rawBaseUrl) {
        throw new ProviderError("missing_key", "searxng base URL is not configured");
      }

      const endpoint = new URL(`${rawBaseUrl}/search`);
      endpoint.searchParams.set(
        "q",
        appendDomainOperators(input.query, input.includeDomains, input.excludeDomains),
      );
      endpoint.searchParams.set("format", "json");

      const timeRange = normalizeFreshness(input.freshness);
      if (timeRange !== undefined) {
        endpoint.searchParams.set("time_range", timeRange);
      }

      const response = await ctx.fetch(endpoint.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        signal: ctx.signal,
      });

      await assertHttpOk(response, "searxng", ctx.config.secrets);
      const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
      if (!isPlainObject(payload) || !Array.isArray(payload["results"])) {
        throw new ProviderError("invalid_response", "searxng returned invalid search payload");
      }

      const limit = normalizeLimit(input.maxResults);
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
        const publishedAt = readString(rawItem, "publishedDate")?.trim();
        if (publishedAt !== undefined && publishedAt.length > 0) {
          item.publishedAt = publishedAt;
        }

        items.push(item);
        if (items.length >= limit) {
          break;
        }
      }

      return { items };
    },
  };
}
