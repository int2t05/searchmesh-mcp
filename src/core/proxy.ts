/**
 * 隔离式 HTTP/HTTPS 出站代理工厂与 NO_PROXY（含 CIDR/IPv6）绕过匹配。
 * 使用独立的 undici Agent/EnvHttpProxyAgent，不调用 setGlobalDispatcher 污染全局状态。
 */
import { isIPv4, isIPv6 } from "node:net";
import {
  Agent,
  EnvHttpProxyAgent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type RequestInit as UndiciRequestInit,
} from "undici";
import type { FetchLike, ProxyConfig } from "./types.js";

const DIGITS_ONLY = /^\d+$/;
const HOST_PORT_PATTERN = /^([^:]+):(\d+)$/;

function parseIpv4ToUint32(ip: string): number | undefined {
  if (!isIPv4(ip)) {
    return undefined;
  }
  const parts = ip.split(".");
  return (
    ((Number(parts[0]) << 24) |
      (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) |
      Number(parts[3])) >>>
    0
  );
}

function parseIpv6Group(group: string): number[] {
  if (group.length === 0) {
    return [];
  }
  const hextets: number[] = [];
  for (const part of group.split(":")) {
    if (part.includes(".")) {
      const ipv4 = parseIpv4ToUint32(part) ?? 0;
      hextets.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      hextets.push(Number.parseInt(part, 16));
    }
  }
  return hextets;
}

