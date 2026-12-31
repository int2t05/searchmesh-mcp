import { required, type ParsedResult } from "../required.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/core/config.js";
import type { FetchLike, ProviderContext } from "../../src/core/types.js";
import { createBraveSearchProvider } from "../../src/providers/search/brave.js";
import { createSearxngSearchProvider } from "../../src/providers/search/searxng.js";
import { createDeepseekSearchProvider } from "../../src/providers/search/deepseek.js";
import { createExaSearchProvider } from "../../src/providers/search/exa.js";
import { createTavilySearchProvider } from "../../src/providers/search/tavily.js";
import { createMcpServer, createSearchMesh } from "../../src/server.js";
import { readJsonBody, readRequestUrl } from "./helpers.js";

interface Harness {
  client: Client;
  close: () => Promise<void>;
}

const activeHarnesses: Harness[] = [];

async function connectDefaultMcp(
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike,
): Promise<Client> {
  const mesh = createSearchMesh({
    env,
    fetch: fetchImpl,
    now: () => Date.parse("2026-12-25T12:00:00.000Z"),
  });
  const server = createMcpServer(mesh);
  const client = new Client({ name: "search-options-test", version: "1.0.0" });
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

function makeContext(fetchImpl: FetchLike, env: NodeJS.ProcessEnv): ProviderContext {
  return {
    config: loadConfig(env),
    fetch: fetchImpl,
    signal: new AbortController().signal,
    maxBytes: 1024 * 1024,
    now: () => Date.parse("2026-12-25T12:00:00.000Z"),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function parseToolJson(result: unknown): ParsedResult<unknown> {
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
  const isError = "isError" in result && result.isError === true;
  return { payload: JSON.parse(first.text) as unknown, isError };
}

function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

it("narrows Tavily usage, selected parameters and result images", async () => {
  const url = "https://test.example";
  const response = {
    results: [{ url, images: ["file:///tmp/foo", { url, description: "api-secret" }] }],
    request_id: "req", usage: { credits: 0, other: 1 },
    auto_parameters: { search_depth: "advanced", topic: "news", hidden: "drop" },
  };
  const batch = await createTavilySearchProvider().search({ query: "q", maxResults: 1 },
    makeContext(() => Promise.resolve(jsonResponse(response)), { TAVILY_API_KEY: "api-secret" }));
  expect(batch.extras).toEqual({
    request_id: "req", usage: { credits: 0 }, auto_parameters: { search_depth: "advanced", topic: "news" },
    items: [{ url, images: [{ url, description: "[REDACTED]" }] }],
  });
});

it("builds safe DeepSeek operators and validates trust signals", async () => {
  const provider = createDeepseekSearchProvider();
  const url = "https://test.example";
  const mock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({ results: [
    { url, site_icon: url, authority: -1, site_name: "Example" },
    { url, authority: 4 }, { url, authority: 5, site_icon: "javascript:foo" },
  ] })));
  const ctx = makeContext(mock, { DEEPSEEK_API_KEY: "ds-secret" });
  const batch = await provider.search({ query: "q", maxResults: 3, freshness: "day",
    options: { before_date: "2026-12-25", lang: "zh,en" } }, ctx);
  expect(readJsonBody(mock.mock.calls[0]?.[1])).toEqual({
    query: "q after:2026-12-24 before:2026-12-25 lang:zh,en", count: 3,
  });
  expect(batch.extras).toEqual({ items: [
    { url, site_icon: url, authority: -1, site_name: "Example" }, { url, authority: 4 },
  ] });
  for (const options of [{ lang: "en site:x" }, { lang: "en\n" }, { before_date: "2026-02-29" }]) {
    await expect(provider.search({ query: "q", maxResults: 1, options }, ctx)).rejects.toThrow();
  }
  expect(mock).toHaveBeenCalledTimes(1);
});

it("maps Brave filters, gates vertical blocks and keeps URL-bearing news without web", async () => {
  const provider = createBraveSearchProvider();
  const url = "https://test.example";
  const news = { results: [{ url, title: "Story", hidden: "drop" }] };
  const mock = vi.fn<FetchLike>()
    .mockResolvedValueOnce(jsonResponse({ web: { results: [{ url, extra_snippets: ["brave-secret", 1] }] }, news }))
    .mockResolvedValueOnce(jsonResponse({ news, videos: news }));
  const ctx = makeContext(mock, { BRAVE_API_KEY: "brave-secret" });
  const input = { query: "q", maxResults: 1 };
  expect((await provider.search(input, ctx)).extras).toEqual({ items: [{ url, extra_snippets: ["[REDACTED]"] }] });
  const options = { country: "US", search_lang: "en", ui_lang: "en-US", safesearch: "strict",
    extra_snippets: false, result_filter: ["news", "faq"] };
  const batch = await provider.search({ ...input, options }, ctx);
  const params = new URL(readRequestUrl(required(mock.mock.calls[1])[0])).searchParams;
  expect(Object.fromEntries(params)).toMatchObject({ ...options, extra_snippets: "false", result_filter: "news,faq" });
  expect(batch.items).toMatchObject([{ title: "Story", url }]);
  expect(batch.extras).toEqual({ news: [{ title: "Story", url }] });
  for (const invalid of [{ country: "US\r" }, { result_filter: ["all"] }, { headers: {} }]) {
    expect(provider.optionsSchema?.safeParse(invalid).success).toBe(false);
  }
});

it("bounds Brave verticals, filters invalid links and never forwards a summarizer key", async () => {
  const url = "https://test.example";
  const result_filter = ["web", "query", "summarizer", "faq", "infobox", "locations", "discussions"];
  const payload = {
    query: { original: "original", altered: "fixed", hidden: "drop" },
    summarizer: { type: "summarizer", key: "do-not-return" },
    faq: { results: [null, { question: "why", answer: "ok", url }, { url: "file:///bad" }] },
    infobox: { results: [{ name: "about", url: url + "/about" }] },
    locations: { results: [{ name: "museum", url: "https://example.com/" + "x".repeat(2100) }] },
    discussions: { results: Array.from({ length: 8 }, () => ({ title: "topic" })) },
  };
  const batch = await createBraveSearchProvider().search({ query: "q", maxResults: 10, options: { result_filter } },
    makeContext(() => Promise.resolve(jsonResponse(payload)), { BRAVE_API_KEY: "brave-secret" }));
  expect(batch.items).toEqual([
    { title: "why", url, snippet: "ok" }, { title: "about", url: url + "/about", snippet: "" },
  ]);
  expect(batch.extras).toMatchObject({
    query: { original: "original", altered: "fixed" }, summarizer: { type: "summarizer" },
    locations: [{ name: "museum" }], faq: [{ question: "why", answer: "ok", url }],
  });
  expect(batch.extras?.["discussions"]).toHaveLength(5);
  expect(JSON.stringify(batch.extras)).not.toContain("do-not-return");
});

it("maps SearXNG lists and exposes only useful diagnostics", async () => {
  const provider = createSearxngSearchProvider();
  const url = "https://test.example";
  const mock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({
    results: [{ url, engine: "a", engines: ["a", 2], category: "general" }],
    unresponsive_engines: [["b", "timeout"], ["c"]], answers: ["yes"], corrections: [],
    suggestions: ["related"], infoboxes: [{ infobox: "Name", content: "info", hidden: 1 }],
  })));
  const options = { categories: ["news", "general"], engines: ["google news"], language: "zh-CN",
    pageno: 2, safesearch: 0 };
  const batch = await provider.search({ query: "q", maxResults: 1, freshness: "year", options },
    makeContext(mock, { SEARXNG_BASE_URL: "https://test.example" }));
  expect(Object.fromEntries(new URL(readRequestUrl(required(mock.mock.calls[0])[0])).searchParams))
    .toMatchObject({ categories: "news,general", engines: "google news", language: "zh-CN",
      pageno: "2", safesearch: "0", time_range: "year" });
  expect(batch.extras).toEqual({
    items: [{ url, engine: "a", engines: ["a"], category: "general" }],
    unresponsive_engines: [["b", "timeout"]], answers: ["yes"], suggestions: ["related"],
    infoboxes: [{ infobox: "Name", content: "info" }],
  });
  for (const invalid of [{ engines: ["x,y"] }, { categories: ["a\0"] }, { pageno: 0 }, { safesearch: 3 }, { raw: 1 }]) {
    expect(provider.optionsSchema?.safeParse(invalid).success).toBe(false);
  }
});

