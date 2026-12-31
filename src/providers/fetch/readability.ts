/**
 * 本地直连 Readability Fetch Provider 适配器（经 SSRF 防护与体积限制抓取并提取正文）。
 */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { ProviderError, redactAndTruncate } from "../../core/errors.js";
import { assertHtmlParseLength, assertHttpOk, readResponseTextWithLimit } from "../../core/http.js";
import { DEFAULT_USER_AGENT } from "../../core/meta.js";
import { ssrfSafeFetch } from "../../core/ssrf.js";
import type {
  DnsLookupFn,
  FetchProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderFetchInput,
  ProviderFetchResult,
  SearchMeshConfig,
} from "../../core/types.js";
import { markdownToPlainText, normalizeWhitespace } from "./text.js";

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "application/json",
]);

const turndownService = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});
turndownService.remove(["script", "style", "noscript"]);

function extractContentType(response: Response): string {
  const header = response.headers.get("content-type") ?? "";
  return header.split(";")[0]?.trim().toLowerCase() ?? "";
}

// linkedom 运行时可能返回空 title/body（类型声明未体现），统一放宽入参以保留防御分支。
interface FallbackDocument {
  title?: string | null;
  body: {
    innerHTML: string;
    textContent?: string | null;
    querySelectorAll: ParentNode["querySelectorAll"];
  } | null;
}

function extractFallbackBodyText(document: FallbackDocument): string {
  const body = document.body;
  if (body === null) {
    return "";
  }
  for (const el of body.querySelectorAll("script, style, noscript")) {
    el.remove();
  }
  return body.textContent ?? "";
}

export class ReadabilityFetchProvider implements FetchProvider {
  readonly id = "readability";
  readonly kind = "fetch" as const;
  readonly costTier = "free_keyless" as const;
  readonly defaultRateLimitQps = 2;

  readonly capabilities: ProviderCapabilities = {
    extras: ["byline", "site_name", "excerpt", "lang", "published_time"],
    defaults: ["metadata"],
  };

  private readonly lookup: DnsLookupFn | undefined;

  constructor(lookup?: DnsLookupFn) {
    this.lookup = lookup;
  }

  isConfigured(_config: SearchMeshConfig): boolean {
    return true;
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const fetchDeps =
      this.lookup === undefined ? { fetch: ctx.fetch } : { fetch: ctx.fetch, lookup: this.lookup };

    const { response, finalUrl } = await ssrfSafeFetch(
      input.url,
      {
        method: "GET",
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          Accept:
            "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.1",
        },
        signal: ctx.signal,
      },
      fetchDeps,
    );

    await assertHttpOk(response, this.id, ctx.config.secrets);

    const contentType = extractContentType(response);
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError(
        "invalid_response",
        `Unsupported content-type: ${contentType || "unknown"}`,
      );
    }

    const rawBody = await readResponseTextWithLimit(response, ctx.maxBytes);

    if (contentType !== "text/html" && contentType !== "application/xhtml+xml") {
      const content =
        contentType === "text/markdown" && input.format === "text"
          ? markdownToPlainText(rawBody)
          : normalizeWhitespace(rawBody);
      return { url: input.url, finalUrl, title: "", content };
    }

    assertHtmlParseLength(rawBody);

    try {
      const { document } = parseHTML(rawBody);
      const article = new Readability(document).parse();
      const fallbackDoc: FallbackDocument = document;
      const articleTitle = article?.title?.trim();
      const title = articleTitle?.length ? articleTitle : (fallbackDoc.title?.trim() ?? "");

      const content =
        input.format === "markdown"
          ? normalizeWhitespace(
              turndownService.turndown(article?.content ?? fallbackDoc.body?.innerHTML ?? ""),
            )
          : normalizeWhitespace(article?.textContent ?? extractFallbackBodyText(fallbackDoc));

      const result: ProviderFetchResult = { url: input.url, finalUrl, title, content };
      const extras: Record<string, string> = {};
      for (const [key, value, limit] of [
        ["byline", article?.byline, 500],
        ["site_name", article?.siteName, 500],
        ["excerpt", article?.excerpt, 500],
        ["lang", article?.lang, 64],
        ["published_time", article?.publishedTime, 64],
      ] as const) {
        if (typeof value !== "string") continue;
        const text = redactAndTruncate(value, limit, ctx.config.secrets);
        if (text !== undefined) extras[key] = text;
      }
      if (Object.keys(extras).length) result.extras = extras;
      return result;
    } catch (err) {
      const detail = err instanceof Error ? err.message : "HTML parse failure";
      throw new ProviderError("invalid_response", `Failed to parse HTML content: ${detail}`);
    }
  }
}
