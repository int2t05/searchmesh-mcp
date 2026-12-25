/**
 * Jina Reader Fetch Provider 适配器（免 Key 可低频调用，配置 Key 时附加鉴权头）。
 */
import { ProviderError } from "../../core/errors.js";
import {
  assertHttpOk,
  isPlainObject,
  readResponseJsonWithLimit,
  readString,
} from "../../core/http.js";
import { DEFAULT_USER_AGENT } from "../../core/meta.js";
import type {
  FetchProvider,
  ProviderContext,
  ProviderFetchInput,
  ProviderFetchResult,
  SearchMeshConfig,
} from "../../core/types.js";
import { formatFetchContent } from "./text.js";

const JINA_READER_PREFIX = "https://r.jina.ai/";

export class JinaFetchProvider implements FetchProvider {
  readonly id = "jina";
  readonly kind = "fetch" as const;
  readonly costTier = "free_key" as const;
  readonly defaultRateLimitQps = 1;

  getRateLimitQps(config: SearchMeshConfig): number {
    return config.jinaApiKey?.trim() ? 5 : 1;
  }

  isConfigured(_config: SearchMeshConfig): boolean {
    return true;
  }

  async fetch(input: ProviderFetchInput, ctx: ProviderContext): Promise<ProviderFetchResult> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": DEFAULT_USER_AGENT,
    };
    const apiKey = ctx.config.jinaApiKey?.trim();
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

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
    if (rawContent === undefined || rawContent.trim().length === 0) {
      throw new ProviderError("invalid_response", "jina response missing data.content");
    }

    const finalUrl =
      readString(data, "finalUrl")?.trim() || readString(data, "url")?.trim() || input.url;
    const title = readString(data, "title")?.trim() ?? "";
    const content = formatFetchContent(rawContent, input.format);

    return { url: input.url, finalUrl, title, content };
  }
}
