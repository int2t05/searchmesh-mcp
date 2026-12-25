/**
 * 隔离式 HTTP/HTTPS 出站代理工厂与 NO_PROXY（含 CIDR/IPv6）绕过匹配。
 * 使用独立的 undici Agent/EnvHttpProxyAgent，不调用 setGlobalDispatcher 污染全局状态。
 */
import { isIPv6 } from "node:net";
import {
  Agent,
  EnvHttpProxyAgent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
} from "undici";
import {
  ipv6HextetsToBigInt,
  parseIpv4ToUint32,
  parseIpv6ToHextets,
  splitIpv6ZoneId,
  stripBrackets,
} from "./ip.js";
import type { FetchLike, ProxyConfig } from "./types.js";

const DIGITS_ONLY = /^\d+$/;
const HOST_PORT_PATTERN = /^([^:]+):(\d+)$/;

interface ParsedIpv6 {
  value: bigint;
  zone?: string;
}

const proxyFetchConfigs = new WeakMap<FetchLike, ProxyConfig>();

export function getProxyConfigForFetch(fetchImpl: FetchLike): ProxyConfig | undefined {
  return proxyFetchConfigs.get(fetchImpl);
}

function parseIpv6WithZone(ip: string): ParsedIpv6 | undefined {
  const split = splitIpv6ZoneId(ip);
  if (split === undefined) {
    return undefined;
  }
  const hextets = parseIpv6ToHextets(split.address);
  if (hextets === undefined) {
    return undefined;
  }
  const value = ipv6HextetsToBigInt(hextets);
  return split.zone !== undefined ? { value, zone: split.zone.toLowerCase() } : { value };
}

function matchesCidrEntry(
  entry: string,
  targetIpv4: number | undefined,
  targetIpv6: ParsedIpv6 | undefined,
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

  const cidrIpv6 = parseIpv6WithZone(ipPart);
  if (cidrIpv6 !== undefined) {
    if (prefix > 128 || targetIpv6 === undefined) {
      return false;
    }
    // CIDR 声明 zone id 时必须精确匹配目标 zone，避免跨接口误绕过。
    if (cidrIpv6.zone !== undefined && cidrIpv6.zone !== targetIpv6.zone) {
      return false;
    }
    if (prefix === 0) {
      return true;
    }
    const shift = BigInt(128 - prefix);
    return targetIpv6.value >> shift === cidrIpv6.value >> shift;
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
  const targetIpv6 = targetIpv4 === undefined ? parseIpv6WithZone(targetHost) : undefined;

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

    const entryIpv6 = parseIpv6WithZone(normalizedEntry);
    if (entryIpv6 !== undefined) {
      if (
        targetIpv6 !== undefined &&
        targetIpv6.value === entryIpv6.value &&
        targetIpv6.zone === entryIpv6.zone
      ) {
        return true;
      }
      continue;
    }
    if (normalizedEntry.includes("%")) {
      continue;
    }

    const entryIpv4 = parseIpv4ToUint32(normalizedEntry);
    if (entryIpv4 !== undefined) {
      if (targetIpv4 === entryIpv4) {
        return true;
      }
      continue;
    }

    // 仅对非 IP 字面量做域名后缀匹配，防止 .1 / 1 / .4 误命中 IPv4 字面量。
    if (
      targetIpv4 === undefined &&
      targetIpv6 === undefined &&
      (targetHost === normalizedEntry || targetHost.endsWith(`.${normalizedEntry}`))
    ) {
      return true;
    }
  }

  return false;
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

async function readResponseBytesWithSignal(
  response: Response,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const stream = response.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  if (signal === undefined) {
    return new Uint8Array(await response.arrayBuffer());
  }

  // 使用 reader.cancel() 而非 body.cancel()，确保挂起的可读流在 abort 时可解除锁定并触发 cancel 回调。
  const reader = stream.getReader();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void reader.cancel().catch(() => undefined);
      reject(toAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    for (;;) {
      const readPromise = reader.read();
      readPromise.catch(() => undefined);
      const { done, value } = await Promise.race([readPromise, abortPromise]);
      if (done) {
        break;
      }
      chunks.push(value);
      totalLength += value.byteLength;
    }
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function normalizeBody(
  body: BodyInit | null | undefined,
  signal: AbortSignal | undefined,
): Promise<{ body: UndiciBodyInit | undefined; contentType: string | undefined }> {
  if (body === null || body === undefined) {
    return { body: undefined, contentType: undefined };
  }
  if (typeof body === "string" || body instanceof URLSearchParams || body instanceof ArrayBuffer) {
    return { body, contentType: undefined };
  }
  if (signal?.aborted) {
    if (body instanceof ReadableStream) {
      await body.cancel().catch(() => undefined);
    }
    throw toAbortError(signal);
  }
  // 跨 Node 内置与 npm undici 实例传递 Blob/FormData/ReadableStream/TypedArray 时统一读取为字节，并保留自动生成的 Content-Type。
  const tempResponse = new Response(body);
  const contentType = tempResponse.headers.get("content-type") ?? undefined;
  const bytes = await readResponseBytesWithSignal(tempResponse, signal);
  return { body: bytes, contentType };
}

export async function buildUndiciRequestInit(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  dispatcher: Dispatcher,
): Promise<{ url: string; init: UndiciRequestInit }> {
  let requestInput: Request | undefined;
  let url: string;
  if (typeof input === "string") {
    url = input;
  } else if (input instanceof URL) {
    url = input.toString();
  } else {
    requestInput = input;
    url = input.url;
  }

  const method = (init?.method ?? requestInput?.method ?? "GET").toUpperCase();
  const rawHeaders = init?.headers ?? requestInput?.headers;
  const rawSignal = init?.signal !== undefined ? init.signal : requestInput?.signal;
  const signal = rawSignal ?? undefined;
  const rawRedirect = init?.redirect ?? requestInput?.redirect;
  const rawBody = init?.body !== undefined ? init.body : requestInput?.body;

  const normalizedBody =
    method !== "GET" && method !== "HEAD"
      ? await normalizeBody(rawBody, signal)
      : { body: undefined, contentType: undefined };

  const headers = new Headers(rawHeaders);
  if (normalizedBody.contentType !== undefined && !headers.has("content-type")) {
    headers.set("content-type", normalizedBody.contentType);
  }

  const undiciInit: UndiciRequestInit = {
    method,
    dispatcher,
  };
  const headerEntries = Array.from(headers.entries());
  if (headerEntries.length > 0) {
    undiciInit.headers = headerEntries;
  }
  if (signal !== undefined) {
    undiciInit.signal = signal;
  }
  if (rawRedirect !== undefined) {
    undiciInit.redirect = rawRedirect;
  }
  if (normalizedBody.body !== undefined) {
    undiciInit.body = normalizedBody.body;
  }

  return { url, init: undiciInit };
}

export function shouldUseProxyForUrl(rawUrl: string, proxy: ProxyConfig): boolean {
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
  let closePromise: Promise<void> | undefined;

  const fetchImpl: FetchLike = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const dispatcher = shouldUseProxyForUrl(rawUrl, proxy) ? proxyAgent : directAgent;
    const { url, init: undiciInit } = await buildUndiciRequestInit(input, init, dispatcher);
    const response = await undiciFetch(url, undiciInit);
    return response as unknown as Response;
  };
  proxyFetchConfigs.set(fetchImpl, proxy);

  return {
    fetch: fetchImpl,
    close: () => {
      closePromise ??= Promise.all([proxyAgent.close(), directAgent.close()]).then(() => undefined);
      return closePromise;
    },
  };
}
