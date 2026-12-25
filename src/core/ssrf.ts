/**
 * SSRF 防护：IP 段拦截、公共 URL/DNS 校验与逐跳复检重定向抓取。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { ProviderError } from "./errors.js";
import {
  ipv4ToUint32,
  parseIpv4ToUint32,
  parseIpv6ToHextets,
  splitIpv6ZoneId,
  stripBrackets,
  type Ipv6Hextets,
} from "./ip.js";
import {
  buildUndiciRequestInit,
  getProxyConfigForFetch,
  shouldUseProxyForUrl,
} from "./proxy.js";
import type { FetchLike } from "./types.js";

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_IPV4_CIDRS: readonly (readonly [number, number])[] = [
  [ipv4ToUint32(0, 0, 0, 0), 8],
  [ipv4ToUint32(10, 0, 0, 0), 8],
  [ipv4ToUint32(100, 64, 0, 0), 10],
  [ipv4ToUint32(127, 0, 0, 0), 8],
  [ipv4ToUint32(169, 254, 0, 0), 16],
  [ipv4ToUint32(172, 16, 0, 0), 12],
  [ipv4ToUint32(192, 0, 0, 0), 24],
  [ipv4ToUint32(192, 0, 2, 0), 24],
  [ipv4ToUint32(192, 168, 0, 0), 16],
  [ipv4ToUint32(198, 18, 0, 0), 15],
  [ipv4ToUint32(198, 51, 100, 0), 24],
  [ipv4ToUint32(203, 0, 113, 0), 24],
  [ipv4ToUint32(224, 0, 0, 0), 4],
  [ipv4ToUint32(240, 0, 0, 0), 4],
];

function isBlockedIpv4(addr: number): boolean {
  for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    if (((addr & mask) >>> 0) === ((base & mask) >>> 0)) {
      return true;
    }
  }
  return false;
}

function isBlockedIpv6(h: Ipv6Hextets): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;

  // IPv4-compatible (::/96，含 :: 与 ::1)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }
  // discard-only (100::/64)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }
  // 6to4 (2002::/16)
  if (h0 === 0x2002) {
    return true;
  }
  // NAT64 local-use (64:ff9b:1::/48)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
    return true;
  }
  // Teredo (2001:0::/32) 与 Documentation (2001:db8::/32)
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) {
    return true;
  }

  // ULA (fc00::/7)、link-local (fe80::/10)、deprecated site-local (fec0::/10)、multicast (ff00::/8)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) {
    return true;
  }
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96) 与 NAT64 well-known (64:ff9b::/96) 解包回 IPv4 复检。
  const isIpv4Mapped =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
  const isNat64WellKnown =
    h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (isIpv4Mapped || isNat64WellKnown) {
    const embeddedIpv4 = (((h6 << 16) | h7) >>> 0);
    return isBlockedIpv4(embeddedIpv4);
  }

  return false;
}

export function isBlockedIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (trimmed.length === 0) {
    return true;
  }

  const ipv4 = parseIpv4ToUint32(trimmed);
  if (ipv4 !== undefined) {
    return isBlockedIpv4(ipv4);
  }

  // 剥离可选 IPv6 zone id（如 fe80::1%eth0）；空或非法 zone id 保守拦截。
  const split = splitIpv6ZoneId(trimmed);
  if (split === undefined) {
    return true;
  }

  const ipv6 = parseIpv6ToHextets(split.address);
  if (ipv6 === undefined) {
    return true;
  }
  return isBlockedIpv6(ipv6);
}

function isReservedHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "metadata.google.internal" ||
    hostname.endsWith(".metadata.google.internal")
  );
}

async function defaultDnsLookup(hostname: string): Promise<DnsLookupAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
}

async function lookupWithSignal(
  lookup: DnsLookupFn,
  hostname: string,
  signal?: AbortSignal,
): Promise<DnsLookupAddress[]> {
  if (signal?.aborted) {
    throw new ProviderError("timeout", "DNS lookup aborted");
  }
  if (signal === undefined) {
    return lookup(hostname);
  }

  const lookupPromise = lookup(hostname);
  // 挂载空 rejection 处理器，避免 abort 先胜出后延迟 reject 触发 unhandledRejection。
  lookupPromise.catch(() => undefined);

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new ProviderError("timeout", "DNS lookup timed out or aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([lookupPromise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function normalizeHostname(rawHostname: string): string {
  return stripBrackets(rawHostname.toLowerCase()).replace(/\.+$/, "");
}

function parseAndValidateUrlEntry(rawUrl: string): {
  parsed: URL;
  normalizedHost: string;
  isIpLiteral: boolean;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderError("blocked_url", "Invalid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderError("blocked_url", `Blocked URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ProviderError("blocked_url", "Blocked URL with embedded credentials");
  }

  const normalizedHost = normalizeHostname(parsed.hostname);
  if (normalizedHost.length === 0) {
    throw new ProviderError("blocked_url", "Blocked URL with empty hostname");
  }
  if (isReservedHostname(normalizedHost)) {
    throw new ProviderError("blocked_url", `Blocked reserved hostname: ${normalizedHost}`);
  }

  if (isIP(normalizedHost) !== 0) {
    if (isBlockedIp(normalizedHost)) {
      throw new ProviderError(
        "blocked_url",
        `Blocked private or reserved IP address: ${normalizedHost}`,
      );
    }
    return { parsed, normalizedHost, isIpLiteral: true };
  }

  return { parsed, normalizedHost, isIpLiteral: false };
}

async function resolveAndValidateAddresses(
  normalizedHost: string,
  lookup: DnsLookupFn,
  signal?: AbortSignal,
): Promise<DnsLookupAddress[]> {
  let addresses: DnsLookupAddress[];
  try {
    addresses = await lookupWithSignal(lookup, normalizedHost, signal);
  } catch (err) {
    if (err instanceof ProviderError && err.reason === "timeout") {
      throw err;
    }
    throw new ProviderError("blocked_url", `DNS lookup failed for host: ${normalizedHost}`);
  }

  if (addresses.length === 0) {
    throw new ProviderError(
      "blocked_url",
      `DNS lookup returned no addresses for host: ${normalizedHost}`,
    );
  }

  for (const entry of addresses) {
    if (isBlockedIp(entry.address)) {
      throw new ProviderError(
        "blocked_url",
        `Blocked host resolving to private or reserved IP: ${normalizedHost}`,
      );
    }
  }

  return addresses;
}

export async function assertSafePublicUrl(
  rawUrl: string,
  lookup: DnsLookupFn = defaultDnsLookup,
  signal?: AbortSignal,
): Promise<URL> {
  const { parsed, normalizedHost, isIpLiteral } = parseAndValidateUrlEntry(rawUrl);
  if (isIpLiteral) {
    return parsed;
  }
  await resolveAndValidateAddresses(normalizedHost, lookup, signal);
  return parsed;
}

async function fetchWithPinnedDns(
  safeUrl: URL,
  init: RequestInit,
  lookup: DnsLookupFn,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    throw new ProviderError("timeout", "DNS lookup aborted");
  }

  let pinnedError: ProviderError | undefined;
  const agent = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        const normalizedHost = normalizeHostname(hostname);
        resolveAndValidateAddresses(normalizedHost, lookup, signal)
          .then((addresses) => {
            const family = options.family;
            const selected =
              family === 4 || family === 6
                ? addresses.filter((entry) => entry.family === family)
                : addresses;
            const [first] = selected;
            if (first === undefined) {
              // 已校验为公网地址但缺少目标协议族属连通性问题，避免误标 blocked_url 中止回退。
              const err = new ProviderError(
                "network_error",
                `DNS lookup returned no IPv${String(family)} addresses for host: ${normalizedHost}`,
              );
              pinnedError = err;
              callback(err, "", 4);
              return;
            }
            if (options.all) {
              callback(
                null,
                selected.map((entry) => ({ address: entry.address, family: entry.family })),
              );
              return;
            }
            callback(null, first.address, first.family);
          })
          .catch((err: unknown) => {
            const resolvedError = err instanceof Error ? err : new Error(String(err));
            if (resolvedError instanceof ProviderError) {
              pinnedError = resolvedError;
            }
            callback(resolvedError, "", 4);
          });
      },
    },
  });

  try {
    const { url, init: undiciInit } = await buildUndiciRequestInit(
      safeUrl,
      { ...init, redirect: "manual" },
      agent,
    );
    const response = await undiciFetch(url, undiciInit);
    return response as unknown as Response;
  } catch (err) {
    if (pinnedError !== undefined) {
      throw pinnedError;
    }
    throw err;
  } finally {
    // undici v7 的 close() 会等待当前在途响应流读完或取消后再释放连接，避免截断响应体或泄漏 Agent。
    void agent.close().catch(() => undefined);
  }
}

export async function ssrfSafeFetch(
  rawUrl: string,
  init: RequestInit,
  deps: { fetch: FetchLike; lookup?: DnsLookupFn; maxRedirects?: number },
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = deps.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const proxyConfig = getProxyConfigForFetch(deps.fetch);
  let currentUrl = rawUrl;

  for (let redirects = 0; ; redirects += 1) {
    let safeUrl: URL;
    let response: Response;
    const usePinnedDns =
      deps.fetch === globalThis.fetch ||
      (proxyConfig !== undefined && !shouldUseProxyForUrl(currentUrl, proxyConfig));

    if (usePinnedDns) {
      // 无代理直连、NO_PROXY 绕过或单协议不匹配直连均在连接期单次解析并固定 IP，消除 TOCTOU rebinding 窗口。
      safeUrl = parseAndValidateUrlEntry(currentUrl).parsed;
      response = await fetchWithPinnedDns(safeUrl, init, deps.lookup ?? defaultDnsLookup);
    } else {
      // 经代理出站由代理侧完成最终解析，注入式 stub 由调用方控制；此处保留入口预检。
      safeUrl = await assertSafePublicUrl(currentUrl, deps.lookup, init.signal ?? undefined);
      response = await deps.fetch(safeUrl.toString(), { ...init, redirect: "manual" });
    }

    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      return { response, finalUrl: safeUrl.toString() };
    }

    const location = response.headers.get("location")?.trim();
    await response.body?.cancel().catch(() => undefined);

    if (!location) {
      throw new ProviderError(
        "http_error",
        `Redirect response (${response.status}) missing Location header`,
        response.status,
      );
    }
    if (redirects >= maxRedirects) {
      throw new ProviderError(
        "http_error",
        `Too many redirects (exceeded ${maxRedirects})`,
        response.status,
      );
    }

    try {
      currentUrl = new URL(location, safeUrl).toString();
    } catch {
      throw new ProviderError("blocked_url", "Invalid redirect Location URL", response.status);
    }
  }
}
