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

/** @param {NodeJS.ProcessEnv} env */
export function selectConfiguredLiveTargets(env) {
  const filter = env.SMOKE_LIVE_PROVIDERS?.trim().toLowerCase();
  const allowed = filter?.split(",").map(id => id.trim());
  /** @type {{kind: Kind, providerId: string}[]} */
  const targets = [];
  /** @param {Kind} kind @param {string[]} ids */
  function add(kind, ids) {
    for (const providerId of ids) {
      const value = env[keys[providerId]]?.trim();
      if (!value || (filter && !allowed?.includes(providerId))) continue;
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
function checkSecrets(text, secrets) {
  const normalized = text.replace(/%[a-f\d]{2}/gi, part => part.toUpperCase());
  for (const secret of secrets) {
    if (!secret) continue;
    const encoded = encodeURIComponent(secret);
    if (text.includes(JSON.stringify(secret).slice(1, -1)) || normalized.includes(encoded)
      || normalized.includes(encoded.replaceAll("%20", "+"))) {
      throw new Error("CREDENTIAL_LEAK");
    }
  }
  if (/\bBearer(?:\s|\\t)+[^\s"]+/i.test(text.replace(/\bBearer \[REDACTED\](?=["\s,;]|$)/gi, ""))) {
    throw new Error("CREDENTIAL_LEAK");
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
  checkSecrets(JSON.stringify(payload), secrets);
  if (!Array.isArray(payload.used_providers) || !payload.used_providers.includes(providerId)) {
    throw new Error("WRONG_PROVIDER");
  }
  if (kind === "search"
    ? !Array.isArray(payload.results) || !payload.results.length || !payload.results.every(isRecord)
    : typeof payload.content !== "string" || !payload.content.trim()) {
    throw new Error("EMPTY_RESULT");
  }
  if (!("provider_extras" in payload)) return;
  const extras = payload.provider_extras;
  if (!isRecord(extras) || Object.keys(extras).length !== 1 || !isRecord(extras[providerId])) {
    throw new Error("INVALID_EXTRAS");
  }
  // 与 core/extras 的单源 UTF-8 预算一致，不计外层命名空间。
  const json = JSON.stringify(extras[providerId]);
  if (Buffer.byteLength(json) > 16_384 ||
    /"(?:authorization|(?:x[-_])?api[-_]?key|(?:access[-_])?token|password|secret|cookie)":/i.test(json)) {
    throw new Error("INVALID_EXTRAS");
  }
}

async function main() {
  const targets = selectConfiguredLiveTargets(process.env);
  if (!targets.length) {
    console.error("smoke:live SKIPPED NO_CREDENTIALS: configure at least one matching provider");
    process.exitCode = 1;
    return;
  }
  const secrets = Object.values(keys).map(key => process.env[key]?.trim() ?? "");
  for (const { kind, providerId } of targets) {
    const client = new Client({ name: "smoke-live", version: "1" });
    const key = keys[providerId];
    try {
      // 隔离各源凭证，不转发服务端诊断或 SDK 异常。
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
        env: { [key]: process.env[key] ?? "" },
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
      const first = Array.isArray(result.content) ? result.content[0] : null;
      if (result.isError || !isRecord(first) || first.type !== "text" || typeof first.text !== "string") {
        throw new Error("INVALID_TOOL_RESULT");
      }
      checkSecrets(JSON.stringify(result), secrets);
      validateLiveToolResponse(kind, providerId, JSON.parse(first.text), secrets);
      console.log(`${kind}/${providerId} PASS`);
    } catch {
      console.error(`${kind}/${providerId} FAIL`);
      process.exitCode = 1;
    } finally {
      await client.close();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("smoke:live FAIL");
    process.exitCode = 1;
  });
}
