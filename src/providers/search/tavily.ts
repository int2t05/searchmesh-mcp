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

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const VALID_TIME_RANGES = new Set(["day", "week", "month", "year"]);

function clampResults(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseHttpUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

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

      const limit = clampResults(input.maxResults, 1, 20);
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

      const normalizedFreshness = input.freshness?.trim().toLowerCase();
      if (normalizedFreshness !== undefined && VALID_TIME_RANGES.has(normalizedFreshness)) {
        body["time_range"] = normalizedFreshness;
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
