/**
 * Provider 错误定义、凭证脱敏与降级原因归一化。
 */
import type { DegradationEntry, DegradationReason } from "./types.js";

export const MAX_ERROR_DETAIL_LENGTH = 200;

const REDACTED_PLACEHOLDER = "[REDACTED]";
const BEARER_PATTERN = /\b(Bearer)\s+[^\s"',;)]+/gi;
const API_KEY_PATTERN = /\b((?:x[-_])?api[-_]?key)(["']?\s*[:=]\s*["']?)([^\s"',;}&]+)/gi;

export class ProviderError extends Error {
  readonly reason: DegradationReason;
  declare readonly statusCode?: number;

  constructor(reason: DegradationReason, message: string, statusCode?: number | undefined) {
    super(message);
    this.name = "ProviderError";
    this.reason = reason;
    // exactOptionalPropertyTypes + useDefineForClassFields 下用 declare，仅在传入时定义属性。
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
  }
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const name = "name" in err ? err.name : undefined;
  const code = "code" in err ? err.code : undefined;
  return name === "AbortError" || name === "TimeoutError" || code === "ABORT_ERR";
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  // 按长度降序替换，防止短 secret 先匹配导致长 secret 残留尾部。
  const sortedSecrets = [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
    (a, b) => b.length - a.length,
  );

  let redacted = text;
  for (const secret of sortedSecrets) {
    redacted = redacted.split(secret).join(REDACTED_PLACEHOLDER);
  }
  redacted = redacted.replace(BEARER_PATTERN, `$1 ${REDACTED_PLACEHOLDER}`);
  redacted = redacted.replace(API_KEY_PATTERN, `$1$2${REDACTED_PLACEHOLDER}`);
  return redacted;
}

export function redactAndSummarizeErrorText(
  text: string,
  secrets: readonly string[],
  maxLength = MAX_ERROR_DETAIL_LENGTH,
): string {
  // 先脱敏再截断，避免密钥跨截断边界泄露前缀。
  const normalized = redactSecrets(text, secrets).replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return maxLength > 3
    ? `${normalized.slice(0, maxLength - 3)}...`
    : normalized.slice(0, maxLength);
}

export function toDegradationEntry(
  provider: string,
  err: unknown,
  secrets: readonly string[],
): DegradationEntry {
  let reason: DegradationReason;
  let rawMessage: string;

  if (err instanceof ProviderError) {
    reason = err.reason;
    rawMessage = err.message;
  } else if (isAbortOrTimeoutError(err)) {
    reason = "timeout";
    rawMessage = err instanceof Error ? err.message : String(err);
  } else {
    reason = "network_error";
    rawMessage = err instanceof Error ? err.message : String(err);
  }

  const detail = redactAndSummarizeErrorText(rawMessage, secrets);
  return detail.length > 0 ? { provider, reason, detail } : { provider, reason };
}