it.each([
  { domains: { excludeDomains: ["bad.example"] }, maxResults: 2, web: false },
  { domains: { excludeDomains: ["bad.example"] }, maxResults: 1, web: true },
  { domains: { includeDomains: ["good.example"] }, maxResults: 1, web: false },
])("filters Brave verticals before counting rows with $domains, web=$web", async ({ domains, maxResults, web }) => {
  const good = { title: "ok", url: "https://good.example/a" };
  const bad = { title: "blocked", url: "https://bad.example/b" };
  const filters = ["news", "videos", "locations", "infobox", "discussions", "faq"];
  const payload = Object.fromEntries(filters.map((key) => [key, { results: [bad, good] }]));
  if (web) payload["web"] = { results: [bad] };
  const mesh = createSearchMesh({
    env: { BRAVE_API_KEY: "brave-secret" },
    fetch: () => Promise.resolve(jsonResponse(payload)),
  });
  const output = await mesh.search({
    mode: "fallback", query: "q", maxResults, ...domains, providers: ["brave"],
    providerOptions: { brave: { result_filter: filters } },
  });
  expect(output.results.map((item) => item.url)).toEqual([good.url]);
  for (const key of filters) expect(output.providerExtras?.["brave"]?.[key]).toEqual([good]);
});

it.each([true, false])("deduplicates Brave fallback URLs with split blocks=%s", async (split) => {
  const first = { title: "one", url: "https://good.example/a" };
  const repeated = { title: "duplicate", url: "https://good.example/a#fragment" };
  const second = { title: "two", url: "https://good.example/b" };
  const mesh = createSearchMesh({
    env: { BRAVE_API_KEY: "brave-secret" },
    fetch: () => Promise.resolve(jsonResponse(split
      ? { news: { results: [first] }, videos: { results: [repeated, second] } }
      : { news: { results: [first, repeated, second] } })),
  });
  const output = await mesh.search({
    mode: "fallback", query: "q", maxResults: 2, providers: ["brave"],
    providerOptions: { brave: { result_filter: ["news", "videos"] } },
  });
  expect(output.results.map((item) => item.url)).toEqual([first.url, second.url]);
  expect(output.providerExtras?.["brave"]).toEqual(split
    ? { news: [first], videos: [repeated, second] }
    : { news: [first, repeated] });
});

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness !== undefined) {
      await harness.close();
    }
  }
});

