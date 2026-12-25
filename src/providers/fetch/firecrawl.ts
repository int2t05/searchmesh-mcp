/**
 * Firecrawl v2 Scrape Fetch Provider 适配器。
 */
import { ProviderError } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import type {
  FetchProvider,
  ProviderContext,
  ProviderFetchInput,
  ProviderFetchResult,
  SearchMeshConfig,
} from "../../core/types.js";
import { markdownToPlainText, normalizeWhitespace } from "./text.js";

const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";

export class FirecrawlFetchProvider implements FetchProvider {
  readonly id = "firecrawl";
  readonly kind = "fetch" as const;
  readonly costTier = "free_key" as const;
  readonly defaultRateLimitQps = 2;

  isConfigured(config: SearchMeshConfig): boolean {
    return Boolean(config.firecrawlApiKey);
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const apiKey = ctx.config.firecrawlApiKey;
    if (!apiKey) {
      throw new ProviderError("missing_key", "firecrawl API key is not configured");
    }

    const response = await ctx.fetch(FIRECRAWL_SCRAPE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        url: input.url,
        formats: ["markdown"],
      }),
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
    const finalUrl = (metadata ? readString(metadata, "sourceURL") : undefined)?.trim() || input.url;
    const content =
      input.format === "text"
        ? markdownToPlainText(rawMarkdown)
        : normalizeWhitespace(rawMarkdown);

    return { url: input.url, finalUrl, title, content };
  }
}
