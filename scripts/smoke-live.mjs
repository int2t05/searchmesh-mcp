// 按需真实渠道巡检脚本：仅在配置对应凭证时通过 dist/index.js stdio 接口发起最小调用。
import { Buffer } from "node:buffer";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** @typedef {"search" | "fetch"} Kind */
/** @type {Record<string, string>} */
const keys = {
  exa: "EXA_API_KEY",
  tavily: "TAVILY_API_KEY",
  brave: "BRAVE_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  searxng: "SEARXNG_BASE_URL",
  firecrawl: "FIRECRAWL_API_KEY",
  jina: "JINA_API_KEY",
};

// 与 docs/architecture.md 对齐：仅以下渠道允许返回 provider_extras。
const EXTRAS_ALLOWED = new Set(["search:exa", "search:tavily", "search:brave", "search:searxng", "search:deepseek", "fetch:firecrawl", "fetch:jina", "fetch:readability"]);
// 与 src/core/extras.ts DEFAULT_MAX_PROVIDER_EXTRAS_BYTES 对齐；verify 中 test:coverage 先于 build，此处不可静态导入 dist/。
const MAX_PROVIDER_EXTRAS_BYTES = 16_384;
// 与 src/core/errors.ts BEARER_PATTERN 边界对齐。
const REDACTED_BEARER_PATTERN = /\bBearer \[REDACTED\](?=["\s',;)]|$)/gi;
const BEARER_LEAK_PATTERN = /\bBearer\s+[^\s"',;)]+/i;
const AUTH_LEAK_PATTERN =
  /\bAuthorization["']?\s*[:=]\s*(?!["']?(?:(?:Bearer|Basic|Token|Digest|ApiKey)\s+)?\[REDACTED\](?:["'\s,;)]|$))\S+/i;
const HEADER_KEY_LEAK_PATTERN =
  /\b(?:x[-_]?api[-_]?key|x[-_]?subscription[-_]?token|api[-_]?key)["']?\s*[:=]\s*(?!["']?\[REDACTED\](?:["'\s,;)]|$))\S+/i;
const SENSITIVE_KEY_PATTERN =
  /(?:^|[-_])(?:authorization|api[-_]?key|api[-_]?secret|access[-_]?token|auth[-_]?token|refresh[-_]?token|subscription[-_]?token|client[-_]?secret|password|secret|set[-_]?cookie|cookie)$/i;

/** @param {string} value */
function validBaseUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** @param {string} value */
function validHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** @param {NodeJS.ProcessEnv} env */
export function selectConfiguredLiveTargets(env) {
  const filter = env.SMOKE_LIVE_PROVIDERS?.trim().toLowerCase();
  const allowed = filter ? filter.split(",").map((id) => id.trim()).filter(Boolean) : undefined;
  /** @type {{kind: Kind, providerId: string}[]} */
  const targets = [];
  /** @param {Kind} kind @param {string[]} ids */
  function add(kind, ids) {
    for (const providerId of ids) {
      const envName = keys[providerId];
      const value = envName ? env[envName]?.trim() : "";
      if (!value || (allowed && !allowed.includes(providerId))) continue;
      if (providerId === "searxng" && !validBaseUrl(value)) continue;
      targets.push({ kind, providerId });
    }
  }
  add("search", ["exa", "tavily", "brave", "deepseek", "searxng"]);
  add("fetch", ["firecrawl", "jina", "deepseek"]);
  return targets;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** @param {string} text @param {readonly string[]} secrets */
function checkStringForSecrets(text, secrets) {
  const normalized = text.replace(/%[a-f\d]{2}/gi, (part) => part.toUpperCase());
  for (const secret of secrets) {
    if (!secret) continue;
    const encoded = encodeURIComponent(secret).replace(/%[a-f\d]{2}/gi, (part) => part.toUpperCase());
    if (text.includes(secret) || normalized.includes(encoded) || normalized.includes(encoded.replaceAll("%20", "+"))) {
      throw new Error("CREDENTIAL_LEAK");
    }
  }
  const withoutRedactedBearer = text.replace(REDACTED_BEARER_PATTERN, "");
  if (
    BEARER_LEAK_PATTERN.test(withoutRedactedBearer) ||
    AUTH_LEAK_PATTERN.test(text) ||
    HEADER_KEY_LEAK_PATTERN.test(text)
  ) {
    throw new Error("CREDENTIAL_LEAK");
  }
}

/**
 * 递归检查原始字符串值与键名，避免外层 JSON.stringify 二次转义引发 Bearer [REDACTED] 误报或 \n 漏检。
 * @param {unknown} value
 * @param {readonly string[]} secrets
 */
export function assertNoCredentialLeak(value, secrets) {
  if (typeof value === "string") {
    checkStringForSecrets(value, secrets);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoCredentialLeak(item, secrets);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.getOwnPropertyNames(value)) {
      checkStringForSecrets(key, secrets);
      assertNoCredentialLeak(/** @type {Record<string, unknown>} */ (value)[key], secrets);
    }
  }
}

/** @param {unknown} node */
function assertExtrasSafe(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      assertExtrasSafe(item);
    }
    return;
  }
  if (typeof node !== "object" || node === null) return;
  if (!isRecord(node)) throw new Error("INVALID_EXTRAS");
  for (const key of Object.getOwnPropertyNames(node)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype" || SENSITIVE_KEY_PATTERN.test(key)) {
      throw new Error("INVALID_EXTRAS");
    }
    assertExtrasSafe(node[key]);
  }
}

