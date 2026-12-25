import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/core/config.js";
import { ProviderError } from "../../src/core/errors.js";
import { DEFAULT_USER_AGENT } from "../../src/core/meta.js";
import type { FetchLike, Freshness, ProviderContext, SearchMeshConfig, SearchProvider } from "../../src/core/types.js";
import { createBraveSearchProvider } from "../../src/providers/search/brave.js";
import { createDeepseekSearchProvider } from "../../src/providers/search/deepseek.js";
import { createDuckduckgoSearchProvider } from "../../src/providers/search/duckduckgo.js";
import { createExaSearchProvider } from "../../src/providers/search/exa.js";
import { createSearchProviders } from "../../src/providers/search/index.js";
import { createSearxngSearchProvider } from "../../src/providers/search/searxng.js";
import { truncateText } from "../../src/providers/search/shared.js";
import { createTavilySearchProvider } from "../../src/providers/search/tavily.js";
import { readJsonBody, readRequestUrl } from "./helpers.js";

function makeConfig(env: NodeJS.ProcessEnv = {}): SearchMeshConfig {
  return loadConfig(env);
}

function makeContext(
  fetchImpl: FetchLike,
  env: NodeJS.ProcessEnv = {},
  maxBytes = 1024 * 1024,
  now?: () => number,
): ProviderContext {
  const ctx: ProviderContext = {
    config: makeConfig(env),
    fetch: fetchImpl,
    signal: new AbortController().signal,
    maxBytes,
  };
  if (now !== undefined) {
    ctx.now = now;
  }
  return ctx;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createSearchProviders", () => {
  it("返回全部 6 个内置 Search Provider 及其元数据", () => {
    const providers = createSearchProviders();
    expect(
      providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        costTier: p.costTier,
        qps: p.defaultRateLimitQps,
      })),
    ).toEqual([
      { id: "exa", kind: "search", costTier: "free_key", qps: 5 },
      { id: "tavily", kind: "search", costTier: "free_key", qps: 5 },
      { id: "brave", kind: "search", costTier: "free_key", qps: 1 },
      { id: "deepseek", kind: "search", costTier: "pay_per_use", qps: 5 },
      { id: "searxng", kind: "search", costTier: "free_keyless", qps: 5 },
      { id: "duckduckgo", kind: "search", costTier: "free_keyless", qps: 1 },
    ]);
  });
});

