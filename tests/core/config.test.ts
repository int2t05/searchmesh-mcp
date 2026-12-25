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
    expect("proxy" in config).toBe(false);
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

  it("解析代理环境变量时大写优先、空白回退小写，并在协议缺失时回退 ALL_PROXY", () => {
    const upperWins = loadConfig({
      HTTP_PROXY: "http://upper-http.local:8080",
      http_proxy: "http://lower-http.local:8080",
      HTTPS_PROXY: "   ",
      https_proxy: "https://lower-https.local:8443",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "ignored.local",
    });
    expect(upperWins.proxy).toEqual({
      httpProxy: "http://upper-http.local:8080",
      httpsProxy: "https://lower-https.local:8443",
      noProxy: "localhost,127.0.0.1",
    });

    const allFallback = loadConfig({
      HTTP_PROXY: "http://only-http.local:8080",
      all_proxy: "http://all-proxy.local:9090",
      no_proxy: "127.0.0.0/8,.internal",
    });
    expect(allFallback.proxy).toEqual({
      httpProxy: "http://only-http.local:8080",
      httpsProxy: "http://all-proxy.local:9090",
      noProxy: "127.0.0.0/8,.internal",
    });

    const allOnly = loadConfig({
      ALL_PROXY: "http://upper-all.local:9090",
      all_proxy: "http://lower-all.local:9090",
    });
    expect(allOnly.proxy).toEqual({
      httpProxy: "http://upper-all.local:9090",
      httpsProxy: "http://upper-all.local:9090",
    });
    expect("noProxy" in (allOnly.proxy ?? {})).toBe(false);
  });

  it("静默忽略 socks5 等非 http/https 协议与非法代理 URL，且仅有 NO_PROXY 时不写入 proxy", () => {
    expect(
      "proxy" in
        loadConfig({
          HTTP_PROXY: "socks5://127.0.0.1:1080",
          HTTPS_PROXY: "not a url",
          ALL_PROXY: "socks5h://127.0.0.1:1081",
          NO_PROXY: "localhost",
        }),
    ).toBe(false);

    const partialFallback = loadConfig({
      HTTP_PROXY: "socks5://127.0.0.1:1080",
      ALL_PROXY: "http://valid-all.local:8080",
    });
    expect(partialFallback.proxy).toEqual({
      httpProxy: "http://valid-all.local:8080",
      httpsProxy: "http://valid-all.local:8080",
    });
  });

  it("将代理 URL 内嵌凭证的原文与解码值收集进 secrets，防止泄露", () => {
    const config = loadConfig({
      HTTP_PROXY: "http://alice%3A1:p%40ss@proxy.local:8080",
      HTTPS_PROXY: "https://bob:secret-plain@proxy.local:8443",
    });

    expect(config.secrets).toContain("alice%3A1");
    expect(config.secrets).toContain("alice:1");
    expect(config.secrets).toContain("p%40ss");
    expect(config.secrets).toContain("p@ss");
    expect(config.secrets).toContain("bob");
    expect(config.secrets).toContain("secret-plain");
  });
});
