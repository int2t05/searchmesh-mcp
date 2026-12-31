/**
 * Brave Web Search API 适配器。
 */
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
import { parseHttpUrl } from "../../core/url.js";
import { appendDomainOperators, clampInt, normalizeFreshness } from "./shared.js";

const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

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
      if (rawWeb === undefined) {
        return { items: [] };
      }
      if (!isPlainObject(rawWeb)) {
        throw new ProviderError("invalid_response", "brave returned invalid search payload");
      }

      const rawResults = rawWeb["results"];
      if (rawResults === undefined) {
        return { items: [] };
      }
      if (!Array.isArray(rawResults)) {
        throw new ProviderError("invalid_response", "brave returned invalid search payload");
      }

      const items: ProviderSearchItem[] = [];
      for (const rawItem of rawResults) {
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
          snippet: readString(rawItem, "description")?.trim() ?? "",
        };
        const pageAge = readString(rawItem, "page_age")?.trim();
        const publishedAt = pageAge?.length ? pageAge : readString(rawItem, "age")?.trim();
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