describe("missing_key guard", () => {
  const cases: Array<{ provider: SearchProvider; envKey: string; validValue: string }> = [
    { provider: createExaSearchProvider(), envKey: "EXA_API_KEY", validValue: "exa-k" },
    { provider: createTavilySearchProvider(), envKey: "TAVILY_API_KEY", validValue: "tv-k" },
    { provider: createBraveSearchProvider(), envKey: "BRAVE_API_KEY", validValue: "br-k" },
    { provider: createDeepseekSearchProvider(), envKey: "DEEPSEEK_API_KEY", validValue: "ds-k" },
    {
      provider: createSearxngSearchProvider(),
      envKey: "SEARXNG_BASE_URL",
      validValue: "https://searx.example.com",
    },
  ];

  it.each(cases)(
    "$provider.id 未配置时 isConfigured 为 false 且直接调用抛 missing_key",
    async ({ provider, envKey, validValue }) => {
      expect(provider.isConfigured(makeConfig({}))).toBe(false);
      expect(provider.isConfigured(makeConfig({ [envKey]: "   " }))).toBe(false);
      expect(provider.isConfigured(makeConfig({ [envKey]: validValue }))).toBe(true);

      const fetchMock = vi.fn<FetchLike>();
      await expect(
        provider.search({ query: "test", maxResults: 5 }, makeContext(fetchMock, {})),
      ).rejects.toMatchObject({
        reason: "missing_key",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("exa search provider", () => {
  it("发送正确请求并解析 highlights / summary / text 摘要优先级与截断", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00.000Z"));

    const secret = "exa-secret-token";
    const longText = "a".repeat(500);
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "First",
              url: "https://example.com/1",
              highlights: ["hl one", "hl two"],
              summary: "fallback summary",
              score: 0.91,
              publishedDate: "2026-12-20T00:00:00.000Z",
            },
            {
              title: "Second",
              url: "https://example.com/2",
              highlights: ["   "],
              summary: "from summary",
            },
            {
              title: "Third",
              url: "https://example.com/3",
              text: longText,
            },
            {
              title: "Invalid URL",
              url: "javascript:alert(1)",
              highlights: ["skip"],
            },
            {
              title: "Fourth (truncated)",
              url: "https://example.com/4",
              summary: "should be dropped",
            },
          ],
        }),
      ),
    );

    const provider = createExaSearchProvider();
    const ctx = makeContext(fetchMock, { EXA_API_KEY: secret });
    const items = await provider.search(
      {
        query: "mcp search",
        maxResults: 3,
        freshness: "week",
        includeDomains: ["example.com"],
        excludeDomains: ["spam.example.com"],
      },
      ctx,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.exa.ai/search");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(ctx.signal);
    const headers = init?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(secret);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Accept"]).toBe("application/json");
    expect(headers["User-Agent"]).toBe(DEFAULT_USER_AGENT);
    expect(readJsonBody(init)).toEqual({
      query: "mcp search",
      numResults: 3,
      contents: { highlights: { maxCharacters: 400 } },
      includeDomains: ["example.com"],
      excludeDomains: ["spam.example.com"],
      startPublishedDate: "2026-12-18T00:00:00.000Z",
    });

    expect(items).toEqual([
      {
        title: "First",
        url: "https://example.com/1",
        snippet: "hl one hl two",
        score: 0.91,
        publishedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        title: "Second",
        url: "https://example.com/2",
        snippet: "from summary",
      },
      {
        title: "Third",
        url: "https://example.com/3",
        snippet: `${"a".repeat(397)}...`,
      },
    ]);
    expect("score" in items[1]!).toBe(false);
    expect("publishedAt" in items[1]!).toBe(false);
  });

  it("钳制 numResults 在 1..20、忽略非法 freshness 并使用 ctx.now 计算 startPublishedDate", async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({ results: [] })));
    const provider = createExaSearchProvider();
    await provider.search(
      { query: "clamp", maxResults: 99, freshness: "decade" as unknown as Freshness },
      makeContext(fetchMock, { EXA_API_KEY: "k" }),
    );
    const body = readJsonBody(fetchMock.mock.calls[0]?.[1]) as Record<string, unknown>;
    expect(body["numResults"]).toBe(20);
    expect(body["startPublishedDate"]).toBeUndefined();

    await provider.search(
      { query: "nan", maxResults: Number.NaN },
      makeContext(fetchMock, { EXA_API_KEY: "k" }),
    );
    expect((readJsonBody(fetchMock.mock.calls[1]?.[1]) as Record<string, unknown>)["numResults"]).toBe(1);

    await provider.search(
      { query: "clock", maxResults: 5, freshness: "day" },
      makeContext(fetchMock, { EXA_API_KEY: "k" }, 1024 * 1024, () =>
        Date.parse("2026-12-25T12:00:00.000Z"),
      ),
    );
    expect(
      (readJsonBody(fetchMock.mock.calls[2]?.[1]) as Record<string, unknown>)["startPublishedDate"],
    ).toBe("2026-12-24T12:00:00.000Z");
  });

  it("跳过非对象与非法 URL 条目，并在 text 短于上限或无摘要时正确回退", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            null,
            { title: "Missing URL" },
            { title: "Empty URL", url: "   " },
            { title: "Bad URL", url: "not-a-url" },
            { title: "Short Text", url: "https://example.com/short", text: "concise text" },
            { url: "https://example.com/empty" },
          ],
        }),
      ),
    );
    const provider = createExaSearchProvider();
    const items = await provider.search(
      { query: "edge", maxResults: 5 },
      makeContext(fetchMock, { EXA_API_KEY: "k" }),
    );
    expect(items).toEqual([
      { title: "Short Text", url: "https://example.com/short", snippet: "concise text" },
      { title: "", url: "https://example.com/empty", snippet: "" },
    ]);
  });

  it("处理 429/500 脱敏错误、非法 JSON 与缺失 results", async () => {
    const secret = "exa-ultra-secret";
    const provider = createExaSearchProvider();

    const rateLimitedFetch: FetchLike = () =>
      Promise.resolve(new Response(`limit hit for ${secret}`, { status: 429 }));
    try {
      await provider.search({ query: "q", maxResults: 5 }, makeContext(rateLimitedFetch, { EXA_API_KEY: secret }));
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).reason).toBe("rate_limited");
      expect((err as ProviderError).message).not.toContain(secret);
      expect((err as ProviderError).message).toContain("[REDACTED]");
    }

    const serverErrFetch: FetchLike = () =>
      Promise.resolve(new Response(`server boom ${secret}`, { status: 500 }));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(serverErrFetch, { EXA_API_KEY: secret })),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    const invalidJsonFetch: FetchLike = () => Promise.resolve(new Response("{broken"));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(invalidJsonFetch, { EXA_API_KEY: secret })),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const badSchemaFetch: FetchLike = () => Promise.resolve(jsonResponse({ items: [] }));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(badSchemaFetch, { EXA_API_KEY: secret })),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });
});