describe("MCP tools/list and providers_status contracts", () => {
  it("exposes search schemas and matching capabilities", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = await connectDefaultMcp(
      {
        EXA_API_KEY: "exa-k",
        TAVILY_API_KEY: "tv-k",
        DEEPSEEK_API_KEY: "ds-k",
      },
      fetchMock,
    );

    const { tools } = await client.listTools();
    const webSearch = tools.find((tool) => tool.name === "web_search");
    const props = webSearch?.inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
    const providerOptionsSchema = props?.["provider_options"];
    expect(providerOptionsSchema?.["type"]).toBe("object");
    expect(providerOptionsSchema?.["additionalProperties"]).toBe(false);

    const optionNamespaces = providerOptionsSchema?.["properties"] as Record<
      string,
      Record<string, unknown>
    > | undefined;
    expect(Object.keys(optionNamespaces ?? {}).sort()).toEqual(["brave", "deepseek", "exa", "searxng", "tavily"]);
    expect(optionNamespaces?.["exa"]?.["properties"]).toMatchObject({ output_schema: { type: "object" } });

    const exaSchemaKeys = Object.keys(
      (optionNamespaces?.["exa"]?.["properties"] as Record<string, unknown> | undefined) ?? {},
    ).sort();
    const tavilySchemaKeys = Object.keys(
      (optionNamespaces?.["tavily"]?.["properties"] as Record<string, unknown> | undefined) ?? {},
    ).sort();
    const deepseekSchemaKeys = Object.keys(
      (optionNamespaces?.["deepseek"]?.["properties"] as Record<string, unknown> | undefined) ?? {},
    ).sort();

    expect(exaSchemaKeys).toEqual([
      "category",
      "end_published_date",
      "highlights",
      "highlights_max_chars",
      "max_age_hours",
      "output_schema",
      "summary",
      "text",
      "type",
    ]);
    expect(tavilySchemaKeys).toEqual([
      "auto_parameters",
      "chunks_per_source",
      "country",
      "end_date",
      "include_answer",
      "include_favicon",
      "include_image_descriptions",
      "include_images",
      "include_raw_content",
      "search_depth",
      "start_date",
      "topic",
    ]);
    expect(deepseekSchemaKeys).toEqual(["before_date", "lang", "localization", "need_content", "ori_question"]);

    const startDateProp = (
      optionNamespaces?.["tavily"]?.["properties"] as Record<string, Record<string, unknown>> | undefined
    )?.["start_date"];
    expect(startDateProp?.["pattern"]).toBe("^\\d{4}-\\d{2}-\\d{2}$");

    const statusRes = parseToolJson(await client.callTool({ name: "providers_status", arguments: { kind: "search" } })) as ParsedResult<{
      providers: { id: string; capabilities?: { options?: string[]; extras?: string[]; defaults?: string[] } }[];
    }>;
    expect(statusRes.isError).toBe(false);

    const exaStatus = statusRes.payload.providers.find((p) => p.id === "exa");
    const tavilyStatus = statusRes.payload.providers.find((p) => p.id === "tavily");
    const deepseekStatus = statusRes.payload.providers.find((p) => p.id === "deepseek");

    expect([...(exaStatus?.capabilities?.options ?? [])].sort()).toEqual(exaSchemaKeys);
    expect(exaStatus?.capabilities?.extras).toEqual([
      "request_id",
      "search_time_ms",
      "resolved_search_type",
      "output",
      "items",
    ]);
    expect(exaStatus?.capabilities?.defaults).toEqual(["highlights"]);

    expect([...(tavilyStatus?.capabilities?.options ?? [])].sort()).toEqual(tavilySchemaKeys);
    expect(tavilyStatus?.capabilities?.extras).toEqual([
      "answer",
      "response_time",
      "follow_up_questions",
      "images",
      "items",
      "usage",
      "request_id",
      "auto_parameters",
    ]);
    expect(tavilyStatus?.capabilities?.defaults).toEqual(["search_depth:basic"]);

    expect([...(deepseekStatus?.capabilities?.options ?? [])].sort()).toEqual(deepseekSchemaKeys);
    expect(deepseekStatus?.capabilities?.extras).toEqual(["items"]);
    expect(deepseekStatus?.capabilities?.defaults).toEqual(["summary", "authority", "site_name", "site_icon"]);
    for (const id of ["brave", "searxng"]) {
      const status = statusRes.payload.providers.find((entry) => entry.id === id);
      expect(status?.capabilities?.options).toEqual(Object.keys(optionNamespaces?.[id]?.["properties"] ?? {}));
      expect(status?.capabilities?.extras).toContain("items");
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("exa thick search adapter", () => {
  it.each([
    { field: "highlights", limit: 400, options: {} },
    { field: "highlights", limit: 800, options: { highlights_max_chars: 800 } },
    { field: "summary", limit: 1000, options: {} },
    { field: "text", limit: 400, options: {} },
  ])("redacts Exa $field snippets before the $limit character boundary", async ({ field, limit, options }) => {
    const secret = "sensitive-key-crossing-the-boundary";
    const prefix = "x".repeat(limit - 14);
    const raw = prefix + secret + "trailing text";
    const result = { title: "Exa", url: "https://example.org/a",
      [field]: field === "highlights" ? [raw] : raw };
    const batch = await createExaSearchProvider().search({ query: "q", maxResults: 1, options },
      makeContext(() => Promise.resolve(jsonResponse({ results: [result] })), { EXA_API_KEY: secret }));
    expect(batch.items[0]?.snippet).toBe(prefix + "[REDACTED]t...");
  });

  it("maps bounded synthesis schemas, slow modes and structured responses", async () => {
    const provider = createExaSearchProvider();
    const mock = vi.fn<FetchLike>(() => Promise.resolve(jsonResponse({
      results: [], resolvedSearchType: "deep", output: { content: { answer: "ok", tags: ["exa-key"], hidden: "drop" } },
    })));
    const ctx = makeContext(mock, { EXA_API_KEY: "exa-key" });
    const schema = { type: "object", properties: {
      answer: { type: "string" }, tags: { type: "array", items: { type: "string" } },
    } };
    const input = { query: "q", maxResults: 1, options: { output_schema: schema, type: "deep" } };
    const batch = await provider.search(input, ctx);
    expect(readJsonBody(mock.mock.calls[0]?.[1])).toMatchObject({ outputSchema: schema });
    expect(batch.extras).toEqual({ resolved_search_type: "deep", output: { content: { answer: "ok", tags: ["[REDACTED]"] } } });
    for (const type of ["deep", "deep-lite"]) {
      expect(provider.resolvePolicy?.({ ...input, options: { type } }, ctx.config).timeoutMs).toBeGreaterThan(10_000);
    }
    for (const output_schema of [[], { constructor: 0 }, { x: "字".repeat(3000) }]) {
      expect(provider.optionsSchema?.safeParse({ output_schema }).success).toBe(false);
    }
  });

  it("uses balanced default profile (highlights only) and omits empty extras", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [{ title: "Exa Hit", url: "https://example.com/a", highlights: ["hi"] }],
        }),
      ),
    );
    const provider = createExaSearchProvider();

    const batch = await provider.search(
      { query: "default exa", maxResults: 5 },
      makeContext(fetchMock, { EXA_API_KEY: "exa-secret" }),
    );
    const body = readJsonBody(fetchMock.mock.calls[0]?.[1]) as Record<string, unknown>;
    expect(body).toEqual({
      query: "default exa",
      numResults: 5,
      contents: { highlights: { maxCharacters: 400 } },
    });
    expect("summary" in (body["contents"] as Record<string, unknown>)).toBe(false);
    expect("text" in (body["contents"] as Record<string, unknown>)).toBe(false);
    expect(batch.extras).toEqual({
      items: [{ url: "https://example.com/a", highlights: ["hi"] }],
    });

    const emptyFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [{ title: "Bare Hit", url: "https://example.com/bare", highlights: ["  "] }],
        }),
      ),
    );
    const bareBatch = await provider.search(
      { query: "bare", maxResults: 5 },
      makeContext(emptyFetch, { EXA_API_KEY: "exa-secret" }),
    );
    expect(bareBatch.extras).toBeUndefined();
  });

  it("maps explicit options, omits contents when disabled, and rejects deprecated/unknown keys", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          requestId: "r".repeat(200),
          searchTime: 123.4,
          output: {
            content: "S".repeat(2500),
            secret_leak: "should-be-dropped",
            grounding: [
              {
                field: "summary",
                confidence: "high",
                citations: [
                  { url: "https://cite.example.com/1", title: "Cite 1" },
                  { url: "javascript:alert(1)", title: "Bad Cite" },
                ],
              },
              { field: "  " },
              "not-an-object",
            ],
          },
          results: [
            {
              title: "Deep Result",
              url: "https://example.com/deep",
              author: "Alice",
              summary: "M".repeat(1200),
              highlights: ["H".repeat(600), "   ", 123],
              text: "T".repeat(33_000),
            },
            {
              title: "Text Gated Out",
              url: "https://example.com/no-extra",
            },
          ],
        }),
      ),
    );

    const provider = createExaSearchProvider();
    const ctx = makeContext(fetchMock, { EXA_API_KEY: "exa-secret" });

    // highlights: false without summary/text/max_age_hours omits contents entirely
    await provider.search(
      {
        query: "no contents",
        maxResults: 3,
        options: {
          highlights: false,
          highlights_max_chars: 1000,
          type: "instant",
          category: "github",
          end_published_date: "2026-12-31",
        },
      },
      ctx,
    );
    const omittedBody = readJsonBody(fetchMock.mock.calls[0]?.[1]) as Record<string, unknown>;
    expect(omittedBody).toEqual({
      query: "no contents",
      numResults: 3,
      type: "instant",
      category: "github",
      endPublishedDate: "2026-12-31",
    });
    expect("contents" in omittedBody).toBe(false);

    // Full options with text enabled
    const deepBatch = await provider.search(
      {
        query: "deep query",
        maxResults: 5,
        options: {
          type: "deep",
          category: "research paper",
          highlights_max_chars: 800,
          summary: true,
          text: true,
          max_age_hours: 24,
          end_published_date: "2026-12-31T23:59:59+08:00",
        },
      },
      ctx,
    );
    const deepBody = readJsonBody(fetchMock.mock.calls[1]?.[1]) as Record<string, unknown>;
    expect(deepBody).toEqual({
      query: "deep query",
      numResults: 5,
      type: "deep",
      category: "research paper",
      endPublishedDate: "2026-12-31T23:59:59+08:00",
      contents: {
        highlights: { maxCharacters: 800 },
        summary: true,
        text: true,
        maxAgeHours: 24,
      },
    });

    const extras = required(deepBatch.extras);
    expect((extras["request_id"] as string).length).toBe(128);
    expect(extras["search_time_ms"]).toBe(123.4);
    const output = extras["output"] as Record<string, unknown>;
    expect((output["content"] as string).length).toBe(2000);
    expect("secret_leak" in output).toBe(false);
    expect(output["grounding"]).toEqual([
      {
        field: "summary",
        confidence: "high",
        citations: [{ url: "https://cite.example.com/1", title: "Cite 1" }],
      },
    ]);
    const extraItems = extras["items"] as Record<string, unknown>[];
    expect(extraItems).toHaveLength(1);
    expect(extraItems[0]?.["url"]).toBe("https://example.com/deep");
    expect(extraItems[0]?.["author"]).toBe("Alice");
    expect((extraItems[0]?.["summary"] as string).length).toBe(1000);
    expect(extraItems[0]?.["highlights"]).toHaveLength(1);
    expect(((extraItems[0]?.["highlights"] as string[])[0] ?? "").length).toBe(500);
    expect((extraItems[0]?.["text"] as string).length).toBe(32_000);

    // Text field is omitted from extras when options.text is not true
    const noTextBatch = await provider.search(
      { query: "default no text", maxResults: 5 },
      ctx,
    );
    const noTextItem = required(((required(noTextBatch.extras))["items"] as Record<string, unknown>[])[0]);
    expect("text" in noTextItem).toBe(false);

    // Rejects deprecated livecrawl, subpages, unknown keys, and invalid dates
    expect(provider.optionsSchema?.safeParse({ livecrawl: "always" }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ subpages: 2 }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ unknown_key: 1 }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ end_published_date: "2026-02-30" }).success).toBe(false);
    expect(
      provider.optionsSchema?.safeParse({ end_published_date: "2026-02-30T10:00:00Z" }).success,
    ).toBe(false);
    expect(provider.optionsSchema?.safeParse({ end_published_date: "yesterday" }).success).toBe(false);
    expect(
      provider.optionsSchema?.safeParse({ end_published_date: "2026-12-31T25:00:00Z" }).success,
    ).toBe(false);
    expect(
      provider.optionsSchema?.safeParse({ end_published_date: "2026-12-31T12:00:00+25:00" }).success,
    ).toBe(false);
    expect(provider.optionsSchema?.safeParse({ highlights_max_chars: 50 }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ max_age_hours: -2 }).success).toBe(false);
  });

  it("drops empty exa output object and caps grounding entries and citations", async () => {
    const emptyFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          output: { content: "   ", grounding: [null], extra: "ignored" },
          results: [{ title: "Only", url: "https://example.com/only" }],
        }),
      ),
    );
    const emptyBatch = await createExaSearchProvider().search(
      { query: "empty output", maxResults: 5 },
      makeContext(emptyFetch, { EXA_API_KEY: "k" }),
    );
    expect(emptyBatch.extras).toBeUndefined();

    const cappedFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          output: {
            grounding: Array.from({ length: 12 }, (_, i) => ({
              field: `f${String(i)}`,
              citations: [
                null,
                ...Array.from({ length: 7 }, (_, j) => ({
                  url: `https://cite.example.com/${String(i)}/${String(j)}`,
                })),
              ],
            })),
          },
          results: [{ title: "Capped", url: "https://example.com/capped" }],
        }),
      ),
    );
    const cappedBatch = await createExaSearchProvider().search(
      { query: "capped output", maxResults: 5 },
      makeContext(cappedFetch, { EXA_API_KEY: "k" }),
    );
    const grounding = (
      (cappedBatch.extras?.["output"] as Record<string, unknown>)["grounding"] as Record<string, unknown>[]
    );
    expect(grounding).toHaveLength(10);
    expect(grounding[0]?.["citations"] as unknown[]).toHaveLength(5);
  });

  it("redacts secrets before truncating every exa extras string field", async () => {
    const secret = "exa-boundary-secret-123456789";
    const straddle = (maxChars: number): string =>
      `${"a".repeat(maxChars - 10)}${secret}${"z".repeat(20)}`;

    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          requestId: straddle(128),
          output: {
            content: straddle(2000),
            grounding: [
              {
                field: straddle(128),
                confidence: straddle(64),
                citations: [{ url: "https://cite.example.com/1", title: straddle(200) }],
              },
            ],
          },
          results: [
            {
              title: "Secret Boundary",
              url: "https://example.com/secret",
              author: straddle(200),
              summary: straddle(1000),
              highlights: [straddle(500)],
              text: straddle(32_000),
            },
          ],
        }),
      ),
    );

    const batch = await createExaSearchProvider().search(
      { query: "secret boundary", maxResults: 5, options: { summary: true, text: true } },
      makeContext(fetchMock, { EXA_API_KEY: secret }),
    );
    const extras = required(batch.extras);
    const output = extras["output"] as Record<string, unknown>;
    const grounding = required((output["grounding"] as Record<string, unknown>[])[0]);
    const citation = required((grounding["citations"] as Record<string, unknown>[])[0]);
    const item = required((extras["items"] as Record<string, unknown>[])[0]);
    const fields = [
      extras["request_id"],
      output["content"],
      grounding["field"],
      grounding["confidence"],
      citation["title"],
      item["author"],
      item["summary"],
      (item["highlights"] as string[])[0],
      item["text"],
    ];
    for (const field of fields) {
      expect(typeof field).toBe("string");
      expect(field).not.toContain("exa-bou");
      expect(field).toContain("[REDACT");
    }
  });
});

