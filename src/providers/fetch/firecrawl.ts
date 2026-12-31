/**
 * Firecrawl v2 Scrape Fetch Provider 适配器。
 */
import { z } from "zod";
import { ProviderError, redactSecrets, redactAndTruncate } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readNumber,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import { BOUNDED_JSON_SCHEMA, isForbiddenOptionKey } from "../../core/schema.js";
import { MAX_PROVIDER_EXTRAS_BYTES, MAX_PROVIDER_TIMEOUT_MS } from "../../core/types.js";
import type {
  ProviderPolicy,
  FetchProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderFetchInput,
  ProviderFetchResult,
  SearchMeshConfig,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import { formatFetchContent, MAX_HTML_EXTRA_CHARS } from "./text.js";

const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
const MAX_METADATA_TEXT_CHARS = 500;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_LINKS = 50;

const FIRECRAWL_FORMATS = ["markdown", "html", "rawHtml", "links", "summary"] as const;
const FIRECRAWL_PROXIES = ["basic", "enhanced", "auto"] as const;

const FIRECRAWL_LOCATION_SCHEMA = z
  .object({
    country: z.string().trim().min(2).max(10).optional(),
    languages: z.array(z.string().trim().min(2).max(20)).max(5).optional(),
  })
  .strict();

const FIRECRAWL_FETCH_OPTIONS_SCHEMA = z
  .object({
    formats: z.array(z.enum(FIRECRAWL_FORMATS)).min(1).max(5).optional(),
    only_main_content: z.boolean().optional(),
    include_tags: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    exclude_tags: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    wait_for: z.number().int().min(0).max(30_000).optional(),
    max_age: z.number().int().min(0).optional(),
    mobile: z.boolean().optional(),
    proxy: z.enum(FIRECRAWL_PROXIES).optional(),
    location: FIRECRAWL_LOCATION_SCHEMA.optional(),
    remove_base64_images: z.boolean().optional(),
    block_ads: z.boolean().optional(),
    timeout: z.number().int().min(1000).max(MAX_PROVIDER_TIMEOUT_MS).optional(),
    json: z.object({
      prompt: z.string().trim().min(1).max(4000).optional(),
      schema: BOUNDED_JSON_SCHEMA.optional(),
    }).strict().optional(),
    branding: z.boolean().optional(),
    links_with_text: z.boolean().optional(),
    images: z.boolean().optional(),
  })
  .strict()
  .refine(({ wait_for, timeout }) =>
    wait_for === undefined || timeout === undefined || wait_for * 2 <= timeout,
    { path: ["wait_for"], error: "wait_for must not exceed half of timeout" },
  );

type FirecrawlFetchOptions = z.infer<typeof FIRECRAWL_FETCH_OPTIONS_SCHEMA>;

function readBoundedField(
  obj: Record<string, unknown>,
  key: string,
  maxChars: number,
  secrets: readonly string[],
): string | undefined {
  const raw = readString(obj, key);
  return raw !== undefined ? redactAndTruncate(raw, maxChars, secrets) : undefined;
}

function buildRequestBody(url: string, opts: FirecrawlFetchOptions): Record<string, unknown> {
  // 始终附带 markdown，保证主 content 契约在仅请求 html/links 等格式时仍可返回。
  const requested = new Set(["markdown", ...(opts.formats ?? [])]);
  if (opts.links_with_text) requested.add("links");
  const formats: (string | Record<string, unknown>)[] = [...requested].map((type) =>
    type === "links" && opts.links_with_text ? { type, includeText: true } : type,
  );
  if (opts.json) formats.push({ type: "json", ...opts.json });
  if (opts.branding) formats.push("branding");
  if (opts.images) formats.push("images");
  const body: Record<string, unknown> = { url, formats };

  if (opts.only_main_content !== undefined) {
    body["onlyMainContent"] = opts.only_main_content;
  }
  if (opts.include_tags !== undefined) {
    body["includeTags"] = opts.include_tags;
  }
  if (opts.exclude_tags !== undefined) {
    body["excludeTags"] = opts.exclude_tags;
  }
  if (opts.wait_for !== undefined) {
    body["waitFor"] = opts.wait_for;
  }
  if (opts.timeout !== undefined) body["timeout"] = opts.timeout;
  if (opts.max_age !== undefined) {
    body["maxAge"] = opts.max_age;
  }
  if (opts.mobile !== undefined) {
    body["mobile"] = opts.mobile;
  }
  if (opts.proxy !== undefined) {
    body["proxy"] = opts.proxy;
  }
  if (opts.location !== undefined) {
    const location: Record<string, unknown> = {};
    if (opts.location.country !== undefined) {
      location["country"] = opts.location.country;
    }
    if (opts.location.languages !== undefined) {
      location["languages"] = opts.location.languages;
    }
    if (Object.keys(location).length > 0) {
      body["location"] = location;
    }
  }
  if (opts.remove_base64_images !== undefined) {
    body["removeBase64Images"] = opts.remove_base64_images;
  }
  if (opts.block_ads !== undefined) {
    body["blockAds"] = opts.block_ads;
  }

  return body;
}

function extractMetadataExtras(
  metadata: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};

  const title = readBoundedField(metadata, "title", MAX_METADATA_TEXT_CHARS, secrets);
  if (title !== undefined) out["title"] = title;

  const description = readBoundedField(metadata, "description", MAX_METADATA_TEXT_CHARS, secrets);
  if (description !== undefined) out["description"] = description;

  const language = readBoundedField(metadata, "language", MAX_METADATA_TEXT_CHARS, secrets);
  if (language !== undefined) out["language"] = language;

  const validSourceUrl = parseHttpUrl(readString(metadata, "sourceURL"));
  if (validSourceUrl !== undefined) {
    const sourceUrl = redactAndTruncate(validSourceUrl, MAX_METADATA_TEXT_CHARS, secrets);
    if (sourceUrl !== undefined) out["source_url"] = sourceUrl;
  }

  const statusCode = readNumber(metadata, "statusCode");
  if (statusCode !== undefined) out["status_code"] = statusCode;

  const ogTitle = readBoundedField(metadata, "ogTitle", MAX_METADATA_TEXT_CHARS, secrets);
  if (ogTitle !== undefined) out["og_title"] = ogTitle;

  const ogDescription = readBoundedField(
    metadata,
    "ogDescription",
    MAX_METADATA_TEXT_CHARS,
    secrets,
  );
  if (ogDescription !== undefined) out["og_description"] = ogDescription;

  const error = readBoundedField(metadata, "error", MAX_METADATA_TEXT_CHARS, secrets);
  if (error !== undefined) out["error"] = error;

  return Object.keys(out).length > 0 ? out : undefined;
}

