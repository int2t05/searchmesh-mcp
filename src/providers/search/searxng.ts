/**
 * 自托管 SearXNG JSON 搜索适配器。
 */
import { z } from "zod";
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
import {
  appendDomainOperators, extraFields, extraStrings, normalizeFreshness, normalizeLimit, setSearchParams,
} from "./shared.js";

const NAME_LIST = z.array(z.string().max(80).regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]*$/)).min(1).max(32);
const SEARXNG_OPTIONS = z.strictObject({
  categories: NAME_LIST.optional(),
  engines: NAME_LIST.optional(),
  language: z.string().regex(/^(?:all|auto|[a-z]{2,3}(?:-[a-zA-Z]{2,4})?)$/).optional(),
  safesearch: z.number().int().min(0).max(2).optional(),
  pageno: z.number().int().min(1).max(100).optional(),
});

function diagnostics(payload: Record<string, unknown>, secrets: readonly string[]): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const key of ["answers", "suggestions", "corrections"]) {
    const list = extraStrings(payload[key], secrets);
    if (list.length) extras[key] = list;
  }
  const failed = payload["unresponsive_engines"];
  if (Array.isArray(failed)) {
    const pairs = failed.slice(0, 20).map((row) => extraStrings(row, secrets))
      .filter((pair) => pair.length === 2);
    if (pairs.length) extras["unresponsive_engines"] = pairs;
  }
  const boxes = payload["infoboxes"];
  if (Array.isArray(boxes)) {
    const summaries = boxes.slice(0, 5).filter(isPlainObject)
      .map((box) => extraFields(box, ["infobox", "content", "engine"], secrets))
      .filter((box) => Object.keys(box).length);
    if (summaries.length) extras["infoboxes"] = summaries;
  }
  return extras;
}

export function createSearxngSearchProvider(): SearchProvider {
  return {
    id: "searxng",
    kind: "search",
    costTier: "free_keyless",
    defaultRateLimitQps: 5,
    optionsSchema: SEARXNG_OPTIONS,
    capabilities: {
      options: Object.keys(SEARXNG_OPTIONS.shape),
      extras: ["items", "unresponsive_engines", "answers", "infoboxes", "suggestions", "corrections"],
      defaults: ["engine", "engines", "category"],
    },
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

      setSearchParams(endpoint, SEARXNG_OPTIONS.parse(input.options ?? {}));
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
      const itemExtras: Record<string, unknown>[] = [];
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
        const extra: Record<string, unknown> = extraFields(rawItem, ["engine", "category"], ctx.config.secrets);
        const engines = extraStrings(rawItem["engines"], ctx.config.secrets, 80);
        if (engines.length) extra["engines"] = engines;
        if (Object.keys(extra).length) itemExtras.push({ url, ...extra });
        if (items.length >= limit) {
          break;
        }
      }

      const extras = diagnostics(payload, ctx.config.secrets);
      if (itemExtras.length) extras["items"] = itemExtras;
      return Object.keys(extras).length ? { items, extras } : { items };
    },
  };
}
