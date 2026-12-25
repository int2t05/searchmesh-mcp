import { describe, expect, it } from "vitest";
import {
  MAX_ERROR_DETAIL_LENGTH,
  ProviderError,
  isAbortOrTimeoutError,
  redactSecrets,
  toDegradationEntry,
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
  });
});

describe("redactSecrets", () => {
  it("按长度降序脱敏已知 secret，避免短串遮盖后残留尾部", () => {
    const redacted = redactSecrets("key=sk-1234567890 short=sk-123", ["sk-123", "sk-1234567890"]);
    expect(redacted).not.toContain("7890");
    expect(redacted).not.toContain("sk-123");
    expect(redacted).toBe("key=[REDACTED] short=[REDACTED]");
  });

  it("脱敏 Bearer token 与 x-api-key 样式凭证", () => {
    const input =
      'Authorization: Bearer live_tok.123, {"x-api-key": "abc-xyz"}, api_key=foo&q=bar';
    const redacted = redactSecrets(input, []);

    expect(redacted).not.toContain("live_tok.123");
    expect(redacted).not.toContain("abc-xyz");
    expect(redacted).not.toContain("foo");
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain('"x-api-key": "[REDACTED]"');
    expect(redacted).toContain("api_key=[REDACTED]&q=bar");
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
  });
});
