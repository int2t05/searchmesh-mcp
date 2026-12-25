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

const DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const MAX_SNIPPET_LENGTH = 500;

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

function truncateSnippet(text: string): string {
  if (text.length <= MAX_SNIPPET_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_SNIPPET_LENGTH - 3)}...`;
}

function extractSnippet(item: Record<string, unknown>): string {
  for (const field of ["snippet", "summary", "content"]) {
    const value = readString(item, field)?.trim();
    if (value !== undefined && value.length > 0) {
      return truncateSnippet(value);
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

      const limit = clampResults(input.maxResults, 1, 50);
      const response = await ctx.fetch(DEEPSEEK_SEARCH_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          query: input.query,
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