function extractLinks(raw: unknown, secrets: readonly string[]): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const links: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      continue;
    }
    const valid = parseHttpUrl(item);
    if (valid === undefined) {
      continue;
    }
    const redacted = redactSecrets(valid, secrets);
    if (seen.has(redacted)) {
      continue;
    }
    seen.add(redacted);
    links.push(redacted);
    if (links.length >= MAX_LINKS) {
      break;
    }
  }
  return links.length > 0 ? links : undefined;
}

// 限制不可信抽取结果的递归与总节点数，避免大量微小字段拖慢核心层的体积裁剪。
function extractStructured(raw: unknown, secrets: readonly string[]): unknown {
  let remaining = 256;
  function visit(value: unknown, depth: number): unknown {
    remaining -= 1;
    if (typeof value === "string") return redactAndTruncate(value, 4000, secrets) ?? "";
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
    if (depth >= 6) return undefined;

    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        if (remaining <= 0) break;
        const clean = visit(item, depth + 1);
        if (clean !== undefined) items.push(clean);
      }
      return items;
    }
    if (!isPlainObject(value)) return undefined;
    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (remaining <= 0) break;
      if (key.length > 128 || isForbiddenOptionKey(key) || redactSecrets(key, secrets) !== key) continue;
      const clean = visit(value[key], depth + 1);
      if (clean !== undefined) fields[key] = clean;
    }
    return fields;
  }
  return visit(raw, 0);
}

