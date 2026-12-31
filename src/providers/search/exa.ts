/**
 * Exa Search API 适配器。
 */
import { z } from "zod";
import { ProviderError, redactAndTruncate } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import { BOUNDED_JSON_SCHEMA } from "../../core/schema.js";
import { MAX_PROVIDER_EXTRAS_BYTES, MAX_PROVIDER_TIMEOUT_MS } from "../../core/types.js";
import { DEFAULT_USER_AGENT } from "../../core/meta.js";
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
  FULL_CONTENT_MAX_CHARS,
  clampInt,
  isValidIsoDateOrDateTime,
  readNonEmptyString,
  toFreshnessStartDate,
} from "./shared.js";

const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
const EXA_HIGHLIGHT_MAX_CHARS = 400;
const EXA_REQUEST_ID_MAX_CHARS = 128;
const EXA_AUTHOR_MAX_CHARS = 200;
const EXA_SUMMARY_MAX_CHARS = 1000;
const EXA_HIGHLIGHT_EXTRA_MAX_CHARS = 500;
const EXA_MAX_HIGHLIGHTS_PER_ITEM = 10;
const EXA_OUTPUT_CONTENT_MAX_CHARS = 2000;
const EXA_MAX_GROUNDING_ITEMS = 10;
const EXA_MAX_CITATIONS_PER_GROUNDING = 5;
const EXA_FIELD_NAME_MAX_CHARS = 128;
const EXA_CONFIDENCE_MAX_CHARS = 64;
const EXA_CITATION_TITLE_MAX_CHARS = 200;

// 仅暴露官方 /search 现行字段，排除已弃用的 livecrawl 与 subpages。
const EXA_OPTIONS_SCHEMA = z
  .object({
    type: z.enum(["auto", "lite", "instant", "deep", "deep-lite"]).optional(),
    category: z
      .enum([
        "company",
        "research paper",
        "news",
        "pdf",
        "github",
        "tweet",
        "personal site",
        "financial report",
        "people",
      ])
      .optional(),
    highlights: z.boolean().optional(),
    highlights_max_chars: z.number().int().min(100).max(2000).optional(),
    summary: z.boolean().optional(),
    text: z.boolean().optional(),
    max_age_hours: z.number().int().min(-1).max(8760).optional(),
    end_published_date: z
      .string()
      .trim()
      .refine(isValidIsoDateOrDateTime, {
        error: "Expected ISO date (YYYY-MM-DD) or ISO datetime",
      })
      .optional(),
    output_schema: BOUNDED_JSON_SCHEMA.optional(),
  })
  .strict();

type ExaSearchOptions = z.infer<typeof EXA_OPTIONS_SCHEMA>;

const EXA_CAPABILITIES: ProviderCapabilities = {
  options: Object.keys(EXA_OPTIONS_SCHEMA.shape),
  extras: ["request_id", "search_time_ms", "resolved_search_type", "output", "items"],
  defaults: ["highlights"],
};

function extractNonEmptyHighlights(item: Record<string, unknown>): string[] | undefined {
  const raw = item["highlights"];
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractSnippet(
  item: Record<string, unknown>,
  highlights: readonly string[] | undefined,
  secrets: readonly string[],
  highlightLimit = EXA_HIGHLIGHT_MAX_CHARS,
): string {
  if (highlights !== undefined) {
    return redactAndTruncate(highlights.join(" "), highlightLimit, secrets) ?? "";
  }

  const summary = readNonEmptyString(item, "summary");
  if (summary !== undefined) {
    return redactAndTruncate(summary, EXA_SUMMARY_MAX_CHARS, secrets) ?? "";
  }

  const text = readNonEmptyString(item, "text");
  if (text !== undefined) {
    return redactAndTruncate(text, EXA_HIGHLIGHT_MAX_CHARS, secrets) ?? "";
  }

  return "";
}

function extractGroundingCitations(
  raw: unknown,
  secrets: readonly string[],
): Record<string, string>[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const citations: Record<string, string>[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const url = parseHttpUrl(readString(entry, "url"));
    if (url === undefined) {
      continue;
    }
    const citation: Record<string, string> = { url };
    const rawTitle = readString(entry, "title");
    const title =
      rawTitle !== undefined
        ? redactAndTruncate(rawTitle, EXA_CITATION_TITLE_MAX_CHARS, secrets)
        : undefined;
    if (title !== undefined) {
      citation["title"] = title;
    }
    citations.push(citation);
    if (citations.length >= EXA_MAX_CITATIONS_PER_GROUNDING) {
      break;
    }
  }
  return citations.length > 0 ? citations : undefined;
}

// 只投影调用方显式声明的属性，避免把上游附带字段送给模型。
function projectContent(value: unknown, schema: unknown, secrets: readonly string[]): unknown {
  if (!isPlainObject(schema)) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => projectContent(item, schema["items"], secrets))
      .filter((item) => item !== undefined);
  }
  if (isPlainObject(value)) {
    const properties = schema["properties"];
    if (!isPlainObject(properties)) return undefined;
    const result: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(properties)) {
      const projected = projectContent(value[key], field, secrets);
      if (projected !== undefined && redactAndTruncate(key, 128, secrets) === key) result[key] = projected;
    }
    return Object.keys(result).length ? result : undefined;
  }
  return typeof value === "string" ? redactAndTruncate(value, EXA_OUTPUT_CONTENT_MAX_CHARS, secrets) : value;
}

