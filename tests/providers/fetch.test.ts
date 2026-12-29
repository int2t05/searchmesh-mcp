import { describe, expect, it, vi } from "vitest";
import { ProviderError } from "../../src/core/errors.js";
import { DEFAULT_USER_AGENT } from "../../src/core/meta.js";
import {
  DEFAULT_CONFIG_VALUES,
  DEFAULT_FETCH_ORDER,
  DEFAULT_SEARCH_ORDER,
  type DnsLookupFn,
  type FetchLike,
  type ProviderContext,
  type SearchMeshConfig,
} from "../../src/core/types.js";
import { createFetchProviders } from "../../src/providers/fetch/index.js";
import { ReadabilityFetchProvider } from "../../src/providers/fetch/readability.js";
import { formatFetchContent } from "../../src/providers/fetch/text.js";
import { readJsonBody, readRequestUrl } from "./helpers.js";

function createConfig(overrides: Partial<SearchMeshConfig> = {}): SearchMeshConfig {
  const secrets: string[] = [];
  if (overrides.firecrawlApiKey) secrets.push(overrides.firecrawlApiKey);
  if (overrides.jinaApiKey) secrets.push(overrides.jinaApiKey);
  if (overrides.deepseekApiKey) secrets.push(overrides.deepseekApiKey);

  return {
    searchOrder: [...DEFAULT_SEARCH_ORDER],
    fetchOrder: [...DEFAULT_FETCH_ORDER],
    requestTimeoutMs: DEFAULT_CONFIG_VALUES.requestTimeoutMs,
    fuseMaxProviders: DEFAULT_CONFIG_VALUES.fuseMaxProviders,
    cacheTtlMs: DEFAULT_CONFIG_VALUES.cacheTtlMs,
    cacheMaxEntries: DEFAULT_CONFIG_VALUES.cacheMaxEntries,
    maxFetchBytes: DEFAULT_CONFIG_VALUES.maxFetchBytes,
    secrets,
    ...overrides,
  };
}

function createContext(
  fetchStub: FetchLike,
  configOverrides: Partial<SearchMeshConfig> = {},
  maxBytes = 1_000_000,
): ProviderContext {
  return {
    config: createConfig(configOverrides),
    fetch: fetchStub,
    signal: new AbortController().signal,
    maxBytes,
  };
}

function getProvider(id: string) {
  const provider = createFetchProviders().find((item) => item.id === id);
  if (!provider) {
    throw new Error(`Provider not found: ${id}`);
  }
  return provider;
}

describe("createFetchProviders", () => {
  it("按默认顺序导出全部 4 个 Fetch Provider 及其元信息", () => {
    const providers = createFetchProviders();
    expect(
      providers.map((p) => ({
        id: p.id,
        kind: p.kind,
        costTier: p.costTier,
        defaultRateLimitQps: p.defaultRateLimitQps,
      })),
    ).toEqual([
      { id: "firecrawl", kind: "fetch", costTier: "free_key", defaultRateLimitQps: 2 },
      { id: "jina", kind: "fetch", costTier: "free_key", defaultRateLimitQps: 1 },
      { id: "deepseek", kind: "fetch", costTier: "pay_per_use", defaultRateLimitQps: 5 },
      { id: "readability", kind: "fetch", costTier: "free_keyless", defaultRateLimitQps: 2 },
    ]);
  });
});

describe("formatFetchContent", () => {
  it("markdown 模式仅规范化空白，text 模式剥离 Markdown 标记", () => {
    const raw = "# Title  \r\n\r\n\r\nSee [link](https://example.com) and **bold** `code`.   ";
    expect(formatFetchContent(raw, "markdown")).toBe(
      "# Title\n\nSee [link](https://example.com) and **bold** `code`.",
    );
    expect(formatFetchContent(raw, "text")).toBe("Title\n\nSee link and bold code.");
  });
});