describe("tavily thick search adapter", () => {
  it("sends search_depth: basic by default and omits empty extras", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "Tavily Hit",
              url: "https://example.com/t",
              content: "snippet",
              raw_content: "should not appear without option",
              favicon: "https://example.com/favicon.ico",
            },
          ],
        }),
      ),
    );

    const provider = createTavilySearchProvider();
    const batch = await provider.search(
      { query: "default tavily", maxResults: 4, freshness: "week" },
      makeContext(fetchMock, { TAVILY_API_KEY: "tv-secret" }),
    );
    expect(readJsonBody(fetchMock.mock.calls[0]?.[1])).toEqual({
      query: "default tavily",
      max_results: 4,
      search_depth: "basic",
      time_range: "week",
    });
    expect(batch.extras).toBeUndefined();
  });

  it("prioritizes explicit start_date/end_date over freshness, sanitizes images/favicons, and bounds extras", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          answer: "A".repeat(2500),
          response_time: 1.75,
          follow_up_questions: ["Q1", "   ", 42, ...Array.from({ length: 12 }, (_, i) => `Q${String(i + 2)}`)],
          images: [
            "https://img.example.com/1.png",
            "javascript:alert(1)",
            { url: "https://img.example.com/2.png", description: "D".repeat(400) },
            { url: "data:image/png;base64,abc", description: "bad" },
            { url: "https://img.example.com/3.png" },
            ...Array.from({ length: 12 }, (_, i) => `https://img.example.com/x${String(i)}.png`),
          ],
          results: [
            {
              title: "T1",
              url: "https://example.com/1",
              content: "c1",
              raw_content: "R".repeat(33_000),
              favicon: "https://example.com/fav.ico",
            },
            {
              title: "T2",
              url: "https://example.com/2",
              content: "c2",
              raw_content: "   ",
              favicon: "javascript:void(0)",
            },
          ],
        }),
      ),
    );

    const provider = createTavilySearchProvider();
    const batch = await provider.search(
      {
        query: "tavily rich",
        maxResults: 5,
        freshness: "month",
        options: {
          search_depth: "advanced",
          topic: "news",
          chunks_per_source: 3,
          include_answer: "advanced",
          include_raw_content: "markdown",
          include_images: true,
          include_image_descriptions: true,
          include_favicon: true,
          start_date: "2026-01-01",
          end_date: "2026-12-01",
          country: "united states",
          auto_parameters: true,
        },
      },
      makeContext(fetchMock, { TAVILY_API_KEY: "tv-secret" }),
    );

    const body = readJsonBody(fetchMock.mock.calls[0]?.[1]) as Record<string, unknown>;
    expect(body).toEqual({
      query: "tavily rich",
      max_results: 5,
      search_depth: "advanced",
      topic: "news",
      chunks_per_source: 3,
      include_answer: "advanced",
      include_raw_content: "markdown",
      include_images: true,
      include_image_descriptions: true,
      include_favicon: true,
      start_date: "2026-01-01",
      end_date: "2026-12-01",
      country: "united states",
      auto_parameters: true,
    });
    expect("time_range" in body).toBe(false);

    const extras = required(batch.extras);
    expect((extras["answer"] as string).length).toBe(2000);
    expect(extras["response_time"]).toBe(1.75);
    expect((extras["follow_up_questions"] as string[]).length).toBe(10);
    const images = extras["images"] as (string | Record<string, unknown>)[];
    expect(images).toHaveLength(10);
    expect(images[0]).toBe("https://img.example.com/1.png");
    expect((images[1] as Record<string, unknown>)["url"]).toBe("https://img.example.com/2.png");
    expect(((images[1] as Record<string, unknown>)["description"] as string).length).toBe(300);
    expect(images[2]).toEqual({ url: "https://img.example.com/3.png" });
    expect(extras["items"]).toEqual([
      {
        url: "https://example.com/1",
        raw_content: `${"R".repeat(31_997)}...`,
        favicon: "https://example.com/fav.ico",
      },
    ]);

    expect(provider.optionsSchema?.safeParse({ start_date: "2026-02-30" }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ end_date: "2026-13-01" }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ unknown_flag: true }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ chunks_per_source: 6 }).success).toBe(false);

    // Drops invalid-only images/follow_up_questions and honors single end_date over freshness
    const sparseFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          follow_up_questions: ["   ", null],
          images: [42, "javascript:alert(1)"],
          results: [{ title: "T", url: "https://example.com/only", content: "c" }],
        }),
      ),
    );
    const sparseBatch = await provider.search(
      { query: "sparse", maxResults: 2, freshness: "day", options: { end_date: "2026-12-20" } },
      makeContext(sparseFetch, { TAVILY_API_KEY: "tv-secret" }),
    );
    const sparseBody = readJsonBody(sparseFetch.mock.calls[0]?.[1]) as Record<string, unknown>;
    expect(sparseBody).toEqual({
      query: "sparse",
      max_results: 2,
      search_depth: "basic",
      end_date: "2026-12-20",
    });
    expect("time_range" in sparseBody).toBe(false);
    expect(sparseBatch.extras).toBeUndefined();
  });

  it("redacts secrets before truncating every tavily extras string field", async () => {
    const secret = "tvly-boundary-secret-123456789";
    const straddle = (maxChars: number): string =>
      `${"t".repeat(maxChars - 10)}${secret}${"z".repeat(20)}`;

    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          answer: straddle(2000),
          follow_up_questions: [straddle(300)],
          images: [{ url: "https://img.example.com/s.png", description: straddle(300) }],
          results: [
            {
              title: "Tavily Secret",
              url: "https://example.com/tv-secret",
              content: "snippet",
              raw_content: straddle(32_000),
            },
          ],
        }),
      ),
    );

    const batch = await createTavilySearchProvider().search(
      {
        query: "secret tavily",
        maxResults: 5,
        options: { include_answer: true, include_raw_content: "markdown", include_images: true },
      },
      makeContext(fetchMock, { TAVILY_API_KEY: secret }),
    );
    const extras = required(batch.extras);
    const image = required((extras["images"] as Record<string, unknown>[])[0]);
    const item = required((extras["items"] as Record<string, unknown>[])[0]);
    const fields = [
      extras["answer"],
      (extras["follow_up_questions"] as string[])[0],
      image["description"],
      item["raw_content"],
    ];
    for (const field of fields) {
      expect(typeof field).toBe("string");
      expect(field).not.toContain("tvly-bo");
      expect(field).toContain("[REDACT");
    }
  });
});

