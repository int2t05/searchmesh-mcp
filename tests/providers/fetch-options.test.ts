import { required, type ParsedResult } from "../required.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchMesh } from "../../src/core/mesh.js";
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
import { createMcpServer, createSearchMesh, type CreateSearchMeshOptions } from "../../src/server.js";
import { readJsonBody, readRequestUrl } from "./helpers.js";

const PUBLIC_LOOKUP: DnsLookupFn = () =>
  Promise.resolve([{ address: "93.184.216.34", family: 4 }]);

const activeClosers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop();
    if (close !== undefined) {
      await close();
    }
  }
});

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
): ProviderContext {
  return {
    config: createConfig(configOverrides),
    fetch: fetchStub,
    signal: new AbortController().signal,
    maxBytes: 1_000_000,
  };
}

function getProvider(id: string) {
  const provider = createFetchProviders().find((item) => item.id === id);
  if (!provider) {
    throw new Error(`Fetch provider not found: ${id}`);
  }
  return provider;
}

async function connectTestClient(options?: CreateSearchMeshOptions): Promise<{
  client: Client;
  mesh: SearchMesh;
}> {
  const mesh = createSearchMesh({
    env: {},
    lookup: PUBLIC_LOOKUP,
    ...options,
  });
  const server = createMcpServer(mesh);
  const client = new Client({ name: "fetch-options-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  activeClosers.push(async () => {
    await Promise.all([client.close(), server.close(), mesh.close()]);
  });
  return { client, mesh };
}

function readTextContent(result: unknown): string {
  if (
    typeof result !== "object" ||
    result === null ||
    !("content" in result) ||
    !Array.isArray(result.content)
  ) {
    throw new Error("Expected CallToolResult with content array");
  }
  const first: unknown = result.content[0];
  if (
    typeof first !== "object" ||
    first === null ||
    !("type" in first) ||
    first.type !== "text" ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    throw new Error("Expected text content");
  }
  return first.text;
}

function parseToolJson(result: unknown): ParsedResult<unknown> {
  const isError =
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true;
  return {
    payload: JSON.parse(readTextContent(result)) as unknown,
    isError,
  };
}

