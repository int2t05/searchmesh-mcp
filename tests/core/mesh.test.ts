import { required } from "../required.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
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
    search: async (input, ctx) => ({ items: await options.handler(input, ctx) }),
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
      await mesh.search({ query: `q-${String(i)}`, maxResults: 5, mode: "fallback" });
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

  it("maxResults<=0 在 fallback 与 fuse 下均直接返回空结果且不调用 Provider，大于 0 时透传 freshness/excludeDomains", async () => {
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
    expect(fallbackZero).toEqual({
      results: [],
      usedProviders: [],
      degraded: [],
      cacheHit: false,
    });

    const fuseZero = await mesh.search({ query: "zero-fuse", maxResults: -1, mode: "fuse" });
    expect(fuseZero).toEqual({
      results: [],
      usedProviders: [],
      degraded: [],
      cacheHit: false,
    });
    expect(received).toHaveLength(0);

    const valid = await mesh.search({
      query: "valid",
      maxResults: 3,
      mode: "fallback",
      freshness: "week",
      excludeDomains: ["spam.example.com"],
    });
    expect(valid.usedProviders).toEqual(["exa"]);
    expect(received[0]).toEqual({
      query: "valid",
      maxResults: 3,
      freshness: "week",
      excludeDomains: ["spam.example.com"],
    });
  });

  it("searchFuse 收到 parentSignal abort 且在途 Provider 忽略 abort 晚到 resolve 时返回空结果且不写缓存", async () => {
    const slow = createDeferred<ProviderSearchItem[]>();
    let calls = 0;

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "uncooperative",
        handler: () => {
          calls += 1;
          return slow.promise;
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["uncooperative"],
        fuseMaxProviders: 1,
        requestTimeoutMs: 5_000,
      }),
      registry,
    });

    const controller = new AbortController();
    const pending = mesh.search({ query: "late-resolve", maxResults: 5, mode: "fuse" }, controller.signal);
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });

    controller.abort();
    // 故意忽略 abort 并晚到 resolve，验证不会进入 usedProviders 或写入缓存。
    slow.resolve([{ title: "Late Result", url: "https://example.com/late", snippet: "stale" }]);

    const abortedOut = await pending;
    expect(abortedOut.results).toEqual([]);
    expect(abortedOut.usedProviders).toEqual([]);
    expect(abortedOut.cacheHit).toBe(false);
    expect(abortedOut.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);

    // 若错误写入缓存，下一次正常查询会命中缓存且 calls 仍为 1。
    const retryPromise = mesh.search({ query: "late-resolve", maxResults: 5, mode: "fuse" });
    await vi.waitFor(() => {
      expect(calls).toBe(2);
    });
    const retryOut = await retryPromise;
    expect(retryOut.cacheHit).toBe(false);
    expect(retryOut.usedProviders).toEqual(["uncooperative"]);
  });

  it("search 与 fetch 共享缓存总容量上限 cacheMaxEntries", async () => {
    let searchCalls = 0;
    let fetchCalls = 0;
    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "exa",
        handler: (input) => {
          searchCalls += 1;
          return Promise.resolve([{ title: input.query, url: `https://example.com/${input.query}`, snippet: "ok" }]);
        },
      }),
    );
    registry.registerFetch(
      makeFetchProvider({
        id: "firecrawl",
        handler: (input) => {
          fetchCalls += 1;
          return Promise.resolve({
            url: input.url,
            finalUrl: input.url,
            title: "Fetched",
            content: "body content",
          });
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["exa"],
        fetchOrder: ["firecrawl"],
        cacheMaxEntries: 2,
      }),
      registry,
    });

    await mesh.search({ query: "s1", maxResults: 5, mode: "fallback" });
    await mesh.fetch({ url: "https://example.com/f1", format: "markdown", maxChars: 100, mode: "fallback" });
    // 第 3 条插入后应淘汰最旧的 search:s1。
    await mesh.search({ query: "s2", maxResults: 5, mode: "fallback" });
    expect(searchCalls).toBe(2);
    expect(fetchCalls).toBe(1);

    const fetchHit = await mesh.fetch({
      url: "https://example.com/f1",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect(fetchHit.cacheHit).toBe(true);
    expect(fetchCalls).toBe(1);

    const evicted = await mesh.search({ query: "s1", maxResults: 5, mode: "fallback" });
    expect(evicted.cacheHit).toBe(false);
    expect(searchCalls).toBe(3);
  });

  it("getRateLimitQps(config) 动态生效于限流与 providers_status，并向 ProviderContext 注入 now", async () => {
    let clock = 10_000;
    let observedNow: number | undefined;
    const registry = new ProviderRegistry();
    registry.registerSearch({
      id: "dynamic-search",
      kind: "search",
      costTier: "free_key",
      defaultRateLimitQps: 10,
      getRateLimitQps: (cfg) => (cfg.exaApiKey !== undefined ? 1 : 5),
      isConfigured: () => true,
      search: (_input, ctx) => {
        observedNow = ctx.now?.();
        return Promise.resolve({ items: [{ title: "Hit", url: "https://example.com", snippet: "ok" }] });
      },
    });

    const mesh = new SearchMesh({
      config: createConfig({
        exaApiKey: "present",
        searchOrder: ["dynamic-search"],
        cacheTtlMs: 0,
      }),
      registry,
      now: () => clock,
    });

    expect(mesh.getProvidersStatus("search")[0]?.rateLimitQps).toBe(1);
    const first = await mesh.search({ query: "one", maxResults: 5, mode: "fallback" });
    expect(first.usedProviders).toEqual(["dynamic-search"]);
    expect(observedNow).toBe(10_000);

    // 同一时间窗内第 2 次应被动态 QPS=1 拦截。
    const second = await mesh.search({ query: "two", maxResults: 5, mode: "fallback" });
    expect(second.usedProviders).toEqual([]);
    expect(second.degraded).toEqual([{ provider: "dynamic-search", reason: "rate_limited" }]);

    clock = 11_001;
    const third = await mesh.search({ query: "three", maxResults: 5, mode: "fallback" });
    expect(third.usedProviders).toEqual(["dynamic-search"]);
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

  it("searchFallback 与 fetch 在 await 返回后若 parentSignal 已取消则不返回结果、不写缓存且不污染熔断器", async () => {
    const searchDeferred = createDeferred<ProviderSearchItem[]>();
    const fetchDeferred = createDeferred<ProviderFetchResult>();
    let searchCalls = 0;
    let fetchCalls = 0;

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "slow-search",
        handler: () => {
          searchCalls += 1;
          return searchDeferred.promise;
        },
      }),
    );
    registry.registerFetch(
      makeFetchProvider({
        id: "slow-fetch",
        handler: () => {
          fetchCalls += 1;
          return fetchDeferred.promise;
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["slow-search"],
        fetchOrder: ["slow-fetch"],
        requestTimeoutMs: 5_000,
      }),
      registry,
      failureThreshold: 1,
      cooldownMs: 60_000,
    });

    const searchAbort = new AbortController();
    const pendingSearch = mesh.search(
      { query: "late-fallback", maxResults: 5, mode: "fallback" },
      searchAbort.signal,
    );
    await vi.waitFor(() => {
      expect(searchCalls).toBe(1);
    });
    searchAbort.abort();
    searchDeferred.resolve([
      { title: "Late", url: "https://example.com/late", snippet: "ignored" },
    ]);
    const searchOut = await pendingSearch;
    expect(searchOut.results).toEqual([]);
    expect(searchOut.usedProviders).toEqual([]);
    expect(searchOut.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
    expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("closed");

    const fetchAbort = new AbortController();
    const pendingFetch = mesh.fetch(
      { url: "https://example.com/late", format: "markdown", maxChars: 100, mode: "fallback" },
      fetchAbort.signal,
    );
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
    });
    fetchAbort.abort();
    fetchDeferred.resolve({
      url: "https://example.com/late",
      finalUrl: "https://example.com/late",
      title: "Late Fetch",
      content: "should not be cached",
    });
    const fetchOut = await pendingFetch;
    expect(fetchOut.usedProviders).toEqual([]);
    expect(fetchOut.content).toBe("");
    expect(fetchOut.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
    expect(mesh.getProvidersStatus("fetch")[0]?.circuitState).toBe("closed");

    // 若错误写入缓存，下一次正常调用不会再次递增调用次数。
    const retrySearch = await mesh.search({
      query: "late-fallback",
      maxResults: 5,
      mode: "fallback",
    });
    const retryFetch = await mesh.fetch({
      url: "https://example.com/late",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect(searchCalls).toBe(2);
    expect(fetchCalls).toBe(2);
    expect(retrySearch.cacheHit).toBe(false);
    expect(retryFetch.cacheHit).toBe(false);
  });

  it("searchFuse 中途 abort 且部分源晚到后仍等待在途任务收敛且不返回结果", async () => {
    const first = createDeferred<ProviderSearchItem[]>();
    const second = createDeferred<ProviderSearchItem[]>();
    let secondSettled = false;

    const registry = new ProviderRegistry();
    registry.registerSearch(
      makeSearchProvider({
        id: "p1",
        handler: () => first.promise,
      }),
    );
    registry.registerSearch(
      makeSearchProvider({
        id: "p2",
        handler: () =>
          second.promise.finally(() => {
            secondSettled = true;
          }),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["p1", "p2"],
        fuseMaxProviders: 2,
        requestTimeoutMs: 5_000,
      }),
      registry,
    });

    const controller = new AbortController();
    const pending = mesh.search(
      { query: "fuse-converge", maxResults: 5, mode: "fuse" },
      controller.signal,
    );
    await Promise.resolve();

    controller.abort();
    // p1 晚到成功先唤醒 Promise.race，p2 稍后才结束，search() 必须等 p2 收敛后再返回。
    first.resolve([{ title: "Late P1", url: "https://example.com/p1", snippet: "ok" }]);
    setTimeout(() => {
      second.resolve([{ title: "Late P2", url: "https://example.com/p2", snippet: "ok" }]);
    }, 15);

    const output = await pending;
    expect(secondSettled).toBe(true);
    expect(output.results).toEqual([]);
    expect(output.usedProviders).toEqual([]);
    expect(output.degraded).toEqual([
      { provider: "caller", reason: "timeout", detail: "Request aborted by caller" },
    ]);
  });

  it("providers 严格限定候选集并做 trim/lowercase/去重，不回退到列表外源且校验非法输入", async () => {
    const exa = vi.fn(() =>
      Promise.reject(new ProviderError("http_error", "exa down", 500)),
    );
    const tavily = vi.fn(() =>
      Promise.resolve([{ title: "Tavily", url: "https://tavily.test", snippet: "ok" }]),
    );
    const duckduckgo = vi.fn(() =>
      Promise.resolve([{ title: "DDG", url: "https://ddg.test", snippet: "should not run" }]),
    );

    const registry = new ProviderRegistry();
    registry.registerSearch(makeSearchProvider({ id: "exa", configured: false, handler: exa }));
    registry.registerSearch(makeSearchProvider({ id: "tavily", handler: tavily }));
    registry.registerSearch(
      makeSearchProvider({ id: "duckduckgo", costTier: "free_keyless", handler: duckduckgo }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["duckduckgo", "tavily", "exa"] }),
      registry,
    });

    const restricted = await mesh.search({
      query: "scoped",
      maxResults: 5,
      mode: "fallback",
      providers: ["  EXA ", "tavily", "exa"],
    });
    expect(exa).not.toHaveBeenCalled();
    expect(duckduckgo).not.toHaveBeenCalled();
    expect(restricted.usedProviders).toEqual(["tavily"]);
    expect(restricted.degraded).toEqual([{ provider: "exa", reason: "missing_key" }]);

    // 列表内仅有一个会失败的源时，绝不回退到未列出的 duckduckgo
    const onlyMissing = await mesh.search({
      query: "scoped-miss",
      maxResults: 5,
      mode: "fallback",
      providers: ["exa"],
    });
    expect(duckduckgo).not.toHaveBeenCalled();
    expect(onlyMissing.usedProviders).toEqual([]);
    expect(onlyMissing.degraded).toEqual([{ provider: "exa", reason: "missing_key" }]);

    await expect(
      mesh.search({ query: "empty", maxResults: 5, mode: "fallback", providers: ["   "] }),
    ).rejects.toThrow(/at least one provider/i);
    await expect(
      mesh.search({ query: "bad", maxResults: 5, mode: "fallback", providers: ["nope"] }),
    ).rejects.toThrow(/Unknown search provider.*nope/);

    const validateFetchUrl = vi.fn(() => Promise.resolve());
    const fetchMesh = new SearchMesh({
      config: createConfig({ fetchOrder: ["readability"] }),
      registry: new ProviderRegistry(),
      validateFetchUrl,
    });
    await expect(
      fetchMesh.fetch({
        url: "https://example.com",
        format: "markdown",
        maxChars: 100,
        mode: "fallback",
        providers: ["unknown_fetch"],
      }),
    ).rejects.toThrow(/Unknown fetch provider.*unknown_fetch/);
    expect(validateFetchUrl).not.toHaveBeenCalled();
  });

  it("providerOptions 校验强类型 schema、拒绝未知源/未知键/原型污染键，并在未传 providers 时隐式置顶且保留回退", async () => {
    const tavilySchema = z
      .object({
        search_depth: z.enum(["basic", "advanced"]).optional(),
        include_answer: z.boolean().optional(),
      })
      .strict();
    const exaSchema = z
      .object({
        summary: z.boolean().optional(),
      })
      .strict();

    const receivedTavilyOptions: (Record<string, unknown> | undefined)[] = [];
    const callOrder: string[] = [];

    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({
        id: "exa",
        handler: () => {
          callOrder.push("exa");
          return Promise.resolve([{ title: "Exa", url: "https://exa.test", snippet: "ok" }]);
        },
      }),
      optionsSchema: exaSchema,
    });
    registry.registerSearch({
      ...makeSearchProvider({
        id: "tavily",
        handler: (input) => {
          callOrder.push("tavily");
          receivedTavilyOptions.push(input.options);
          return Promise.reject(new ProviderError("http_error", "tavily failed", 502));
        },
      }),
      optionsSchema: tavilySchema,
    });
    registry.registerSearch(
      makeSearchProvider({
        id: "duckduckgo",
        costTier: "free_keyless",
        handler: () => {
          callOrder.push("duckduckgo");
          return Promise.resolve([{ title: "DDG", url: "https://ddg.test", snippet: "ok" }]);
        },
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily", "duckduckgo"], cacheTtlMs: 0 }),
      registry,
    });

    // 隐式置顶：tavily 被提到队首并收到自身选项切片，失败后仍按默认顺序回退到 exa
    const prioritized = await mesh.search({
      query: "prioritize",
      maxResults: 5,
      mode: "fallback",
      providerOptions: { tavily: { search_depth: "basic", include_answer: true } },
    });
    expect(callOrder).toEqual(["tavily", "exa"]);
    expect(receivedTavilyOptions).toEqual([{ search_depth: "basic", include_answer: true }]);
    expect(prioritized.usedProviders).toEqual(["exa"]);

    // 显式 providers 优先于隐式置顶：不包含 tavily 时绝不会因 providerOptions 把 tavily 拉回
    callOrder.length = 0;
    const explicitWins = await mesh.search({
      query: "explicit-wins",
      maxResults: 5,
      mode: "fallback",
      providers: ["duckduckgo"],
      providerOptions: { tavily: { include_answer: true } },
    });
    expect(callOrder).toEqual(["duckduckgo"]);
    expect(explicitWins.usedProviders).toEqual(["duckduckgo"]);

    // 非法选项在 maxResults <= 0 时也必须快速失败
    await expect(
      mesh.search({
        query: "zero-bad",
        maxResults: 0,
        mode: "fallback",
        providerOptions: { ghost: { x: 1 } },
      }),
    ).rejects.toThrow(/provider_options.*ghost/);

    // 未声明 optionsSchema 的已注册源也不允许传选项
    await expect(
      mesh.search({
        query: "no-schema",
        maxResults: 5,
        mode: "fallback",
        providerOptions: { duckduckgo: { x: 1 } },
      }),
    ).rejects.toThrow(/duckduckgo.*provider_options/);

    // 未知键与原型污染键必须被拒绝
    await expect(
      mesh.search({
        query: "unknown-key",
        maxResults: 5,
        mode: "fallback",
        providerOptions: { tavily: { bogus_flag: true } },
      }),
    ).rejects.toThrow(/provider_options\.tavily/);

    const protoOptions = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
      string,
      Record<string, unknown>
    >;
    await expect(
      mesh.search({
        query: "proto-top",
        maxResults: 5,
        mode: "fallback",
        providerOptions: protoOptions,
      }),
    ).rejects.toThrow(/__proto__/);

    const nestedProto = JSON.parse('{"tavily":{"__proto__":{"polluted":true}}}') as Record<
      string,
      Record<string, unknown>
    >;
    await expect(
      mesh.search({
        query: "proto-nested",
        maxResults: 5,
        mode: "fallback",
        providerOptions: nestedProto,
      }),
    ).rejects.toThrow(/__proto__/);

    expect(mesh.getProviderOptionSchemas("search")).toEqual({
      exa: exaSchema,
      tavily: tavilySchema,
    });
    expect(mesh.getProviderOptionSchemas("fetch")).toEqual({});
  });

  it("mode=free 优先级高于 providers 与 providerOptions，pay_per_use 仍记 skipped_paid", async () => {
    const deepseekSearch = vi.fn(() =>
      Promise.resolve([{ title: "Paid", url: "https://paid.test", snippet: "nope" }]),
    );
    const deepseekFetch = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com",
        finalUrl: "https://example.com",
        title: "Paid Fetch",
        content: "nope",
      }),
    );
    const duckduckgo = vi.fn(() =>
      Promise.resolve([{ title: "Free", url: "https://free.test", snippet: "ok" }]),
    );
    const readability = vi.fn(() =>
      Promise.resolve({
        url: "https://example.com",
        finalUrl: "https://example.com",
        title: "Free Fetch",
        content: "free content",
      }),
    );

    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({
        id: "deepseek",
        costTier: "pay_per_use",
        handler: deepseekSearch,
      }),
      optionsSchema: z.object({ mode: z.string().optional() }).strict(),
    });
    registry.registerSearch(
      makeSearchProvider({ id: "duckduckgo", costTier: "free_keyless", handler: duckduckgo }),
    );
    registry.registerFetch({
      ...makeFetchProvider({
        id: "deepseek",
        costTier: "pay_per_use",
        handler: deepseekFetch,
      }),
      optionsSchema: z.object({ flag: z.boolean().optional() }).strict(),
    });
    registry.registerFetch(
      makeFetchProvider({ id: "readability", costTier: "free_keyless", handler: readability }),
    );

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["duckduckgo", "deepseek"],
        fetchOrder: ["readability", "deepseek"],
      }),
      registry,
    });

    // 显式 providers 把付费源放第一位仍须被 mode=free 拦截
    const freeSearchByProviders = await mesh.search({
      query: "cost-guard",
      maxResults: 5,
      mode: "free",
      providers: ["deepseek", "duckduckgo"],
      providerOptions: { deepseek: { mode: "fast" } },
    });
    expect(deepseekSearch).not.toHaveBeenCalled();
    expect(freeSearchByProviders.usedProviders).toEqual(["duckduckgo"]);
    expect(freeSearchByProviders.degraded).toEqual([
      { provider: "deepseek", reason: "skipped_paid" },
    ]);

    // 即使默认顺序中 free 源在前，providerOptions 隐式置顶付费源也仍须被 mode=free 拦截
    const freeFetchByOptions = await mesh.fetch({
      url: "https://example.com",
      format: "markdown",
      maxChars: 100,
      mode: "free",
      providerOptions: { deepseek: { flag: true } },
    });
    expect(deepseekFetch).not.toHaveBeenCalled();
    expect(freeFetchByOptions.usedProviders).toEqual(["readability"]);
    expect(freeFetchByOptions.degraded).toEqual([
      { provider: "deepseek", reason: "skipped_paid" },
    ]);
  });

  it("providerExtras 在 fallback/fuse/fetch 中按渠道分键、脱敏截断、空值省略并隔离缓存", async () => {
    let exaCalls = 0;
    let fetchCalls = 0;
    const exaSchema = z
      .object({
        summary: z.boolean().optional(),
        highlights: z.object({ max_chars: z.number().int().optional(), tag: z.string().optional() }).strict().optional(),
      })
      .strict();
    const firecrawlSchema = z
      .object({
        only_main_content: z.boolean().optional(),
      })
      .strict();

    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({
        id: "exa",
        handler: () => Promise.resolve([]),
      }),
      optionsSchema: exaSchema,
      resolvePolicy: () => ({ maxExtrasBytes: 180 }),
      search: (input) => {
        exaCalls += 1;
        if (input.query === "no-extras") {
          return Promise.resolve({
            items: [{ title: "Plain", url: "https://exa.test/plain", snippet: "ok" }],
            extras: { unused: undefined },
          });
        }
        return Promise.resolve({
          items: [{ title: "Exa Hit", url: "https://exa.test/hit", snippet: "exa snippet" }],
          extras: {
            summary: `token=sk-super-secret-key ${"a".repeat(220)}`,
            tags: ["alpha", "beta"],
          },
        });
      },
    });
    registry.registerSearch({
      ...makeSearchProvider({
        id: "tavily",
        handler: () => Promise.resolve([]),
      }),
      search: (input) => {
        if (input.query === "empty-fail") {
          return Promise.resolve({ items: [], extras: { answer: "must be dropped" } });
        }
        return Promise.resolve({
          items: [{ title: "Tavily Hit", url: "https://tavily.test/hit", snippet: "tv snippet" }],
          extras: { answer: "Direct answer with Bearer secret-xyz" },
        });
      },
    });
    registry.registerFetch({
      ...makeFetchProvider({
        id: "firecrawl",
        handler: (input) => {
          fetchCalls += 1;
          return Promise.resolve({
            url: input.url,
            finalUrl: input.url,
            title: "FC",
            content: "body text",
            ...(input.options?.["only_main_content"] === true
              ? { extras: { metadata: { author: "Alice", token: "sk-super-secret-key" } } }
              : { extras: {} }),
          });
        },
      }),
      optionsSchema: firecrawlSchema,
    });

    const mesh = new SearchMesh({
      config: createConfig({
        searchOrder: ["exa", "tavily"],
        fetchOrder: ["firecrawl"],
        fuseMaxProviders: 2,
      }),
      registry,
    });

    // 无 extras 或仅 undefined 时省略 providerExtras 字段
    const noExtras = await mesh.search({
      query: "no-extras",
      maxResults: 5,
      mode: "fallback",
    });
    expect("providerExtras" in noExtras).toBe(false);

    // 过滤后为空结果的批次不得泄漏其 extras
    const emptyWithExtras = await mesh.search({
      query: "empty-fail",
      maxResults: 5,
      mode: "fallback",
      providers: ["tavily"],
    });
    expect(emptyWithExtras.usedProviders).toEqual([]);
    expect(emptyWithExtras.degraded).toEqual([{ provider: "tavily", reason: "empty_results" }]);
    expect("providerExtras" in emptyWithExtras).toBe(false);

    // fuse 模式多源并存，各自脱敏并受各自 maxExtrasBytes 上限约束
    const fused = await mesh.search({
      query: "fuse-extras",
      maxResults: 5,
      mode: "fuse",
      providerOptions: {
        exa: { highlights: { tag: "x", max_chars: 100 }, summary: true },
      },
    });
    expect(fused.usedProviders).toEqual(["exa", "tavily"]);
    expect(fused.providerExtras?.["tavily"]).toEqual({
      answer: "Direct answer with Bearer [REDACTED]",
    });
    expect(fused.providerExtras?.["exa"]?.["extras_truncated"]).toBe(true);
    expect(JSON.stringify(fused.providerExtras)).not.toContain("sk-super-secret-key");
    expect(JSON.stringify(fused.providerExtras)).not.toContain("secret-xyz");
    expect(
      Buffer.byteLength(JSON.stringify(fused.providerExtras?.["exa"]), "utf8"),
    ).toBeLessThanOrEqual(180);

    // 篡改返回值不会污染内部缓存
    if (fused.providerExtras?.["tavily"] !== undefined) {
      fused.providerExtras["tavily"]["answer"] = "MUTATED";
    }

    // 仅键序不同应命中同一缓存
    const fusedHit = await mesh.search({
      query: "fuse-extras",
      maxResults: 5,
      mode: "fuse",
      providerOptions: {
        exa: { summary: true, highlights: { max_chars: 100, tag: "x" } },
      },
    });
    expect(fusedHit.cacheHit).toBe(true);
    expect(exaCalls).toBe(2);
    expect(fusedHit.providerExtras?.["tavily"]).toEqual({
      answer: "Direct answer with Bearer [REDACTED]",
    });

    // 显式 providers 与省略 providers 不共享缓存，但归一化后相同 providers 共享缓存
    const scopedFirst = await mesh.search({
      query: "fuse-extras",
      maxResults: 5,
      mode: "fuse",
      providers: [" EXA ", "exa"],
      providerOptions: {
        exa: { summary: true, highlights: { max_chars: 100, tag: "x" } },
      },
    });
    expect(scopedFirst.cacheHit).toBe(false);
    expect(scopedFirst.usedProviders).toEqual(["exa"]);

    const scopedHit = await mesh.search({
      query: "fuse-extras",
      maxResults: 5,
      mode: "fuse",
      providers: ["exa"],
      providerOptions: {
        exa: { highlights: { tag: "x", max_chars: 100 }, summary: true },
      },
    });
    expect(scopedHit.cacheHit).toBe(true);

    // fetch extras：无内容省略，有内容脱敏且不同选项不串缓存
    const fetchPlain = await mesh.fetch({
      url: "https://example.com/doc",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
    });
    expect("providerExtras" in fetchPlain).toBe(false);
    expect(fetchCalls).toBe(1);

    const fetchWithExtras = await mesh.fetch({
      url: "https://example.com/doc",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: { firecrawl: { only_main_content: true } },
    });
    expect(fetchWithExtras.cacheHit).toBe(false);
    expect(fetchCalls).toBe(2);
    expect(fetchWithExtras.providerExtras).toEqual({
      firecrawl: { metadata: { author: "Alice", token: "[REDACTED]" } },
    });
    const metadata = fetchWithExtras.providerExtras?.["firecrawl"]?.["metadata"] as Record<
      string,
      unknown
    >;
    metadata["author"] = "TAMPERED";

    const fetchCached = await mesh.fetch({
      url: "https://example.com/doc",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: { firecrawl: { only_main_content: true } },
    });
    expect(fetchCached.cacheHit).toBe(true);
    expect(fetchCalls).toBe(2);
    expect(fetchCached.providerExtras).toEqual({
      firecrawl: { metadata: { author: "Alice", token: "[REDACTED]" } },
    });
  });

  it("getProvidersStatus 输出深拷贝后的 capabilities 并在未声明或全空时省略", () => {
    const options = ["search_depth"];
    const extras = ["answer"];
    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({ id: "tavily", handler: () => Promise.resolve([]) }),
      capabilities: { options, extras, defaults: ["include_answer"] },
    });
    registry.registerSearch({
      ...makeSearchProvider({ id: "duckduckgo", handler: () => Promise.resolve([]) }),
      capabilities: { options: [], extras: [], defaults: [] },
    });
    registry.registerFetch(
      makeFetchProvider({
        id: "readability",
        handler: (input) =>
          Promise.resolve({ url: input.url, finalUrl: input.url, title: "", content: "" }),
      }),
    );

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["tavily", "duckduckgo"], fetchOrder: ["readability"] }),
      registry,
    });

    const statuses = mesh.getProvidersStatus();
    const tavilyStatus = statuses.find((s) => s.id === "tavily");
    expect(tavilyStatus?.capabilities).toEqual({
      options: ["search_depth"],
      extras: ["answer"],
      defaults: ["include_answer"],
    });

    const returnedOptions = tavilyStatus?.capabilities?.options as string[];
    returnedOptions.push("mutated");
    expect(mesh.getProvidersStatus("search")[0]?.capabilities?.options).toEqual(["search_depth"]);

    const ddgStatus = statuses.find((s) => s.id === "duckduckgo");
    const readabilityStatus = statuses.find((s) => s.id === "readability");
    expect("capabilities" in required(ddgStatus)).toBe(false);
    expect("capabilities" in required(readabilityStatus)).toBe(false);
  });

  it("providerExtras.items 与过滤/截断后的 results URL 对齐，且不因丢弃项误触字节截断", async () => {
    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({ id: "exa", handler: () => Promise.resolve([]) }),
      resolvePolicy: () => ({ maxExtrasBytes: 180 }),
      search: (input) => {
        if (input.query === "partial-empty-title") {
          return Promise.resolve({
            items: [
              { title: "Keep 1", url: "https://keep.example.com/1/?utm_source=x", snippet: "s1" },
              { title: "   ", url: "https://drop-empty.example.com/2", snippet: "s2" },
              { title: "Keep 2", url: "https://keep.example.com/3", snippet: "s3" },
            ],
            extras: {
              items: [
                { url: "https://keep.example.com/1", summary: "ok1" },
                { url: "https://drop-empty.example.com/2", summary: "x".repeat(400) },
                { url: "https://keep.example.com/3", summary: "ok3" },
              ],
            },
          });
        }
        if (input.query === "domain-filter") {
          return Promise.resolve({
            items: [
              { title: "Allowed", url: "https://allowed.example.com/doc", snippet: "ok" },
              { title: "Blocked", url: "https://blocked.example.com/doc", snippet: "no" },
            ],
            extras: {
              answer: "keep-answer",
              items: [{ url: "https://blocked.example.com/doc", summary: "must-drop" }],
            },
          });
        }
        if (input.query === "omit-empty-provider") {
          return Promise.resolve({
            items: [
              { title: "Allowed", url: "https://allowed.example.com/only", snippet: "ok" },
              { title: "Blocked", url: "https://blocked.example.com/only", snippet: "no" },
            ],
            extras: {
              items: [{ url: "https://blocked.example.com/only", summary: "must-drop" }],
            },
          });
        }
        // fuse / fallback maxResults 截断场景
        return Promise.resolve({
          items: [
            { title: "Shared", url: "https://shared.example.com/page/?utm_medium=a", snippet: "e0" },
            { title: "Exa Second", url: "https://exa-only.example.com/2", snippet: "e1" },
          ],
          extras: {
            items: [
              { url: "https://shared.example.com/page", summary: "exa-shared" },
              { url: "https://exa-only.example.com/2", summary: "x".repeat(400) },
            ],
          },
        });
      },
    });
    registry.registerSearch({
      ...makeSearchProvider({ id: "tavily", handler: () => Promise.resolve([]) }),
      search: () =>
        Promise.resolve({
          items: [
            { title: "Shared From Tavily", url: "https://shared.example.com/page/", snippet: "t0" },
            { title: "Tavily Second", url: "https://tavily-only.example.com/2", snippet: "t1" },
          ],
          extras: {
            items: [
              { url: "https://shared.example.com/page", summary: "tavily-shared" },
              { url: "https://tavily-only.example.com/2", summary: "tavily-drop" },
            ],
          },
        }),
    });

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily"], fuseMaxProviders: 2 }),
      registry,
    });

    const partial = await mesh.search({
      query: "partial-empty-title",
      maxResults: 5,
      mode: "fallback",
      providers: ["exa"],
    });
    expect(partial.results.map((r) => r.url)).toEqual([
      "https://keep.example.com/1/?utm_source=x",
      "https://keep.example.com/3",
    ]);
    expect(partial.providerExtras?.["exa"]).toEqual({
      items: [
        { url: "https://keep.example.com/1", summary: "ok1" },
        { url: "https://keep.example.com/3", summary: "ok3" },
      ],
    });
    expect("extras_truncated" in (partial.providerExtras?.["exa"] ?? {})).toBe(false);

    const domainFiltered = await mesh.search({
      query: "domain-filter",
      maxResults: 5,
      mode: "fallback",
      providers: ["exa"],
      includeDomains: ["allowed.example.com"],
    });
    expect(domainFiltered.results.map((r) => r.url)).toEqual(["https://allowed.example.com/doc"]);
    expect(domainFiltered.providerExtras?.["exa"]).toEqual({ answer: "keep-answer" });
    expect("items" in (domainFiltered.providerExtras?.["exa"] ?? {})).toBe(false);

    const omittedProvider = await mesh.search({
      query: "omit-empty-provider",
      maxResults: 5,
      mode: "fallback",
      providers: ["exa"],
      excludeDomains: ["blocked.example.com"],
    });
    expect(omittedProvider.results.map((r) => r.url)).toEqual(["https://allowed.example.com/only"]);
    expect("providerExtras" in omittedProvider).toBe(false);

    const fallbackSliced = await mesh.search({
      query: "slice-fallback",
      maxResults: 1,
      mode: "fallback",
      providers: ["exa"],
    });
    expect(fallbackSliced.results).toHaveLength(1);
    expect(fallbackSliced.providerExtras?.["exa"]).toEqual({
      items: [{ url: "https://shared.example.com/page", summary: "exa-shared" }],
    });
    expect("extras_truncated" in (fallbackSliced.providerExtras?.["exa"] ?? {})).toBe(false);

    // fuse 模式：URL 在最终结果中以 exa 为主代表时，仍保留 tavily 对同一归一化 URL 的 extras，同时裁掉未入围项
    const fusedTrimmed = await mesh.search({
      query: "slice-fuse",
      maxResults: 1,
      mode: "fuse",
    });
    expect(fusedTrimmed.results).toHaveLength(1);
    expect(fusedTrimmed.results[0]?.provider).toBe("exa");
    expect(fusedTrimmed.providerExtras).toEqual({
      exa: { items: [{ url: "https://shared.example.com/page", summary: "exa-shared" }] },
      tavily: { items: [{ url: "https://shared.example.com/page", summary: "tavily-shared" }] },
    });
  });

  it("未传 providers 时缓存键保留 providerOptions 声明顺序，且与显式 providers 隔离并忽略内部 undefined 属性", async () => {
    const searchOrder: string[] = [];
    const fetchOrder: string[] = [];
    const searchOptSchema = z
      .object({
        flag: z.boolean().optional(),
        note: z.string().optional(),
      })
      .strict();
    const fetchOptSchema = z
      .object({
        flag: z.boolean().optional(),
        note: z.string().optional(),
      })
      .strict();

    const registry = new ProviderRegistry();
    registry.registerSearch({
      ...makeSearchProvider({
        id: "exa",
        handler: () => {
          searchOrder.push("exa");
          return Promise.resolve([{ title: "Exa", url: "https://exa.test/1", snippet: "e" }]);
        },
      }),
      optionsSchema: searchOptSchema,
    });
    registry.registerSearch({
      ...makeSearchProvider({
        id: "tavily",
        handler: () => {
          searchOrder.push("tavily");
          return Promise.resolve([{ title: "Tavily", url: "https://tavily.test/1", snippet: "t" }]);
        },
      }),
      optionsSchema: searchOptSchema,
    });
    registry.registerFetch({
      ...makeFetchProvider({
        id: "firecrawl",
        handler: (input) => {
          fetchOrder.push("firecrawl");
          return Promise.resolve({ url: input.url, finalUrl: input.url, title: "FC", content: "fc" });
        },
      }),
      optionsSchema: fetchOptSchema,
    });
    registry.registerFetch({
      ...makeFetchProvider({
        id: "jina",
        handler: (input) => {
          fetchOrder.push("jina");
          return Promise.resolve({ url: input.url, finalUrl: input.url, title: "JN", content: "jn" });
        },
      }),
      optionsSchema: fetchOptSchema,
    });

    const mesh = new SearchMesh({
      config: createConfig({ searchOrder: ["exa", "tavily"], fetchOrder: ["firecrawl", "jina"] }),
      registry,
    });

    const s1 = await mesh.search({
      query: "order-test",
      maxResults: 3,
      mode: "fallback",
      providerOptions: {
        tavily: { flag: true, note: "tv" },
        exa: { flag: false, note: undefined },
      },
    });
    expect(s1.usedProviders).toEqual(["tavily"]);
    expect(s1.cacheHit).toBe(false);

    // 内部键重排 + 显式 undefined 属性应命中同一缓存
    const s1Hit = await mesh.search({
      query: "order-test",
      maxResults: 3,
      mode: "fallback",
      providerOptions: {
        tavily: { note: "tv", flag: true },
        exa: { flag: false },
      },
    });
    expect(s1Hit.cacheHit).toBe(true);
    expect(searchOrder).toEqual(["tavily"]);

    // 反转多源声明顺序必须未命中缓存，并优先调用 exa
    const s2 = await mesh.search({
      query: "order-test",
      maxResults: 3,
      mode: "fallback",
      providerOptions: {
        exa: { flag: false },
        tavily: { flag: true, note: "tv" },
      },
    });
    expect(s2.cacheHit).toBe(false);
    expect(s2.usedProviders).toEqual(["exa"]);
    expect(searchOrder).toEqual(["tavily", "exa"]);

    // 省略 providers 与显式 providers 即使选项相同也保持隔离
    const sExplicit = await mesh.search({
      query: "order-test",
      maxResults: 3,
      mode: "fallback",
      providers: ["tavily"],
      providerOptions: { tavily: { flag: true, note: "tv" } },
    });
    const sImplicit = await mesh.search({
      query: "order-test",
      maxResults: 3,
      mode: "fallback",
      providerOptions: { tavily: { flag: true, note: "tv" } },
    });
    expect(sExplicit.cacheHit).toBe(false);
    expect(sImplicit.cacheHit).toBe(false);
    expect(searchOrder).toEqual(["tavily", "exa", "tavily", "tavily"]);

    // fetch 侧同样保留声明顺序、忽略内部 undefined 并与显式 providers 隔离
    const f1 = await mesh.fetch({
      url: "https://example.com/order",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: {
        jina: { flag: true, note: "jn" },
        firecrawl: { flag: false, note: undefined },
      },
    });
    expect(f1.usedProviders).toEqual(["jina"]);
    expect(f1.cacheHit).toBe(false);

    const f1Hit = await mesh.fetch({
      url: "https://example.com/order",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: {
        jina: { note: "jn", flag: true },
        firecrawl: { flag: false },
      },
    });
    expect(f1Hit.cacheHit).toBe(true);
    expect(fetchOrder).toEqual(["jina"]);

    const f2 = await mesh.fetch({
      url: "https://example.com/order",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: {
        firecrawl: { flag: false },
        jina: { flag: true, note: "jn" },
      },
    });
    expect(f2.cacheHit).toBe(false);
    expect(f2.usedProviders).toEqual(["firecrawl"]);
    expect(fetchOrder).toEqual(["jina", "firecrawl"]);

    const fExplicit = await mesh.fetch({
      url: "https://example.com/order",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providers: ["jina"],
      providerOptions: { jina: { flag: true, note: "jn" } },
    });
    const fImplicit = await mesh.fetch({
      url: "https://example.com/order",
      format: "markdown",
      maxChars: 100,
      mode: "fallback",
      providerOptions: { jina: { flag: true, note: "jn" } },
    });
    expect(fExplicit.cacheHit).toBe(false);
    expect(fImplicit.cacheHit).toBe(false);
    expect(fetchOrder).toEqual(["jina", "firecrawl", "jina", "jina"]);
  });
});