function extractExtras(
  data: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
  opts: FirecrawlFetchOptions,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  const extras: Record<string, unknown> = {};

  if (metadata !== undefined) {
    const metaExtras = extractMetadataExtras(metadata, secrets);
    if (metaExtras !== undefined) {
      extras["metadata"] = metaExtras;
    }
  }

  const requestedFormats = new Set(opts.formats ?? []);
  const json = data["json"];
  if (opts.json && (isPlainObject(json) || Array.isArray(json))) {
    extras["json"] = extractStructured(json, secrets);
  }
  const branding = data["branding"];
  if (opts.branding && isPlainObject(branding)) {
    const tokens: Record<string, unknown> = {};
    for (const key of ["colorScheme", "colors", "fonts", "typography", "spacing", "components"]) {
      if (branding[key] !== undefined) tokens[key] = branding[key];
    }
    if (Object.keys(tokens).length) extras["branding"] = extractStructured(tokens, secrets);
  }
  if (opts.images) {
    const images = extractLinks(data["images"], secrets);
    if (images !== undefined) extras["images"] = images;
  }
  const linksWithText = data["linksWithText"];
  if (opts.links_with_text && Array.isArray(linksWithText)) {
    const links: { url: string; text: string }[] = [];
    for (const link of linksWithText) {
      if (!isPlainObject(link)) continue;
      const url = parseHttpUrl(readString(link, "url"));
      const text = readBoundedField(link, "text", MAX_METADATA_TEXT_CHARS, secrets);
      if (url && text) links.push({ url: redactSecrets(url, secrets), text });
      if (links.length >= MAX_LINKS) break;
    }
    if (links.length) extras["links_with_text"] = links;
  }

  if (requestedFormats.has("html")) {
    const html = readBoundedField(data, "html", MAX_HTML_EXTRA_CHARS, secrets);
    if (html !== undefined) extras["html"] = html;
  }
  if (requestedFormats.has("rawHtml")) {
    const rawHtml = readBoundedField(data, "rawHtml", MAX_HTML_EXTRA_CHARS, secrets);
    if (rawHtml !== undefined) extras["raw_html"] = rawHtml;
  }
  if (requestedFormats.has("links")) {
    const links = extractLinks(data["links"], secrets);
    if (links !== undefined) extras["links"] = links;
  }
  if (requestedFormats.has("summary")) {
    const summary = readBoundedField(data, "summary", MAX_SUMMARY_CHARS, secrets);
    if (summary !== undefined) extras["summary"] = summary;
  }

  return Object.keys(extras).length > 0 ? extras : undefined;
}

export class FirecrawlFetchProvider implements FetchProvider {
  readonly id = "firecrawl";
  readonly kind = "fetch" as const;
  readonly costTier = "free_key" as const;
  readonly defaultRateLimitQps = 2;
  readonly optionsSchema = FIRECRAWL_FETCH_OPTIONS_SCHEMA;
  readonly capabilities: ProviderCapabilities = {
    options: Object.keys(FIRECRAWL_FETCH_OPTIONS_SCHEMA.shape),
    extras: ["metadata", "html", "raw_html", "links", "summary", "json", "branding", "links_with_text", "images"],
    defaults: ["formats:markdown", "metadata"],
  };

  isConfigured(config: SearchMeshConfig): boolean {
    return Boolean(config.firecrawlApiKey?.trim());
  }

  resolvePolicy(input: ProviderFetchInput): ProviderPolicy {
    const opts = FIRECRAWL_FETCH_OPTIONS_SCHEMA.parse(input.options ?? {});
    const timeoutMs = Math.max(opts.timeout ?? 0, opts.wait_for ? opts.wait_for + 15_000 : 0);
    const html = opts.formats?.some((format) => format === "html" || format === "rawHtml");
    return {
      ...(timeoutMs > 0 && { timeoutMs }),
      ...(html && { maxExtrasBytes: MAX_PROVIDER_EXTRAS_BYTES }),
    };
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const apiKey = ctx.config.firecrawlApiKey?.trim();
    if (!apiKey) {
      throw new ProviderError("missing_key", "firecrawl API key is not configured");
    }

    const opts =
      input.options !== undefined ? FIRECRAWL_FETCH_OPTIONS_SCHEMA.parse(input.options) : {};

    const response = await ctx.fetch(FIRECRAWL_SCRAPE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(buildRequestBody(input.url, opts)),
      signal: ctx.signal,
    });

    await assertHttpOk(response, this.id, ctx.config.secrets);
    const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);

    if (!isPlainObject(payload) || payload["success"] !== true) {
      throw new ProviderError("invalid_response", "firecrawl scrape did not succeed");
    }

    const data = payload["data"];
    if (!isPlainObject(data)) {
      throw new ProviderError("invalid_response", "firecrawl response missing data object");
    }

    const rawMarkdown = readString(data, "markdown");
    if (rawMarkdown === undefined || rawMarkdown.trim().length === 0) {
      throw new ProviderError("invalid_response", "firecrawl response missing data.markdown");
    }

    const metadata = isPlainObject(data["metadata"]) ? data["metadata"] : undefined;
    const title = (metadata ? readString(metadata, "title") : undefined)?.trim() ?? "";
    const finalUrl =
      (metadata ? parseHttpUrl(readString(metadata, "sourceURL")) : undefined) ?? input.url;
    const content = formatFetchContent(rawMarkdown, input.format);
    const extras = extractExtras(data, metadata, opts, ctx.config.secrets);

    const result: ProviderFetchResult = { url: input.url, finalUrl, title, content };
    if (extras !== undefined) {
      result.extras = extras;
    }
    return result;
  }
}