describe("FirecrawlFetchProvider", () => {
  it("检查配置状态并在缺失 Key 时抛 missing_key", async () => {
    const provider = getProvider("firecrawl");
    expect(provider.isConfigured(createConfig())).toBe(false);
    expect(provider.isConfigured(createConfig({ firecrawlApiKey: "   " }))).toBe(false);
    expect(provider.isConfigured(createConfig({ firecrawlApiKey: "fc-secret" }))).toBe(true);

    const fetchStub = vi.fn<FetchLike>();
    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(fetchStub),
      ),
    ).rejects.toMatchObject({ reason: "missing_key" });
    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(fetchStub, { firecrawlApiKey: "   " }),
      ),
    ).rejects.toMatchObject({ reason: "missing_key" });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("按 v2 scrape 真实 schema 请求并支持 markdown / text 格式", async () => {
    const provider = getProvider("firecrawl");
    const fetchStub = vi.fn<FetchLike>((input, init) => {
      expect(input).toBe("https://api.firecrawl.dev/v2/scrape");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer fc-key-123");
      expect(headers.get("content-type")).toBe("application/json");
      expect(readJsonBody(init)).toEqual({
        url: "https://example.com/post",
        formats: ["markdown"],
      });

      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "# Hello\n\nRead [docs](https://example.com/docs) with **bold** `code_var`.",
              metadata: {
                title: "Example Post",
                sourceURL: "https://example.com/post-canonical",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const ctx = createContext(fetchStub, { firecrawlApiKey: "fc-key-123" });
    const markdownResult = await provider.fetch(
      { url: "https://example.com/post", format: "markdown", maxChars: 1000 },
      ctx,
    );
    expect(markdownResult).toEqual({
      url: "https://example.com/post",
      finalUrl: "https://example.com/post-canonical",
      title: "Example Post",
      content: "# Hello\n\nRead [docs](https://example.com/docs) with **bold** `code_var`.",
      extras: {
        metadata: {
          title: "Example Post",
          source_url: "https://example.com/post-canonical",
        },
      },
    });

    const textResult = await provider.fetch(
      { url: "https://example.com/post", format: "text", maxChars: 1000 },
      ctx,
    );
    expect(textResult.content).toBe("Hello\n\nRead docs with bold code_var.");
  });

  it("处理 success: false、缺 markdown 与上游错误脱敏", async () => {
    const provider = getProvider("firecrawl");
    const secret = "fc-top-secret-token";
    const ctxBase = { firecrawlApiKey: secret };

    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(
          () => Promise.resolve(new Response(JSON.stringify({ success: false }), { status: 200 })),
          ctxBase,
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(
          () =>
            Promise.resolve(
              new Response(JSON.stringify({ success: true, data: "not-an-object" }), { status: 200 }),
            ),
          ctxBase,
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(
          () =>
            Promise.resolve(
              new Response(JSON.stringify({ success: true, data: {} }), { status: 200 }),
            ),
          ctxBase,
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const fallbackMeta = await provider.fetch(
      { url: "https://example.com/fallback-meta", format: "markdown", maxChars: 1000 },
      createContext(
        () =>
          Promise.resolve(
            new Response(JSON.stringify({ success: true, data: { markdown: "Plain body" } }), {
              status: 200,
            }),
          ),
        ctxBase,
      ),
    );
    expect(fallbackMeta).toEqual({
      url: "https://example.com/fallback-meta",
      finalUrl: "https://example.com/fallback-meta",
      title: "",
      content: "Plain body",
    });

    try {
      await provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(
          () => Promise.resolve(new Response(`bad key ${secret}`, { status: 401 })),
          ctxBase,
        ),
      );
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).reason).toBe("http_error");
      expect((err as ProviderError).message).not.toContain(secret);
      expect((err as ProviderError).message).toContain("[REDACTED]");
    }
  });
});

describe("JinaFetchProvider", () => {
  it("无 Key 可用且不附带 Authorization，有 Key 时附带 Bearer 头并提升限额 QPS", async () => {
    const provider = getProvider("jina");
    expect(provider.isConfigured(createConfig())).toBe(true);
    expect(provider.getRateLimitQps?.(createConfig())).toBe(1);
    expect(provider.getRateLimitQps?.(createConfig({ jinaApiKey: "   " }))).toBe(1);
    expect(provider.getRateLimitQps?.(createConfig({ jinaApiKey: "jina-key-999" }))).toBe(5);

    const seenAuth: (string | null)[] = [];
    const fetchStub = vi.fn<FetchLike>((input, init) => {
      expect(input).toBe("https://r.jina.ai/https://example.com/a");
      expect(init?.method).toBe("GET");
      const headers = new Headers(init?.headers);
      expect(headers.get("accept")).toBe("application/json");
      expect(headers.get("user-agent")).toBe(DEFAULT_USER_AGENT);
      seenAuth.push(headers.get("authorization"));

      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: 200,
            status: 20000,
            data: {
              title: "Jina Title",
              finalUrl: "https://example.com/final",
              url: "https://example.com/fallback",
              content: "## Body\n\nContent here",
              httpStatus: 200,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const keylessResult = await provider.fetch(
      { url: "https://example.com/a", format: "markdown", maxChars: 1000 },
      createContext(fetchStub),
    );
    expect(keylessResult).toEqual({
      url: "https://example.com/a",
      finalUrl: "https://example.com/final",
      title: "Jina Title",
      content: "## Body\n\nContent here",
    });

    await provider.fetch(
      { url: "https://example.com/a", format: "markdown", maxChars: 1000 },
      createContext(fetchStub, { jinaApiKey: "   " }),
    );
    await provider.fetch(
      { url: "https://example.com/a", format: "text", maxChars: 1000 },
      createContext(fetchStub, { jinaApiKey: "jina-key-999" }),
    );
    expect(seenAuth).toEqual([null, null, "Bearer jina-key-999"]);
  });

  it("finalUrl 按 data.finalUrl -> data.url -> input.url 回退，异常响应与错误脱敏", async () => {
    const provider = getProvider("jina");

    const fromUrl = await provider.fetch(
      { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ data: { url: "https://example.com/resolved", content: "ok" } }),
          ),
        ),
      ),
    );
    expect(fromUrl.finalUrl).toBe("https://example.com/resolved");

    const fromInput = await provider.fetch(
      { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(new Response(JSON.stringify({ data: { content: "ok" } }))),
      ),
    );
    expect(fromInput.finalUrl).toBe("https://example.com/orig");

    await expect(
      provider.fetch(
        { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
        createContext(() => Promise.resolve(new Response(JSON.stringify([])))),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.fetch(
        { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
        createContext(() => Promise.resolve(new Response(JSON.stringify({ data: {} })))),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.fetch(
        { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
        createContext(() => Promise.resolve(new Response(JSON.stringify({ code: 500 })))),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const secret = "jina-secret-abc";
    try {
      await provider.fetch(
        { url: "https://example.com/orig", format: "markdown", maxChars: 1000 },
        createContext(
          () => Promise.resolve(new Response(`rate limit ${secret}`, { status: 429 })),
          {
            jinaApiKey: secret,
          },
        ),
      );
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).reason).toBe("rate_limited");
      expect((err as ProviderError).message).not.toContain(secret);
    }
  });
});

describe("DeepSeekFetchProvider", () => {
  it("检查配置状态并在缺失 Key 时抛 missing_key", async () => {
    const provider = getProvider("deepseek");
    expect(provider.isConfigured(createConfig())).toBe(false);
    expect(provider.isConfigured(createConfig({ deepseekApiKey: "   " }))).toBe(false);
    expect(provider.isConfigured(createConfig({ deepseekApiKey: "ds-key" }))).toBe(true);

    const fetchStub = vi.fn<FetchLike>();
    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(fetchStub),
      ),
    ).rejects.toMatchObject({ reason: "missing_key" });
    await expect(
      provider.fetch(
        { url: "https://example.com", format: "markdown", maxChars: 1000 },
        createContext(fetchStub, { deepseekApiKey: "   " }),
      ),
    ).rejects.toMatchObject({ reason: "missing_key" });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("按真实 schema 调用 /v1/tools/fetch 并支持 text 转换与错误脱敏", async () => {
    const provider = getProvider("deepseek");
    const secret = "ds-secret-456";
    const fetchStub = vi.fn<FetchLike>((input, init) => {
      expect(input).toBe("https://api.deepseek.com/v1/tools/fetch");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${secret}`);
      expect(readJsonBody(init)).toEqual({ url: "https://example.com/ds" });

      return Promise.resolve(
        new Response(
          JSON.stringify({
            title: "DeepSeek Page",
            content: "# Heading\n\nSome **important** text.",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const result = await provider.fetch(
      { url: "https://example.com/ds", format: "text", maxChars: 1000 },
      createContext(fetchStub, { deepseekApiKey: secret }),
    );
    expect(result).toEqual({
      url: "https://example.com/ds",
      finalUrl: "https://example.com/ds",
      title: "DeepSeek Page",
      content: "Heading\n\nSome important text.",
    });

    const markdownKeep = await provider.fetch(
      { url: "https://example.com/ds-md", format: "markdown", maxChars: 1000 },
      createContext(
        () => Promise.resolve(new Response(JSON.stringify({ content: "# Keep MD" }))),
        { deepseekApiKey: secret },
      ),
    );
    expect(markdownKeep).toEqual({
      url: "https://example.com/ds-md",
      finalUrl: "https://example.com/ds-md",
      title: "",
      content: "# Keep MD",
    });

    await expect(
      provider.fetch(
        { url: "https://example.com/ds", format: "markdown", maxChars: 1000 },
        createContext(() => Promise.resolve(new Response(JSON.stringify("bad-root"))), {
          deepseekApiKey: secret,
        }),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    await expect(
      provider.fetch(
        { url: "https://example.com/ds", format: "markdown", maxChars: 1000 },
        createContext(
          () => Promise.resolve(new Response(JSON.stringify({ title: "No content" }))),
          {
            deepseekApiKey: secret,
          },
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    try {
      await provider.fetch(
        { url: "https://example.com/ds", format: "markdown", maxChars: 1000 },
        createContext(
          () => Promise.resolve(new Response(`upstream err ${secret}`, { status: 500 })),
          {
            deepseekApiKey: secret,
          },
        ),
      );
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).reason).toBe("http_error");
      expect((err as ProviderError).message).not.toContain(secret);
    }
  });
});

describe("ReadabilityFetchProvider", () => {
  const publicLookup: DnsLookupFn = (hostname) => {
    if (hostname === "private.example") {
      return Promise.resolve([{ address: "169.254.169.254", family: 4 }]);
    }
    return Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
  };

  it("提取 HTML 正文为 markdown 与 text，并更新重定向后的 finalUrl", async () => {
    const provider = new ReadabilityFetchProvider(publicLookup);
    expect(provider.isConfigured(createConfig())).toBe(true);

    const html = `<!doctype html>
      <html>
        <head><title>Article Page</title></head>
        <body>
          <nav><a href="/home">Home</a></nav>
          <article>
            <h1>Main Article Title</h1>
            <p>First paragraph with plenty of meaningful content so readability recognizes it as an article body cleanly.</p>
            <p>Second paragraph describing <a href="https://example.com/ref">reference details</a> and more useful context.</p>
          </article>
          <script>window.secret = "ignored";</script>
        </body>
      </html>`;

    const fetchStub: FetchLike = (input) => {
      const url = readRequestUrl(input);
      if (url === "https://example.com/old") {
        return Promise.resolve(new Response(null, { status: 301, headers: { location: "/new" } }));
      }
      return Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    };

    const md = await provider.fetch(
      { url: "https://example.com/old", format: "markdown", maxChars: 10000 },
      createContext(fetchStub),
    );
    expect(md.url).toBe("https://example.com/old");
    expect(md.finalUrl).toBe("https://example.com/new");
    expect(md.title).toContain("Article");
    expect(md.content).toContain("First paragraph");
    expect(md.content).toContain("[reference details](https://example.com/ref)");
    expect(md.content).not.toContain("window.secret");

    const text = await provider.fetch(
      { url: "https://example.com/new", format: "text", maxChars: 10000 },
      createContext(fetchStub),
    );
    expect(text.content).toContain("First paragraph");
    expect(text.content).not.toContain("](https://example.com/ref)");
    expect(text.content).not.toContain("window.secret");
  });

  it("处理非 HTML 文本类型、极简 HTML 回退与超长 HTML 拒绝", async () => {
    const provider = new ReadabilityFetchProvider(publicLookup);

    const mdPlain = await provider.fetch(
      { url: "https://example.com/readme.md", format: "text", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response("# Title\n\nSome **markdown**.", {
            headers: { "content-type": "text/markdown; charset=utf-8" },
          }),
        ),
      ),
    );
    expect(mdPlain.content).toBe("Title\n\nSome markdown.");

    const plainText = await provider.fetch(
      { url: "https://example.com/note.txt", format: "text", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response("Line one\n\n\nLine two", {
            headers: { "content-type": "text/plain" },
          }),
        ),
      ),
    );
    expect(plainText.content).toBe("Line one\n\nLine two");

    const mdKept = await provider.fetch(
      { url: "https://example.com/raw.md", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response("# Raw\n\n**Bold**", {
            headers: { "content-type": "text/markdown" },
          }),
        ),
      ),
    );
    expect(mdKept.content).toBe("# Raw\n\n**Bold**");

    const jsonDoc = await provider.fetch(
      { url: "https://example.com/data.json", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response('{"ok": true}\n\n\n', {
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    expect(jsonDoc.content).toBe('{"ok": true}');

    // Readability 对仅含空容器和脚本/样式节点的 HTML 返回 null，需验证 body 回退并剔除噪声标签。
    const noArticleHtml =
      "<html><head><title>Fallback</title></head><body><script>var s=1;</script><style>p{}</style><noscript>nojs</noscript><div></div></body></html>";
    const fallbackText = await provider.fetch(
      { url: "https://example.com/no-article", format: "text", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(new Response(noArticleHtml, { headers: { "content-type": "text/html" } })),
      ),
    );
    expect(fallbackText.title).toBe("Fallback");
    expect(fallbackText.content).toBe("");

    const fallbackMd = await provider.fetch(
      { url: "https://example.com/no-article", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(new Response(noArticleHtml, { headers: { "content-type": "text/html" } })),
      ),
    );
    expect(fallbackMd.title).toBe("Fallback");
    expect(fallbackMd.content).toBe("");

    await expect(
      provider.fetch(
        { url: "https://example.com/empty", format: "markdown", maxChars: 1000 },
        createContext(() =>
          Promise.resolve(new Response("", { headers: { "content-type": "text/html" } })),
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    const tinyHtml = await provider.fetch(
      { url: "https://example.com/tiny", format: "text", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response(
            "<html><head><title>Tiny</title></head><body><style>.x{}</style><p>Short note</p><script>alert(1)</script></body></html>",
            {
              headers: { "content-type": "text/html" },
            },
          ),
        ),
      ),
    );
    expect(tinyHtml.title).toBe("Tiny");
    expect(tinyHtml.content).toBe("Short note");

    const hugeHtml = `<html><body>${"a".repeat(1_000_001)}</body></html>`;
    await expect(
      provider.fetch(
        { url: "https://example.com/huge", format: "markdown", maxChars: 1000 },
        createContext(
          () =>
            Promise.resolve(new Response(hugeHtml, { headers: { "content-type": "text/html" } })),
          {},
          2_000_000,
        ),
      ),
    ).rejects.toMatchObject({
      reason: "invalid_response",
      message: "HTML document exceeds maximum length of 1000000 characters",
    });
  });

  it("拒绝二进制 content-type 并取消流，透传 SSRF blocked_url", async () => {
    const provider = new ReadabilityFetchProvider(publicLookup);
    let cancelled = false;
    const pdfFetch: FetchLike = () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return Promise.resolve(new Response(stream, { headers: { "content-type": "application/pdf" } }));
    };

    await expect(
      provider.fetch(
        { url: "https://example.com/file.pdf", format: "markdown", maxChars: 1000 },
        createContext(pdfFetch),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    expect(cancelled).toBe(true);

    const shouldNotCall = vi.fn<FetchLike>();
    await expect(
      provider.fetch(
        { url: "http://private.example/secret", format: "markdown", maxChars: 1000 },
        createContext(shouldNotCall),
      ),
    ).rejects.toMatchObject({ reason: "blocked_url" });
    expect(shouldNotCall).not.toHaveBeenCalled();

    await expect(
      provider.fetch(
        { url: "https://example.com/no-ct", format: "markdown", maxChars: 1000 },
        createContext(() => Promise.resolve(new Response(new Uint8Array([0x01, 0x02])))),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });

    // 默认构造（不注入 lookup）在 IP 字面量上同样执行 SSRF 拦截且不发起 DNS 请求。
    const defaultProvider = new ReadabilityFetchProvider();
    await expect(
      defaultProvider.fetch(
        { url: "http://127.0.0.1/local", format: "markdown", maxChars: 1000 },
        createContext(shouldNotCall),
      ),
    ).rejects.toMatchObject({ reason: "blocked_url" });
    expect(shouldNotCall).not.toHaveBeenCalled();
  });
});
