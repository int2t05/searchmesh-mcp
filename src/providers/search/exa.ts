/**
 * Exa Search API 适配器。
 */
import { ProviderError } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
  readStringArray,
} from "../../core/http.js";
import { DEFAULT_USER_AGENT } from "../../core/meta.js";
import type {
  ProviderContext,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import { clampInt, toFreshnessStartDate, truncateText } from "./shared.js";

const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
const EXA_HIGHLIGHT_MAX_CHARS = 400;

function extractSnippet(item: Record<string, unknown>): string {
  const highlights = readStringArray(item, "highlights");
  if (highlights !== undefined) {
    const joined = highlights
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .join(" ");
    if (joined.length > 0) {
      return joined;
    }
  }

  const summary = readString(item, "summary")?.trim();
  if (summary !== undefined && summary.length > 0) {
    return summary;
  }

  const text = readString(item, "text")?.trim();
  if (text !== undefined && text.length > 0) {
    return truncateText(text, EXA_HIGHLIGHT_MAX_CHARS);
  }

  return "";
}

export function createExaSearchProvider(): SearchProvider {
  return {
    id: "exa",
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 5,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.exaApiKey?.trim());
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchItem[]> {
      const apiKey = ctx.config.exaApiKey?.trim();
      if (!apiKey) {
        throw new ProviderError("missing_key", "exa API key is not configured");
      }

      const limit = clampInt(input.maxResults, 1, 20);
      // 不携带 contents 时 Exa 只返回 id/title/url，缺失摘要片段。
      const body: Record<string, unknown> = {
        query: input.query,
        numResults: limit,
        contents: {
          highlights: {
            maxCharacters: EXA_HIGHLIGHT_MAX_CHARS,
          },
        },
      };

      if (input.includeDomains !== undefined && input.includeDomains.length > 0) {
        body["includeDomains"] = input.includeDomains;
      }
      if (input.excludeDomains !== undefined && input.excludeDomains.length > 0) {
        body["excludeDomains"] = input.excludeDomains;
      }

      const startPublishedDate = toFreshnessStartDate(input.freshness, ctx.now?.() ?? Date.now());
      if (startPublishedDate !== undefined) {
        body["startPublishedDate"] = startPublishedDate;
      }

      const response = await ctx.fetch(EXA_SEARCH_ENDPOINT, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": DEFAULT_USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: ctx.signal,
      });

      await assertHttpOk(response, "exa", ctx.config.secrets);
      const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);
      if (!isPlainObject(payload) || !Array.isArray(payload["results"])) {
        throw new ProviderError("invalid_response", "exa returned invalid search payload");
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

      return items;
    },
  };
}
