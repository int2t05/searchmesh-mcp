/**
 * DeepSeek Tools Fetch Provider 适配器。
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

const DEEPSEEK_FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";

export class DeepSeekFetchProvider implements FetchProvider {
  readonly id = "deepseek";
  readonly kind = "fetch" as const;
  readonly costTier = "pay_per_use" as const;
  readonly defaultRateLimitQps = 5;

  isConfigured(config: SearchMeshConfig): boolean {
    return Boolean(config.deepseekApiKey);
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const apiKey = ctx.config.deepseekApiKey;
    if (!apiKey) {
      throw new ProviderError("missing_key", "deepseek API key is not configured");
    }

    const response = await ctx.fetch(DEEPSEEK_FETCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ url: input.url }),
      signal: ctx.signal,
    });

    await assertHttpOk(response, this.id, ctx.config.secrets);
    const payload = await readResponseJsonWithLimit(response, ctx.maxBytes);

    if (!isPlainObject(payload)) {
      throw new ProviderError("invalid_response", "deepseek response must be a JSON object");
    }

    const rawContent = readString(payload, "content");
    if (rawContent === undefined || rawContent.trim().length === 0) {
      throw new ProviderError("invalid_response", "deepseek response missing content");
    }

    const title = readString(payload, "title")?.trim() ?? "";
    const content =
      input.format === "text"
        ? markdownToPlainText(rawContent)
        : normalizeWhitespace(rawContent);

    return { url: input.url, finalUrl: input.url, title, content };
  }
}
