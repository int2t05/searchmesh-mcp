import { describe, expect, it } from "vitest";
import {
  MAX_ERROR_DETAIL_LENGTH,
  ProviderError,
  isAbortOrTimeoutError,
  redactAndSummarizeErrorText,
  redactAndTruncate,
  redactSecrets,
  toDegradationEntry,
  truncateText,
} from "../../src/core/errors.js";

describe("ProviderError", () => {
  it("记录 reason 并按需保留 statusCode", () => {
    const withStatus = new ProviderError("http_error", "upstream failed", 502);
    expect(withStatus.name).toBe("ProviderError");
    expect(withStatus.reason).toBe("http_error");
    expect(withStatus.statusCode).toBe(502);

    const withoutStatus = new ProviderError("empty_results", "no items");
    expect(withoutStatus.reason).toBe("empty_results");
    expect("statusCode" in withoutStatus).toBe(false);
  });
});

describe("isAbortOrTimeoutError", () => {
  it("识别 AbortError、TimeoutError 与普通错误", () => {
    expect(isAbortOrTimeoutError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isAbortOrTimeoutError(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isAbortOrTimeoutError(Object.assign(new Error("abort"), { code: "ABORT_ERR" }))).toBe(
      true,
    );
    expect(isAbortOrTimeoutError(new Error("ECONNRESET"))).toBe(false);
    expect(isAbortOrTimeoutError("AbortError")).toBe(false);
    expect(isAbortOrTimeoutError(null)).toBe(false);
  });
});

describe("redactSecrets", () => {
  it("忽略空密钥项并按长度降序脱敏已知 secret，避免短串遮盖后残留尾部", () => {
    const redacted = redactSecrets("key=sk-1234567890 short=sk-123", ["", "sk-123", "sk-1234567890"]);
    expect(redacted).not.toContain("7890");
    expect(redacted).not.toContain("sk-123");
    expect(redacted).toBe("key=[REDACTED] short=[REDACTED]");
  });

  it("脱敏 Bearer、Authorization、x-api-key、X-Subscription-Token、token 与 URL 编码密钥", () => {
    const rawSecret = "sec+ret/123=abc";
    const encodedSecret = encodeURIComponent(rawSecret);
    const input = [
      "Authorization: Bearer live_tok.123",
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization: Token custom_tok_9",
      '{"x-api-key": "abc-xyz"}',
      "X-Subscription-Token: brave-secret-42",
      'api_key=foo&token=my_tok_77&{"token": "json_tok_88"}',
      `raw=${rawSecret} enc=${encodedSecret}`,
    ].join(", ");
    const redacted = redactSecrets(input, [rawSecret]);

    expect(redacted).not.toContain("live_tok.123");
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("custom_tok_9");
    expect(redacted).not.toContain("abc-xyz");
    expect(redacted).not.toContain("brave-secret-42");
    expect(redacted).not.toContain("foo");
    expect(redacted).not.toContain("my_tok_77");
    expect(redacted).not.toContain("json_tok_88");
    expect(redacted).not.toContain(rawSecret);
    expect(redacted).not.toContain(encodedSecret);
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain("Authorization: Basic [REDACTED]");
    expect(redacted).toContain("Authorization: Token [REDACTED]");
    expect(redacted).toContain('"x-api-key": "[REDACTED]"');
    expect(redacted).toContain("X-Subscription-Token: [REDACTED]");
    expect(redacted).toContain("api_key=[REDACTED]&token=[REDACTED]");
    expect(redacted).toContain('"token": "[REDACTED]"');
    expect(redacted).toContain("raw=[REDACTED] enc=[REDACTED]");
  });
});

describe("toDegradationEntry", () => {
  it("区分 ProviderError、超时错误与网络错误并截断脱敏 detail", () => {
    const secret = "super-secret-value";
    const providerEntry = toDegradationEntry(
      "exa",
      new ProviderError("rate_limited", `429 with ${secret}`),
      [secret],
    );
    expect(providerEntry).toEqual({
      provider: "exa",
      reason: "rate_limited",
      detail: "429 with [REDACTED]",
    });

    const timeoutEntry = toDegradationEntry(
      "tavily",
      new DOMException("request timed out", "TimeoutError"),
      [],
    );
    expect(timeoutEntry.provider).toBe("tavily");
    expect(timeoutEntry.reason).toBe("timeout");

    const longDetail = `${"x".repeat(300)} ${secret}`;
    const networkEntry = toDegradationEntry("brave", new Error(longDetail), [secret]);
    expect(networkEntry.reason).toBe("network_error");
    expect(networkEntry.detail).not.toContain(secret);
    expect((networkEntry.detail ?? "").length).toBeLessThanOrEqual(MAX_ERROR_DETAIL_LENGTH);

    const emptyDetailEntry = toDegradationEntry("jina", new ProviderError("empty_results", ""), []);
    expect("detail" in emptyDetailEntry).toBe(false);

    const nonErrorTimeout = toDegradationEntry("exa", { name: "TimeoutError" }, []);
    expect(nonErrorTimeout.reason).toBe("timeout");

    const nonErrorNetwork = toDegradationEntry("brave", "socket hang up", []);
    expect(nonErrorNetwork).toEqual({
      provider: "brave",
      reason: "network_error",
      detail: "socket hang up",
    });

    expect(redactAndSummarizeErrorText("abcdef", [], 3)).toBe("abc");
  });
});

describe("文本截断", () => {
  it("按上限截断并在空间足够时添加省略号", () => {
    expect(truncateText("abcdef", 0)).toBe("");
    expect(truncateText("abcdef", -3)).toBe("");
    expect(truncateText("abcdef", 2)).toBe("ab");
    expect(truncateText("abcdef", 3)).toBe("abc");
    expect(truncateText("abcdef", 4)).toBe("a...");
    expect(truncateText("abc", 3)).toBe("abc");
    expect(truncateText("abcd", 4)).toBe("abcd");
  });

  it("先脱敏再去除空白并截断，避免泄露跨边界的密钥前缀", () => {
    expect(redactAndTruncate("", 20, [])).toBeUndefined();
    expect(redactAndTruncate("hello", -1, [])).toBeUndefined();
    const secret = "sk-adapter-boundary-12345";
    expect(redactAndTruncate("   ", 20, [secret])).toBeUndefined();
    expect(redactAndTruncate("hello", 0, [secret])).toBeUndefined();
    expect(redactAndTruncate("  hello world  ", 3, [secret])).toBe("hel");
    const redacted = redactAndTruncate(`${"x".repeat(15)}${secret}tail`, 25, [secret]);
    expect(redacted).toBe(`${"x".repeat(15)}[REDACT...`);
    expect(redacted).not.toContain("sk-");
  });
});

it("truncateText 在可保留正文时才加入省略号", () => {
  expect([1, 2, 3, 4, 5].map((limit) => truncateText("abcdef", limit)))
    .toEqual(["a", "ab", "abc", "a...", "ab..."]);
});
