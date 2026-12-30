import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../../src/core/errors.js";
import {
  assertHttpOk,
  createTimeoutSignal,
  isPlainObject,
  readNumber,
  readResponseBytesWithLimit,
  readResponseJsonWithLimit,
  readResponseTextWithLimit,
  readString,
  readStringArray,
} from "../../src/core/http.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createTimeoutSignal", () => {
  it("父信号取消原因为 null 时提供 AbortError", () => {
    const child = createTimeoutSignal(AbortSignal.abort(null), 100);
    expect(child.signal.reason).toMatchObject({ name: "AbortError" });
    child.dispose();
  });

  it("超时后触发 TimeoutError，dispose 后不再触发", () => {
    vi.useFakeTimers();
    const parent = new AbortController();

    const active = createTimeoutSignal(parent.signal, 100);
    vi.advanceTimersByTime(100);
    expect(active.signal.aborted).toBe(true);
    expect((active.signal.reason as Error).name).toBe("TimeoutError");
    active.dispose();

    const disposed = createTimeoutSignal(parent.signal, 100);
    disposed.dispose();
    vi.advanceTimersByTime(500);
    expect(disposed.signal.aborted).toBe(false);
  });

  it("父信号已取消或随后取消时立即传播", () => {
    const preAborted = new AbortController();
    preAborted.abort(new DOMException("stop", "AbortError"));
    const first = createTimeoutSignal(preAborted.signal, 1000);
    expect(first.signal.aborted).toBe(true);
    expect((first.signal.reason as Error).name).toBe("AbortError");
    first.dispose();

    const parent = new AbortController();
    const second = createTimeoutSignal(parent.signal, 1000);
    parent.abort(new DOMException("cancelled", "AbortError"));
    expect(second.signal.aborted).toBe(true);
    second.dispose();
  });
});

describe("response limit readers", () => {
  it.each(["10", "unknown"])("取消流失败仍报告超限，Content-Length 为 %s", async (length) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const response = new Response(stream, { headers: { "content-length": length } });
    await expect(readResponseBytesWithLimit(response, 5)).rejects.toMatchObject({
      reason: "invalid_response",
    });
  });

  it("无响应体时也拒绝超限声明", async () => {
    const response = new Response(null, { headers: { "content-length": "10" } });
    await expect(readResponseBytesWithLimit(response, 5)).rejects.toThrow("exceeds limit");
  });

  it("Content-Length 超限时提前拒绝并取消流", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("0123456789"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, {
      headers: { "content-length": "10" },
    });

    await expect(readResponseBytesWithLimit(response, 5)).rejects.toMatchObject({
      reason: "invalid_response",
    });
    expect(cancelled).toBe(true);
  });

  it("流式读取超过 maxBytes 时立即取消 reader 并抛 invalid_response", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream);

    await expect(readResponseBytesWithLimit(response, 6)).rejects.toBeInstanceOf(ProviderError);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
  });

  it("无 body 响应体超限时抛 invalid_response，未超限时正常读取", async () => {
    const okResponse = new Response("hello");
    expect(await readResponseTextWithLimit(okResponse, 10)).toBe("hello");

    const nullBodyOk = {
      headers: new Headers(),
      body: null,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode("1234").buffer),
    } as Response;
    expect(await readResponseTextWithLimit(nullBodyOk, 5)).toBe("1234");

    const fakeResponse = {
      headers: new Headers(),
      body: null,
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode("1234567").buffer),
    } as Response;
    await expect(readResponseBytesWithLimit(fakeResponse, 5)).rejects.toMatchObject({
      reason: "invalid_response",
    });
  });

  it("readResponseJsonWithLimit 正常解析 JSON 并在语法错误时抛 invalid_response", async () => {
    const valid = new Response(JSON.stringify({ ok: true }));
    expect(await readResponseJsonWithLimit(valid, 100)).toEqual({ ok: true });

    const invalid = new Response("{bad json");
    await expect(readResponseJsonWithLimit(invalid, 100)).rejects.toMatchObject({
      reason: "invalid_response",
    });
  });
});

describe("assertHttpOk", () => {
  it("2xx 直接通过，429 映射 rate_limited，其余映射 http_error 并脱敏", async () => {
    await expect(assertHttpOk(new Response("ok", { status: 200 }), "exa", [])).resolves.toBe(
      undefined,
    );

    const secret = "secret-api-key";
    await expect(
      assertHttpOk(new Response(`quota hit ${secret}`, { status: 429 }), "exa", [secret]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ProviderError &&
        err.reason === "rate_limited" &&
        err.statusCode === 429 &&
        err.message.includes("[REDACTED]") &&
        !err.message.includes(secret),
    );

    try {
      await assertHttpOk(new Response(`boom Bearer tok-123`, { status: 500 }), "brave", []);
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      const providerErr = err as ProviderError;
      expect(providerErr.reason).toBe("http_error");
      expect(providerErr.statusCode).toBe(500);
      expect(providerErr.message).not.toContain("tok-123");
    }
  });

  it("错误体超过 4096 字节时仍正确映射 HTTP 状态而非误报 invalid_response", async () => {
    const huge = "x".repeat(5000);
    await expect(
      assertHttpOk(new Response(huge, { status: 503, statusText: "Service Unavailable" }), "jina", []),
    ).rejects.toMatchObject({
      reason: "http_error",
      statusCode: 503,
    });

    await expect(
      assertHttpOk(new Response("", { status: 502, statusText: "" }), "jina", []),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProviderError && err.message === "jina returned HTTP 502",
    );
  });
});

describe("narrowing helpers", () => {
  it("严格区分普通对象、字符串、有限数字与字符串数组", () => {
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject("str")).toBe(false);

    const obj = {
      title: "hello",
      score: 0.9,
      badScore: Number.NaN,
      tags: ["a", "b"],
      mixedTags: ["a", 1],
    };

    expect(readString(obj, "title")).toBe("hello");
    expect(readString(obj, "score")).toBeUndefined();
    expect(readNumber(obj, "score")).toBe(0.9);
    expect(readNumber(obj, "badScore")).toBeUndefined();
    expect(readStringArray(obj, "tags")).toEqual(["a", "b"]);
    expect(readStringArray(obj, "title")).toBeUndefined();
    expect(readStringArray({ tags: [] }, "tags")).toEqual([]);
    expect(readStringArray(obj, "mixedTags")).toBeUndefined();
  });
});