/**
 * @param {Kind} kind
 * @param {string} providerId
 * @param {unknown} payload
 * @param {readonly string[]} secrets
 */
export function validateLiveToolResponse(kind, providerId, payload, secrets) {
  if (!isRecord(payload)) throw new Error("INVALID_PAYLOAD");
  assertNoCredentialLeak(payload, secrets);
  if (
    !Array.isArray(payload.used_providers) ||
    payload.used_providers.length !== 1 ||
    payload.used_providers[0] !== providerId
  ) {
    throw new Error("WRONG_PROVIDER");
  }
  if (!Array.isArray(payload.degraded) || typeof payload.cache_hit !== "boolean") {
    throw new Error("INVALID_PAYLOAD");
  }
  if (kind === "search") {
    if (!Array.isArray(payload.results) || payload.results.length !== 1) {
      throw new Error("EMPTY_RESULT");
    }
    const item = payload.results[0];
    if (
      !isRecord(item) ||
      typeof item.title !== "string" || !item.title.trim() ||
      typeof item.url !== "string" || !validHttpUrl(item.url) ||
      typeof item.snippet !== "string" ||
      item.provider !== providerId
    ) {
      throw new Error("INVALID_PAYLOAD");
    }
  } else {
    if (
      typeof payload.url !== "string" || !validHttpUrl(payload.url) ||
      typeof payload.final_url !== "string" || !validHttpUrl(payload.final_url) ||
      typeof payload.title !== "string" ||
      typeof payload.content !== "string" || !payload.content.trim() ||
      typeof payload.truncated !== "boolean"
    ) {
      throw new Error("INVALID_PAYLOAD");
    }
  }
  if (!("provider_extras" in payload)) return;
  if (!EXTRAS_ALLOWED.has(`${kind}:${providerId}`)) {
    throw new Error("INVALID_EXTRAS");
  }
  const extras = payload.provider_extras;
  if (
    !isRecord(extras) ||
    Object.getOwnPropertyNames(extras).length !== 1 ||
    !Object.hasOwn(extras, providerId)
  ) {
    throw new Error("INVALID_EXTRAS");
  }
  const providerExtras = extras[providerId];
  if (!isRecord(providerExtras) || Object.getOwnPropertyNames(providerExtras).length === 0) {
    throw new Error("INVALID_EXTRAS");
  }
  assertExtrasSafe(providerExtras);
  if (Buffer.byteLength(JSON.stringify(providerExtras)) > MAX_PROVIDER_EXTRAS_BYTES) {
    throw new Error("INVALID_EXTRAS");
  }
}

/** @param {NodeJS.ProcessEnv} env */
function collectSecrets(env) {
  /** @type {string[]} */
  const secrets = [];
  for (const [providerId, envName] of Object.entries(keys)) {
    const raw = env[envName]?.trim() ?? "";
    if (!raw) continue;
    // SEARXNG_BASE_URL 属于地址配置而非 API Key，仅在误配内嵌凭证时提取用户名/密码防误报自身域名。
    if (providerId === "searxng") {
      try {
        const parsed = new URL(raw);
        if (parsed.username) secrets.push(decodeURIComponent(parsed.username));
        if (parsed.password) secrets.push(decodeURIComponent(parsed.password));
      } catch {
        // 非法地址不会被选中执行
      }
      continue;
    }
    secrets.push(raw);
  }
  return secrets;
}

async function main() {
  const targets = selectConfiguredLiveTargets(process.env);
  if (!targets.length) {
    console.error("smoke:live FAIL NO_CREDENTIALS: configure at least one matching provider");
    process.exitCode = 1;
    return;
  }
  const secrets = collectSecrets(process.env);
  for (const { kind, providerId } of targets) {
    const client = new Client({ name: "smoke-live", version: "1" });
    const envName = keys[providerId];
    try {
      // 隔离各源凭证，不转发服务端 stderr 或 SDK 异常细节。
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
        env: { [envName]: process.env[envName] ?? "" },
        stderr: "ignore",
      }));
      const result = await client.callTool({
        name: `web_${kind}`,
        arguments: {
          providers: [providerId],
          ...(kind === "search"
            ? { query: "IANA example domains", max_results: 1 }
            : { url: "https://example.com/", max_chars: 1000 }),
        },
      });
      // 先分别对未转义的 content 文本及外层元数据做凭证检查，避免二次 JSON 转义误报合法 Bearer [REDACTED]。
      const contents = Array.isArray(result.content) ? result.content : [];
      assertNoCredentialLeak({ ...result, content: contents.map((item, idx) => (idx === 0 && isRecord(item) && typeof item.text === "string" ? { ...item, text: undefined } : item)) }, secrets);
      const first = contents[0];
      if (!isRecord(first) || first.type !== "text" || typeof first.text !== "string") {
        throw new Error("INVALID_TOOL_RESULT");
      }
      let parsedPayload;
      try {
        parsedPayload = JSON.parse(first.text);
      } catch {
        assertNoCredentialLeak(first.text, secrets);
        throw new Error("INVALID_TOOL_RESULT");
      }
      assertNoCredentialLeak(parsedPayload, secrets);
      if (result.isError) {
        throw new Error("INVALID_TOOL_RESULT");
      }
      validateLiveToolResponse(kind, providerId, parsedPayload, secrets);
      console.log(`${kind}/${providerId} PASS`);
    } catch {
      console.error(`${kind}/${providerId} FAIL`);
      process.exitCode = 1;
    } finally {
      await client.close().catch(() => undefined);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("smoke:live FAIL");
    process.exitCode = 1;
  });
}
