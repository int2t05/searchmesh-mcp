/**
 * Search Provider 适配器共享纯函数：参数钳制、时效换算与域名操作符拼装。
 */
import { FRESHNESS_VALUES, type Freshness } from "../../core/types.js";
import { redactAndTruncate } from "../../core/errors.js";
import { normalizeDomainPattern, parseHttpUrl } from "../../core/url.js";

export function readExtraUrl(raw: unknown, secrets: readonly string[]): string | undefined {
  if (typeof raw !== "string" || raw.length > 2048) return undefined;
  return parseHttpUrl(redactAndTruncate(raw, 2048, secrets));
}

export function extraStrings(raw: unknown, secrets: readonly string[], maxChars = 300): string[] {
  if (!Array.isArray(raw)) return [];
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const value = redactAndTruncate(entry, maxChars, secrets);
    if (value) values.push(value);
    if (values.length === 10) break;
  }
  return values;
}

export function extraFields(
  raw: Record<string, unknown>, keys: readonly string[], secrets: readonly string[],
): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of keys) {
    const entry = raw[key];
    if (typeof entry !== "string") continue;
    const text = redactAndTruncate(entry, 500, secrets);
    if (text) fields[key] = text;
  }
  return fields;
}

export function setSearchParams(endpoint: URL, options: Record<string, string | number | boolean | string[] | undefined>): void {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) endpoint.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
}

export const FULL_CONTENT_MAX_CHARS = 32_000;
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

export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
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
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split("-");
  return isValidCalendarDate(Number(year), Number(month), Number(day));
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
    const onlyInclude = includes[0];
    if (onlyInclude !== undefined) {
      parts.push(`site:${onlyInclude}`);
    }
  } else if (includes.length > 1) {
    parts.push(`(${includes.map((domain) => `site:${domain}`).join(" OR ")})`);
  }

  for (const domain of sanitizeDomains(excludeDomains)) {
    parts.push(`-site:${domain}`);
  }

  return parts.join(" ");
}
