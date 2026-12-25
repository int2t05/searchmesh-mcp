import { describe, expect, it, vi } from "vitest";
import { ProviderError } from "../../src/core/errors.js";
import { SearchMesh } from "../../src/core/mesh.js";
import { ProviderRegistry } from "../../src/core/registry.js";
import type {
  CostTier,
  FetchProvider,
  ProviderContext,
  ProviderFetchInput,
  ProviderFetchResult,
  ProviderSearchInput,
  ProviderSearchItem,
  SearchMeshConfig,
  SearchProvider,
} from "../../src/core/types.js";

function createConfig(overrides: Partial<SearchMeshConfig> = {}): SearchMeshConfig {
  return {
    searchOrder: ["exa", "tavily", "deepseek", "duckduckgo"],
    fetchOrder: ["firecrawl", "jina", "deepseek", "readability"],
    requestTimeoutMs: 500,
    fuseMaxProviders: 2,
    cacheTtlMs: 60_000,
    cacheMaxEntries: 10,
    maxFetchBytes: 1024 * 1024,
    secrets: ["sk-super-secret-key"],
    ...overrides,
  };
}

function makeSearchProvider(options: {
  id: string;
  costTier?: CostTier;
  qps?: number;
  configured?: boolean;
  handler: (input: ProviderSearchInput, ctx: ProviderContext) => Promise<ProviderSearchItem[]>;
}): SearchProvider {
  return {
    id: options.id,
    kind: "search",
    costTier: options.costTier ?? "free_key",
    defaultRateLimitQps: options.qps ?? 10,
    isConfigured: () => options.configured ?? true,
    search: options.handler,
  };
}

