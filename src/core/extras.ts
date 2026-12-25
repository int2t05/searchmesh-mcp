/**
 * Provider 扩展选项规范化、原型污染防护与 extras 脱敏截断工具。
 */
import { redactSecrets } from "./errors.js";
import { isPlainObject } from "./http.js";
import type { ProviderOptionsMap } from "./types.js";
import { compareCodeUnits } from "./url.js";

export const DEFAULT_MAX_PROVIDER_EXTRAS_BYTES = 16_384;
export const DEFAULT_MAX_EXTRAS_STRING_LENGTH = 4_000;

const TRUNCATION_FLAG_KEY = "extras_truncated";
const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  return maxChars > 3 ? `${text.slice(0, maxChars - 3)}...` : text.slice(0, maxChars);
}

export function redactAndTruncate(
  raw: string,
  maxChars: number,
  secrets: readonly string[],
): string | undefined {
  // 先脱敏再截断，避免密钥跨适配器截断边界泄露前缀。
  const cleaned = redactSecrets(raw, secrets).trim();
  if (cleaned.length === 0 || maxChars <= 0) {
    return undefined;
  }
  return truncateText(cleaned, maxChars);
}

function shrinkString(text: string): string {
  if (text.length <= 4) {
    return "";
  }
  const nextLen = Math.floor(text.length / 2);
  return nextLen > 3 ? `${text.slice(0, nextLen - 3)}...` : text.slice(0, nextLen);
}

function utf8JsonByteLength(value: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value)
      .filter((key) => !FORBIDDEN_OPTION_KEYS.has(key))
      .sort(compareCodeUnits);
    for (const key of keys) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalizeValue(entry);
      }
    }
    return out;
  }
  return value;
}

export function findForbiddenOptionKey(
  value: unknown,
  seen = new WeakSet<object>(),
): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenOptionKey(item, seen);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OPTION_KEYS.has(key)) {
      return key;
    }
    const found = findForbiddenOptionKey((value as Record<string, unknown>)[key], seen);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

export function canonicalizeProviderOptions(options?: ProviderOptionsMap): string {
  if (options === undefined) {
    return "{}";
  }
  return JSON.stringify(canonicalizeValue(options));
}

interface SanitizeState {
  readonly secrets: readonly string[];
  readonly maxStringLength: number;
  readonly seen: WeakSet<object>;
  truncated: boolean;
}

function sanitizeValue(value: unknown, state: SanitizeState): unknown {
  if (typeof value === "string") {
    // 先脱敏再截断，避免密钥跨截断边界泄露前缀。
    const redacted = redactSecrets(value, state.secrets);
    if (redacted.length > state.maxStringLength) {
      state.truncated = true;
      return truncateText(redacted, state.maxStringLength);
    }
    return redacted;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "boolean" || value === null) {
    return value;
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (state.seen.has(value)) {
    return undefined;
  }
  state.seen.add(value);

  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        const sanitized = sanitizeValue(item, state);
        if (sanitized !== undefined) {
          out.push(sanitized);
        }
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OPTION_KEYS.has(key)) {
        continue;
      }
      const sanitized = sanitizeValue((value as Record<string, unknown>)[key], state);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  } finally {
    state.seen.delete(value);
  }
}

interface StringSlot {
  byteLength: number;
  apply: () => void;
}

interface ArraySlot {
  length: number;
  apply: () => void;
}

function findLargestString(node: unknown, best: { slot: StringSlot | undefined }): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const item: unknown = node[i];
      if (typeof item === "string" && item.length > 0) {
        const byteLength = Buffer.byteLength(item, "utf8");
        if (best.slot === undefined || byteLength > best.slot.byteLength) {
          const next = shrinkString(item);
          best.slot = {
            byteLength,
            apply: () => {
              node[i] = next;
            },
          };
        }
      } else {
        findLargestString(item, best);
      }
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      const entry = node[key];
      if (typeof entry === "string" && entry.length > 0) {
        const byteLength = Buffer.byteLength(entry, "utf8");
        if (best.slot === undefined || byteLength > best.slot.byteLength) {
          const next = shrinkString(entry);
          best.slot = {
            byteLength,
            apply: () => {
              node[key] = next;
            },
          };
        }
      } else {
        findLargestString(entry, best);
      }
    }
  }
}

function findLongestArray(node: unknown, best: { slot: ArraySlot | undefined }): void {
  if (Array.isArray(node)) {
    if (node.length > 0 && (best.slot === undefined || node.length > best.slot.length)) {
      best.slot = {
        length: node.length,
        apply: () => {
          node.pop();
        },
      };
    }
    for (const item of node) {
      findLongestArray(item, best);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      findLongestArray(node[key], best);
    }
  }
}

function dropLargestTopLevelKey(record: Record<string, unknown>): boolean {
  let largestKey: string | undefined;
  let largestBytes = -1;
  for (const key of Object.keys(record)) {
    if (key === TRUNCATION_FLAG_KEY) {
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify({ [key]: record[key] }), "utf8");
    if (bytes > largestBytes) {
      largestBytes = bytes;
      largestKey = key;
    }
  }
  if (largestKey === undefined) {
    return false;
  }
  delete record[largestKey];
  return true;
}

export function sanitizeProviderExtras(
  raw: Record<string, unknown>,
  secrets: readonly string[],
  maxBytes = DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
): Record<string, unknown> | undefined {
  const effectiveMaxBytes = Math.max(0, maxBytes);
  const state: SanitizeState = {
    secrets,
    maxStringLength: Math.min(DEFAULT_MAX_EXTRAS_STRING_LENGTH, effectiveMaxBytes),
    seen: new WeakSet<object>(),
    truncated: false,
  };

  const sanitized = sanitizeValue(raw, state);
  if (!isPlainObject(sanitized) || Object.keys(sanitized).length === 0) {
    return undefined;
  }

  if (state.truncated) {
    sanitized[TRUNCATION_FLAG_KEY] = true;
  }

  while (utf8JsonByteLength(sanitized) > effectiveMaxBytes) {
    sanitized[TRUNCATION_FLAG_KEY] = true;

    const largestString: { slot: StringSlot | undefined } = { slot: undefined };
    findLargestString(sanitized, largestString);
    if (largestString.slot !== undefined) {
      largestString.slot.apply();
      continue;
    }

    const longestArray: { slot: ArraySlot | undefined } = { slot: undefined };
    findLongestArray(sanitized, longestArray);
    if (longestArray.slot !== undefined) {
      longestArray.slot.apply();
      continue;
    }

    if (!dropLargestTopLevelKey(sanitized)) {
      return undefined;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}
