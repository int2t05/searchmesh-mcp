/**
 * Search Provider 适配器共享纯函数：参数钳制、摘要截断、时效换算与域名操作符拼装。
 */
import { FRESHNESS_VALUES, type Freshness } from "../../core/types.js";
import { normalizeDomainPattern } from "../../core/url.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_FRESHNESS: ReadonlySet<string> = new Set(FRESHNESS_VALUES);
const SAFE_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

const FRESHNESS_DAYS: Readonly<Record<Freshness, number>> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))?$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function isValidIsoDateOrDateTime(value: string): boolean {
  if (isValidIsoDate(value)) {
    return true;
  }
  const match = ISO_DATETIME_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  if (!isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    return false;
  }
  if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) {
    return false;
  }
  if (match[8] !== undefined && (Number(match[8]) > 23 || Number(match[9]) > 59)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function readNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function normalizeLimit(value: number, fallback = 5): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.trunc(value));
}

export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  return maxChars > 3 ? `${text.slice(0, maxChars - 3)}...` : text.slice(0, maxChars);
}

export function normalizeFreshness(freshness: Freshness | undefined): Freshness | undefined {
  if (freshness === undefined) {
    return undefined;
  }
  const normalized = freshness.trim().toLowerCase();
  return VALID_FRESHNESS.has(normalized) ? (normalized as Freshness) : undefined;
}

export function toFreshnessStartDate(
  freshness: Freshness | undefined,
  nowMs: number,
): string | undefined {
  const normalized = normalizeFreshness(freshness);
  if (normalized === undefined) {
    return undefined;
  }
  return new Date(nowMs - FRESHNESS_DAYS[normalized] * DAY_MS).toISOString();
}

export function toFreshnessDateString(
  freshness: Freshness | undefined,
  nowMs: number,
): string | undefined {
  return toFreshnessStartDate(freshness, nowMs)?.slice(0, 10);
}

function sanitizeDomain(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (
    /^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) &&
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://")
  ) {
    return undefined;
  }
  const host = normalizeDomainPattern(trimmed);
  // 仅放行安全域名字符，避免引号、空白或查询操作符注入上游检索语法。
  if (host === undefined || !SAFE_DOMAIN_PATTERN.test(host)) {
    return undefined;
  }
  return host;
}

function sanitizeDomains(domains?: readonly string[]): string[] {
  if (domains === undefined || domains.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  for (const raw of domains) {
    const domain = sanitizeDomain(raw);
    if (domain !== undefined) {
      seen.add(domain);
    }
  }
  return [...seen];
}

export function appendDomainOperators(
  query: string,
  includeDomains?: readonly string[],
  excludeDomains?: readonly string[],
): string {
  const trimmedQuery = query.trim();
  const parts: string[] = trimmedQuery.length > 0 ? [trimmedQuery] : [];

  const includes = sanitizeDomains(includeDomains);
  if (includes.length === 1) {
    parts.push(`site:${includes[0]}`);
  } else if (includes.length > 1) {
    parts.push(`(${includes.map((domain) => `site:${domain}`).join(" OR ")})`);
  }

  for (const domain of sanitizeDomains(excludeDomains)) {
    parts.push(`-site:${domain}`);
  }

  return parts.join(" ");
}