it("Search 和 Fetch 同名时隔离限流与熔断", async () => {
  const registry = new ProviderRegistry();
  registry.registerSearch(makeSearchProvider({
    id: "deepseek", qps: 1, handler: () => Promise.reject(new Error("offline")),
  }));
  registry.registerFetch(makeFetchProvider({
    id: "deepseek", qps: 1, handler: ({ url }) =>
      Promise.resolve({ url, finalUrl: url, title: "ok", content: "ok" }),
  }));
  const mesh = new SearchMesh({ config: createConfig(), registry, now: () => 0, failureThreshold: 1 });
  await mesh.search({ query: "q", mode: "fallback", maxResults: 1 });
  expect(mesh.getProvidersStatus("search")[0]?.circuitState).toBe("open");
  expect(mesh.getProvidersStatus("fetch")[0]?.circuitState).toBe("closed");
  const fetched = await mesh.fetch({ url: "https://example.com", mode: "fallback", format: "text", maxChars: 100 });
  expect(fetched.usedProviders).toEqual(["deepseek"]);
});

it.each([
  [10_000, undefined, 10_000, 4000, 16_384],
  [10_000, 200_000, 120_000, 32_000, 65_536],
  [150_000, 200_000, 150_000, 32_000, 65_536],
] as const)("环境 %i 与策略 %s 共同约束单次超时和脱敏载荷", async (requestTimeoutMs, hint, timeout, chars, bytes) => {
  vi.useFakeTimers();
  try {
    const registry = new ProviderRegistry();
    const value = "x".repeat(chars - 7) + "sk-super-secret-key";
    registry.registerSearch({
      ...makeSearchProvider({ id: "exa", handler: () => Promise.resolve([]) }),
      resolvePolicy: () => hint === undefined ? {} : { timeoutMs: hint, maxExtrasBytes: 100_000 },
      search: ({ query }, { signal }) => {
        vi.advanceTimersByTime(timeout - 1);
        expect(signal.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
        return Promise.resolve({
          items: [{ title: "ok", url: "https://example.com", snippet: "hit" }],
          extras: query === "single" ? { value } : { fields: Array<string>(6).fill("x".repeat(chars)) },
        });
      },
    });
    const mesh = new SearchMesh({ registry, config: createConfig({ requestTimeoutMs }) });
    const search = (query: string) => mesh.search({ query, maxResults: 1, mode: "fallback" });
    const single = (await search("single")).providerExtras?.["exa"]?.["value"];
    expect(single).toHaveLength(chars);
    expect(single).not.toContain("sk-");
    const many = (await search("many")).providerExtras?.["exa"];
    expect(many?.["extras_truncated"]).toBe(true);
    const size = Buffer.byteLength(JSON.stringify(many));
    expect(size).toBeLessThanOrEqual(bytes);
    expect(size).toBeGreaterThan(bytes / 2);
  } finally {
    vi.useRealTimers();
  }
});