function makeFetchProvider(options: {
  id: string;
  costTier?: CostTier;
  qps?: number;
  configured?: boolean;
  handler: (input: ProviderFetchInput, ctx: ProviderContext) => Promise<ProviderFetchResult>;
}): FetchProvider {
  return {
    id: options.id,
    kind: "fetch",
    costTier: options.costTier ?? "free_key",
    defaultRateLimitQps: options.qps ?? 10,
    isConfigured: () => options.configured ?? true,
    fetch: options.handler,
  };
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SearchMesh", () => {
  it("fallback 顺序执行并在报错、超时、空结果及缺失 Key 时逐级回退", async () => {
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        configured: false,
        handler: () => Promise.resolve([{ title: "never", url: "https://exa.test", snippet: "" }]),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "tavily",
        handler: () =>
          Promise.reject(
            new ProviderError("http_error", "tavily failed with sk-super-secret-key", 500),
          ),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "deepseek",
        costTier: "pay_per_use",
        handler: () =>
          Promise.resolve([
            { title: "", url: "https://invalid.test", snippet: "missing title" },
            { title: "Filtered Out", url: "https://blocked.example.com/post", snippet: "bad domain" },
          ]),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "duckduckgo",
        costTier: "free_keyless",
        handler: () =>
          Promise.resolve([
            { title: "Hit", url: "https://allowed.example.com/1", snippet: "ok" },
            { title: "Hit 2", url: "https://allowed.example.com/2", snippet: "ok 2" },
          ]),
      }),
    );

    const mesh = new SearchMesh({ config: createConfig(), registry });
    const output = await mesh.search({
      query: "searchmesh",
      maxResults: 1,
      mode: "fallback",
      includeDomains: ["allowed.example.com"],
    });

    expect(output.usedProviders).toEqual(["duckduckgo"]);
    expect(output.cacheHit).toBe(false);
    expect(output.results).toEqual([
      {
        title: "Hit",
        url: "https://allowed.example.com/1",
        snippet: "ok",
        provider: "duckduckgo",
      },
    ]);
    expect(output.degraded).toEqual([
      { provider: "exa", reason: "missing_key" },
      {
        provider: "tavily",
        reason: "http_error",
        detail: "tavily failed with [REDACTED]",
      },
      { provider: "deepseek", reason: "empty_results" },
    ]);
  });

  it("单次请求超过 requestTimeoutMs 时标记 timeout 并回退到下一源", async () => {
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        handler: (_input, ctx) =>
          new Promise<ProviderSearchItem[]>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => {
              reject(toError(ctx.signal.reason));
            });
          }),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "tavily",
        handler: () =>
          Promise.resolve([{ title: "Recovered", url: "https://example.com", snippet: "ok" }]),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily"], requestTimeoutMs: 25 }),
      registry,
    });
    const output = await mesh.search({ query: "slow", maxResults: 5, mode: "fallback" });

    expect(output.usedProviders).toEqual(["tavily"]);
    expect(output.degraded[0]?.provider).toBe("exa");
    expect(output.degraded[0]?.reason).toBe("timeout");
  });

  it("free 模式跳过 pay_per_use Provider 并记录 skipped_paid", async () => {
    const deepseekSearch = vi.fn(() =>
      Promise.resolve([{ title: "Paid", url: "https://paid.test", snippet: "" }]),
    );
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "deepseek",
        costTier: "pay_per_use",
        handler: deepseekSearch,
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "duckduckgo",
        costTier: "free_keyless",
        handler: () =>
          Promise.resolve([{ title: "Free", url: "https://free.test", snippet: "free hit" }]),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["deepseek", "duckduckgo"] }),
      registry,
    });
    const output = await mesh.search({ query: "free query", maxResults: 5, mode: "free" });

    expect(deepseekSearch).not.toHaveBeenCalled();
    expect(output.usedProviders).toEqual(["duckduckgo"]);
    expect(output.degraded).toEqual([{ provider: "deepseek", reason: "skipped_paid" }]);
  });

  it("熔断连续 3 次失败后开启，60s 后 half_open 单探针不会被限流或空结果卡死", async () => {
    let now = 0;
    let exaBehavior: "fail" | "empty" | "ok" = "fail";
    let exaCalls = 0;

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        qps: 1,
        handler: () => {
          exaCalls += 1;
          if (exaBehavior === "fail") {
            return Promise.reject(new ProviderError("http_error", "boom", 502));
          }
          if (exaBehavior === "empty") {
            return Promise.resolve([]);
          }
          return Promise.resolve([
            { title: "Exa Back", url: "https://exa.test", snippet: "recovered" },
          ]);
        },
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "tavily",
        handler: () =>
          Promise.resolve([{ title: "Backup", url: "https://tavily.test", snippet: "backup" }]),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily"], cacheTtlMs: 0 }),
      registry,
      now: () => now,
      failureThreshold: 3,
      cooldownMs: 60_000,
    });

    // 连续 3 次失败触发 open（每次间隔超过 1s 窗口避免撞限流）
    for (let i = 0; i < 3; i += 1) {
      now = i * 2000;
      await mesh.search({ query: `q-${i}`, maxResults: 5, mode: "fallback" });
    }
    expect(exaCalls).toBe(3);

    // 冷却期内直接跳过记 circuit_open，不消耗调用
    now = 10_000;
    const openOutput = await mesh.search({ query: "while-open", maxResults: 5, mode: "fallback" });
    expect(exaCalls).toBe(3);
    expect(openOutput.degraded).toEqual([{ provider: "exa", reason: "circuit_open" }]);
    expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("open");
    expect(mesh.getProvidersStatus("search")[0]?.available).toBe(false);

    // 冷却结束但先撞限流：不触发 exa，也不误占 half_open 单探针
    // 借由一个 60_000ms 后的模拟时钟先触发限流窗口占满的场景：
    const limiterRegistry = new ProviderRegistry();
    let probeCalls = 0;
    let probeShouldFail = true;
    limiterRegistry.registerSearch(
      makeSearchProvider({
        id: "exa",
        qps: 1,
        handler: () => {
          probeCalls += 1;
          if (probeShouldFail) {
            return Promise.reject(new ProviderError("http_error", "fail", 500));
          }
          return Promise.resolve([]);
        },
      }),
    );
    limiterRegistry.registerSearch(
      makeSearchProvider({
        id: "tavily",
        handler: () =>
          Promise.resolve([{ title: "Fallback", url: "https://t.test", snippet: "ok" }]),
      }),
    );
    let clock = 0;
    const shortCooldownMesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily"], cacheTtlMs: 0 }),
      registry: limiterRegistry,
      now: () => clock,
      failureThreshold: 1,
      cooldownMs: 500,
    });
    // t=0 失败开启熔断，同时占满 1 QPS 滑动窗口
    await shortCooldownMesh.search({ query: "open", maxResults: 5, mode: "fallback" });
    expect(probeCalls).toBe(1);

    // t=500 熔断转为 half_open，但 1s 窗口内已用完配额 -> 记 rate_limited，绝不误占探针
    clock = 500;
    const rateLimited = await shortCooldownMesh.search({
      query: "limited-in-half-open",
      maxResults: 5,
      mode: "fallback",
    });
    expect(probeCalls).toBe(1);
    expect(rateLimited.degraded).toEqual([{ provider: "exa", reason: "rate_limited" }]);
    expect(shortCooldownMesh.getProvidersStatus("search")[0]?.circuitState).toBe("half_open");
    expect(shortCooldownMesh.getProvidersStatus("search")[0]?.available).toBe(true);

    // t=1000 窗口滑过，探针正常放行；返回 empty_results 也应释放探针并恢复 closed
    clock = 1000;
    probeShouldFail = false;
    const emptyProbe = await shortCooldownMesh.search({
      query: "empty-probe",
      maxResults: 5,
      mode: "fallback",
    });
    expect(probeCalls).toBe(2);
    expect(emptyProbe.degraded).toEqual([{ provider: "exa", reason: "empty_results" }]);
    expect(shortCooldownMesh.getProvidersStatus("search")[0]?.circuitState).toBe("closed");

    // 回到主场景：64s 后 half_open 探针返回 empty_results 后可继续恢复成功
    now = 64_000;
    exaBehavior = "empty";
    await mesh.search({ query: "probe-empty", maxResults: 5, mode: "fallback" });
    expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("closed");

    now = 66_000;
    exaBehavior = "ok";
    const recovered = await mesh.search({ query: "after-recover", maxResults: 5, mode: "fallback" });
    expect(recovered.usedProviders).toEqual(["exa"]);
    expect(recovered.results[0]?.title).toBe("Exa Back");
  });

  it("缓存键规范化命中、不缓存失败结果，且修改返回值不污染缓存", async () => {
    let shouldFail = true;
    let calls = 0;
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        handler: () => {
          calls += 1;
          if (shouldFail) {
            return Promise.reject(new ProviderError("network_error", "temporary"));
          }
          return Promise.resolve([
            { title: "Cached", url: "https://a.com/doc", snippet: "original" },
          ]);
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa"] }),
      registry,
    });

    const failed = await mesh.search({
      query: "  SearchMesh ",
      maxResults: 5,
      mode: "fallback",
      includeDomains: ["B.com", "a.com", "a.com"],
    });
    expect(failed.usedProviders).toEqual([]);
    expect(calls).toBe(1);

    shouldFail = false;
    const first = await mesh.search({
      query: "searchmesh",
      maxResults: 5,
      mode: "fallback",
      includeDomains: ["a.com", "b.com"],
    });
    expect(first.cacheHit).toBe(false);
    expect(first.usedProviders).toEqual(["exa"]);
    expect(calls).toBe(2);

    // 篡改返回对象与数组，验证不会污染内部缓存
    if (first.results[0] !== undefined) {
      first.results[0].title = "MUTATED";
    }
    first.usedProviders.push("hacked");

    const second = await mesh.search({
      query: "  SEARCHMESH  ",
      maxResults: 5,
      mode: "fallback",
      includeDomains: ["b.com", "A.COM"],
    });
    expect(calls).toBe(2);
    expect(second.cacheHit).toBe(true);
    expect(second.usedProviders).toEqual(["exa"]);
    expect(second.results[0]?.title).toBe("Cached");
  });

  it("fuse 遵守并发上限、失败/空结果自动补位并执行 RRF 融合", async () => {
    const p1 = createDeferred<ProviderSearchItem[]>();
    const p2 = createDeferred<ProviderSearchItem[]>();
    const p3 = createDeferred<ProviderSearchItem[]>();
    const p4 = createDeferred<ProviderSearchItem[]>();

    let active = 0;
    let peak = 0;
    const started: string[] = [];

    const track = (id: string, deferred: ReturnType<typeof createDeferred<ProviderSearchItem[]>>) =>
      makeSearchProvider({
        id,
        handler: async () => {
          started.push(id);
          active += 1;
          peak = Math.max(peak, active);
          try {
            return await deferred.promise;
          } finally {
            active -= 1;
          }
        },
      });

    const registry = new ProviderRegistry();
    registry.registerSearch(track("p1", p1));
    registry.registerSearch(track("p2", p2));
    registry.registerSearch(track("p3", p3));
    registry.registerSearch(track("p4", p4));

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["p1", "p2", "p3", "p4"],
        fuseMaxProviders: 2,
      }),
      registry,
    });

    const pending = mesh.search({ query: "fuse", maxResults: 5, mode: "fuse" });
    await Promise.resolve();
    expect(started).toEqual(["p1", "p2"]);

    // p1 失败 -> 立即补位 p3，峰值并发始终不超过 2
    p1.reject(new ProviderError("http_error", "p1 down", 503));
    await vi.waitFor(() => {
      expect(started).toEqual(["p1", "p2", "p3"]);
    });

    // p2 返回空 -> 立即补位 p4
    p2.resolve([]);
    await vi.waitFor(() => {
      expect(started).toEqual(["p1", "p2", "p3", "p4"]);
    });

    p3.resolve([
      { title: "Shared", url: "https://example.com/shared?utm_source=s", snippet: "short" },
      { title: "Only P3", url: "https://example.com/p3", snippet: "p3" },
    ]);
    p4.resolve([
      { title: "Only P4", url: "https://example.com/p4", snippet: "p4" },
      { title: "Shared Dup", url: "https://EXAMPLE.com/shared/", snippet: "longer snippet" },
    ]);

    const output = await pending;
    expect(peak).toBe(2);
    expect(output.usedProviders).toEqual(["p3", "p4"]);
    expect(output.results[0]).toEqual({
      title: "Shared",
      url: "https://example.com/shared?utm_source=s",
      snippet: "longer snippet",
      provider: "p3",
      score: 1 / 61 + 1 / 62,
    });
    expect(output.degraded).toEqual([
      { provider: "p1", reason: "http_error", detail: "p1 down" },
      { provider: "p2", reason: "empty_results" },
    ]);
  });

  it("fetch 入口拦截 blocked_url 不调用 Provider 且不命中缓存，Provider 抛 blocked_url 立即中止回退", async () => {
    const firecrawl = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com/page",
        finalUrl: "https://example.com/page",
        title: "Title",
        content: "0123456789",
      }),
    );
    const jina = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com/page",
        finalUrl: "https://example.com/page",
        title: "Should Not Run",
        content: "bypass",
      }),
    );

    const registry = new ProviderRegistry();
    registry.registerFetch(makeFetchProvider({ id: "firecrawl", handler: firecrawl }));
    registry.registerFetch(makeFetchProvider({ id: "jina", handler: jina }));

    let blockEntry = true;
    const mesh = new SearchMesh({
      config: createConfig({ fetchOrder: ["firecrawl", "jina"] }),
      registry,
      validateFetchUrl: () => {
        if (blockEntry) {
          return Promise.reject(
            new ProviderError("blocked_url", "private IP blocked with sk-super-secret-key"),
          );
        }
        return Promise.resolve();
      },
    });

    const blocked = await mesh.fetch({
      url: "https://127.0.0.1/admin",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect(firecrawl).not.toHaveBeenCalled();
    expect(jina).not.toHaveBeenCalled();
    expect(blocked.usedProviders).toEqual([]);
    expect(blocked.degraded).toEqual([
      {
        provider: "ssrf_guard",
        reason: "blocked_url",
        detail: "private IP blocked with [REDACTED]",
      },
    ]);

    // 入口放行后，Provider 抛 blocked_url 必须立即中止回退并释放熔断探针
    blockEntry = false;
    firecrawl.mockRejectedValueOnce(new ProviderError("blocked_url", "redirect to metadata"));
    const midBlocked = await mesh.fetch({
      url: "https://example.com/redirect",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect(firecrawl).toHaveBeenCalledTimes(1);
    expect(jina).not.toHaveBeenCalled();
    expect(midBlocked.usedProviders).toEqual([]);
    expect(midBlocked.degraded).toEqual([
      { provider: "firecrawl", reason: "blocked_url", detail: "redirect to metadata" },
    ]);
    expect(mesh.getProvidersStatus("fetch")[0]?.circuitState).toBe("closed");

    // 正常抓取验证 maxChars 截断与缓存命中
    const fetched = await mesh.fetch({
      url: "https://example.com/page/",
      format: "markdown",
      maxChars: 6,
      mode: "fallback",
    });
    expect(fetched.truncated).toBe(true);
    expect(fetched.content).toBe("012345");
    expect(fetched.cacheHit).toBe(false);

    const cachedFetch = await mesh.fetch({
      url: "https://EXAMPLE.com/page?utm_source=test",
      format: "markdown",
      maxChars: 6,
      mode: "fallback",
    });
    expect(cachedFetch.cacheHit).toBe(true);
    expect(cachedFetch.content).toBe("012345");
    expect(firecrawl).toHaveBeenCalledTimes(2);

    // 入口策略变为拦截后，即使已有缓存也不能绕过校验
    blockEntry = true;
    const blockedAfterCache = await mesh.fetch({
      url: "https://example.com/page",
      format: "markdown",
      maxChars: 6,
      mode: "fallback",
    });
    expect(blockedAfterCache.usedProviders).toEqual([]);
    expect(blockedAfterCache.degraded[0]?.reason).toBe("blocked_url");
  });

  it("fetch 遇到空正文时记 empty_results 并继续回退，getProvidersStatus 返回各自 priority", async () => {
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "tavily",
        costTier: "free_key",
        qps: 5,
        handler: () => Promise.resolve([]),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        costTier: "free_key",
        qps: 10,
        configured: false,
        handler: () => Promise.resolve([]),
      }),
    );
    registry.registerFetch(
      makeFetchProvider({
        id: "firecrawl",
        handler: () =>
          Promise.resolve({
            url: "https://example.com",
            finalUrl: "https://example.com",
            title: "Empty",
            content: "   ",
          }),
      }),
    );
    registry.registerFetch(
      makeFetchProvider({
        id: "readability",
        costTier: "free_keyless",
        handler: () =>
          Promise.resolve({
            url: "https://example.com",
            finalUrl: "https://example.com/final",
            title: "Full",
            content: "hello world",
          }),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["exa", "tavily"],
        fetchOrder: ["firecrawl", "readability"],
      }),
      registry,
    });

    const fetched = await mesh.fetch({
      url: "https://example.com",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect(fetched.usedProviders).toEqual(["readability"]);
    expect(fetched.finalUrl).toBe("https://example.com/final");
    expect(fetched.truncated).toBe(false);
    expect(fetched.degraded).toEqual([{ provider: "firecrawl", reason: "empty_results" }]);

    expect(mesh.getProvidersStatus()).toEqual([
      {
        id: "exa",
        kind: "search",
        costTier: "free_key",
        configured: false,
        available: false,
        circuitState: "closed",
        rateLimitQps: 10,
        priority: 1,
      },
      {
        id: "tavily",
        kind: "search",
        costTier: "free_key",
        configured: true,
        available: true,
        circuitState: "closed",
        rateLimitQps: 5,
        priority: 2,
      },
      {
        id: "firecrawl",
        kind: "fetch",
        costTier: "free_key",
        configured: true,
        available: true,
        circuitState: "closed",
        rateLimitQps: 10,
        priority: 1,
      },
      {
        id: "readability",
        kind: "fetch",
        costTier: "free_keyless",
        configured: true,
        available: true,
        circuitState: "closed",
        rateLimitQps: 10,
        priority: 2,
      },
    ]);
  });

  it("fuse 全部源失败时返回空结果且不缓存", async () => {
    let calls = 0;
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "p1",
        handler: () => {
          calls += 1;
          return Promise.reject(new ProviderError("http_error", "fail 1", 500));
        },
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "p2",
        handler: () => {
          calls += 1;
          return Promise.resolve([]);
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["p1", "p2"], fuseMaxProviders: 2 }),
      registry,
    });

    const first = await mesh.search({ query: "none", maxResults: 5, mode: "fuse" });
    const second = await mesh.search({ query: "none", maxResults: 5, mode: "fuse" });
    expect(first.usedProviders).toEqual([]);
    expect(first.results).toEqual([]);
    expect(second.usedProviders).toEqual([]);
    expect(calls).toBe(4);
  });

  it("parentSignal 已取消或中途取消时中止回退/融合/抓取且不污染熔断器", async () => {
    const firstSearch = vi.fn((_input: ProviderSearchInput, ctx: ProviderContext) => {
      return new Promise<ProviderSearchItem[]>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => {
          reject(toError(ctx.signal.reason));
        });
      });
    });
    const secondSearch = vi.fn(() =>
      Promise.resolve([{ title: "Should Not Run", url: "https://second.test", snippet: "" }]),
    );
    const thirdSearch = vi.fn(() =>
      Promise.resolve([{ title: "Should Not Run 3", url: "https://third.test", snippet: "" }]),
    );
    const firstFetch = vi.fn((_input: ProviderFetchInput, ctx: ProviderContext) => {
      return new Promise<ProviderFetchResult>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => {
          reject(toError(ctx.signal.reason));
        });
      });
    });
    const secondFetch = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com",
        finalUrl: "https://example.com",
        title: "No",
        content: "should not run",
      }),
    );

    const registry = new ProviderRegistry();
    registry.registerSearch(makeSearchProvider({ id: "s1", handler: firstSearch }));
    registry.registerSearch(makeSearchProvider({ id: "s2", handler: secondSearch }));
    registry.registerSearch(makeSearchProvider({ id: "s3", handler: thirdSearch }));
    registry.registerFetch(makeFetchProvider({ id: "f1", handler: firstFetch }));
    registry.registerFetch(makeFetchProvider({ id: "f2", handler: secondFetch }));

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["s1", "s2", "s3"],
        fetchOrder: ["f1", "f2"],
        fuseMaxProviders: 1,
        requestTimeoutMs: 5_000,
      }),
      registry,
      failureThreshold: 1,
      cooldownMs: 60_000,
    });

    // 1. 已取消的 parentSignal 不触发任何候选，仅记录一次 caller timeout。
    const preAborted = new AbortController();
    preAborted.abort();
    const preSearch = await mesh.search(
      { query: "pre-aborted", maxResults: 5, mode: "fallback" },
      preAborted.signal,
    );
    expect(firstSearch).not.toHaveBeenCalled();
    expect(secondSearch).not.toHaveBeenCalled();
    expect(preSearch.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);

    const preFetch = await mesh.fetch(
      { url: "https://example.com", format: "markdown", maxChars: 100, mode: "fallback" },
      preAborted.signal,
    );
    expect(firstFetch).not.toHaveBeenCalled();
    expect(secondFetch).not.toHaveBeenCalled();
    expect(preFetch.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);

    // 2. search fallback 中途取消：立即停止后续候选，不把 s1 熔断为 open。
    const midSearchAbort = new AbortController();
    const midSearchPromise = mesh.search(
      { query: "mid-abort-fallback", maxResults: 5, mode: "fallback" },
      midSearchAbort.signal,
    );
    await vi.waitFor(() => {
      expect(firstSearch).toHaveBeenCalledTimes(1);
    });
    midSearchAbort.abort();
    const midSearch = await midSearchPromise;
    expect(secondSearch).not.toHaveBeenCalled();
    expect(midSearch.usedProviders).toEqual([]);
    expect(midSearch.degraded.filter((entry) => entry.provider === "caller")).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
    expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("closed");

    // 3. search fuse 中途取消：不继续补位 s2/s3，不污染熔断器。
    const midFuseAbort = new AbortController();
    const midFusePromise = mesh.search(
      { query: "mid-abort-fuse", maxResults: 5, mode: "fuse" },
      midFuseAbort.signal,
    );
    await vi.waitFor(() => {
      expect(firstSearch).toHaveBeenCalledTimes(2);
    });
    midFuseAbort.abort();
    const midFuse = await midFusePromise;
    expect(secondSearch).not.toHaveBeenCalled();
    expect(thirdSearch).not.toHaveBeenCalled();
    expect(midFuse.usedProviders).toEqual([]);
    expect(midFuse.degraded.filter((entry) => entry.provider === "caller")).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
    expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("closed");

    // 4. fetch 中途取消：不调用 f2，不污染 f1 熔断器。
    const midFetchAbort = new AbortController();
    const midFetchPromise = mesh.fetch(
      { url: "https://example.com", format: "markdown", maxChars: 100, mode: "fallback" },
      midFetchAbort.signal,
    );
    await vi.waitFor(() => {
      expect(firstFetch).toHaveBeenCalledTimes(1);
    });
    midFetchAbort.abort();
    const midFetch = await midFetchPromise;
    expect(secondFetch).not.toHaveBeenCalled();
    expect(midFetch.usedProviders).toEqual([]);
    expect(midFetch.degraded.filter((entry) => entry.provider === "caller")).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
    expect(mesh.getProvidersStatus("fetch")[0]?.circuitState).toBe("closed");
  });

  it("redactText 脱敏已配置密钥（含 URL 编码）", () => {
    const mesh = new SearchMesh({
      config: createConfig({ secrets: ["sk-a/b+c"] }),
      registry: new ProviderRegistry(),
    });
    const out = mesh.redactText(`raw=sk-a/b+c enc=${encodeURIComponent("sk-a/b+c")}`);
    expect(out).toBe("raw=[REDACTED] enc=[REDACTED]");
  });

  it("透传 freshness/excludeDomains，且 maxResults<=0 在 fallback 与 fuse 下均不缓存空结果", async () => {
    const received: ProviderSearchInput[] = [];
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        handler: (input) => {
          received.push(input);
          return Promise.resolve([{ title: "Doc", url: "https://example.com/1", snippet: "ok" }]);
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa"], fuseMaxProviders: 1 }),
      registry,
    });

    const fallbackZero = await mesh.search({
      query: "zero",
      maxResults: 0,
      mode: "fallback",
      freshness: "week",
      excludeDomains: ["spam.example.com"],
    });
    expect(fallbackZero.usedProviders).toEqual([]);
    expect(fallbackZero.degraded).toEqual([{ provider: "exa", reason: "empty_results" }]);
    expect(received[0]).toEqual({
      query: "zero",
      maxResults: 0,
      freshness: "week",
      excludeDomains: ["spam.example.com"],
    });

    const fuseZero = await mesh.search({ query: "zero-fuse", maxResults: 0, mode: "fuse" });
    expect(fuseZero.usedProviders).toEqual([]);
    expect(fuseZero.results).toEqual([]);
    expect(received).toHaveLength(2);
  });

  it("fuse 跳过未配置或免费模式下的付费源，且中途取消会等待剩余在途任务收敛", async () => {
    const pendingSecond = createDeferred<ProviderSearchItem[]>();
    let firstStarted = false;
    let secondStarted = false;

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "unconfigured",
        configured: false,
        handler: () => Promise.resolve([]),
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "first",
        handler: (_input, ctx) => {
          firstStarted = true;
          return new Promise<ProviderSearchItem[]>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => {
              reject(toError(ctx.signal.reason));
            });
          });
        },
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "second",
        handler: () => {
          secondStarted = true;
          return pendingSecond.promise;
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["unconfigured", "first", "second"],
        fuseMaxProviders: 2,
        requestTimeoutMs: 5_000,
      }),
      registry,
    });

    const controller = new AbortController();
    const pending = mesh.search({ query: "abort-fuse", maxResults: 5, mode: "fuse" }, controller.signal);
    await vi.waitFor(() => {
      expect(firstStarted && secondStarted).toBe(true);
    });

    controller.abort();
    // 延迟结算 second，验证 searchFuse 在退出前等待在途 Promise 收敛。
    setTimeout(() => {
      pendingSecond.reject(new DOMException("late abort", "AbortError"));
    }, 10);

    const output = await pending;
    expect(output.usedProviders).toEqual([]);
    expect(output.degraded).toContainEqual({ provider: "unconfigured", reason: "missing_key" });
    expect(output.degraded.filter((entry) => entry.provider === "caller")).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
  });

  it("fetch 跳过付费/未配置源，并在上游普通错误时记熔断失败继续回退", async () => {
    const deepseek = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com",
        finalUrl: "https://example.com",
        title: "Paid",
        content: "paid",
      }),
    );
    const jina = vi.fn(() => Promise.reject(new ProviderError("http_error", "jina 502", 502)));
    const readability = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com",
        finalUrl: "https://example.com",
        title: "Recovered",
        content: "clean text",
      }),
    );

    const registry = new ProviderRegistry();
    registry.registerFetch(makeFetchProvider({ id: "deepseek", costTier: "pay_per_use", handler: deepseek }));
    registry.registerFetch(makeFetchProvider({ id: "jina", handler: jina }));
    registry.registerFetch(makeFetchProvider({ id: "readability", costTier: "free_keyless", handler: readability }));

    const mesh = new SearchMesh({
      config: createConfig({ fetchOrder: ["deepseek", "jina", "readability"] }),
      registry,
      failureThreshold: 1,
      cooldownMs: 60_000,
    });

    const output = await mesh.fetch({
      url: "https://example.com",
      format: "markdown",
      maxChars: 100,
      mode: "free",
    });
    expect(deepseek).not.toHaveBeenCalled();
    expect(output.usedProviders).toEqual(["readability"]);
    expect(output.degraded).toEqual([
      { provider: "deepseek", reason: "skipped_paid" },
      { provider: "jina", reason: "http_error", detail: "jina 502" },
    ]);
    expect(mesh.getProvidersStatus("fetch").find((p) => p.id === "jina")?.circuitState).toBe("open");
  });

  it("half_open 探针在途期间的并发请求直接记 circuit_open，不重复放行", async () => {
    let clock = 0;
    let calls = 0;
    const probe = createDeferred<ProviderSearchItem[]>();

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        qps: 10,
        handler: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.reject(new ProviderError("http_error", "open breaker", 500));
          }
          return probe.promise;
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa"], cacheTtlMs: 0 }),
      registry,
      now: () => clock,
      failureThreshold: 1,
      cooldownMs: 500,
    });

    await mesh.search({ query: "trip", maxResults: 5, mode: "fallback" });
    clock = 600;

    const firstProbe = mesh.search({ query: "probe-1", maxResults: 5, mode: "fallback" });
    const concurrent = await mesh.search({ query: "probe-2", maxResults: 5, mode: "fallback" });

    expect(calls).toBe(2);
    expect(concurrent.degraded).toEqual([{ provider: "exa", reason: "circuit_open" }]);

    probe.resolve([{ title: "Back", url: "https://example.com", snippet: "ok" }]);
    const firstResult = await firstProbe;
    expect(firstResult.usedProviders).toEqual(["exa"]);
  });
});
