/**
 * Provider 错误定义、凭证脱敏截断与降级原因归一化。
 */
import type { DegradationEntry, DegradationReason } from "./types.js";

export const MAX_ERROR_DETAIL_LENGTH = 200;

const REDACTED_PLACEHOLDER = "[REDACTED]";
const BEARER_PATTERN = /\b(Bearer)\s+[^\s"',;)]+/gi;
const AUTHORIZATION_PATTERN =
  /\b(Authorization["']?\s*[:=]\s*["']?(?:(?:Basic|Token|Digest|ApiKey|Bearer)\s+)?)([^\s"',;}&)]+)/gi;
const CREDENTIAL_FIELD_PATTERN =
  /\b((?:x[-_])?api[-_]?key|x[-_]subscription[-_]token|token)(["']?\s*[:=]\s*["']?)([^\s"',;}&)]+)/gi;

export class ProviderError extends Error {
  readonly reason: DegradationReason;
  declare readonly statusCode?: number;

  constructor(reason: DegradationReason, message: string, statusCode?: number) {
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
  // 同时纳入原文与 URL 编码形态，并按长度降序替换防止短串遮盖后残留尾部。
  const expanded = secrets.flatMap((secret) => {
    if (secret.length === 0) {
      return [];
    }
    const encoded = encodeURIComponent(secret);
    return encoded !== secret && encoded.length > 0 ? [secret, encoded] : [secret];
  });
  const sortedSecrets = [...new Set(expanded)].sort((a, b) => b.length - a.length);

  let redacted = text;
  for (const secret of sortedSecrets) {
    redacted = redacted.split(secret).join(REDACTED_PLACEHOLDER);
  }
  redacted = redacted.replace(BEARER_PATTERN, `$1 ${REDACTED_PLACEHOLDER}`);
  redacted = redacted.replace(AUTHORIZATION_PATTERN, `$1${REDACTED_PLACEHOLDER}`);
  redacted = redacted.replace(CREDENTIAL_FIELD_PATTERN, `$1$2${REDACTED_PLACEHOLDER}`);
  return redacted;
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

export function redactAndTruncate(
  raw: string,
  maxChars: number,
  secrets: readonly string[],
): string | undefined {
  // 先脱敏再截断，避免密钥跨截断边界泄露前缀。
  const cleaned = redactSecrets(raw, secrets).trim();
  if (cleaned.length === 0 || maxChars <= 0) {
    return undefined;
  }
  return truncateText(cleaned, maxChars);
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
