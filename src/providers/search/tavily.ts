/**
 * Tavily Search API 适配器。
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
import { MAX_PROVIDER_EXTRAS_BYTES } from "../../core/types.js";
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
  readExtraUrl,
  ISO_DATE_PATTERN,
  clampInt,
  isValidIsoDate,
  normalizeFreshness,
  readNonEmptyString,
} from "./shared.js";

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const TAVILY_ANSWER_MAX_CHARS = 2000;
const TAVILY_FOLLOW_UP_MAX_ITEMS = 10;
const TAVILY_FOLLOW_UP_MAX_CHARS = 300;
const TAVILY_IMAGES_MAX_ITEMS = 10;
const TAVILY_IMAGE_DESC_MAX_CHARS = 300;

const TAVILY_OPTIONS_SCHEMA = z
  .object({
    search_depth: z.enum(["ultra-fast", "fast", "basic", "advanced"]).optional(),
    topic: z.enum(["general", "news", "finance"]).optional(),
    chunks_per_source: z.number().int().min(1).max(5).optional(),
    include_answer: z.union([z.boolean(), z.enum(["basic", "advanced"])]).optional(),
    include_raw_content: z.union([z.boolean(), z.enum(["markdown", "text"])]).optional(),
    include_images: z.boolean().optional(),
    include_image_descriptions: z.boolean().optional(),
    include_favicon: z.boolean().optional(),
    start_date: z
      .string()
      .trim()
      .regex(ISO_DATE_PATTERN)
      .refine(isValidIsoDate, { error: "Expected valid YYYY-MM-DD date" })
      .optional(),
    end_date: z
      .string()
      .trim()
      .regex(ISO_DATE_PATTERN)
      .refine(isValidIsoDate, { error: "Expected valid YYYY-MM-DD date" })
      .optional(),
    country: z.string().trim().min(2).max(64).optional(),
    auto_parameters: z.boolean().optional(),
  })
  .strict();

const TAVILY_CAPABILITIES: ProviderCapabilities = {
  options: Object.keys(TAVILY_OPTIONS_SCHEMA.shape),
  extras: ["answer", "response_time", "follow_up_questions", "images", "items", "usage", "request_id", "auto_parameters"],
  defaults: ["search_depth:basic"],
};

function extractFollowUpQuestions(
  raw: unknown,
  secrets: readonly string[],
): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      continue;
    }
    const cleaned = redactAndTruncate(entry, TAVILY_FOLLOW_UP_MAX_CHARS, secrets);
    if (cleaned === undefined) {
      continue;
    }
    out.push(cleaned);
    if (out.length >= TAVILY_FOLLOW_UP_MAX_ITEMS) {
      break;
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractImages(
  raw: unknown,
  secrets: readonly string[],
): (string | Record<string, string>)[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: (string | Record<string, string>)[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const url = readExtraUrl(entry, secrets);
      if (url !== undefined) {
        out.push(url);
      }
    } else if (isPlainObject(entry)) {
      const url = readExtraUrl(entry["url"], secrets);
      if (url === undefined) {
        continue;
      }
      const rawDescription = readString(entry, "description");
      const description =
        rawDescription !== undefined
          ? redactAndTruncate(rawDescription, TAVILY_IMAGE_DESC_MAX_CHARS, secrets)
          : undefined;
      out.push(description !== undefined ? { url, description } : { url });
    }
    if (out.length >= TAVILY_IMAGES_MAX_ITEMS) {
      break;
    }
  }
  return out.length > 0 ? out : undefined;
}

async function executeTavilySearch(
  input: ProviderSearchInput,
  ctx: ProviderContext,
): Promise<ProviderSearchBatchResult> {
  const apiKey = ctx.config.tavilyApiKey?.trim();
  if (!apiKey) {
    throw new ProviderError("missing_key", "tavily API key is not configured");
  }

  const options =
    input.options !== undefined ? TAVILY_OPTIONS_SCHEMA.parse(input.options) : undefined;
  const limit = clampInt(input.maxResults, 1, 20);
  // 默认平衡档显式锁定 search_depth: "basic"，避免静默开启高成本或高噪音字段。
  const body: Record<string, unknown> = {
    query: input.query,
    max_results: limit,
    search_depth: options?.search_depth ?? "basic",
  };

  if (input.includeDomains !== undefined && input.includeDomains.length > 0) {
    body["include_domains"] = input.includeDomains;
  }
  if (input.excludeDomains !== undefined && input.excludeDomains.length > 0) {
    body["exclude_domains"] = input.excludeDomains;
  }

  // 显式 start_date / end_date 优先于公共 freshness，避免同时下发冲突的 time_range。
  if (options?.start_date !== undefined || options?.end_date !== undefined) {
    if (options.start_date !== undefined) {
      body["start_date"] = options.start_date;
    }
    if (options.end_date !== undefined) {
      body["end_date"] = options.end_date;
    }
  } else {
    const timeRange = normalizeFreshness(input.freshness);
    if (timeRange !== undefined) {
      body["time_range"] = timeRange;
    }
  }

  const optionalBodyKeys = [
    "topic",
    "chunks_per_source",
    "include_answer",
    "include_raw_content",
    "include_images",
    "include_image_descriptions",
    "include_favicon",
    "country",
    "auto_parameters",
  ] as const;
  if (options !== undefined) {
    for (const key of optionalBodyKeys) {
      const value = options[key];
      if (value !== undefined) {
        body[key] = value;
      }
    }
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
  const itemExtras: Record<string, unknown>[] = [];
  const includeRawContent =
    options?.include_raw_content !== undefined && options.include_raw_content !== false;
  const includeFavicon = options?.include_favicon === true;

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
    const publishedAt = readNonEmptyString(rawItem, "published_date");
    if (publishedAt !== undefined) {
      item.publishedAt = publishedAt;
    }
    items.push(item);

    const extra: Record<string, unknown> = {};
    const resultImages = extractImages(rawItem["images"], ctx.config.secrets);
    if (resultImages) extra["images"] = resultImages;
    if (includeRawContent) {
      const rawContent = readString(rawItem, "raw_content");
      const redactedContent =
        rawContent !== undefined
          ? redactAndTruncate(rawContent, FULL_CONTENT_MAX_CHARS, ctx.config.secrets)
          : undefined;
      if (redactedContent !== undefined) {
        extra["raw_content"] = redactedContent;
      }
    }
    if (includeFavicon) {
      const favicon = parseHttpUrl(readString(rawItem, "favicon"));
      if (favicon !== undefined) {
        extra["favicon"] = favicon;
      }
    }
    if (Object.keys(extra).length > 0) {
      itemExtras.push({ url, ...extra });
    }

    if (items.length >= limit) {
      break;
    }
  }

  const extras: Record<string, unknown> = {};
  const requestId = redactAndTruncate(readString(payload, "request_id") ?? "", 128, ctx.config.secrets);
  if (requestId) extras["request_id"] = requestId;
  const usage = payload["usage"];
  if (isPlainObject(usage)) {
    const credits = readNumber(usage, "credits");
    if (credits !== undefined && credits >= 0) extras["usage"] = { credits };
  }
  const selected = payload["auto_parameters"];
  if (isPlainObject(selected)) {
    const parameters: Record<string, unknown> = {};
    for (const key of ["topic", "search_depth", "chunks_per_source", "start_date", "end_date", "country"] as const) {
      const result = TAVILY_OPTIONS_SCHEMA.shape[key].safeParse(selected[key]);
      if (result.success && result.data !== undefined) {
        parameters[key] = typeof result.data === "string"
          ? redactAndTruncate(result.data, 64, ctx.config.secrets) : result.data;
      }
    }
    if (Object.keys(parameters).length) extras["auto_parameters"] = parameters;
  }
  const rawAnswer = readString(payload, "answer");
  const answer =
    rawAnswer !== undefined
      ? redactAndTruncate(rawAnswer, TAVILY_ANSWER_MAX_CHARS, ctx.config.secrets)
      : undefined;
  if (answer !== undefined) {
    extras["answer"] = answer;
  }
  const responseTime = readNumber(payload, "response_time");
  if (responseTime !== undefined) {
    extras["response_time"] = responseTime;
  }
  const followUpQuestions = extractFollowUpQuestions(
    payload["follow_up_questions"],
    ctx.config.secrets,
  );
  if (followUpQuestions !== undefined) {
    extras["follow_up_questions"] = followUpQuestions;
  }
  const images = extractImages(payload["images"], ctx.config.secrets);
  if (images !== undefined) {
    extras["images"] = images;
  }
  if (itemExtras.length > 0) {
    extras["items"] = itemExtras;
  }

  return Object.keys(extras).length > 0 ? { items, extras } : { items };
}

export function createTavilySearchProvider(): SearchProvider {
  return {
    id: "tavily",
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 5,
    optionsSchema: TAVILY_OPTIONS_SCHEMA,
    capabilities: TAVILY_CAPABILITIES,
    isConfigured(config: SearchMeshConfig): boolean {
      return Boolean(config.tavilyApiKey?.trim());
    },
    resolvePolicy({ options }) {
      const raw = options?.["include_raw_content"];
      return raw === true || raw === "markdown" || raw === "text"
        ? { maxExtrasBytes: MAX_PROVIDER_EXTRAS_BYTES } : {};
    },
    search: executeTavilySearch,
  };
}