function parseIpv6ToBigInt(ip: string): bigint | undefined {
  if (!isIPv6(ip)) {
    return undefined;
  }
  const halves = ip.split("::");
  let hextets: number[];
  if (halves.length === 2) {
    const left = parseIpv6Group(halves[0] ?? "");
    const right = parseIpv6Group(halves[1] ?? "");
    const zeroCount = 8 - left.length - right.length;
    hextets = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    hextets = parseIpv6Group(ip);
  }
  let value = 0n;
  for (const hextet of hextets) {
    value = (value << 16n) | BigInt(hextet);
  }
  return value;
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function matchesCidrEntry(
  entry: string,
  targetIpv4: number | undefined,
  targetIpv6: bigint | undefined,
): boolean {
  const slashIndex = entry.indexOf("/");
  const ipPart = stripBrackets(entry.slice(0, slashIndex));
  const prefixRaw = entry.slice(slashIndex + 1);
  if (!DIGITS_ONLY.test(prefixRaw)) {
    return false;
  }
  const prefix = Number(prefixRaw);

  const cidrIpv4 = parseIpv4ToUint32(ipPart);
  if (cidrIpv4 !== undefined) {
    if (prefix > 32 || targetIpv4 === undefined) {
      return false;
    }
    if (prefix === 0) {
      return true;
    }
    const shift = 32 - prefix;
    return targetIpv4 >>> shift === cidrIpv4 >>> shift;
  }

  const cidrIpv6 = parseIpv6ToBigInt(ipPart);
  if (cidrIpv6 !== undefined) {
    if (prefix > 128 || targetIpv6 === undefined) {
      return false;
    }
    if (prefix === 0) {
      return true;
    }
    const shift = BigInt(128 - prefix);
    return targetIpv6 >> shift === cidrIpv6 >> shift;
  }

  return false;
}

function parseHostPortEntry(entry: string): { host: string; port?: number } | undefined {
  if (entry.startsWith("[")) {
    const closeIndex = entry.indexOf("]");
    if (closeIndex === -1) {
      return undefined;
    }
    const host = entry.slice(1, closeIndex);
    const rest = entry.slice(closeIndex + 1);
    if (rest.length === 0) {
      return { host };
    }
    if (!rest.startsWith(":")) {
      return undefined;
    }
    const portRaw = rest.slice(1);
    if (!DIGITS_ONLY.test(portRaw)) {
      return undefined;
    }
    return { host, port: Number(portRaw) };
  }

  if (isIPv6(entry)) {
    return { host: entry };
  }

  const match = HOST_PORT_PATTERN.exec(entry);
  if (match !== null) {
    return { host: match[1] ?? "", port: Number(match[2]) };
  }

  return { host: entry };
}

export function shouldBypassProxy(rawUrl: string, noProxy: string | undefined): boolean {
  if (noProxy === undefined) {
    return false;
  }
  const entries = noProxy.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
  if (entries.length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  const targetHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  const targetPort =
    parsed.port.length > 0
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : parsed.protocol === "http:"
          ? 80
          : 0;
  const targetIpv4 = parseIpv4ToUint32(targetHost);
  const targetIpv6 = targetIpv4 === undefined ? parseIpv6ToBigInt(targetHost) : undefined;

  for (const rawEntry of entries) {
    if (rawEntry === "*") {
      return true;
    }
    if (rawEntry.includes("/")) {
      if (matchesCidrEntry(rawEntry, targetIpv4, targetIpv6)) {
        return true;
      }
      continue;
    }

    const hostPort = parseHostPortEntry(rawEntry);
    if (hostPort === undefined) {
      continue;
    }
    if (hostPort.port !== undefined && hostPort.port !== targetPort) {
      continue;
    }

    const normalizedEntry = hostPort.host.toLowerCase().replace(/^\*?\./, "").replace(/\.+$/, "");
    if (normalizedEntry.length === 0) {
      continue;
    }

    const entryIpv6 = parseIpv6ToBigInt(normalizedEntry);
    if (entryIpv6 !== undefined) {
      if (targetIpv6 === entryIpv6) {
        return true;
      }
      continue;
    }

    if (targetHost === normalizedEntry || targetHost.endsWith(`.${normalizedEntry}`)) {
      return true;
    }
  }

  return false;
}

async function normalizeBody(body: BodyInit | null | undefined): Promise<UndiciBodyInit | undefined> {
  if (body === null || body === undefined) {
    return undefined;
  }
  if (typeof body === "string" || body instanceof URLSearchParams || body instanceof ArrayBuffer) {
    return body;
  }
  // 跨 Node 内置与 npm undici 实例传递 Blob/FormData/ReadableStream/TypedArray 时统一读取为字节。
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function shouldUseProxyForUrl(rawUrl: string, proxy: ProxyConfig): boolean {
  try {
    const protocol = new URL(rawUrl).protocol;
    const hasProtocolProxy =
      (protocol === "http:" && proxy.httpProxy !== undefined) ||
      (protocol === "https:" && proxy.httpsProxy !== undefined);
    return hasProtocolProxy && !shouldBypassProxy(rawUrl, proxy.noProxy);
  } catch {
    return false;
  }
}

export function createProxyFetch(proxy: ProxyConfig): {
  fetch: FetchLike;
  close: () => Promise<void>;
} {
  // 显式置空未传字段与 noProxy，防止 EnvHttpProxyAgent 自行回读 process.env。
  const proxyAgent = new EnvHttpProxyAgent({
    httpProxy: proxy.httpProxy ?? "",
    httpsProxy: proxy.httpsProxy ?? "",
    noProxy: "",
  });
  const directAgent = new Agent();

  const fetchImpl: FetchLike = async (input, init) => {
    let requestInput: Request | undefined;
    let rawUrl: string;
    if (typeof input === "string") {
      rawUrl = input;
    } else if (input instanceof URL) {
      rawUrl = input.toString();
    } else {
      requestInput = input;
      rawUrl = input.url;
    }

    const needsProxy = shouldUseProxyForUrl(rawUrl, proxy);

    const method = (init?.method ?? requestInput?.method ?? "GET").toUpperCase();
    const rawHeaders = init?.headers ?? requestInput?.headers;
    const rawSignal = init?.signal !== undefined ? init.signal : requestInput?.signal;
    const rawRedirect = init?.redirect ?? requestInput?.redirect;
    const rawBody = init?.body !== undefined ? init.body : requestInput?.body;
    const body =
      method !== "GET" && method !== "HEAD" ? await normalizeBody(rawBody) : undefined;

    const undiciInit: UndiciRequestInit = {
      method,
      dispatcher: needsProxy ? proxyAgent : directAgent,
    };
    if (rawHeaders !== undefined) {
      undiciInit.headers = Array.from(new Headers(rawHeaders).entries());
    }
    if (rawSignal !== undefined) {
      undiciInit.signal = rawSignal;
    }
    if (rawRedirect !== undefined) {
      undiciInit.redirect = rawRedirect;
    }
    if (body !== undefined) {
      undiciInit.body = body;
    }

    const response = await undiciFetch(rawUrl, undiciInit);
    return response as unknown as Response;
  };

  return {
    fetch: fetchImpl,
    close: async () => {
      await Promise.all([proxyAgent.close(), directAgent.close()]);
    },
  };
}
