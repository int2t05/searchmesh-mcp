import { required, type ParsedResult } from "./required.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { z } from "zod";
import type { SearchMesh } from "../src/core/mesh.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/core/meta.js";
import { ProviderRegistry } from "../src/core/registry.js";
import type { DnsLookupFn, FetchLike } from "../src/core/types.js";
import { createMcpServer, createSearchMesh, type CreateSearchMeshOptions } from "../src/server.js";

const PUBLIC_LOOKUP: DnsLookupFn = () =>
  Promise.resolve([{ address: "93.184.216.34", family: 4 }]);

interface ConnectedHarness {
  client: Client;
  close: () => Promise<void>;
}

const activeHarnesses: ConnectedHarness[] = [];

async function connectServer(mesh: SearchMesh): Promise<Client> {
  const server = createMcpServer(mesh);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  activeHarnesses.push({
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  });
  return client;
}

async function createTestClient(options?: CreateSearchMeshOptions): Promise<Client> {
  const mesh = createSearchMesh({
    env: {},
    lookup: PUBLIC_LOOKUP,
    ...options,
  });
  return connectServer(mesh);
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
    throw new Error("Expected first content item to be text");
  }
  return first.text;
}

function parseJsonResult(result: unknown): ParsedResult<unknown> {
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

function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness !== undefined) {
      await harness.close();
    }
  }
});