describe("Firecrawl fetch options and extras", () => {
  it("默认平衡档仅请求 markdown，仅提取 allowlisted metadata 并忽略未请求格式", async () => {
    const provider = getProvider("firecrawl");
    expect(provider.capabilities?.options).toEqual(
      expect.arrayContaining([
        "formats",
        "only_main_content",
        "include_tags",
        "exclude_tags",
        "wait_for",
        "max_age",
        "mobile",
        "proxy",
        "location",
        "remove_base64_images",
        "block_ads",
      ]),
    );
    expect(provider.capabilities?.defaults).toEqual(["formats:markdown", "metadata"]);

    const fetchStub = vi.fn<FetchLike>((_input, init) => {
      expect(readJsonBody(init)).toEqual({
        url: "https://example.com/article",
        formats: ["markdown"],
      });

      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "# Clean Body",
              json: { name: "skip" },
              branding: { colors: { primary: "red" } },
              images: ["https://example.com/icon"],
              linksWithText: [{ url: "https://example.com/skip", text: "skip" }],
              html: "<h1>Should not leak</h1>",
              rawHtml: "<html>ignored</html>",
              links: ["https://example.com/ignored"],
              summary: "ignored summary",
              metadata: {
                title: "  Article Title  ",
                description: "Short desc",
                language: "en",
                sourceURL: "https://example.com/canonical",
                statusCode: 200,
                ogTitle: "OG Title",
                ogDescription: "OG Desc",
                error: "",
                secretInternalField: "must-drop",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const result = await provider.fetch(
      { url: "https://example.com/article", format: "markdown", maxChars: 1000 },
      createContext(fetchStub, { firecrawlApiKey: "fc-test-key" }),
    );

    expect(result.finalUrl).toBe("https://example.com/canonical");
    expect(result.extras).toEqual({
      metadata: {
        title: "Article Title",
        description: "Short desc",
        language: "en",
        source_url: "https://example.com/canonical",
        status_code: 200,
        og_title: "OG Title",
        og_description: "OG Desc",
      },
    });
  });

  it("显式请求结构化格式，去除非白名单字段、危险键和凭证", async () => {
    const secret = "fc-structured-secret";
    const schema = { type: "object", properties: { name: { type: "string" } } };
    const json = { prompt: "Extract name", schema };
    const url = "https://example.com/s";
    const result = await getProvider("firecrawl").fetch({
      url, format: "markdown", maxChars: 1000,
      options: {
        formats: ["links"], timeout: 60_000, json,
        branding: true, images: true, links_with_text: true,
      },
    }, createContext((_input, init) => {
      expect(readJsonBody(init)).toEqual({
        url, timeout: 60_000,
        formats: [
          "markdown", { type: "links", includeText: true },
          { type: "json", ...json }, "branding", "images",
        ],
      });
      return Promise.resolve(Response.json({ success: true, data: {
        markdown: "ok",
        json: { names: [secret, 2, null, true], [secret]: "hidden", constructor: "hidden" },
        branding: { colors: { primary: "#fff" }, logo: "ignored", debug: "hidden" },
        images: ["data:bad", url, url], links: [url],
        linksWithText: [{ url, text: secret, other: "hidden" }, { url: "ftp://bad", text: "x" }],
      } }));
    }, { firecrawlApiKey: secret }));
    expect(result.extras).toEqual({
      json: { names: ["[REDACTED]", 2, null, true] },
      branding: { colors: { primary: "#fff" } },
      links: [url], links_with_text: [{ url, text: "[REDACTED]" }], images: [url],
    });
  });

  it("映射常规选项到 camelCase，保证 formats 含 markdown，并过滤截断 extras", async () => {
    const provider = getProvider("firecrawl");
    const secret = "fc-boundary-secret-999";
    const manyLinks = [
      42,
      null,
      "javascript:alert(1)",
      "ftp://files.example.com/a",
      "https://example.com/dup",
      "https://example.com/dup",
      ...Array.from({ length: 60 }, (_, idx) => `https://example.com/link-${String(idx)}`),
    ];

    let capturedBody: unknown;
    const fetchStub = vi.fn<FetchLike>((_input, init) => {
      capturedBody = readJsonBody(init);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "# Main",
              html: `<div>${"h".repeat(34000)}</div>`,
              rawHtml: `<html>${"r".repeat(34000)}</html>`,
              links: manyLinks,
              summary: "s".repeat(2500),
              metadata: {
                title: `${"t".repeat(485)}${secret}`,
                sourceURL: "javascript:void(0)",
                statusCode: Number.NaN,
                error: "warning",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const result = await provider.fetch(
      {
        url: "https://example.com/full",
        format: "markdown",
        maxChars: 1000,
        options: {
          formats: ["html", "rawHtml", "links", "summary", "html"],
          only_main_content: true,
          include_tags: ["article", "main"],
          exclude_tags: ["nav", "footer"],
          wait_for: 1500,
          max_age: 3600,
          mobile: true,
          proxy: "enhanced",
          location: { country: "US", languages: ["en-US"] },
          remove_base64_images: true,
          block_ads: false,
        },
      },
      createContext(fetchStub, { firecrawlApiKey: secret }),
    );

    expect(capturedBody).toEqual({
      url: "https://example.com/full",
      formats: ["markdown", "html", "rawHtml", "links", "summary"],
      onlyMainContent: true,
      includeTags: ["article", "main"],
      excludeTags: ["nav", "footer"],
      waitFor: 1500,
      maxAge: 3600,
      mobile: true,
      proxy: "enhanced",
      location: { country: "US", languages: ["en-US"] },
      removeBase64Images: true,
      blockAds: false,
    });

    expect(result.finalUrl).toBe("https://example.com/full");
    const extras = result.extras ?? {};
    const metadata = extras["metadata"] as Record<string, unknown>;
    expect(metadata).toBeDefined();
    expect("source_url" in metadata).toBe(false);
    expect("status_code" in metadata).toBe(false);
    expect(metadata["error"]).toBe("warning");
    expect(typeof metadata["title"]).toBe("string");
    expect((metadata["title"] as string).length).toBeLessThanOrEqual(500);
    expect(metadata["title"]).not.toContain("fc-boundary");
    expect(metadata["title"]).toContain("[REDACTED]");

    expect(typeof extras["html"]).toBe("string");
    expect((extras["html"] as string).length).toBe(32_000);
    expect(typeof extras["raw_html"]).toBe("string");
    expect((extras["raw_html"] as string).length).toBe(32_000);
    expect(typeof extras["summary"]).toBe("string");
    expect((extras["summary"] as string).length).toBe(2000);

    const links = extras["links"] as string[];
    expect(links).toHaveLength(50);
    expect(links[0]).toBe("https://example.com/dup");
    expect(links[1]).toBe("https://example.com/link-0");
    expect(links.some((link) => link.startsWith("javascript:") || link.startsWith("ftp:"))).toBe(
      false,
    );
  });

  it("忽略空 location 对象，并拒绝 screenshot/actions/json/未知键与越界数值", () => {
    const schema = getProvider("firecrawl").optionsSchema;
    expect(schema).toBeDefined();
    expect(schema?.safeParse({ formats: ["screenshot"] }).success).toBe(false);
    expect(schema?.safeParse({ formats: ["json"] }).success).toBe(false);
    for (const invalid of [
      { timeout: 999 }, { timeout: 120_001 }, { headers: {} }, { branding: "yes" },
      { wait_for: 6000, timeout: 10_000 }, { json: { extra: 1 } },
      { json: { schema: [] } }, { json: { schema: { nested: { prototype: 1 } } } },
      { json: { schema: { text: "汉".repeat(3000) } } },
      { json: { schema: { nested: [[[[[{}]]]]] } } },
    ]) expect(schema?.safeParse(invalid).success).toBe(false);
    expect(schema?.safeParse({ actions: [] }).success).toBe(false);
    expect(schema?.safeParse({ unknown_flag: true }).success).toBe(false);
    expect(schema?.safeParse({ wait_for: 30_001 }).success).toBe(false);
    expect(schema?.safeParse({ max_age: -1 }).success).toBe(false);
  });

  it("空 location 不发往上游，非数组 links 与全空 metadata 均省略 extras", async () => {
    const provider = getProvider("firecrawl");
    let capturedBody: unknown;
    const fetchStub = vi.fn<FetchLike>((_input, init) => {
      capturedBody = readJsonBody(init);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: { markdown: "ok", links: "not-an-array", metadata: { title: "   " } },
          }),
          { status: 200 },
        ),
      );
    });

    const result = await provider.fetch(
      {
        url: "https://example.com/empty-loc",
        format: "markdown",
        maxChars: 1000,
        options: { location: {}, formats: ["links"] },
      },
      createContext(fetchStub, { firecrawlApiKey: "fc-key" }),
    );
    expect(capturedBody).toEqual({
      url: "https://example.com/empty-loc",
      formats: ["markdown", "links"],
    });
    expect("extras" in result).toBe(false);
  });
});

describe("Jina fetch options and extras", () => {
  it("默认平衡档不发送重型/禁缓存头，并提取 description、published_time 与 usage", async () => {
    const provider = getProvider("jina");
    expect(provider.capabilities?.defaults).toEqual(["metadata"]);

    const fetchStub = vi.fn<FetchLike>((_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-with-generated-alt")).toBeNull();
      expect(headers.get("x-with-links-summary")).toBeNull();
      expect(headers.get("x-with-images-summary")).toBeNull();
      expect(headers.get("x-no-cache")).toBeNull();
      expect(headers.get("x-return-format")).toBeNull();

      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              title: "Jina Doc",
              description: "Concise summary",
              publishedTime: "2026-01-02T03:04:05Z",
              url: "https://example.com/jina",
              content: "Hello Jina",
              html: "<p>Ignored unless requested</p>",
              usage: { tokens: 128 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const result = await provider.fetch(
      { url: "https://example.com/jina", format: "markdown", maxChars: 1000 },
      createContext(fetchStub),
    );
    expect(result.extras).toEqual({
      description: "Concise summary",
      published_time: "2026-01-02T03:04:05Z",
      usage: { tokens: 128 },
    });
  });

  it("映射 Jina 选项为请求头，false 布尔项不发送且支持 with_links_summary all", async () => {
    const provider = getProvider("jina");
    let capturedHeaders = new Headers();
    const fetchStub = vi.fn<FetchLike>((_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return Promise.resolve(
        new Response(JSON.stringify({ data: { content: "ok" } }), { status: 200 }),
      );
    });

    await provider.fetch(
      {
        url: "https://example.com/headers",
        format: "markdown",
        maxChars: 1000,
        options: {
          return_format: "text",
          engine: "browser",
          target_selector: "article.main",
          remove_selector: "nav, footer",
          wait_for_selector: ".loaded",
          with_links_summary: "all",
          with_images_summary: true,
          with_generated_alt: true,
          retain_images: "alt",
          cache_tolerance: 600,
          no_cache: true,
          timeout: 30,
          token_budget: 800,
          proxy_country: "US",
          with_iframe: true,
          with_shadow_dom: true,
        },
      },
      createContext(fetchStub, { jinaApiKey: "jina-k" }),
    );

    expect(capturedHeaders.get("x-return-format")).toBe("text");
    expect(capturedHeaders.get("x-engine")).toBe("browser");
    expect(capturedHeaders.get("x-target-selector")).toBe("article.main");
    expect(capturedHeaders.get("x-remove-selector")).toBe("nav, footer");
    expect(capturedHeaders.get("x-wait-for-selector")).toBe(".loaded");
    expect(capturedHeaders.get("x-with-links-summary")).toBe("all");
    expect(capturedHeaders.get("x-with-images-summary")).toBe("true");
    expect(capturedHeaders.get("x-with-generated-alt")).toBe("true");
    expect(capturedHeaders.get("x-retain-images")).toBe("alt");
    expect(capturedHeaders.get("x-cache-tolerance")).toBe("600");
    expect(capturedHeaders.get("x-no-cache")).toBe("true");
    expect(capturedHeaders.get("x-timeout")).toBe("30");
    expect(capturedHeaders.get("x-token-budget")).toBe("800");
    expect(capturedHeaders.get("x-proxy")).toBe("US");
    expect(capturedHeaders.get("x-with-iframe")).toBe("true");
    expect(capturedHeaders.get("x-with-shadow-dom")).toBe("true");

    await provider.fetch(
      {
        url: "https://example.com/headers-false",
        format: "markdown",
        maxChars: 1000,
        options: {
          with_links_summary: false,
          with_images_summary: false,
          with_generated_alt: false,
          no_cache: false,
          with_iframe: false,
          with_shadow_dom: false,
        },
      },
      createContext(fetchStub),
    );
    expect(capturedHeaders.get("x-with-links-summary")).toBeNull();
    expect(capturedHeaders.get("x-with-images-summary")).toBeNull();
    expect(capturedHeaders.get("x-with-generated-alt")).toBeNull();
    for (const key of ["x-no-cache", "x-token-budget", "x-proxy", "x-with-iframe", "x-with-shadow-dom"]) {
      expect(capturedHeaders.get(key)).toBeNull();
    }

    await provider.fetch(
      {
        url: "https://example.com/headers-true",
        format: "markdown",
        maxChars: 1000,
        options: { with_links_summary: true },
      },
      createContext(fetchStub),
    );
    expect(capturedHeaders.get("x-with-links-summary")).toBe("true");
  });

  it("return_format 为 html 时避免被 markdownToPlainText 破坏，并输出截断后的 extras.html", async () => {
    const provider = getProvider("jina");
    const htmlBody = `<article class="my_var_name"><h1>Title</h1><p>Keep _raw_ html ${"x".repeat(34000)}</p></article>`;

    const fromHtmlOnly = await provider.fetch(
      {
        url: "https://example.com/html-only",
        format: "text",
        maxChars: 10_000,
        options: { return_format: "html" },
      },
      createContext(() =>
        Promise.resolve(new Response(JSON.stringify({ data: { html: htmlBody } }), { status: 200 })),
      ),
    );
    expect(fromHtmlOnly.content).toContain('class="my_var_name"');
    expect(fromHtmlOnly.content).toContain("_raw_");
    expect((fromHtmlOnly.extras?.["html"] as string).length).toBe(32_000);

    const fromContentOnly = await provider.fetch(
      {
        url: "https://example.com/html-in-content",
        format: "text",
        maxChars: 10_000,
        options: { return_format: "html" },
      },
      createContext(() =>
        Promise.resolve(
          new Response(JSON.stringify({ data: { content: '<div id="a_b_c">hi</div>' } }), {
            status: 200,
          }),
        ),
      ),
    );
    expect(fromContentOnly.content).toBe('<div id="a_b_c">hi</div>');
    expect(fromContentOnly.extras?.["html"]).toBe('<div id="a_b_c">hi</div>');

    const bothFields = await provider.fetch(
      {
        url: "https://example.com/html-both",
        format: "text",
        maxChars: 10_000,
        options: { return_format: "html" },
      },
      createContext(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                content: "# Title\n\n**bold**",
                html: "<article><h1>Title</h1></article>",
              },
            }),
            { status: 200 },
          ),
        ),
      ),
    );
    expect(bothFields.content).toBe("Title\n\nbold");
    expect(bothFields.extras?.["html"]).toBe("<article><h1>Title</h1></article>");

    await expect(
      provider.fetch(
        {
          url: "https://example.com/html-missing",
          format: "markdown",
          maxChars: 1000,
          options: { return_format: "html" },
        },
        createContext(() =>
          Promise.resolve(new Response(JSON.stringify({ data: { title: "Empty" } }), { status: 200 })),
        ),
      ),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });

  it("忽略负数/非法 usage.tokens、空白元数据并截断 description 与 published_time", async () => {
    const provider = getProvider("jina");
    const result = await provider.fetch(
      { url: "https://example.com/bounds", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                content: "ok",
                description: "d".repeat(600),
                publishedTime: "p".repeat(100),
                usage: { tokens: -5 },
              },
            }),
            { status: 200 },
          ),
        ),
      ),
    );
    expect((result.extras?.["description"] as string).length).toBe(500);
    expect((result.extras?.["published_time"] as string).length).toBe(64);
    expect("usage" in (result.extras ?? {})).toBe(false);

    const emptyExtras = await provider.fetch(
      { url: "https://example.com/no-extras", format: "markdown", maxChars: 1000 },
      createContext(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              data: { content: "ok", description: "   ", publishedTime: "  " },
            }),
            { status: 200 },
          ),
        ),
      ),
    );
    expect("extras" in emptyExtras).toBe(false);
  });

  it("proxy_country 只接受已分配的 ISO 国家码和代理模式", () => {
    const schema = required(getProvider("jina").optionsSchema);
    for (const proxy_country of ["US", "cn", "gB", "AX", "auto", "none"]) {
      expect(schema.parse({ proxy_country })).toEqual({ proxy_country });
    }
    for (const proxy_country of ["ZZ", "AA", "UK", "eu", "XK", "SU", "ıT"]) {
      expect(schema.safeParse({ proxy_country }).success).toBe(false);
    }
  });

  it("拒绝 screenshot/pageshot、未知键以及选择器中的 CR/LF/NUL 注入", () => {
    const schema = getProvider("jina").optionsSchema;
    expect(schema).toBeDefined();
    expect(schema?.safeParse({ return_format: "screenshot" }).success).toBe(false);
    expect(schema?.safeParse({ return_format: "pageshot" }).success).toBe(false);
    for (const invalid of [
      { token_budget: 0 }, { token_budget: 1.2 }, { proxy_country: "US\n" },
      { proxy_country: "usa" }, { proxy_country: "ab\0" }, { with_iframe: "false" },
      { "X-Set-Cookie": "key" }, { "X-Proxy-Url": "custom" }, { headers: {} },
    ]) expect(schema?.safeParse(invalid).success).toBe(false);
    expect(schema?.safeParse({ extra_key: "x" }).success).toBe(false);
    expect(schema?.safeParse({ target_selector: "div\r\nX-Evil: 1" }).success).toBe(false);
    expect(schema?.safeParse({ remove_selector: "\n.ad" }).success).toBe(false);
    expect(schema?.safeParse({ wait_for_selector: ".ok\r" }).success).toBe(false);
    expect(schema?.safeParse({ target_selector: ".ok\0bad" }).success).toBe(false);
  });
});

