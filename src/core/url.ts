/**
 * URL 归一化与域名过滤工具，用于跨 Provider 去重与检索范围控制。
 */

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "spm",
  "igshid",
]);

export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function normalizeDomainPattern(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return undefined;
  }
  const withScheme =
    trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? trimmed
      : `http://${trimmed.replace(/^\.+/, "")}`;
  try {
    const hostname = new URL(withScheme).hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
    return hostname.length > 0 ? hostname : undefined;
  } catch {
    return undefined;
  }
}

function matchesDomain(hostname: string, pattern: string): boolean {
  return hostname === pattern || hostname.endsWith(`.${pattern}`);
}

export function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    // WHATWG URL 自动完成 scheme/host 小写化及 :80/:443 默认端口移除。
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  parsed.hash = "";

  const keptParams: [string, string][] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (!lowerKey.startsWith("utm_") && !TRACKING_PARAMS.has(lowerKey)) {
      keptParams.push([key, value]);
    }
  }
  keptParams.sort((a, b) => compareCodeUnits(a[0], b[0]) || compareCodeUnits(a[1], b[1]));

  const sortedParams = new URLSearchParams();
  for (const [key, value] of keptParams) {
    sortedParams.append(key, value);
  }
  parsed.search = sortedParams.toString();

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  }

  return parsed.toString();
}

export function parseHttpUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function extractHostname(rawUrl: string): string | undefined {
  try {
    const hostname = new URL(rawUrl.trim()).hostname.toLowerCase();
    return hostname.length > 0 ? hostname : undefined;
  } catch {
    return undefined;
  }
}

export function matchesDomainFilter(
  rawUrl: string,
  includeDomains?: readonly string[],
  excludeDomains?: readonly string[],
): boolean {
  const includePatterns = (includeDomains ?? [])
    .map(normalizeDomainPattern)
    .filter((pattern): pattern is string => pattern !== undefined);
  const excludePatterns = (excludeDomains ?? [])
    .map(normalizeDomainPattern)
    .filter((pattern): pattern is string => pattern !== undefined);

  if (includePatterns.length === 0 && excludePatterns.length === 0) {
    return true;
  }

  const hostname = extractHostname(rawUrl);
  if (hostname === undefined) {
    return false;
  }
  if (excludePatterns.some((pattern) => matchesDomain(hostname, pattern))) {
    return false;
  }
  if (includePatterns.length > 0) {
    return includePatterns.some((pattern) => matchesDomain(hostname, pattern));
  }
  return true;
}
