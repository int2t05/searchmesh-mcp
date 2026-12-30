import { expect, it } from "vitest";
import { selectConfiguredLiveTargets, validateLiveToolResponse } from "../../scripts/smoke-live.mjs";

it("仅选择已配置的渠道，过滤器不能启用无凭证渠道", () => {
  expect(selectConfiguredLiveTargets({})).toEqual([]);
  expect(selectConfiguredLiveTargets({ EXA_API_KEY: " ", SEARXNG_BASE_URL: "https://u:p@host" })).toEqual([]);
  const env = { EXA_API_KEY: "a", DEEPSEEK_API_KEY: "b", SEARXNG_BASE_URL: "https://host" };
  expect(selectConfiguredLiveTargets(env)).toEqual([
    { kind: "search", providerId: "exa" },
    { kind: "search", providerId: "deepseek" },
    { kind: "search", providerId: "searxng" },
    { kind: "fetch", providerId: "deepseek" },
  ]);
  expect(selectConfiguredLiveTargets({ ...env, SMOKE_LIVE_PROVIDERS: " EXA, jina" }))
    .toEqual([{ kind: "search", providerId: "exa" }]);
});

const search = { used_providers: ["exa"], results: [{ title: "Example" }] };
const secret = "abc+/= xyz";
function validate(payload: unknown) {
  validateLiveToolResponse("search", "exa", payload, [secret]);
}

it("接受非空搜索结果、脱敏扩展与抓取正文", () => {
  validate({ ...search, provider_extras: { exa: { note: "Bearer [REDACTED]" } } });
  validateLiveToolResponse("fetch", "jina", { used_providers: ["jina"], content: "ok" }, []);
});

it("拒绝缺失、回退或空结果", () => {
  for (const value of [null, { results: [{}] }, { used_providers: ["exa"] },
    { ...search, used_providers: ["brave"] }, { ...search, results: [] }]) {
    expect(() => validate(value)).toThrow();
  }
  expect(() => validateLiveToolResponse("fetch", "exa", { ...search, content: " " }, [])).toThrow();
});

it("拒绝非法命名空间、敏感字段和超出字节预算的扩展", () => {
  for (const extras of [null, [], "x", { jina: {} }, { exa: [] },
    { exa: { nested: { api_key: "unknown" } } }, { exa: { text: "字".repeat(6000) } }]) {
    expect(() => validate({ ...search, provider_extras: extras })).toThrow();
  }
});

it("检查整个响应中的原文、编码凭证和未知 Bearer", () => {
  for (const note of [secret, encodeURIComponent(secret), "abc%2b%2f%3d+xyz", "Bearer unknown"]) {
    expect(() => validate({ ...search, degraded: [{ note }] })).toThrow("CREDENTIAL_LEAK");
  }
});