describe("deepseek thick search adapter", () => {
  it("omits need_content by default, extracts summary/rerank_score, and gates content", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "DS Hit",
              url: "https://ds.example.com/1",
              snippet: "short snippet",
              summary: "S".repeat(1200),
              rerank_score: 0.94,
              content: "C".repeat(33_000),
            },
            {
              title: "DS Bare",
              url: "https://ds.example.com/2",
              snippet: "plain",
            },
          ],
        }),
      ),
    );

    const provider = createDeepseekSearchProvider();
    const ctx = makeContext(fetchMock, { DEEPSEEK_API_KEY: "ds-secret" });

    const defaultBatch = await provider.search(
      { query: "default ds", maxResults: 5 },
      ctx,
    );
    expect(readJsonBody(fetchMock.mock.calls[0]?.[1])).toEqual({
      query: "default ds",
      count: 5,
    });
    expect(defaultBatch.extras).toEqual({
      items: [
        {
          url: "https://ds.example.com/1",
          rerank_score: 0.94,
          summary: `${"S".repeat(997)}...`,
        },
      ],
    });

    const contentBatch = await provider.search(
      {
        query: "rich ds",
        maxResults: 5,
        options: {
          ori_question: "What is MCP?",
          localization: "zh-CN",
          need_content: true,
        },
      },
      ctx,
    );
    expect(readJsonBody(fetchMock.mock.calls[1]?.[1])).toEqual({
      query: "rich ds",
      count: 5,
      ori_question: "What is MCP?",
      localization: "zh-CN",
      need_content: true,
    });
    expect(contentBatch.extras).toEqual({
      items: [
        {
          url: "https://ds.example.com/1",
          rerank_score: 0.94,
          summary: `${"S".repeat(997)}...`,
          content: `${"C".repeat(31_997)}...`,
        },
      ],
    });

    expect(provider.optionsSchema?.safeParse({ unknown_opt: true }).success).toBe(false);
    expect(provider.optionsSchema?.safeParse({ ori_question: "   " }).success).toBe(false);
  });

  it("redacts secrets before truncating deepseek summary and content extras", async () => {
    const secret = "ds-boundary-secret-123456789";
    const straddle = (maxChars: number): string =>
      `${"d".repeat(maxChars - 10)}${secret}${"z".repeat(20)}`;

    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "DS Secret",
              url: "https://ds.example.com/secret",
              snippet: "snippet",
              summary: straddle(1000),
              content: straddle(32_000),
            },
          ],
        }),
      ),
    );

    const batch = await createDeepseekSearchProvider().search(
      { query: "secret ds", maxResults: 5, options: { need_content: true } },
      makeContext(fetchMock, { DEEPSEEK_API_KEY: secret }),
    );
    const item = required((batch.extras?.["items"] as Record<string, unknown>[])[0]);
    for (const field of [item["summary"], item["content"]]) {
      expect(typeof field).toBe("string");
      expect(field).not.toContain("ds-boun");
      expect(field).toContain("[REDACT");
    }
  });

  it("falls back empty title to site_name and drops hits where both are empty", async () => {
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "   ",
              site_name: "Model Context Protocol",
              url: "https://ds.example.com/with-site-name",
              snippet: "s1",
              summary: "kept summary",
            },
            {
              title: "",
              site_name: "   ",
              url: "https://ds.example.com/both-empty",
              snippet: "s2",
              summary: "dropped summary",
            },
          ],
        }),
      ),
    );

    const client = await connectDefaultMcp({ DEEPSEEK_API_KEY: "ds-secret" }, fetchMock);
    const res = parseToolJson(
      await client.callTool({
        name: "web_search",
        arguments: { query: "mcp spec", providers: ["deepseek"] },
      }),
    ) as ParsedResult<{
      results: { title: string; url: string }[];
      provider_extras?: Record<string, Record<string, unknown>>;
    }>;

    expect(res.isError).toBe(false);
    expect(res.payload.results).toHaveLength(1);
    expect(res.payload.results[0]?.title).toBe("Model Context Protocol");
    expect(res.payload.results[0]?.url).toBe("https://ds.example.com/with-site-name");
    expect(res.payload.provider_extras?.["deepseek"]).toEqual({
      items: [{ url: "https://ds.example.com/with-site-name", site_name: "Model Context Protocol", summary: "kept summary" }],
    });

    const onlyEmptyFetch = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            {
              title: "  ",
              site_name: "",
              url: "https://ds.example.com/empty-only",
              snippet: "s",
              summary: "must drop",
            },
          ],
        }),
      ),
    );
    const emptyClient = await connectDefaultMcp({ DEEPSEEK_API_KEY: "ds-secret" }, onlyEmptyFetch);
    const emptyRes = parseToolJson(
      await emptyClient.callTool({
        name: "web_search",
        arguments: { query: "only empty", providers: ["deepseek"] },
      }),
    ) as ParsedResult<{
      results: unknown[];
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
      provider_extras?: Record<string, unknown>;
    }>;
    expect(emptyRes.isError).toBe(true);
    expect(emptyRes.payload.results).toEqual([]);
    expect(emptyRes.payload.used_providers).toEqual([]);
    expect(emptyRes.payload.degraded).toEqual([{ provider: "deepseek", reason: "empty_results" }]);
    expect("provider_extras" in emptyRes.payload).toBe(false);
  });
});

