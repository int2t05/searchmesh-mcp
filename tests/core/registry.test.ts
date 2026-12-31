import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "../../src/core/registry.js";
import type { FetchProvider, SearchProvider } from "../../src/core/types.js";

function makeSearchProvider(id: string): SearchProvider {
  return {
    id,
    kind: "search",
    costTier: "free_key",
    defaultRateLimitQps: 5,
    isConfigured: () => true,
    search: () => Promise.resolve({ items: [] }),
  };
}

function makeFetchProvider(id: string): FetchProvider {
  return {
    id,
    kind: "fetch",
    costTier: "free_keyless",
    defaultRateLimitQps: 2,
    isConfigured: () => true,
    fetch: (input) =>
      Promise.resolve({
        url: input.url,
        finalUrl: input.url,
        title: id,
        content: "",
      }),
  };
}

describe("ProviderRegistry", () => {
  it("按指定顺序返回 Provider，去重并将未列出项按注册顺序追加末尾", () => {
    const registry = new ProviderRegistry();
    registry.registerSearch(makeSearchProvider("exa"));
    registry.registerSearch(makeSearchProvider("tavily"));
    registry.registerSearch(makeSearchProvider("brave"));
    registry.registerSearch(makeSearchProvider("searxng"));

    expect(registry.listSearch().map((p) => p.id)).toEqual(["exa", "tavily", "brave", "searxng"]);
    expect(
      registry.listSearch(["brave", "missing", "brave", "exa"]).map((p) => p.id),
    ).toEqual(["brave", "exa", "tavily", "searxng"]);
  });

  it("重复注册同 id 覆盖旧实现，且 search/fetch 注册表彼此隔离", () => {
    const registry = new ProviderRegistry();
    const first = makeSearchProvider("exa");
    const replacement = { ...makeSearchProvider("exa"), defaultRateLimitQps: 9 };
    registry.registerSearch(first);
    registry.registerSearch(replacement);
    registry.registerFetch(makeFetchProvider("exa"));

    expect(registry.listSearch()).toEqual([replacement]);
    expect(registry.listSearch()[0]?.defaultRateLimitQps).toBe(9);
    expect(registry.listFetch(["exa", "exa"]).map((p) => p.id)).toEqual(["exa"]);
    expect(registry.listFetch()[0]?.kind).toBe("fetch");
    expect(registry.listSearch(["unknown"])).toEqual([replacement]);
    expect(registry.listFetch(["unknown"]).map((p) => p.id)).toEqual(["exa"]);
  });
});