describe("Fetch 请求预算", () => {
  it("仅为显式 HTML 提高额度，慢模式按上游单位换算超时", () => {
    const policy = (id: string, options: Record<string, unknown>) =>
      getProvider(id).resolvePolicy?.(
        { url: "https://example.com", format: "text", maxChars: 1000, options },
        createConfig(),
      );
    expect(policy("jina", {})).toEqual({});
    expect(policy("jina", { timeout: 1 })).toEqual({ timeoutMs: 1000 });
    expect(policy("jina", { timeout: 180, return_format: "html" })).toEqual({
      timeoutMs: 120_000, maxExtrasBytes: 65_536,
    });
    expect(policy("firecrawl", {})).toEqual({});
    expect(policy("firecrawl", { wait_for: 30_000 })).toEqual({ timeoutMs: 45_000 });
    expect(policy("firecrawl", { timeout: 80_000, formats: ["rawHtml"] })).toEqual({
      timeoutMs: 80_000, maxExtrasBytes: 65_536,
    });
    expect(policy("firecrawl", { formats: ["html"] })).toEqual({ maxExtrasBytes: 65_536 });
  });

  it("MCP 输出保留超过 16 KiB 的 HTML，按实际 UTF-8 字节封顶", async () => {
    const { client } = await connectTestClient({
      env: { FIRECRAWL_API_KEY: "fc-secret-budget" },
      fetch: () => Promise.resolve(Response.json({
        success: true,
        data: { markdown: "body", html: "汉".repeat(32_000) },
      })),
    });
    const result = parseToolJson(await client.callTool({
      name: "web_fetch",
      arguments: {
        url: "https://example.com",
        provider_options: { firecrawl: { formats: ["html"] } },
      },
    })) as ParsedResult<{ provider_extras: { firecrawl: { html: string } } }>;
    const extras = result.payload.provider_extras.firecrawl;
    expect(extras.html.length).toBeGreaterThan(5500);
    expect(Buffer.byteLength(JSON.stringify(extras))).toBeLessThanOrEqual(65_536);
    expect(extras).toMatchObject({ extras_truncated: true });
  });
});

