import { describe, expect, it } from "vitest";
import {
  assertNoCredentialLeak,
  selectConfiguredLiveTargets,
  validateLiveToolResponse,
} from "../../scripts/smoke-live.mjs";

const secret = "abc+/= xyz";
const validSearchPayload = {
  used_providers: ["exa"],
  results: [
    {
      title: "Example Domain",
      url: "https://example.com/",
      snippet: "Example snippet",
      provider: "exa",
    },
  ],
  degraded: [],
  cache_hit: false,
};
const validFetchPayload = {
  used_providers: ["jina"],
  url: "https://example.com/",
  final_url: "https://example.com/",
  title: "Example Domain",
  content: "Example content",
  truncated: false,
  degraded: [],
  cache_hit: false,
};

function validateSearch(payload: unknown): void {
  validateLiveToolResponse("search", "exa", payload, [secret]);
}

describe("smoke:live 离线纯逻辑", () => {
  it("仅选择已配置凭证的渠道，过滤器不能启用无凭证渠道", () => {
    expect(selectConfiguredLiveTargets({})).toEqual([]);
    expect(selectConfiguredLiveTargets({ EXA_API_KEY: " ", SEARXNG_BASE_URL: "https://u:p@host" })).toEqual([]);
    expect(selectConfiguredLiveTargets({ SEARXNG_BASE_URL: "https://host?q=1" })).toEqual([]);
    const env = { EXA_API_KEY: "a", DEEPSEEK_API_KEY: "b", SEARXNG_BASE_URL: "https://host" };
    expect(selectConfiguredLiveTargets(env)).toEqual([
      { kind: "search", providerId: "exa" },
      { kind: "search", providerId: "deepseek" },
      { kind: "search", providerId: "searxng" },
      { kind: "fetch", providerId: "deepseek" },
    ]);
    expect(selectConfiguredLiveTargets({ ...env, SMOKE_LIVE_PROVIDERS: " EXA, jina" })).toEqual([
      { kind: "search", providerId: "exa" },
    ]);
    expect(selectConfiguredLiveTargets({ ...env, SMOKE_LIVE_PROVIDERS: " , " })).toEqual([]);
  });

  it("接受合规搜索、抓取与合法脱敏 Bearer [REDACTED] 文本", () => {
    validateSearch({
      ...validSearchPayload,
      provider_extras: { exa: { note: "Bearer [REDACTED] and (Bearer [REDACTED])" } },
    });
    validateLiveToolResponse("fetch", "jina", validFetchPayload, []);
    // 模拟真实 main() 解包前对原始字符串值的校验（避免二次 JSON 转义误报）。
    assertNoCredentialLeak({ note: JSON.stringify({ note: "Bearer [REDACTED]" }) }, [secret]);
  });

  it("拒绝缺失必填字段、多源混用、错误 provider 或空结果", () => {
    for (const value of [
      null,
      { ...validSearchPayload, used_providers: ["exa", "brave"] },
      { ...validSearchPayload, used_providers: ["brave"] },
      { ...validSearchPayload, results: [] },
      { ...validSearchPayload, results: [{}] },
      { ...validSearchPayload, results: [{ ...validSearchPayload.results[0], provider: "brave" }] },
      { ...validSearchPayload, degraded: "bad" },
      { ...validSearchPayload, cache_hit: "false" },
    ]) {
      expect(() => { validateSearch(value); }).toThrow();
    }
    expect(() => {
      validateLiveToolResponse("fetch", "jina", { ...validFetchPayload, content: " " }, []);
    }).toThrow();
    expect(() => {
      validateLiveToolResponse("fetch", "jina", { used_providers: ["jina"], content: "ok" }, []);
    }).toThrow();
  });

  it("拒绝空扩展、非扩展渠道返回扩展、危险键、敏感键与超字节预算", () => {
    const protoPayload = JSON.parse('{"exa":{"__proto__":{"polluted":true}}}') as unknown;
    for (const extras of [
      null,
      [],
      "x",
      { jina: { a: 1 } },
      { exa: {} },
      { exa: [] },
      protoPayload,
      { exa: { nested: { api_key: "unknown" } } },
      { exa: { nested: { x_subscription_token: "unknown" } } },
      { exa: { nested: { client_secret: "unknown" } } },
      { exa: { nested: { refresh_token: "unknown" } } },
      { exa: { nested: { "set-cookie": "sid=1" } } },
      { exa: { text: "字".repeat(6000) } },
    ]) {
      expect(() => { validateSearch({ ...validSearchPayload, provider_extras: extras }); }).toThrow("INVALID_EXTRAS");
    }
    expect(() => {
      validateLiveToolResponse(
        "search",
        "duckduckgo",
        {
          ...validSearchPayload,
          used_providers: ["duckduckgo"],
          results: [{ ...validSearchPayload.results[0], provider: "duckduckgo" }],
          provider_extras: { duckduckgo: { note: "unexpected" } },
        },
        [],
      );
    }).toThrow("INVALID_EXTRAS");
  });

  it("拦截原文、URL 编码、转义换行 Bearer 与常见认证头泄漏", () => {
    for (const note of [
      secret,
      encodeURIComponent(secret),
      "abc%2b%2f%3d+xyz",
      "Bearer unknown",
      "Bearer\nunknown",
      "Bearer\runknown",
      "Authorization: Basic dXNlcjpwYXNz",
      "x-api-key: raw-key",
      "x-subscription-token: brave-raw",
    ]) {
      expect(() => {
        validateSearch({ ...validSearchPayload, degraded: [{ note }] });
      }).toThrow("CREDENTIAL_LEAK");
    }
  });
});