function extractExaOutput(
  raw: unknown,
  schema: Record<string, unknown> | undefined,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const output: Record<string, unknown> = {};
  const rawContent = readString(raw, "content");
  const content =
    rawContent !== undefined
      ? redactAndTruncate(rawContent, EXA_OUTPUT_CONTENT_MAX_CHARS, secrets)
      : undefined;
  if (content !== undefined) {
    output["content"] = content;
  }
  if (schema && isPlainObject(raw["content"])) {
    const checked = BOUNDED_JSON_SCHEMA.safeParse(raw["content"]);
    if (checked.success) {
      const projected = projectContent(checked.data, schema, secrets);
      if (projected !== undefined) output["content"] = projected;
    }
  }
  if (Array.isArray(raw["grounding"])) {
    const grounding: Record<string, unknown>[] = [];
    for (const entry of raw["grounding"]) {
      if (!isPlainObject(entry)) {
        continue;
      }
      const item: Record<string, unknown> = {};
      const rawField = readString(entry, "field");
      const field =
        rawField !== undefined
          ? redactAndTruncate(rawField, EXA_FIELD_NAME_MAX_CHARS, secrets)
          : undefined;
      if (field !== undefined) {
        item["field"] = field;
      }
      const rawConfidence = readString(entry, "confidence");
      const confidence =
        rawConfidence !== undefined
          ? redactAndTruncate(rawConfidence, EXA_CONFIDENCE_MAX_CHARS, secrets)
          : undefined;
      if (confidence !== undefined) {
        item["confidence"] = confidence;
      }
      const citations = extractGroundingCitations(entry["citations"], secrets);
      if (citations !== undefined) {
        item["citations"] = citations;
      }
      if (Object.keys(item).length > 0) {
        grounding.push(item);
      }
      if (grounding.length >= EXA_MAX_GROUNDING_ITEMS) {
        break;
      }
    }
    if (grounding.length > 0) {
      output["grounding"] = grounding;
    }
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function buildExaContents(options: ExaSearchOptions | undefined): Record<string, unknown> | undefined {
  const contents: Record<string, unknown> = {};
  if (options?.highlights !== false) {
    contents["highlights"] = {
      maxCharacters: options?.highlights_max_chars ?? EXA_HIGHLIGHT_MAX_CHARS,
    };
  }
  if (options?.summary === true) {
    contents["summary"] = true;
  }
  if (options?.text === true) {
    contents["text"] = true;
  }
  if (options?.max_age_hours !== undefined) {
    contents["maxAgeHours"] = options.max_age_hours;
  }
  return Object.keys(contents).length > 0 ? contents : undefined;
}

function extractItemExtras(
  rawItem: Record<string, unknown>,
  url: string,
  highlights: readonly string[] | undefined,
  includeText: boolean,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  const rawAuthor = readString(rawItem, "author");
  const author =
    rawAuthor !== undefined
      ? redactAndTruncate(rawAuthor, EXA_AUTHOR_MAX_CHARS, secrets)
      : undefined;
  if (author !== undefined) {
    extra["author"] = author;
  }
  const rawSummary = readString(rawItem, "summary");
  const summary =
    rawSummary !== undefined
      ? redactAndTruncate(rawSummary, EXA_SUMMARY_MAX_CHARS, secrets)
      : undefined;
  if (summary !== undefined) {
    extra["summary"] = summary;
  }
  if (highlights !== undefined) {
    const redactedHighlights: string[] = [];
    for (const entry of highlights.slice(0, EXA_MAX_HIGHLIGHTS_PER_ITEM)) {
      const cleaned = redactAndTruncate(entry, EXA_HIGHLIGHT_EXTRA_MAX_CHARS, secrets);
      if (cleaned !== undefined) {
        redactedHighlights.push(cleaned);
      }
    }
    if (redactedHighlights.length > 0) {
      extra["highlights"] = redactedHighlights;
    }
  }
  if (includeText) {
    const rawText = readString(rawItem, "text");
    const text =
      rawText !== undefined
        ? redactAndTruncate(rawText, FULL_CONTENT_MAX_CHARS, secrets)
        : undefined;
    if (text !== undefined) {
      extra["text"] = text;
    }
  }
  if (Object.keys(extra).length === 0) {
    return undefined;
  }
  return { url, ...extra };
}

async function executeExaSearch(
  input: ProviderSearchInput,
  ctx: ProviderContext,
): Promise<ProviderSearchBatchResult> {
  const apiKey = ctx.config.exaApiKey?.trim();
  if (!apiKey) {
    throw new ProviderError("missing_key", "exa API key is not configured");
  }

  const options =
    input.options !== undefined ? EXA_OPTIONS_SCHEMA.parse(input.options) : undefined;
  const limit = clampInt(input.maxResults, 1, 20);
  const body: Record<string, unknown> = {
    query: input.query,
    numResults: limit,
  };

  // 默认平衡档仅开启 highlights，避免静默触发 summary/text 计费与噪音膨胀。
  const contents = buildExaContents(options);
  if (contents !== undefined) {
    body["contents"] = contents;
  }
  if (options?.output_schema !== undefined) body["outputSchema"] = options.output_schema;
  if (options?.type !== undefined) {
    body["type"] = options.type;
  }
  if (options?.category !== undefined) {
    body["category"] = options.category;
  }
  if (options?.end_published_date !== undefined) {
    body["endPublishedDate"] = options.end_published_date;
  }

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
  const itemExtras: Record<string, unknown>[] = [];
  const includeText = options?.text === true;

  for (const rawItem of payload["results"]) {
    if (!isPlainObject(rawItem)) {
      continue;
    }
    const url = parseHttpUrl(readString(rawItem, "url"));
    if (url === undefined) {
      continue;
    }

    const highlights = extractNonEmptyHighlights(rawItem);
    const item: ProviderSearchItem = {
      title: readString(rawItem, "title")?.trim() ?? "",
      url,
      snippet: extractSnippet(rawItem, highlights, ctx.config.secrets, options?.highlights_max_chars),
    };
    const score = readNumber(rawItem, "score");
    if (score !== undefined) {
      item.score = score;
    }
    const publishedAt = readNonEmptyString(rawItem, "publishedDate");
    if (publishedAt !== undefined) {
      item.publishedAt = publishedAt;
    }
    items.push(item);

    const extra = extractItemExtras(rawItem, url, highlights, includeText, ctx.config.secrets);
    if (extra !== undefined) {
      itemExtras.push(extra);
    }

    if (items.length >= limit) {
      break;
    }
  }

  const extras: Record<string, unknown> = {};
  const rawRequestId = readString(payload, "requestId");
  const requestId =
    rawRequestId !== undefined
      ? redactAndTruncate(rawRequestId, EXA_REQUEST_ID_MAX_CHARS, ctx.config.secrets)
      : undefined;
  if (requestId !== undefined) {
    extras["request_id"] = requestId;
  }
  const searchTimeMs = readNumber(payload, "searchTime");
  if (searchTimeMs !== undefined) {
    extras["search_time_ms"] = searchTimeMs;
  }
  const resolved = redactAndTruncate(readString(payload, "resolvedSearchType") ?? "", 64, ctx.config.secrets);
  if (resolved) extras["resolved_search_type"] = resolved;
  const output = extractExaOutput(payload["output"], options?.output_schema, ctx.config.secrets);
  if (output !== undefined) {
    extras["output"] = output;
  }
  if (itemExtras.length > 0) {
    extras["items"] = itemExtras;
  }

  return Object.keys(extras).length > 0 ? { items, extras } : { items };
}

export function createExaSearchProvider(): SearchProvider {
  return {
    id: "exa",
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 5,
    optionsSchema: EXA_OPTIONS_SCHEMA,
    capabilities: EXA_CAPABILITIES,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.exaApiKey?.trim());
    },
    resolvePolicy({ options }) {
      const type = options?.["type"];
      return {
        ...(type === "deep" || type === "deep-lite" ? { timeoutMs: MAX_PROVIDER_TIMEOUT_MS } : {}),
        ...(options?.["text"] === true ? { maxExtrasBytes: MAX_PROVIDER_EXTRAS_BYTES } : {}),
      };
    },
    search: executeExaSearch,
  };
}