describe("MCP Server web_fetch provider_options contract", () => {
  it("readability 无选项也返回已解析的元数据，先脱敏再截断", async () => {
    const secret = "fc-author-secret";
    const { client } = await connectTestClient({
      env: { FIRECRAWL_API_KEY: secret },
      fetch: () => Promise.resolve(new Response(`<html lang="en"><head>
        <meta name="author" content="Ann">
        <meta property="og:site_name" content="Site">
        <meta property="article:published_time" content="2026-01-01">
        <meta name="description" content="${"a".repeat(487)}${secret} end">
        </head><body><article><p>story</p></article></body></html>`,
        { headers: { "content-type": "text/html" } })),
    });
    const result = parseToolJson(await client.callTool({
      name: "web_fetch",
      arguments: { url: "https://example.com", providers: ["readability"] },
    })) as ParsedResult<Record<string, unknown>>;
    expect(result.payload["provider_extras"]).toEqual({
      readability: {
        byline: "Ann", site_name: "Site", published_time: "2026-01-01", lang: "en",
        excerpt: `${"a".repeat(487)}[REDACTED]...`,
      },
    });
  });

  it("tools/list 与 providers_status 暴露 firecrawl/jina 能力且保持 deepseek fetch 极简", async () => {
    const { client } = await connectTestClient({
      env: {
        FIRECRAWL_API_KEY: "fc-mcp-secret",
        JINA_API_KEY: "jina-mcp-secret",
        DEEPSEEK_API_KEY: "ds-mcp-secret",
      },
    });

    const { tools } = await client.listTools();
    const webFetch = tools.find((tool) => tool.name === "web_fetch");
    const fetchProps = webFetch?.inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
    const providerOptionKeys = Object.keys(
      (fetchProps?.["provider_options"]?.["properties"] as Record<string, unknown> | undefined) ?? {},
    ).sort();
    expect(providerOptionKeys).toEqual(["firecrawl", "jina"]);
    expect(fetchProps?.["provider_options"]).toMatchObject({
      properties: {
        firecrawl: { properties: { json: { properties: { schema: { type: "object" } } } } },
        jina: { properties: { with_iframe: { type: "boolean" } } },
      },
    });

    const statusRes = parseToolJson(
      await client.callTool({ name: "providers_status", arguments: { kind: "fetch" } }),
    ) as ParsedResult<{ providers: Record<string, unknown>[] }>;
    expect(statusRes.isError).toBe(false);
    const byId = new Map(statusRes.payload.providers.map((item) => [item["id"], item]));

    const firecrawlCaps = byId.get("firecrawl")?.["capabilities"] as Record<string, unknown> | undefined;
    expect(firecrawlCaps?.["options"]).toEqual([
      "formats",
      "only_main_content",
      "include_tags",
      "exclude_tags",
      "wait_for",
      "max_age",
      "mobile",
      "proxy",
      "location",
      "remove_base64_images",
      "block_ads",
      "timeout",
      "json",
      "branding",
      "links_with_text",
      "images",
    ]);
    const jinaCaps = byId.get("jina")?.["capabilities"] as Record<string, unknown> | undefined;
    expect(jinaCaps?.["options"]).toEqual([
      "return_format",
      "engine",
      "target_selector",
      "remove_selector",
      "wait_for_selector",
      "with_links_summary",
      "with_images_summary",
      "with_generated_alt",
      "retain_images",
      "cache_tolerance",
      "no_cache",
      "timeout",
      "token_budget",
      "proxy_country",
      "with_iframe",
      "with_shadow_dom",
    ]);
    expect("capabilities" in required(byId.get("deepseek"))).toBe(false);

    const deepseekRejected: unknown = await client.callTool({
      name: "web_fetch",
      arguments: {
        url: "https://example.com/ds",
        provider_options: { deepseek: {} },
      },
    });
    expect(
      typeof deepseekRejected === "object" &&
        deepseekRejected !== null &&
        "isError" in deepseekRejected &&
        deepseekRejected.isError === true,
    ).toBe(true);
    expect(readTextContent(deepseekRejected)).toContain("deepseek");
  });

  it("隐式置顶 jina 并端到端脱敏 provider_extras，同时维持 mode=free 成本护栏", async () => {
    const fcSecret = "fc-e2e-secret-777";
    const jinaSecret = "jina-e2e-secret-888";
    const fetchStub = vi.fn<FetchLike>((input) => {
      const url = readRequestUrl(input);
      if (url.startsWith("https://r.jina.ai/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                title: "Jina First",
                content: "Jina content body",
                description: `leaked ${jinaSecret} and ${fcSecret}`,
                usage: { tokens: 42 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      throw new Error(`Unexpected call to ${url}`);
    });

    const { client } = await connectTestClient({
      env: {
        FIRECRAWL_API_KEY: fcSecret,
        JINA_API_KEY: jinaSecret,
        DEEPSEEK_API_KEY: "ds-e2e-secret-999",
      },
      fetch: fetchStub,
    });

    const res = parseToolJson(
      await client.callTool({
        name: "web_fetch",
        arguments: {
          url: "https://example.com/prioritize",
          provider_options: { jina: { engine: "direct" } },
        },
      }),
    ) as ParsedResult<Record<string, unknown>>;
    expect(res.isError).toBe(false);
    expect(res.payload["used_providers"]).toEqual(["jina"]);
    expect(res.payload["provider_extras"]).toEqual({
      jina: {
        description: "leaked [REDACTED] and [REDACTED]",
        usage: { tokens: 42 },
      },
    });
    expect(JSON.stringify(res.payload)).not.toContain(jinaSecret);
    expect(JSON.stringify(res.payload)).not.toContain(fcSecret);

    const freeMode = parseToolJson(
      await client.callTool({
        name: "web_fetch",
        arguments: {
          url: "https://example.com/free-only",
          mode: "free",
          providers: ["deepseek"],
        },
      }),
    ) as ParsedResult<{
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
    }>;
    expect(freeMode.isError).toBe(true);
    expect(freeMode.payload.used_providers).toEqual([]);
    expect(freeMode.payload.degraded).toEqual([{ provider: "deepseek", reason: "skipped_paid" }]);
  });
});
