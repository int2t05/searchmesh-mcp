/**
 * SSRF 防护：IP 段拦截、公共 URL/DNS 校验与逐跳复检重定向抓取。
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, isIPv4, isIPv6 } from "node:net";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import { ProviderError } from "./errors.js";
import type { FetchLike } from "./types.js";

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number];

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

function ipv4ToUint32(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function parseIpv4ToUint32(ip: string): number | undefined {
  if (!isIPv4(ip)) {
    return undefined;
  }
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  return ipv4ToUint32(a, b, c, d);
}

function isBlockedIpv4(addr: number): boolean {
  for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    if (((addr & mask) >>> 0) === ((base & mask) >>> 0)) {
      return true;
    }
  }
  return false;
}

function parseIpv6SegmentGroup(group: string): number[] | undefined {
  if (group.length === 0) {
    return [];
  }
  const parts = group.split(":");
  const hextets: number[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part.length === 0) {
      return undefined;
    }
    if (part.includes(".")) {
      if (i !== parts.length - 1) {
        return undefined;
      }
      const ipv4 = parseIpv4ToUint32(part);
      if (ipv4 === undefined) {
        return undefined;
      }
      hextets.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      const value = Number.parseInt(part, 16);
      if (!Number.isFinite(value) || value < 0 || value > 0xffff) {
        return undefined;
      }
      hextets.push(value);
    }
  }
  return hextets;
}

function parseIpv6ToHextets(ip: string): Ipv6Hextets | undefined {
  if (!isIPv6(ip)) {
    return undefined;
  }
  const halves = ip.split("::");
  if (halves.length > 2) {
    return undefined;
  }

  let merged: number[];
  if (halves.length === 2) {
    const left = parseIpv6SegmentGroup(halves[0] ?? "");
    const right = parseIpv6SegmentGroup(halves[1] ?? "");
    if (left === undefined || right === undefined) {
      return undefined;
    }
    const zeroCount = 8 - left.length - right.length;
    if (zeroCount < 1) {
      return undefined;
    }
    merged = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    const all = parseIpv6SegmentGroup(ip);
    if (all === undefined) {
      return undefined;
    }
    merged = all;
  }

  if (merged.length !== 8) {
    return undefined;
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = merged;
  if (
    h0 === undefined ||
    h1 === undefined ||
    h2 === undefined ||
    h3 === undefined ||
    h4 === undefined ||
    h5 === undefined ||
    h6 === undefined ||
    h7 === undefined
  ) {
    return undefined;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7];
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

  // 剥离可选 IPv6 zone id（如 fe80::1%eth0）；空 zone id 视为非法并保守拦截。
  const zoneIndex = trimmed.indexOf("%");
  const baseIpv6 = zoneIndex === -1 ? trimmed : trimmed.slice(0, zoneIndex);
  if (zoneIndex !== -1 && zoneIndex === trimmed.length - 1) {
    return true;
  }

  const ipv6 = parseIpv6ToHextets(baseIpv6);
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
  const lower = rawHostname.toLowerCase();
  const unbracketed = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return unbracketed.replace(/\.+$/, "");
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
              const err = new ProviderError(
                "blocked_url",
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

  const undiciInit: UndiciRequestInit = {
    redirect: "manual",
    dispatcher: agent,
  };
  if (init.method !== undefined) {
    undiciInit.method = init.method;
  }
  if (init.headers !== undefined) {
    undiciInit.headers = Array.from(new Headers(init.headers).entries());
  }
  if (signal !== undefined) {
    undiciInit.signal = signal;
  }
  if (init.body !== undefined && init.body !== null) {
    undiciInit.body = new Uint8Array(await new Response(init.body).arrayBuffer());
  }

  try {
    const response = await undiciFetch(safeUrl.toString(), undiciInit);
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
  const isDirectFetch = deps.fetch === globalThis.fetch;
  let currentUrl = rawUrl;

  for (let redirects = 0; ; redirects += 1) {
    let safeUrl: URL;
    let response: Response;

    if (isDirectFetch) {
      // 直连路径在连接期完成单次 DNS 解析、IP 校验与 socket 固定，消除 TOCTOU rebinding 窗口。
      safeUrl = parseAndValidateUrlEntry(currentUrl).parsed;
      response = await fetchWithPinnedDns(safeUrl, init, deps.lookup ?? defaultDnsLookup);
    } else {
      // 代理模式由代理侧完成最终出站解析，注入式 stub 由调用方控制；此处保留入口预检。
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