describe("MCP Server", () => {
  it("registers strictly web_search, web_fetch, and providers_status tools", async () => {
    const client = await createTestClient();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["providers_status", "web_fetch", "web_search"]);

    const webSearch = tools.find((tool) => tool.name === "web_search");
    expect(webSearch?.inputSchema.type).toBe("object");
    expect(Object.keys(webSearch?.inputSchema.properties ?? {}).sort()).toEqual([
      "exclude_domains",
      "freshness",
      "include_domains",
      "max_results",
      "mode",
      "provider_options",
      "providers",
      "query",
    ]);

    const webFetch = tools.find((tool) => tool.name === "web_fetch");
    expect(webFetch?.inputSchema.type).toBe("object");
    expect(Object.keys(webFetch?.inputSchema.properties ?? {}).sort()).toEqual([
      "format",
      "max_chars",
      "mode",
      "provider_options",
      "providers",
      "url",
    ]);
  });

  it("returns all 6 search and 4 fetch providers in snake_case and supports kind filtering", async () => {
    const client = await createTestClient({
      env: { EXA_API_KEY: "test-exa-key" },
    });

    interface StatusPayload {
      providers: Record<string, unknown>[];
    }

    const allResult = await client.callTool({ name: "providers_status", arguments: {} });
    const all = parseJsonResult(allResult) as ParsedResult<StatusPayload>;
    expect(all.isError).toBe(false);
    expect(all.payload.providers).toHaveLength(10);

    const first = all.payload.providers[0];
    expect(first).toEqual({
      id: "exa",
      kind: "search",
      cost_tier: "free_key",
      configured: true,
      available: true,
      circuit_state: "closed",
      rate_limit_qps: 5,
      priority: 1,
      capabilities: {
        options: [
          "type",
          "category",
          "highlights",
          "highlights_max_chars",
          "summary",
          "text",
          "max_age_hours",
          "end_published_date",
          "output_schema",
        ],
        extras: ["request_id", "search_time_ms", "resolved_search_type", "output", "items"],
        defaults: ["highlights"],
      },
    });

    const byKey = (kind: string, id: string) =>
      all.payload.providers.find((item) => item["kind"] === kind && item["id"] === id);

    expect(byKey("search", "tavily")?.["capabilities"]).toEqual({
      options: [
        "search_depth",
        "topic",
        "chunks_per_source",
        "include_answer",
        "include_raw_content",
        "include_images",
        "include_image_descriptions",
        "include_favicon",
        "start_date",
        "end_date",
        "country",
        "auto_parameters",
      ],
      extras: ["answer", "response_time", "follow_up_questions", "images", "items", "usage", "request_id", "auto_parameters"],
      defaults: ["search_depth:basic"],
    });
    expect(byKey("search", "deepseek")?.["capabilities"]).toEqual({
      options: ["ori_question", "localization", "need_content", "before_date", "lang"],
      extras: ["items"],
      defaults: ["summary", "authority", "site_name", "site_icon"],
    });
    expect(byKey("fetch", "firecrawl")?.["capabilities"]).toEqual({
      options: [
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
      ],
      extras: ["metadata", "html", "raw_html", "links", "summary", "json", "branding", "links_with_text", "images"],
      defaults: ["formats:markdown", "metadata"],
    });
    expect(byKey("fetch", "readability")?.["capabilities"]).toEqual({
      extras: ["byline", "site_name", "excerpt", "lang", "published_time"],
      defaults: ["metadata"],
    });
    expect(byKey("fetch", "jina")?.["capabilities"]).toEqual({
      options: [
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
      ],
      extras: ["description", "published_time", "usage", "html"],
      defaults: ["metadata"],
    });

    for (const [kind, id] of [
      ["search", "duckduckgo"],
      ["fetch", "deepseek"],
    ] as const) {
      const entry = byKey(kind, id);
      expect(entry).toBeDefined();
      expect("capabilities" in required(entry)).toBe(false);
    }

    const searchOnly = parseJsonResult(
      await client.callTool({ name: "providers_status", arguments: { kind: "search" } }),
    ) as ParsedResult<StatusPayload>;
    expect(searchOnly.payload.providers.map((item) => item["id"])).toEqual([
      "exa",
      "tavily",
      "brave",
      "deepseek",
      "searxng",
      "duckduckgo",
    ]);

    const fetchOnly = parseJsonResult(
      await client.callTool({ name: "providers_status", arguments: { kind: "fetch" } }),
    ) as ParsedResult<StatusPayload>;
    expect(fetchOnly.payload.providers.map((item) => item["id"])).toEqual([
      "firecrawl",
      "jina",
      "deepseek",
      "readability",
    ]);
  });

  it("serves web_search results in snake_case with cache hits and degradation info", async () => {
    const fetchStub = vi.fn<FetchLike>().mockImplementation(() => {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            results: [
              {
                title: "SearchMesh Docs",
                url: "https://example.com/docs",
                highlights: ["Unified search and fetch."],
                score: 0.91,
                publishedDate: "2026-01-10T00:00:00Z",
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );
    });

    const client = await createTestClient({
      env: { EXA_API_KEY: "exa-secret-123" },
      fetch: fetchStub,
    });

    interface SearchPayload {
      results: Record<string, unknown>[];
      used_providers: string[];
      degraded: { provider: string; reason: string; detail?: string }[];
      cache_hit: boolean;
      provider_extras?: Record<string, unknown>;
    }

    const first = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: { query: "searchmesh", max_results: 3, freshness: "month" },
      }),
    ) as ParsedResult<SearchPayload>;
    expect(first.isError).toBe(false);
    expect(first.payload).toEqual({
      results: [
        {
          title: "SearchMesh Docs",
          url: "https://example.com/docs",
          snippet: "Unified search and fetch.",
          provider: "exa",
          score: 0.91,
          published_at: "2026-01-10T00:00:00Z",
        },
      ],
      used_providers: ["exa"],
      degraded: [],
      cache_hit: false,
      provider_extras: {
        exa: {
          items: [
            {
              url: "https://example.com/docs",
              highlights: ["Unified search and fetch."],
            },
          ],
        },
      },
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);

    const second = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: { query: "searchmesh", max_results: 3, freshness: "month" },
      }),
    ) as ParsedResult<SearchPayload>;
    expect(second.isError).toBe(false);
    expect(second.payload.cache_hit).toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("returns isError with degraded entries when all search providers fail", async () => {
    const fetchStub = vi.fn<FetchLike>().mockImplementation(() => {
      return Promise.resolve(new Response("upstream failure", { status: 500 }));
    });

    const client = await createTestClient({
      env: { SEARCHMESH_SEARCH_ORDER: "duckduckgo" },
      fetch: fetchStub,
    });

    interface SearchPayload {
      results: unknown[];
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
      cache_hit: boolean;
    }

    const res = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: { query: "outage test" },
      }),
    ) as ParsedResult<SearchPayload>;
    expect(res.isError).toBe(true);
    expect(res.payload.used_providers).toEqual([]);
    expect(res.payload.results).toEqual([]);
    expect(res.payload.degraded.length).toBeGreaterThan(0);
    expect(res.payload.degraded[0]?.provider).toBe("duckduckgo");
  });

  it("serves web_fetch via readability in snake_case and caches repeated requests", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Example Article</title></head>
        <body>
          <article>
            <h1>Example Article</h1>
            <p>This is a clean readable paragraph with enough words for Readability extraction to succeed reliably.</p>
          </article>
        </body>
      </html>`;
    const fetchStub = vi.fn<FetchLike>().mockImplementation(() => {
      return Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    });

    const client = await createTestClient({
      env: { SEARCHMESH_FETCH_ORDER: "readability" },
      fetch: fetchStub,
    });

    interface FetchPayload {
      url: string;
      final_url: string;
      title: string;
      content: string;
      truncated: boolean;
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
      cache_hit: boolean;
    }

    const first = parseJsonResult(
      await client.callTool({
        name: "web_fetch",
        arguments: { url: "https://example.com/article", format: "markdown", max_chars: 2000 },
      }),
    ) as ParsedResult<FetchPayload>;
    expect(first.isError).toBe(false);
    expect(first.payload.url).toBe("https://example.com/article");
    expect(first.payload.final_url).toBe("https://example.com/article");
    expect(first.payload.title).toBe("Example Article");
    expect(first.payload.content).toContain("clean readable paragraph");
    expect(first.payload.truncated).toBe(false);
    expect(first.payload.used_providers).toEqual(["readability"]);
    expect(first.payload.cache_hit).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(1);

    const second = parseJsonResult(
      await client.callTool({
        name: "web_fetch",
        arguments: { url: "https://example.com/article", format: "markdown", max_chars: 2000 },
      }),
    ) as ParsedResult<FetchPayload>;
    expect(second.isError).toBe(false);
    expect(second.payload.cache_hit).toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("blocks private and metadata URLs via ssrf_guard without invoking fetch", async () => {
    const fetchStub = vi.fn<FetchLike>();
    const client = await createTestClient({
      env: { SEARCHMESH_FETCH_ORDER: "readability" },
      fetch: fetchStub,
    });

    interface FetchPayload {
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
    }

    for (const url of [
      "http://127.0.0.1/secret",
      "http://169.254.169.254/latest/meta-data",
    ]) {
      const res = parseJsonResult(
        await client.callTool({ name: "web_fetch", arguments: { url } }),
      ) as ParsedResult<FetchPayload>;
      expect(res.isError).toBe(true);
      expect(res.payload.used_providers).toEqual([]);
      expect(res.payload.degraded[0]?.provider).toBe("ssrf_guard");
      expect(res.payload.degraded[0]?.reason).toBe("blocked_url");
    }

    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("rejects invalid tool arguments at the schema boundary", async () => {
    const client = await createTestClient();

    const emptyQuery = await client.callTool({
      name: "web_search",
      arguments: { query: "   " },
    });
    expect(isErrorResult(emptyQuery)).toBe(true);

    const overMaxResults = await client.callTool({
      name: "web_search",
      arguments: { query: "node", max_results: 21 },
    });
    expect(isErrorResult(overMaxResults)).toBe(true);

    const underMinResults = await client.callTool({
      name: "web_search",
      arguments: { query: "node", max_results: 0 },
    });
    expect(isErrorResult(underMinResults)).toBe(true);

    const underMinChars = await client.callTool({
      name: "web_fetch",
      arguments: { url: "https://example.com", max_chars: 50 },
    });
    expect(isErrorResult(underMinChars)).toBe(true);
  });

  it("redacts configured secrets and credential patterns from unexpected handler errors", async () => {
    const configuredSecret = "exa-real-secret-value-987";
    const mesh = createSearchMesh({
      env: { EXA_API_KEY: configuredSecret },
      lookup: PUBLIC_LOOKUP,
    });
    vi.spyOn(mesh, "search").mockRejectedValueOnce(
      new Error(`boom ${configuredSecret} Bearer super-secret-tok api_key=abc123`),
    );

    const client = await connectServer(mesh);
    const res = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: { query: "trigger error" },
      }),
    ) as ParsedResult<{ error: string }>;

    expect(res.isError).toBe(true);
    expect(res.payload.error).not.toContain(configuredSecret);
    expect(res.payload.error).not.toContain("super-secret-tok");
    expect(res.payload.error).not.toContain("abc123");
    expect(res.payload.error).toContain("boom [REDACTED]");
    expect(res.payload.error).toContain("Bearer [REDACTED]");
    expect(res.payload.error).toContain("api_key=[REDACTED]");
  });

  it("times out hanging DNS lookup cleanly under SEARCHMESH_REQUEST_TIMEOUT_MS", async () => {
    const fetchStub = vi.fn<FetchLike>();
    const hangingLookup: DnsLookupFn = () => new Promise(() => undefined);
    const client = await createTestClient({
      env: {
        SEARCHMESH_FETCH_ORDER: "readability",
        SEARCHMESH_REQUEST_TIMEOUT_MS: "25",
      },
      lookup: hangingLookup,
      fetch: fetchStub,
    });

    interface FetchPayload {
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
    }

    const res = parseJsonResult(
      await client.callTool({
        name: "web_fetch",
        arguments: { url: "https://hanging.example.com/doc" },
      }),
    ) as ParsedResult<FetchPayload>;

    expect(res.isError).toBe(true);
    expect(res.payload.used_providers).toEqual([]);
    expect(res.payload.degraded[0]?.provider).toBe("ssrf_guard");
    expect(res.payload.degraded[0]?.reason).toBe("timeout");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("forwards include_domains/exclude_domains, omits absent optional item fields, and uses injected clock", async () => {
    let now = 1_000;
    const fetchStub = vi.fn<FetchLike>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            results: [
              {
                title: "Allowed Doc",
                url: "https://docs.example.com/a",
                highlights: ["allowed"],
              },
              {
                title: "Excluded Doc",
                url: "https://spam.example.com/b",
                highlights: ["blocked"],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const mesh = createSearchMesh({
      env: { EXA_API_KEY: "test-key", SEARCHMESH_CACHE_TTL_MS: "500" },
      fetch: fetchStub,
      now: () => now,
    });
    const client = await connectServer(mesh);

    interface SearchPayload {
      results: Record<string, unknown>[];
      cache_hit: boolean;
    }

    const first = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: {
          query: "filtered",
          include_domains: ["example.com"],
          exclude_domains: ["spam.example.com"],
        },
      }),
    ) as ParsedResult<SearchPayload>;
    expect(first.isError).toBe(false);
    expect(first.payload.cache_hit).toBe(false);
    expect(first.payload.results).toEqual([
      {
        title: "Allowed Doc",
        url: "https://docs.example.com/a",
        snippet: "allowed",
        provider: "exa",
      },
    ]);
    expect("score" in required(first.payload.results[0])).toBe(false);
    expect("published_at" in required(first.payload.results[0])).toBe(false);

    now = 1_600;
    const expired = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: {
          query: "filtered",
          include_domains: ["example.com"],
          exclude_domains: ["spam.example.com"],
        },
      }),
    ) as ParsedResult<SearchPayload>;
    expect(expired.payload.cache_hit).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("redacts non-Error throws and unexpected web_fetch/providers_status failures", async () => {
    const secret = "handler-secret-555";
    const mesh = createSearchMesh({ env: { EXA_API_KEY: secret } });
    vi.spyOn(mesh, "search").mockImplementationOnce(() => {
      const thrown: unknown = `search panic ${secret}`;
      throw thrown;
    });
    vi.spyOn(mesh, "fetch").mockRejectedValueOnce(new Error(`fetch panic ${secret}`));
    vi.spyOn(mesh, "getProvidersStatus").mockImplementationOnce(() => {
      throw new Error(`status panic ${secret}`);
    });

    const client = await connectServer(mesh);

    const searchErr = parseJsonResult(
      await client.callTool({ name: "web_search", arguments: { query: "boom" } }),
    ) as ParsedResult<{ error: string }>;
    expect(searchErr.isError).toBe(true);
    expect(searchErr.payload.error).toBe("search panic [REDACTED]");

    const fetchErr = parseJsonResult(
      await client.callTool({ name: "web_fetch", arguments: { url: "https://example.com" } }),
    ) as ParsedResult<{ error: string }>;
    expect(fetchErr.isError).toBe(true);
    expect(fetchErr.payload.error).toBe("fetch panic [REDACTED]");

    const statusErr = parseJsonResult(
      await client.callTool({ name: "providers_status", arguments: {} }),
    ) as ParsedResult<{ error: string }>;
    expect(statusErr.isError).toBe(true);
    expect(statusErr.payload.error).toBe("status panic [REDACTED]");
  });

  it("reports server metadata matching core/meta.ts", async () => {
    const client = await createTestClient();
    expect(client.getServerVersion()).toEqual({
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION,
    });
  });

  it("wires HTTP_PROXY automatically without options.fetch, keeps local SSRF guard, and closes cleanly", async () => {
    const { connect: netConnect } = await import("node:net");
    const proxyAuthorities: string[] = [];
    const targetServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              title: "Via Proxy",
              url: "https://example.org/proxied",
              content: "fetched through proxy",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => {
      targetServer.listen(0, "127.0.0.1", resolve);
    });
    const targetAddr = targetServer.address();
    if (targetAddr === null || typeof targetAddr === "string") {
      throw new Error("Expected target TCP address");
    }

    // undici v7 ProxyAgent 默认对 http/https 均发起 CONNECT 隧道。
    const proxyServer = createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      proxyAuthorities.push(req.url ?? "");
      const upstream = netConnect(targetAddr.port, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", resolve);
    });
    const proxyAddr = proxyServer.address();
    if (proxyAddr === null || typeof proxyAddr === "string") {
      throw new Error("Expected proxy TCP address");
    }

    const mesh = createSearchMesh({
      env: {
        HTTP_PROXY: `http://127.0.0.1:${String(proxyAddr.port)}`,
        SEARXNG_BASE_URL: "http://searx.example.invalid",
        SEARCHMESH_SEARCH_ORDER: "searxng",
        SEARCHMESH_FETCH_ORDER: "readability",
      },
      lookup: PUBLIC_LOOKUP,
    });

    try {
      const searchOut = await mesh.search({
        query: "proxy test",
        maxResults: 5,
        mode: "fallback",
      });
      expect(searchOut.usedProviders).toEqual(["searxng"]);
      expect(searchOut.results[0]?.title).toBe("Via Proxy");
      expect(proxyAuthorities).toEqual(["searx.example.invalid:80"]);

      const blockedFetch = await mesh.fetch({
        url: "http://127.0.0.1/internal",
        format: "markdown",
        maxChars: 1000,
        mode: "fallback",
      });
      expect(blockedFetch.usedProviders).toEqual([]);
      expect(blockedFetch.degraded[0]).toMatchObject({
        provider: "ssrf_guard",
        reason: "blocked_url",
      });
      expect(proxyAuthorities).toHaveLength(1);
    } finally {
      await mesh.close();
      proxyServer.closeAllConnections();
      targetServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => proxyServer.close(() => { resolve(); })),
        new Promise<void>((resolve) => targetServer.close(() => { resolve(); })),
      ]);
    }
  });

  it("exposes dynamic provider_options schemas, emits provider_extras/capabilities conditionally, and rejects invalid inputs", async () => {
    const registry = new ProviderRegistry();
    registry.registerSearch({
      id: "tavily",
      kind: "search",
      costTier: "free_key",
      defaultRateLimitQps: 10,
      optionsSchema: z
        .object({
          search_depth: z.enum(["basic", "advanced"]).optional(),
          include_answer: z.boolean().optional(),
        })
        .strict(),
      capabilities: {
        options: ["search_depth", "include_answer"],
        extras: ["answer"],
        defaults: ["include_answer"],
      },
      isConfigured: () => true,
      search: (input) =>
        Promise.resolve({
          items: [{ title: "TV", url: "https://tavily.test/doc", snippet: "ok" }],
          ...(input.options?.["include_answer"] === true ? { extras: { answer: "42" } } : {}),
        }),
    });
    registry.registerSearch({
      id: "duckduckgo",
      kind: "search",
      costTier: "free_keyless",
      defaultRateLimitQps: 10,
      isConfigured: () => true,
      search: () => Promise.resolve({ items: [{ title: "DDG", url: "https://ddg.test", snippet: "ok" }] }),
    });
    registry.registerFetch({
      id: "firecrawl",
      kind: "fetch",
      costTier: "free_key",
      defaultRateLimitQps: 10,
      optionsSchema: z
        .object({
          only_main_content: z.boolean().optional(),
        })
        .strict(),
      capabilities: {
        options: ["only_main_content"],
        extras: ["metadata"],
      },
      isConfigured: () => true,
      fetch: (input) =>
        Promise.resolve({
          url: input.url,
          finalUrl: input.url,
          title: "FC",
          content: "clean body",
          ...(input.options?.["only_main_content"] === true
            ? { extras: { metadata: { title: "FC" } } }
            : {}),
        }),
    });

    const client = await createTestClient({
      env: {
        SEARCHMESH_SEARCH_ORDER: "duckduckgo,tavily",
        SEARCHMESH_FETCH_ORDER: "firecrawl",
      },
      registry,
    });

    const { tools } = await client.listTools();
    const webSearch = tools.find((tool) => tool.name === "web_search");
    const searchProps = webSearch?.inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
    const searchProviderOpts = searchProps?.["provider_options"];
    expect(searchProviderOpts?.["type"]).toBe("object");
    expect(searchProviderOpts?.["additionalProperties"]).toBe(false);
    expect(Object.keys((searchProviderOpts?.["properties"] as Record<string, unknown> | undefined) ?? {})).toEqual([
      "tavily",
    ]);

    const webFetch = tools.find((tool) => tool.name === "web_fetch");
    const fetchProps = webFetch?.inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
    expect(
      Object.keys(
        (fetchProps?.["provider_options"]?.["properties"] as Record<string, unknown> | undefined) ?? {},
      ),
    ).toEqual(["firecrawl"]);

    // providers_status 仅在声明 capabilities 时输出
    const statusRes = parseJsonResult(
      await client.callTool({ name: "providers_status", arguments: {} }),
    ) as ParsedResult<{ providers: Record<string, unknown>[] }>;
    const tavilyStatus = statusRes.payload.providers.find((p) => p["id"] === "tavily");
    const ddgStatus = statusRes.payload.providers.find((p) => p["id"] === "duckduckgo");
    const firecrawlStatus = statusRes.payload.providers.find((p) => p["id"] === "firecrawl");
    expect(tavilyStatus?.["capabilities"]).toEqual({
      options: ["search_depth", "include_answer"],
      extras: ["answer"],
      defaults: ["include_answer"],
    });
    expect("capabilities" in required(ddgStatus)).toBe(false);
    expect(firecrawlStatus?.["capabilities"]).toEqual({
      options: ["only_main_content"],
      extras: ["metadata"],
    });

    // 无 extras 时省略 provider_extras；传入 provider_options.tavily 时隐式置顶并输出 provider_extras
    const plainSearch = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: { query: "plain" },
      }),
    ) as ParsedResult<Record<string, unknown>>;
    expect(plainSearch.isError).toBe(false);
    expect(plainSearch.payload["used_providers"]).toEqual(["duckduckgo"]);
    expect("provider_extras" in plainSearch.payload).toBe(false);

    const optSearch = parseJsonResult(
      await client.callTool({
        name: "web_search",
        arguments: {
          query: "with-options",
          provider_options: { tavily: { search_depth: "basic", include_answer: true } },
        },
      }),
    ) as ParsedResult<Record<string, unknown>>;
    expect(optSearch.isError).toBe(false);
    expect(optSearch.payload["used_providers"]).toEqual(["tavily"]);
    expect(optSearch.payload["provider_extras"]).toEqual({ tavily: { answer: "42" } });

    const optFetch = parseJsonResult(
      await client.callTool({
        name: "web_fetch",
        arguments: {
          url: "https://example.com/page",
          providers: [" FIRECRAWL "],
          provider_options: { firecrawl: { only_main_content: true } },
        },
      }),
    ) as ParsedResult<Record<string, unknown>>;
    expect(optFetch.isError).toBe(false);
    expect(optFetch.payload["used_providers"]).toEqual(["firecrawl"]);
    expect(optFetch.payload["provider_extras"]).toEqual({
      firecrawl: { metadata: { title: "FC" } },
    });

    // 拒绝空 providers、未知 providers、未知 provider_options ID、未知嵌套键及 __proto__
    const emptyProviders = await client.callTool({
      name: "web_search",
      arguments: { query: "bad", providers: [] },
    });
    expect(isErrorResult(emptyProviders)).toBe(true);

    const unknownProvider = await client.callTool({
      name: "web_search",
      arguments: { query: "bad", providers: ["nonexistent"] },
    });
    expect(isErrorResult(unknownProvider)).toBe(true);

    const unknownOptionProvider = await client.callTool({
      name: "web_search",
      arguments: { query: "bad", provider_options: { ghost: {} } },
    });
    expect(isErrorResult(unknownOptionProvider)).toBe(true);

    const unknownNestedKey = await client.callTool({
      name: "web_search",
      arguments: { query: "bad", provider_options: { tavily: { bogus: true } } },
    });
    expect(isErrorResult(unknownNestedKey)).toBe(true);

    const protoPayload = JSON.parse('{"query":"bad","provider_options":{"__proto__":{"x":1}}}') as Record<
      string,
      unknown
    >;
    const protoResult = await client.callTool({
      name: "web_search",
      arguments: protoPayload,
    });
    expect(isErrorResult(protoResult)).toBe(true);
  });
});