describe("tavily search provider", () => {
  it("发送 Bearer 鉴权与 snake_case 参数并解析响应", async () => {
    const secret = "tvly-secret-123";
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              url: "https://docs.example.com/a",
              title: "Doc A",
              content: "Tavily content",
              score: 0.88,
              published_date: "2026-11-01",
            },
            {
              url: "ftp://invalid.example.com/b",
              title: "Bad Scheme",
              content: "ignored",
            },
            {
              url: "https://docs.example.com/c",
              title: "Doc C",
              content: "cut off",
            },
          ],
        }),
      ),
    );

    const provider = createTavilySearchProvider();
    const ctx = makeContext(fetchMock, { TAVILY_API_KEY: secret });
    const items = await provider.search(
      {
        query: "typescript mcp",
        maxResults: 1,
        freshness: "month",
        includeDomains: ["docs.example.com"],
        excludeDomains: ["ads.example.com"],
      },
      ctx,
    );

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.tavily.com/search");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(ctx.signal);
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${secret}`);
    expect(readJsonBody(init)).toEqual({
      query: "typescript mcp",
      max_results: 1,
      search_depth: "basic",
      include_domains: ["docs.example.com"],
      exclude_domains: ["ads.example.com"],
      time_range: "month",
    });

    expect(items).toEqual([
      {
        title: "Doc A",
        url: "https://docs.example.com/a",
        snippet: "Tavily content",
        score: 0.88,
        publishedAt: "2026-11-01",
      },
    ]);
  });

  it("处理 429/500 脱敏错误与非法 JSON", async () => {
    const secret = "tvly-secret-xyz";
    const provider = createTavilySearchProvider();

    const rateLimitedFetch: FetchLike = () =>
      Promise.resolve(new Response(`Bearer ${secret} rate limited`, { status: 429 }));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(rateLimitedFetch, { TAVILY_API_KEY: secret })),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        !err.message.includes(secret)
      );
    });

    const serverErrFetch: FetchLike = () => Promise.resolve(new Response("oops", { status: 500 }));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(serverErrFetch, { TAVILY_API_KEY: secret })),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    const invalidJsonFetch: FetchLike = () => Promise.resolve(new Response("not-json"));
    await expect(
      provider.search({ query: "q", maxResults: 5 }, makeContext(invalidJsonFetch, { TAVILY_API_KEY: secret })),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ results: "bad" })), {
          TAVILY_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const edgeFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            "not-an-obj",
            { title: "Missing URL" },
            { url: "  " },
            { url: "invalid-url" },
            { url: "https://example.com/min" },
          ],
        }),
      ),
    );
    const edgeItems = await provider.search(
      { query: "edge", maxResults: Number.NaN, freshness: "decade" as unknown as Freshness },
      makeContext(edgeFetch, { TAVILY_API_KEY: secret }),
    );
    expect(edgeItems).toEqual([{ title: "", url: "https://example.com/min", snippet: "" }]);
    expect(readJsonBody(edgeFetch.mock.calls[0]?.[1])).toEqual({
      query: "edge",
      max_results: 1,
      search_depth: "basic",
    });
  });
});

describe("brave search provider", () => {
  it("映射 freshness 参数、鉴权头并解析 web.results", async () => {
    const secret = "brave-key-123";
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          web: {
            results: [
              {
                title: "Brave 1",
                url: "https://example.org/1",
                description: "First description",
                page_age: "2026-12-01T10:00:00",
                age: "3 weeks ago",
              },
              {
                title: "Brave 2",
                url: "https://example.org/2",
                description: "Second description",
                age: "2 days ago",
              },
              {
                title: "Brave 3",
                url: "https://example.org/3",
                description: "Truncated",
              },
            ],
          },
        }),
      ),
    );

    const provider = createBraveSearchProvider();
    const ctx = makeContext(fetchMock, { BRAVE_API_KEY: secret });
    const items = await provider.search(
      { query: "brave api", maxResults: 2, freshness: "year" },
      ctx,
    );

    const [rawUrl, init] = fetchMock.mock.calls[0]!;
    const parsedUrl = new URL(readRequestUrl(rawUrl));
    expect(`${parsedUrl.origin}${parsedUrl.pathname}`).toBe(
      "https://api.search.brave.com/res/v1/web/search",
    );
    expect(parsedUrl.searchParams.get("q")).toBe("brave api");
    expect(parsedUrl.searchParams.get("count")).toBe("2");
    expect(parsedUrl.searchParams.get("freshness")).toBe("py");
    expect(init?.method).toBe("GET");
    expect(init?.signal).toBe(ctx.signal);
    expect((init?.headers as Record<string, string>)["X-Subscription-Token"]).toBe(secret);

    expect(items).toEqual([
      {
        title: "Brave 1",
        url: "https://example.org/1",
        snippet: "First description",
        publishedAt: "2026-12-01T10:00:00",
      },
      {
        title: "Brave 2",
        url: "https://example.org/2",
        snippet: "Second description",
        publishedAt: "2 days ago",
      },
    ]);
  });

  it("将合法 include/exclude 域名转换为 site:/-site: 操作符并过滤非法域名", async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({ web: { results: [] } })));
    const provider = createBraveSearchProvider();
    const ctx = makeContext(fetchMock, { BRAVE_API_KEY: "brave-k" });

    await provider.search(
      {
        query: "brave api",
        maxResults: 5,
        includeDomains: ["a.com"],
        excludeDomains: ["b.com"],
      },
      ctx,
    );
    expect(new URL(readRequestUrl(fetchMock.mock.calls[0]![0])).searchParams.get("q")).toBe(
      "brave api site:a.com -site:b.com",
    );

    await provider.search(
      {
        query: "  brave api  ",
        maxResults: 5,
        includeDomains: [
          "https://user:pass@A.COM:8080/docs?x=1",
          "b.com:9000",
          ".b.com.",
          "a.com",
          "ftp://ignored.example.com",
          'evil.com" OR site:secret.com',
          "bad domain",
          "   ",
          "...",
        ],
        excludeDomains: ["http://C.COM/x", "bad..domain", "-bad.com"],
      },
      ctx,
    );
    expect(new URL(readRequestUrl(fetchMock.mock.calls[1]![0])).searchParams.get("q")).toBe(
      "brave api (site:a.com OR site:b.com) -site:c.com",
    );
  });

  it("缺失 web 或 web.results 时返回空数组，非法结构或错误响应抛错", async () => {
    const secret = "brave-err-secret";
    const provider = createBraveSearchProvider();

    expect(
      await provider.search(
        { query: "none", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({})), { BRAVE_API_KEY: secret }),
      ),
    ).toEqual([]);
    expect(
      await provider.search(
        { query: "none", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ web: {} })), { BRAVE_API_KEY: secret }),
      ),
    ).toEqual([]);

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse([])), {
          BRAVE_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ web: "invalid" })), {
          BRAVE_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ web: { results: "invalid" } })), {
          BRAVE_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const edgeFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          web: {
            results: [
              null,
              { title: "Missing URL" },
              { url: "" },
              { url: "not-a-url" },
              { url: "javascript:void(0)" },
              { url: "https://example.org/minimal" },
            ],
          },
        }),
      ),
    );
    const edgeItems = await provider.search(
      { query: "edge", maxResults: Number.NaN, freshness: "invalid" as unknown as Freshness },
      makeContext(edgeFetch, { BRAVE_API_KEY: secret }),
    );
    expect(edgeItems).toEqual([{ title: "", url: "https://example.org/minimal", snippet: "" }]);
    const parsedEdgeUrl = new URL(readRequestUrl(edgeFetch.mock.calls[0]![0]));
    expect(parsedEdgeUrl.searchParams.get("count")).toBe("1");
    expect(parsedEdgeUrl.searchParams.get("freshness")).toBeNull();

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response(`fail ${secret}`, { status: 429 })), {
          BRAVE_API_KEY: secret,
        }),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        !err.message.includes(secret),
    );

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("boom", { status: 500 })), {
          BRAVE_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    await expect(
      provider.search(
        { query: "bad", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("{")), { BRAVE_API_KEY: secret }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });
});

describe("deepseek search provider", () => {
  it("发送 count 钳制请求并按 snippet -> summary -> content 优先级解析与截断", async () => {
    const secret = "ds-secret-key";
    const longContent = "x".repeat(600);
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          type: "text",
          results: [
            {
              title: "DS 1",
              site_name: "Example",
              authority: 0.9,
              rerank_score: 0.95,
              date: "2026-12-22",
              url: "https://ds.example.com/1",
              snippet: "direct snippet",
              summary: "summary ignored",
            },
            {
              title: "DS 2",
              url: "https://ds.example.com/2",
              summary: "from summary",
              content: "content ignored",
            },
            {
              title: "DS 3",
              url: "https://ds.example.com/3",
              content: longContent,
            },
          ],
        }),
      ),
    );

    const provider = createDeepseekSearchProvider();
    const ctx = makeContext(fetchMock, { DEEPSEEK_API_KEY: secret });
    const items = await provider.search({ query: "deepseek search", maxResults: 80 }, ctx);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(ctx.signal);
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${secret}`);
    expect(readJsonBody(init)).toEqual({
      query: "deepseek search",
      count: 50,
    });

    expect(items).toEqual([
      {
        title: "DS 1",
        url: "https://ds.example.com/1",
        snippet: "direct snippet",
        score: 0.95,
        publishedAt: "2026-12-22",
      },
      {
        title: "DS 2",
        url: "https://ds.example.com/2",
        snippet: "from summary",
      },
      {
        title: "DS 3",
        url: "https://ds.example.com/3",
        snippet: `${"x".repeat(497)}...`,
      },
    ]);
  });

  it("向 query 追加域名操作符与基于 ctx.now 的 after:YYYY-MM-DD", async () => {
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({ results: [] })));
    const provider = createDeepseekSearchProvider();
    const ctx = makeContext(fetchMock, { DEEPSEEK_API_KEY: "ds-k" }, 1024 * 1024, () =>
      Date.parse("2026-12-25T08:00:00.000Z"),
    );

    await provider.search(
      {
        query: "deepseek search",
        maxResults: 5,
        freshness: "week",
        includeDomains: ["https://docs.a.com/guide", "b.com", 'bad"site:x'],
        excludeDomains: ["spam.com", "bad host"],
      },
      ctx,
    );
    expect(readJsonBody(fetchMock.mock.calls[0]?.[1])).toEqual({
      query: "deepseek search (site:docs.a.com OR site:b.com) -site:spam.com after:2026-12-18",
      count: 5,
    });

    await provider.search(
      {
        query: "   ",
        maxResults: 5,
        freshness: "decade" as unknown as Freshness,
        includeDomains: ["only.example.com"],
      },
      ctx,
    );
    expect(readJsonBody(fetchMock.mock.calls[1]?.[1])).toEqual({
      query: "site:only.example.com",
      count: 5,
    });
  });

  it("处理 429/500 脱敏错误与非法 JSON", async () => {
    const secret = "ds-err-secret";
    const provider = createDeepseekSearchProvider();

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response(`denied ${secret}`, { status: 429 })), {
          DEEPSEEK_API_KEY: secret,
        }),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        !err.message.includes(secret),
    );

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("error", { status: 500 })), {
          DEEPSEEK_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("bad")), { DEEPSEEK_API_KEY: secret }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ results: null })), {
          DEEPSEEK_API_KEY: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const edgeFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            42,
            { title: "Missing URL" },
            { url: "   " },
            { url: "not-a-url" },
            { url: "ftp://example.com/file" },
            { url: "https://ds.example.com/no-snippet" },
          ],
        }),
      ),
    );
    const edgeItems = await provider.search(
      { query: "edge", maxResults: Number.NaN },
      makeContext(edgeFetch, { DEEPSEEK_API_KEY: secret }),
    );
    expect(edgeItems).toEqual([
      { title: "", url: "https://ds.example.com/no-snippet", snippet: "" },
    ]);
    expect(readJsonBody(edgeFetch.mock.calls[0]?.[1])).toEqual({ query: "edge", count: 1 });
  });
});