describe("MCP end-to-end routing, redaction, and guardrails", () => {
  it.each([
    ["exa", "text", "text", true],
    ["tavily", "include_raw_content", "raw_content", "text"],
    ["deepseek", "need_content", "content", true],
  ] as const)("budgets explicit %s text through MCP", async (id, flag, field, option) => {
    const secret = "hidden-token-over-the-limit";
    const results = [1, 2, 3].map((n) => ({
      title: "ok", url: "https://example.org/" + String(n), [field]: "x".repeat(31_990) + secret,
    }));
    const client = await connectDefaultMcp({ [id.toUpperCase() + "_API_KEY"]: secret },
      () => Promise.resolve(jsonResponse({ results })));
    const response = parseToolJson(await client.callTool({
      name: "web_search", arguments: { query: "q", provider_options: { [id]: { [flag]: option } } },
    })) as ParsedResult<{ provider_extras: Record<string, unknown> }>;
    const serialized = JSON.stringify(response.payload.provider_extras[id]);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(16_384);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(65_536);
    expect(serialized).not.toContain("hidden-");
    expect(serialized).toContain("extras_truncated");
  });

  it("promotes tavily ahead of exa on implicit provider_options and redacts secrets in provider_extras", async () => {
    const tavilySecret = "tvly-super-secret-value";
    const exaSecret = "exa-super-secret-value";
    const fetchMock = vi.fn<FetchLike>(() =>
      Promise.resolve(
        jsonResponse({
          answer: `Answer leaked ${tavilySecret} and ${exaSecret}`,
          results: [
            {
              title: "Tavily Promoted",
              url: "https://tavily.example.com/doc",
              content: "from tavily",
            },
          ],
        }),
      ),
    );

    const client = await connectDefaultMcp(
      {
        EXA_API_KEY: exaSecret,
        TAVILY_API_KEY: tavilySecret,
        DEEPSEEK_API_KEY: "ds-secret",
      },
      fetchMock,
    );

    const res = parseToolJson(
      await client.callTool({
        name: "web_search",
        arguments: {
          query: "prioritize tavily",
          provider_options: { tavily: { include_answer: true } },
        },
      }),
    ) as ParsedResult<{
      used_providers: string[];
      provider_extras?: Record<string, Record<string, unknown>>;
    }>;

    expect(res.isError).toBe(false);
    expect(res.payload.used_providers).toEqual(["tavily"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const rawAnswer = res.payload.provider_extras?.["tavily"]?.["answer"];
    expect(typeof rawAnswer).toBe("string");
    const answer = typeof rawAnswer === "string" ? rawAnswer : "";
    expect(answer).not.toContain(tavilySecret);
    expect(answer).not.toContain(exaSecret);
    expect(answer).toContain("[REDACTED]");

    // Unknown or deprecated Exa options fail validation over MCP
    const deprecated = await client.callTool({
      name: "web_search",
      arguments: {
        query: "bad exa",
        provider_options: { exa: { livecrawl: "always" } },
      },
    });
    expect(isErrorResult(deprecated)).toBe(true);

    const subpages = await client.callTool({
      name: "web_search",
      arguments: {
        query: "bad exa subpages",
        provider_options: { exa: { subpages: 3 } },
      },
    });
    expect(isErrorResult(subpages)).toBe(true);
  });

  it("skips deepseek with skipped_paid when mode is free even if explicitly requested", async () => {
    const fetchMock = vi.fn<FetchLike>();
    const client = await connectDefaultMcp(
      { DEEPSEEK_API_KEY: "ds-secret" },
      fetchMock,
    );

    const res = parseToolJson(
      await client.callTool({
        name: "web_search",
        arguments: {
          query: "free only",
          mode: "free",
          providers: ["deepseek"],
          provider_options: { deepseek: { need_content: true } },
        },
      }),
    ) as ParsedResult<{
      used_providers: string[];
      degraded: { provider: string; reason: string }[];
    }>;

    expect(res.isError).toBe(true);
    expect(res.payload.used_providers).toEqual([]);
    expect(res.payload.degraded).toEqual([{ provider: "deepseek", reason: "skipped_paid" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
