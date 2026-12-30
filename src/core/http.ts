/**
 * HTTP 超时控制、流式字节/HTML 解析上限、状态校验与边界 JSON 窄化辅助函数。
 */
import { ProviderError, redactAndSummarizeErrorText } from "./errors.js";
import type { DegradationReason } from "./types.js";

export const MAX_HTML_PARSE_CHARS = 1_000_000;

export function assertHtmlParseLength(html: string): void {
  // 限制 HTML 字符长度，降低 linkedom/domutils 在极长或深层嵌套文档上的解析开销。
  if (html.length > MAX_HTML_PARSE_CHARS) {
    throw new ProviderError(
      "invalid_response",
      `HTML document exceeds maximum length of ${String(MAX_HTML_PARSE_CHARS)} characters`,
    );
  }
}

const MAX_ERROR_BODY_BYTES = 4096;
const CONTENT_LENGTH_PATTERN = /^\d+$/;

function exceedLimitError(maxBytes: number): ProviderError {
  return new ProviderError("invalid_response", `Response body exceeds limit of ${String(maxBytes)} bytes`);
}

export function createTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const forwardAbort = () => {
    controller.abort(parentSignal.reason ?? new DOMException("Request aborted", "AbortError"));
  };

  if (parentSignal.aborted) {
    forwardAbort();
    return { signal: controller.signal, dispose: () => undefined };
  }

  parentSignal.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Request timed out after ${String(timeoutMs)}ms`, "TimeoutError"));
  }, Math.max(0, timeoutMs));

  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", forwardAbort);
    },
  };
}

export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength !== undefined && CONTENT_LENGTH_PATTERN.test(rawLength)) {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw exceedLimitError(maxBytes);
    }
  }

  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw exceedLimitError(maxBytes);
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw exceedLimitError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const bytes = await readResponseBytesWithLimit(response, maxBytes);
  return new TextDecoder().decode(bytes);
}

export async function readResponseJsonWithLimit(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const text = await readResponseTextWithLimit(response, maxBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    throw new ProviderError("invalid_response", `Invalid JSON response: ${detail}`);
  }
}

export async function assertHttpOk(
  response: Response,
  providerId: string,
  secrets: readonly string[],
): Promise<void> {
  if (response.ok) {
    return;
  }

  // 错误体读取失败或超限时仅回退 statusText，避免掩盖真实 HTTP 状态。
  const bodySummary = await readResponseTextWithLimit(response, MAX_ERROR_BODY_BYTES).then(
    (text) => redactAndSummarizeErrorText(text, secrets),
    () => "",
  );

  const summary =
    bodySummary.length > 0
      ? bodySummary
      : redactAndSummarizeErrorText(response.statusText, secrets);
  const reason: DegradationReason = response.status === 429 ? "rate_limited" : "http_error";
  const suffix = summary.length > 0 ? `: ${summary}` : "";
  throw new ProviderError(reason, `${providerId} returned HTTP ${String(response.status)}${suffix}`, response.status);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

export function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readStringArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const value = obj[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.every((item): item is string => typeof item === "string") ? value : undefined;
}