describe("searxng search provider", () => {
  it("拼接 baseUrl 与 time_range 并按 maxResults 截断", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "SearX 1",
              url: "https://searx.example.org/1",
              content: "first hit",
              score: 1.5,
              publishedDate: "2026-12-10",
            },
            {
              title: "Invalid",
              url: "mailto:test@example.org",
              content: "skip me",
            },
            {
              title: "SearX 2",
              url: "https://searx.example.org/2",
              content: "second hit",
            },
            {
              title: "SearX 3",
              url: "https://searx.example.org/3",
              content: "dropped",
            },
          ],
        }),
      ),
    );

    const provider = createSearxngSearchProvider();
    const ctx = makeContext(fetchMock, { SEARXNG_BASE_URL: "https://search.local/" });
    const items = await provider.search(
      {
        query: "self hosted",
        maxResults: 2,
        freshness: "day",
        includeDomains: ["https://A.ORG/path", "b.org"],
        excludeDomains: ["ads.org", 'x" OR "y'],
      },
      ctx,
    );

    const [rawUrl, init] = fetchMock.mock.calls[0]!;
    const parsedUrl = new URL(readRequestUrl(rawUrl));
    expect(`${parsedUrl.origin}${parsedUrl.pathname}`).toBe("https://search.local/search");
    expect(parsedUrl.searchParams.get("q")).toBe(
      "self hosted (site:a.org OR site:b.org) -site:ads.org",
    );
    expect(parsedUrl.searchParams.get("format")).toBe("json");
    expect(parsedUrl.searchParams.get("time_range")).toBe("day");
    expect(init?.method).toBe("GET");
    expect(init?.signal).toBe(ctx.signal);

    expect(items).toEqual([
      {
        title: "SearX 1",
        url: "https://searx.example.org/1",
        snippet: "first hit",
        score: 1.5,
        publishedAt: "2026-12-10",
      },
      {
        title: "SearX 2",
        url: "https://searx.example.org/2",
        snippet: "second hit",
      },
    ]);
  });

  it("处理 429/500、非法 JSON 与缺失 results 数组", async () => {
    const provider = createSearxngSearchProvider();
    const env = { SEARXNG_BASE_URL: "https://search.local", EXA_API_KEY: "secret-leak-check" };

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("rate secret-leak-check", { status: 429 })), env),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        !err.message.includes("secret-leak-check"),
    );

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("down", { status: 500 })), env),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("not-json")), env),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(jsonResponse({ results: "nope" })), env),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const edgeItems = await provider.search(
      { query: "edge", maxResults: Number.NaN, freshness: "decade" as unknown as Freshness },
      makeContext(
        () =>
          Promise.resolve(
            jsonResponse({
              results: [
                null,
                { title: "Missing URL" },
                { url: "  " },
                { url: "not-a-url" },
                { url: "https://searx.example.org/min" },
              ],
            }),
          ),
        env,
      ),
    );
    expect(edgeItems).toEqual([{ title: "", url: "https://searx.example.org/min", snippet: "" }]);
  });
});

