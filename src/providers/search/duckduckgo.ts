/**
 * DuckDuckGo HTML 零 Key 兜底搜索适配器（遇反爬特征直接降级，不做绕过）。
 */
import { parseHTML } from "linkedom";
import { ProviderError } from "../../core/errors.js";
import { assertHttpOk, readResponseTextWithLimit } from "../../core/http.js";
import type {
  Freshness,
  ProviderContext,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchProvider,
} from "../../core/types.js";
import { parseHttpUrl } from "../../core/url.js";
import { appendDomainOperators, normalizeFreshness, normalizeLimit } from "./shared.js";

const DUCKDUCKGO_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";
// DuckDuckGo HTML 端点对非浏览器 UA 常直接触发 202；遇挑战仍按反爬特征直接降级。
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHALLENGE_MARKER_PATTERN = /anomaly-modal|captcha/i;
const MAX_HTML_CHARS = 1_000_000;
const DUCKDUCKGO_FRESHNESS_MAP: Readonly<Record<Freshness, string>> = {
  day: "d",
  week: "w",
  month: "m",
  year: "y",
};

function normalizeWhitespace(value: string | null | undefined): string {
  return value ? value.replace(/\s+/g, " ").trim() : "";
}

function isDuckDuckGoHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "duckduckgo.com" || lower.endsWith(".duckduckgo.com");
}

function unwrapResultUrl(rawHref: string | null): string | undefined {
  if (rawHref === null) {
    return undefined;
  }
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  let candidate = trimmed;
  if (candidate.startsWith("//")) {
    candidate = `https:${candidate}`;
  } else if (candidate.startsWith("/")) {
    candidate = `https://html.duckduckgo.com${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }

  if (isDuckDuckGoHost(parsed.hostname)) {
    if (parsed.pathname === "/l/" || parsed.pathname === "/l") {
      return parseHttpUrl(parsed.searchParams.get("uddg") ?? undefined);
    }
    // 跳过 DuckDuckGo 内部广告跳转（如 /y.js）与非重定向站内相对链接。
    if (parsed.pathname === "/y.js" || trimmed.startsWith("/")) {
      return undefined;
    }
  }

  return trimmed.startsWith("//") ? candidate : trimmed;
}

export function createDuckduckgoSearchProvider(): SearchProvider {
  return {
    id: "duckduckgo",
    kind: "search",
    costTier: "free_keyless",
    defaultRateLimitQps: 1,
    isConfigured(): boolean {
      return true;
    },
    async search(input: ProviderSearchInput, ctx: ProviderContext): Promise<ProviderSearchItem[]> {
      const endpoint = new URL(DUCKDUCKGO_HTML_ENDPOINT);
      endpoint.searchParams.set(
        "q",
        appendDomainOperators(input.query, input.includeDomains, input.excludeDomains),
      );
      const normalizedFreshness = normalizeFreshness(input.freshness);
      if (normalizedFreshness !== undefined) {
        endpoint.searchParams.set("df", DUCKDUCKGO_FRESHNESS_MAP[normalizedFreshness]);
      }

      const response = await ctx.fetch(endpoint.toString(), {
        method: "GET",
        headers: {
          Accept: "text/html",
          "User-Agent": BROWSER_USER_AGENT,
        },
        signal: ctx.signal,
      });

      if (response.status === 202) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderError(
          "http_error",
          "duckduckgo returned anti-bot challenge",
          response.status,
        );
      }

      await assertHttpOk(response, "duckduckgo", ctx.config.secrets);
      const html = await readResponseTextWithLimit(response, ctx.maxBytes);
      // 限制 HTML 字符长度，降低 linkedom 在极长或深层嵌套文档上的解析开销。
      if (html.length > MAX_HTML_CHARS) {
        throw new ProviderError(
          "invalid_response",
          `HTML document exceeds maximum length of ${MAX_HTML_CHARS} characters`,
        );
      }

      let document: Document;
      try {
        ({ document } = parseHTML(html));
      } catch (err) {
        const detail = err instanceof Error ? err.message : "HTML parse failure";
        throw new ProviderError("invalid_response", `Failed to parse HTML content: ${detail}`);
      }

      const hasResultLinks = document.querySelectorAll(".result__a").length > 0;
      if (!hasResultLinks && CHALLENGE_MARKER_PATTERN.test(html)) {
        throw new ProviderError(
          "http_error",
          "duckduckgo returned anti-bot challenge",
          response.status,
        );
      }

      const limit = normalizeLimit(input.maxResults);
      const items: ProviderSearchItem[] = [];
      for (const node of document.querySelectorAll(".result")) {
        if (node.classList.contains("result--ad")) {
          continue;
        }
        const anchor = node.querySelector(".result__a");
        if (anchor === null) {
          continue;
        }

        const url = unwrapResultUrl(anchor.getAttribute("href"));
        if (url === undefined) {
          continue;
        }

        const snippet = normalizeWhitespace(node.querySelector(".result__snippet")?.textContent);
        items.push({
          title: normalizeWhitespace(anchor.textContent),
          url,
          snippet,
        });

        if (items.length >= limit) {
          break;
        }
      }

      return items;
    },
  };
}
