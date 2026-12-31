/**
 * Jina Reader Fetch Provider 适配器（免 Key 可低频调用，配置 Key 时附加鉴权头）。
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
import { DEFAULT_USER_AGENT } from "../../core/meta.js";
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
import { formatFetchContent, MAX_HTML_EXTRA_CHARS, normalizeWhitespace } from "./text.js";

const JINA_READER_PREFIX = "https://r.jina.ai/";
const MAX_DESCRIPTION_CHARS = 500;
const MAX_PUBLISHED_TIME_CHARS = 64;
const HEADER_UNSAFE_PATTERN = /[\r\n\0]/;

const JINA_RETURN_FORMATS = ["markdown", "text", "html"] as const;
const JINA_ENGINES = ["direct", "browser", "cf-browser-rendering", "readerlm-v2"] as const;
const JINA_RETAIN_IMAGES = ["all", "none", "alt"] as const;

// ISO 3166-1 alpha-2 正式分配表。Intl.DisplayNames 还会识别地区组和保留码。
const ISO_COUNTRY_CODES = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ
VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/));

function headerSafeString(minLen: number, maxLen: number) {
  // 在 trim 前拦截 CR/LF/NUL，防止首尾换行绕过并导致 HTTP 请求头注入。
  return z
    .string()
    .refine((value) => !HEADER_UNSAFE_PATTERN.test(value), {
      error: "Must not contain CR, LF, or NUL characters",
    })
    .trim()
    .min(minLen)
    .max(maxLen);
}

const JINA_FETCH_OPTIONS_SCHEMA = z
  .object({
    return_format: z.enum(JINA_RETURN_FORMATS).optional(),
    engine: z.enum(JINA_ENGINES).optional(),
    target_selector: headerSafeString(1, 300).optional(),
    remove_selector: headerSafeString(1, 300).optional(),
    wait_for_selector: headerSafeString(1, 300).optional(),
    with_links_summary: z.union([z.boolean(), z.literal("all")]).optional(),
    with_images_summary: z.boolean().optional(),
    with_generated_alt: z.boolean().optional(),
    retain_images: z.enum(JINA_RETAIN_IMAGES).optional(),
    cache_tolerance: z.number().int().min(0).max(86_400).optional(),
    no_cache: z.boolean().optional(),
    timeout: z.number().int().min(1).max(180).optional(),
    token_budget: z.number().int().positive().optional(),
    proxy_country: z.string().regex(/^(?:auto|none|[a-zA-Z]{2})$/).refine(
      (value) => value === "auto" || value === "none" || ISO_COUNTRY_CODES.has(value.toUpperCase()),
      "Expected an assigned ISO 3166-1 alpha-2 code, auto or none",
    ).optional(),
    with_iframe: z.boolean().optional(),
    with_shadow_dom: z.boolean().optional(),
  })
  .strict();

type JinaFetchOptions = z.infer<typeof JINA_FETCH_OPTIONS_SCHEMA>;

function applyOptionHeaders(headers: Record<string, string>, opts: JinaFetchOptions): void {
  if (opts.return_format !== undefined) {
    headers["X-Return-Format"] = opts.return_format;
  }
  if (opts.engine !== undefined) {
    headers["X-Engine"] = opts.engine;
  }
  if (opts.target_selector !== undefined) {
    headers["X-Target-Selector"] = opts.target_selector;
  }
  if (opts.remove_selector !== undefined) {
    headers["X-Remove-Selector"] = opts.remove_selector;
  }
  if (opts.wait_for_selector !== undefined) {
    headers["X-Wait-For-Selector"] = opts.wait_for_selector;
  }
  if (opts.with_links_summary === true) {
    headers["X-With-Links-Summary"] = "true";
  } else if (opts.with_links_summary === "all") {
    headers["X-With-Links-Summary"] = "all";
  }
  if (opts.with_images_summary === true) {
    headers["X-With-Images-Summary"] = "true";
  }
  if (opts.with_generated_alt === true) {
    headers["X-With-Generated-Alt"] = "true";
  }
  if (opts.retain_images !== undefined) {
    headers["X-Retain-Images"] = opts.retain_images;
  }
  if (opts.cache_tolerance !== undefined) {
    headers["X-Cache-Tolerance"] = String(opts.cache_tolerance);
  }
  if (opts.no_cache === true) {
    headers["X-No-Cache"] = "true";
  }
  if (opts.token_budget !== undefined) headers["X-Token-Budget"] = String(opts.token_budget);
  if (opts.proxy_country !== undefined) headers["X-Proxy"] = opts.proxy_country;
  // 上游把非空字符串（包括 "false"）视为启用。
  if (opts.with_iframe) headers["X-With-Iframe"] = "true";
  if (opts.with_shadow_dom) headers["X-With-Shadow-Dom"] = "true";
  if (opts.timeout !== undefined) {
    headers["X-Timeout"] = String(opts.timeout);
  }
}

function extractExtras(
  data: Record<string, unknown>,
  rawHtmlExtra: string | undefined,
  secrets: readonly string[],
): Record<string, unknown> | undefined {
  const extras: Record<string, unknown> = {};

  const rawDescription = readString(data, "description");
  if (rawDescription !== undefined) {
    const description = redactAndTruncate(rawDescription, MAX_DESCRIPTION_CHARS, secrets);
    if (description !== undefined) extras["description"] = description;
  }

  const rawPublishedTime = readString(data, "publishedTime");
  if (rawPublishedTime !== undefined) {
    const publishedTime = redactAndTruncate(rawPublishedTime, MAX_PUBLISHED_TIME_CHARS, secrets);
    if (publishedTime !== undefined) extras["published_time"] = publishedTime;
  }

  const usage = data["usage"];
  if (isPlainObject(usage)) {
    const tokens = readNumber(usage, "tokens");
    if (tokens !== undefined && tokens >= 0) {
      extras["usage"] = { tokens };
    }
  }

  if (rawHtmlExtra !== undefined) {
    const html = redactAndTruncate(rawHtmlExtra, MAX_HTML_EXTRA_CHARS, secrets);
    if (html !== undefined) extras["html"] = html;
  }

  return Object.keys(extras).length > 0 ? extras : undefined;
}

export class JinaFetchProvider implements FetchProvider {
  readonly id = "jina";
  readonly kind = "fetch" as const;
  readonly costTier = "free_key" as const;
  readonly defaultRateLimitQps = 1;
  readonly optionsSchema = JINA_FETCH_OPTIONS_SCHEMA;
  readonly capabilities: ProviderCapabilities = {
    options: Object.keys(JINA_FETCH_OPTIONS_SCHEMA.shape),
    extras: ["description", "published_time", "usage", "html"],
    defaults: ["metadata"],
  };

  getRateLimitQps(config: SearchMeshConfig): number {
    return config.jinaApiKey?.trim() ? 5 : 1;
  }

  isConfigured(_config: SearchMeshConfig): boolean {
    return true;
  }

  resolvePolicy(input: ProviderFetchInput): ProviderPolicy {
    const opts = JINA_FETCH_OPTIONS_SCHEMA.parse(input.options ?? {});
    return {
      ...(opts.timeout !== undefined && {
        timeoutMs: Math.min(opts.timeout * 1000, MAX_PROVIDER_TIMEOUT_MS),
      }),
      ...(opts.return_format === "html" && { maxExtrasBytes: MAX_PROVIDER_EXTRAS_BYTES }),
    };
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const opts =
      input.options !== undefined ? JINA_FETCH_OPTIONS_SCHEMA.parse(input.options) : {};
    const htmlRequested = opts.return_format === "html";

    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };
    const apiKey = ctx.config.jinaApiKey?.trim();
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
    applyOptionHeaders(headers, opts);

    const response = await ctx.fetch(`${JINA_READER_PREFIX}${input.url}`, {
      method: "GET",
      headers,
      signal: ctx.signal,
    });

    await assertHttpOk(response, this.id, ctx.config.secrets);
    const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);

    if (!isPlainObject(payload)) {
      throw new ProviderError("invalid_response", "jina response must be a JSON object");
    }

    const data = payload["data"];
    if (!isPlainObject(data)) {
      throw new ProviderError("invalid_response", "jina response missing data object");
    }

    const rawContent = readString(data, "content");
    const rawHtml = readString(data, "html");
    const hasContent = rawContent !== undefined && rawContent.trim().length > 0;
    const hasHtml = rawHtml !== undefined && rawHtml.trim().length > 0;

    let content: string;
    let rawHtmlExtra: string | undefined;
    if (htmlRequested) {
      if (hasContent && hasHtml) {
        content = formatFetchContent(rawContent, input.format);
        rawHtmlExtra = rawHtml;
      } else if (hasContent) {
        // 仅含 HTML 时跳过 markdownToPlainText，避免误删属性或正文中的下划线/星号。
        content = normalizeWhitespace(rawContent);
        rawHtmlExtra = rawContent;
      } else if (hasHtml) {
        content = normalizeWhitespace(rawHtml);
        rawHtmlExtra = rawHtml;
      } else {
        throw new ProviderError("invalid_response", "jina response missing data.content");
      }
    } else {
      if (!hasContent) {
        throw new ProviderError("invalid_response", "jina response missing data.content");
      }
      content = formatFetchContent(rawContent, input.format);
    }

    const finalUrl =
      parseHttpUrl(readString(data, "finalUrl")) ??
      parseHttpUrl(readString(data, "url")) ??
      input.url;
    const title = readString(data, "title")?.trim() ?? "";
    const extras = extractExtras(data, rawHtmlExtra, ctx.config.secrets);

    const result: ProviderFetchResult = { url: input.url, finalUrl, title, content };
    if (extras !== undefined) {
      result.extras = extras;
    }
    return result;
  }
}