describe("duckduckgo search provider", () => {
  it("始终已配置，解包重定向 URL，过滤广告与伪协议并按 maxResults 截断", async () => {
    const provider = createDuckduckgoSearchProvider();
    expect(provider.isConfigured(makeConfig({}))).toBe(true);

    const html = `
      <html><body>
        <div class="result result--ad">
          <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=example.com">Ad Title</a>
          <div class="result__snippet">Ad snippet</div>
        </div>
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdoc%3Fa%3D1&amp;rut=abc">  First   Title </a>
          <a class="result__snippet"> First   snippet\n text </a>
        </div>
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">Bad Redirect</a>
          <div class="result__snippet">Should skip</div>
        </div>
        <div class="result">
          <a class="result__a" href="/html/?q=internal">Internal Relative</a>
          <div class="result__snippet">Should skip</div>
        </div>
        <div class="result">
          <a class="result__a" href="https://example.net/second">Second Title</a>
          <div class="result__snippet">Second snippet</div>
        </div>
        <div class="result">
          <div class="result__snippet">Missing anchor</div>
        </div>
        <div class="result">
          <a class="result__a">Missing href</a>
        </div>
        <div class="result">
          <a class="result__a" href="   ">Empty href</a>
        </div>
        <div class="result">
          <a class="result__a" href="http://[invalid">Malformed href</a>
        </div>
        <div class="result">
          <a class="result__a" href="mailto:user@example.com">Mailto href</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Unmarked ad</a>
        </div>
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/">Missing uddg</a>
        </div>
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=   ">Empty uddg</a>
        </div>
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=not-a-url">Invalid uddg</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://example.net/third">Third Title</a>
        </div>
      </body></html>
    `;

    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(htmlResponse(html)));
    const ctx = makeContext(fetchMock);
    const items = await provider.search({ query: "node mcp", maxResults: 2 }, ctx);
    const allItems = await provider.search({ query: "node mcp", maxResults: Number.NaN }, ctx);
    expect(allItems).toHaveLength(3);
    expect(allItems[2]).toEqual({
      title: "Third Title",
      url: "https://example.net/third",
      snippet: "",
    });

    const [rawUrl, init] = fetchMock.mock.calls[0]!;
    const parsedUrl = new URL(readRequestUrl(rawUrl));
    expect(`${parsedUrl.origin}${parsedUrl.pathname}`).toBe("https://html.duckduckgo.com/html/");
    expect(parsedUrl.searchParams.get("q")).toBe("node mcp");
    expect(init?.method).toBe("GET");
    expect(init?.signal).toBe(ctx.signal);
    const headers = init?.headers as Record<string, string>;
    expect(headers["Accept"]).toBe("text/html");
    expect(headers["User-Agent"]).toContain("Mozilla/5.0");

    expect(items).toEqual([
      {
        title: "First Title",
        url: "https://example.com/doc?a=1",
        snippet: "First snippet text",
      },
      {
        title: "Second Title",
        url: "https://example.net/second",
        snippet: "Second snippet",
      },
    ]);
  });

  it("透传域名操作符并映射 freshness 为 df=d|w|m|y", async () => {
    const provider = createDuckduckgoSearchProvider();
    const fetchMock = vi.fn<FetchLike>(() => Promise.resolve(htmlResponse("<html></html>")));
    const ctx = makeContext(fetchMock);

    const expectedDf: Array<[Freshness, string]> = [
      ["day", "d"],
      ["week", "w"],
      ["month", "m"],
      ["year", "y"],
    ];
    for (const [freshness, df] of expectedDf) {
      await provider.search(
        {
          query: "node mcp",
          maxResults: 5,
          freshness,
          includeDomains: ["a.com", "https://b.com/docs", 'x" OR "y'],
          excludeDomains: ["c.com"],
        },
        ctx,
      );
      const parsed = new URL(readRequestUrl(fetchMock.mock.calls.at(-1)![0]));
      expect(parsed.searchParams.get("q")).toBe("node mcp (site:a.com OR site:b.com) -site:c.com");
      expect(parsed.searchParams.get("df")).toBe(df);
    }

    await provider.search(
      { query: "node mcp", maxResults: 5, freshness: "decade" as unknown as Freshness },
      ctx,
    );
    const invalidParsed = new URL(readRequestUrl(fetchMock.mock.calls.at(-1)![0]));
    expect(invalidParsed.searchParams.get("df")).toBeNull();
  });

  it("202 与无结果的反爬挑战页抛 http_error，不误杀含 captcha 的正常结果", async () => {
    const provider = createDuckduckgoSearchProvider();

    await expect(
      provider.search(
        { query: "bot check", maxResults: 5 },
        makeContext(() => Promise.resolve(htmlResponse("<html>challenge</html>", 202))),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 202 });

    await expect(
      provider.search(
        { query: "bot check", maxResults: 5 },
        makeContext(() =>
          Promise.resolve(htmlResponse('<div class="anomaly-modal">Please solve captcha</div>', 200)),
        ),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 200 });

    const normalCaptchaTopic = await provider.search(
      { query: "what is captcha", maxResults: 5 },
      makeContext(() =>
        Promise.resolve(
          htmlResponse(
            '<div class="result"><a class="result__a" href="https://example.com/captcha">CAPTCHA guide</a><div class="result__snippet">About captcha</div></div>',
          ),
        ),
      ),
    );
    expect(normalCaptchaTopic).toHaveLength(1);
    expect(normalCaptchaTopic[0]?.url).toBe("https://example.com/captcha");
  });

  it("拒绝超长 HTML 并捕获 parseHTML 解析异常为 invalid_response", async () => {
    const provider = createDuckduckgoSearchProvider();
    const hugeHtml = `<html><body>${"a".repeat(1_000_001)}</body></html>`;
    await expect(
      provider.search(
        { query: "huge", maxResults: 5 },
        makeContext(() => Promise.resolve(htmlResponse(hugeHtml)), {}, 2_000_000),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    vi.resetModules();
    vi.doMock("linkedom", () => ({
      parseHTML: () => {
        throw new Error("boom parse");
      },
    }));
    try {
      const { createDuckduckgoSearchProvider: createMockedProvider } = await import(
        "../../src/providers/search/duckduckgo.js"
      );
      await expect(
        createMockedProvider().search(
          { query: "bad html", maxResults: 5 },
          makeContext(() => Promise.resolve(htmlResponse("<html>broken</html>"))),
        ),
      ).rejects.toMatchObject({ reason: "invalid_response" });
    } finally {
      vi.doUnmock("linkedom");
      vi.resetModules();
    }
  });

  it("处理 429/500 与响应体字节上限", async () => {
    const provider = createDuckduckgoSearchProvider();
    const env = { BRAVE_API_KEY: "ddg-redact-secret" };

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(
          () => Promise.resolve(new Response("too many ddg-redact-secret", { status: 429 })),
          env,
        ),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        !err.message.includes("ddg-redact-secret"),
    );

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(new Response("server error", { status: 500 })), env),
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 500 });

    await expect(
      provider.search(
        { query: "q", maxResults: 5 },
        makeContext(() => Promise.resolve(htmlResponse("x".repeat(128))), env, 64),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });
});

describe("truncateText", () => {
  it("处理非正数、不超长与短上限截断边界", () => {
    expect(truncateText("abcdef", 0)).toBe("");
    expect(truncateText("abcdef", -1)).toBe("");
    expect(truncateText("abcdef", 2)).toBe("ab");
    expect(truncateText("abcdef", 3)).toBe("abc");
    expect(truncateText("abcdef", 4)).toBe("a...");
  });
});
