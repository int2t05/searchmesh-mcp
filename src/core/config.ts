/**
 * 全仓唯一允许读取 process.env 的配置加载与校验模块。
 */
import {
  DEFAULT_CONFIG_VALUES,
  DEFAULT_FETCH_ORDER,
  DEFAULT_SEARCH_ORDER,
  type ProxyConfig,
  type SearchMeshConfig,
} from "./types.js";

const INTEGER_PATTERN = /^\d+$/;

interface ParsedProxyEntry {
  raw: string;
  url: URL;
}

function readOptionalString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function readHttpBaseUrl(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = readOptionalString(env, key);
  if (raw === undefined) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    // 拒绝内嵌凭证与 query/hash，防止密钥泄露和 /search 路径拼接错位。
    if (parsed.username !== "" || parsed.password !== "") {
      return undefined;
    }
    if (parsed.search !== "" || parsed.hash !== "") {
      return undefined;
    }
    return raw.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function readOrder(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: readonly string[],
): readonly string[] {
  const raw = readOptionalString(env, key);
  if (raw === undefined) {
    return [...fallback];
  }
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized.length > 0) {
      seen.add(normalized);
    }
  }
  return seen.size > 0 ? [...seen] : [...fallback];
}

function readBoundedInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = readOptionalString(env, key);
  if (raw === undefined || !INTEGER_PATTERN.test(raw)) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
}

function parseProxyEntry(raw: string | undefined): ParsedProxyEntry | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return { raw, url };
  } catch {
    return undefined;
  }
}

function collectProxySecrets(entry: ParsedProxyEntry | undefined, target: string[]): void {
  if (entry === undefined) {
    return;
  }
  for (const part of [entry.url.username, entry.url.password]) {
    if (part.length === 0) {
      continue;
    }
    target.push(part);
    try {
      const decoded = decodeURIComponent(part);
      if (decoded !== part && decoded.length > 0) {
        target.push(decoded);
      }
    } catch {
      // 含非法百分号序列时保留原文即可。
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchMeshConfig {
  const exaApiKey = readOptionalString(env, "EXA_API_KEY");
  const tavilyApiKey = readOptionalString(env, "TAVILY_API_KEY");
  const braveApiKey = readOptionalString(env, "BRAVE_API_KEY");
  const deepseekApiKey = readOptionalString(env, "DEEPSEEK_API_KEY");
  const firecrawlApiKey = readOptionalString(env, "FIRECRAWL_API_KEY");
  const jinaApiKey = readOptionalString(env, "JINA_API_KEY");
  const searxngBaseUrl = readHttpBaseUrl(env, "SEARXNG_BASE_URL");

  // 直接传入大写字面量键名，保证 scripts/check-docs.mjs 双向提取环境变量契约。
  const rawHttpProxy =
    readOptionalString(env, "HTTP_PROXY") ?? readOptionalString(env, "http_proxy");
  const rawHttpsProxy =
    readOptionalString(env, "HTTPS_PROXY") ?? readOptionalString(env, "https_proxy");
  const rawAllProxy =
    readOptionalString(env, "ALL_PROXY") ?? readOptionalString(env, "all_proxy");
  const noProxy = readOptionalString(env, "NO_PROXY") ?? readOptionalString(env, "no_proxy");

  const allProxy = parseProxyEntry(rawAllProxy);
  const httpProxy = parseProxyEntry(rawHttpProxy) ?? allProxy;
  const httpsProxy = parseProxyEntry(rawHttpsProxy) ?? allProxy;

  const proxySecrets: string[] = [];
  collectProxySecrets(httpProxy, proxySecrets);
  collectProxySecrets(httpsProxy, proxySecrets);

  const proxy: ProxyConfig | undefined =
    httpProxy !== undefined || httpsProxy !== undefined
      ? {
          ...(httpProxy !== undefined ? { httpProxy: httpProxy.raw } : {}),
          ...(httpsProxy !== undefined ? { httpsProxy: httpsProxy.raw } : {}),
          ...(noProxy !== undefined ? { noProxy } : {}),
        }
      : undefined;

  const secrets = [
    ...new Set([
      ...[exaApiKey, tavilyApiKey, braveApiKey, deepseekApiKey, firecrawlApiKey, jinaApiKey].filter(
        (key): key is string => key !== undefined,
      ),
      ...proxySecrets,
    ]),
  ];

  // exactOptionalPropertyTypes 下仅写入已配置的可选键，不填充 undefined。
  return {
    ...(exaApiKey !== undefined ? { exaApiKey } : {}),
    ...(tavilyApiKey !== undefined ? { tavilyApiKey } : {}),
    ...(braveApiKey !== undefined ? { braveApiKey } : {}),
    ...(deepseekApiKey !== undefined ? { deepseekApiKey } : {}),
    ...(firecrawlApiKey !== undefined ? { firecrawlApiKey } : {}),
    ...(jinaApiKey !== undefined ? { jinaApiKey } : {}),
    ...(searxngBaseUrl !== undefined ? { searxngBaseUrl } : {}),
    ...(proxy !== undefined ? { proxy } : {}),
    searchOrder: readOrder(env, "SEARCHMESH_SEARCH_ORDER", DEFAULT_SEARCH_ORDER),
    fetchOrder: readOrder(env, "SEARCHMESH_FETCH_ORDER", DEFAULT_FETCH_ORDER),
    requestTimeoutMs: readBoundedInt(
      env,
      "SEARCHMESH_REQUEST_TIMEOUT_MS",
      DEFAULT_CONFIG_VALUES.requestTimeoutMs,
      1,
    ),
    fuseMaxProviders: readBoundedInt(
      env,
      "SEARCHMESH_FUSE_MAX_PROVIDERS",
      DEFAULT_CONFIG_VALUES.fuseMaxProviders,
      1,
    ),
    cacheTtlMs: readBoundedInt(env, "SEARCHMESH_CACHE_TTL_MS", DEFAULT_CONFIG_VALUES.cacheTtlMs, 0),
    cacheMaxEntries: readBoundedInt(
      env,
      "SEARCHMESH_CACHE_MAX_ENTRIES",
      DEFAULT_CONFIG_VALUES.cacheMaxEntries,
      0,
    ),
    maxFetchBytes: readBoundedInt(
      env,
      "SEARCHMESH_MAX_FETCH_BYTES",
      DEFAULT_CONFIG_VALUES.maxFetchBytes,
      1,
    ),
    secrets,
  };
}
