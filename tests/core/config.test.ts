import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/core/config.js";
import {
  DEFAULT_CONFIG_VALUES,
  DEFAULT_FETCH_ORDER,
  DEFAULT_SEARCH_ORDER,
} from "../../src/core/types.js";

describe("loadConfig", () => {
  it("空环境回退全部默认值并省略可选密钥字段", () => {
    const config = loadConfig({});

    expect(config.searchOrder).toEqual(DEFAULT_SEARCH_ORDER);
    expect(config.fetchOrder).toEqual(DEFAULT_FETCH_ORDER);
    expect(config.requestTimeoutMs).toBe(DEFAULT_CONFIG_VALUES.requestTimeoutMs);
    expect(config.fuseMaxProviders).toBe(DEFAULT_CONFIG_VALUES.fuseMaxProviders);
    expect(config.cacheTtlMs).toBe(DEFAULT_CONFIG_VALUES.cacheTtlMs);
    expect(config.cacheMaxEntries).toBe(DEFAULT_CONFIG_VALUES.cacheMaxEntries);
    expect(config.maxFetchBytes).toBe(DEFAULT_CONFIG_VALUES.maxFetchBytes);
    expect(config.secrets).toEqual([]);
    expect("exaApiKey" in config).toBe(false);
    expect("tavilyApiKey" in config).toBe(false);
    expect("braveApiKey" in config).toBe(false);
    expect("deepseekApiKey" in config).toBe(false);
    expect("firecrawlApiKey" in config).toBe(false);
    expect("jinaApiKey" in config).toBe(false);
    expect("searxngBaseUrl" in config).toBe(false);
  });

  it("忽略纯空白值并去重收集所有非空 API Key 作为 secrets", () => {
    const config = loadConfig({
      EXA_API_KEY: "  exa-secret  ",
      TAVILY_API_KEY: "   ",
      BRAVE_API_KEY: "",
      DEEPSEEK_API_KEY: "ds-secret",
      FIRECRAWL_API_KEY: "ds-secret",
      JINA_API_KEY: "jina-secret",
      SEARXNG_BASE_URL: "https://searx.example.com/path///",
    });

    expect(config.exaApiKey).toBe("exa-secret");
    expect("tavilyApiKey" in config).toBe(false);
    expect("braveApiKey" in config).toBe(false);
    expect(config.deepseekApiKey).toBe("ds-secret");
    expect(config.firecrawlApiKey).toBe("ds-secret");
    expect(config.jinaApiKey).toBe("jina-secret");
    expect(config.searxngBaseUrl).toBe("https://searx.example.com/path");
    expect(config.secrets).toEqual(["exa-secret", "ds-secret", "jina-secret"]);
  });

  it("SEARXNG_BASE_URL 仅接受无凭证、无 query/hash 的 http/https 协议，非法值视为未配置", () => {
    expect("searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "ftp://searx.local" })).toBe(false);
    expect("searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "javascript:alert(1)" })).toBe(false);
    expect("searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "not a url" })).toBe(false);
    expect(
      "searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "https://user:pass@searx.local" }),
    ).toBe(false);
    expect("searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "https://token@searx.local" })).toBe(
      false,
    );
    expect(
      "searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "https://searx.local?format=json" }),
    ).toBe(false);
    expect("searxngBaseUrl" in loadConfig({ SEARXNG_BASE_URL: "https://searx.local#frag" })).toBe(
      false,
    );
    expect(loadConfig({ SEARXNG_BASE_URL: "http://127.0.0.1:8080/" }).searxngBaseUrl).toBe(
      "http://127.0.0.1:8080",
    );
  });

  it("自定义顺序支持逗号分隔、去空白、转小写与去重", () => {
    const config = loadConfig({
      SEARCHMESH_SEARCH_ORDER: " Brave , ,EXA, brave , searxng ",
      SEARCHMESH_FETCH_ORDER: "   , ",
    });

    expect(config.searchOrder).toEqual(["brave", "exa", "searxng"]);
    expect(config.fetchOrder).toEqual(DEFAULT_FETCH_ORDER);
  });

  it("数值配置严格校验范围，非法或越界值回退默认", () => {
    const valid = loadConfig({
      SEARCHMESH_REQUEST_TIMEOUT_MS: "15000",
      SEARCHMESH_FUSE_MAX_PROVIDERS: "4",
      SEARCHMESH_CACHE_TTL_MS: "0",
      SEARCHMESH_CACHE_MAX_ENTRIES: "0",
      SEARCHMESH_MAX_FETCH_BYTES: "1024",
    });

    expect(valid.requestTimeoutMs).toBe(15_000);
    expect(valid.fuseMaxProviders).toBe(4);
    expect(valid.cacheTtlMs).toBe(0);
    expect(valid.cacheMaxEntries).toBe(0);
    expect(valid.maxFetchBytes).toBe(1024);

    const invalid = loadConfig({
      SEARCHMESH_REQUEST_TIMEOUT_MS: "0",
      SEARCHMESH_FUSE_MAX_PROVIDERS: "-2",
      SEARCHMESH_CACHE_TTL_MS: "12.5",
      SEARCHMESH_CACHE_MAX_ENTRIES: "100abc",
      SEARCHMESH_MAX_FETCH_BYTES: "NaN",
    });

    expect(invalid.requestTimeoutMs).toBe(DEFAULT_CONFIG_VALUES.requestTimeoutMs);
    expect(invalid.fuseMaxProviders).toBe(DEFAULT_CONFIG_VALUES.fuseMaxProviders);
    expect(invalid.cacheTtlMs).toBe(DEFAULT_CONFIG_VALUES.cacheTtlMs);
    expect(invalid.cacheMaxEntries).toBe(DEFAULT_CONFIG_VALUES.cacheMaxEntries);
    expect(invalid.maxFetchBytes).toBe(DEFAULT_CONFIG_VALUES.maxFetchBytes);
  });
});
