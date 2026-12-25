import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_EXTRAS_STRING_LENGTH,
  DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
  canonicalizeProviderOptions,
  findForbiddenOptionKey,
  redactAndTruncate,
  sanitizeProviderExtras,
  truncateText,
} from "../../src/core/extras.js";

describe("extras helpers", () => {
  it("canonicalizeProviderOptions 递归排序键名并忽略 undefined 属性", () => {
    const left = {
      tavily: { include_answer: true, search_depth: "basic", unused: undefined },
      exa: { summary: true, highlights: { max_chars: 200, query: "test" } },
    };
    const right = {
      exa: { highlights: { query: "test", max_chars: 200 }, summary: true },
      tavily: { search_depth: "basic", include_answer: true },
    };

    expect(canonicalizeProviderOptions(left)).toBe(canonicalizeProviderOptions(right));
    expect(canonicalizeProviderOptions(undefined)).toBe("{}");
    expect(canonicalizeProviderOptions({})).toBe("{}");
    expect(canonicalizeProviderOptions({ exa: {} })).not.toBe("{}");
    expect(canonicalizeProviderOptions({ exa: { a: [1, undefined, { z: 2, a: 1 }] } })).toBe(
      '{"exa":{"a":[1,null,{"a":1,"z":2}]}}',
    );
  });

  it("findForbiddenOptionKey 识别任意层级的原型污染键", () => {
    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(findForbiddenOptionKey(protoObj)).toBe("__proto__");
    expect(findForbiddenOptionKey({ nested: { constructor: {} } })).toBe("constructor");
    expect(findForbiddenOptionKey({ arr: [{ prototype: "bad" }] })).toBe("prototype");
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic["self"] = cyclic;
    expect(findForbiddenOptionKey(cyclic)).toBeUndefined();
    expect(findForbiddenOptionKey({ exa: { type: "auto" } })).toBeUndefined();
  });

  it("sanitizeProviderExtras 对嵌套字符串与数组脱敏、剥离非 JSON 值与危险键、空结果返回 undefined", () => {
    const secret = "sk-extras-secret-999";
    const cyclic: Record<string, unknown> = { ok: "safe" };
    cyclic["self"] = cyclic;

    const raw = JSON.parse(
      `{"__proto__":{"bad":true},"answer":"key=${secret} Bearer abc-tok","nested":{"items":["${encodeURIComponent(secret)}",42,true,null],"empty":{}}}`,
    ) as Record<string, unknown>;
    raw["missing"] = undefined;
    raw["nan"] = Number.NaN;
    raw["fn"] = () => "nope";
    raw["cyclic"] = cyclic;

    const sanitized = sanitizeProviderExtras(raw, [secret]);
    expect(sanitized).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(sanitized, "__proto__")).toBe(false);
    expect(sanitized?.["answer"]).toBe("key=[REDACTED] Bearer [REDACTED]");
    expect(sanitized?.["nested"]).toEqual({
      items: ["[REDACTED]", 42, true, null],
      empty: {},
    });
    expect("missing" in sanitized!).toBe(false);
    expect("nan" in sanitized!).toBe(false);
    expect("fn" in sanitized!).toBe(false);
    expect(sanitized?.["cyclic"]).toEqual({ ok: "safe" });
    expect(JSON.stringify(sanitized)).not.toContain(secret);
    expect(JSON.stringify(sanitized)).not.toContain("abc-tok");

    expect(sanitizeProviderExtras({}, [secret])).toBeUndefined();
    expect(sanitizeProviderExtras({ only: undefined }, [secret])).toBeUndefined();
    expect(
      sanitizeProviderExtras(JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>, []),
    ).toBeUndefined();
  });

  it("sanitizeProviderExtras 强制单字段字符上限并保证总 UTF-8 字节不超过 maxBytes", () => {
    const longSingle = "x".repeat(DEFAULT_MAX_EXTRAS_STRING_LENGTH + 500);
    const singleCapped = sanitizeProviderExtras({ summary: longSingle }, []);
    expect(singleCapped).toBeDefined();
    expect(typeof singleCapped?.["summary"]).toBe("string");
    expect((singleCapped?.["summary"] as string).length).toBeLessThanOrEqual(
      DEFAULT_MAX_EXTRAS_STRING_LENGTH,
    );
    expect(singleCapped?.["extras_truncated"]).toBe(true);

    // 多字节 UTF-8 字符验证按字节而非仅字符数截断
    const multibyteBudget = 200;
    const multibyte = sanitizeProviderExtras(
      { answer: "中".repeat(120), items: Array.from({ length: 40 }, (_, i) => i) },
      [],
      multibyteBudget,
    );
    expect(multibyte).toBeDefined();
    expect(multibyte?.["extras_truncated"]).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(multibyte), "utf8")).toBeLessThanOrEqual(
      multibyteBudget,
    );

    // 大量小键超出预算时应确定性丢弃最大顶层键直至满足上限
    const manyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) {
      manyKeys[`k${i}`] = "v";
    }
    const tightBudget = 120;
    const dropped = sanitizeProviderExtras(manyKeys, [], tightBudget);
    expect(dropped).toBeDefined();
    expect(dropped?.["extras_truncated"]).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(dropped), "utf8")).toBeLessThanOrEqual(tightBudget);

    // 数组内的长字符串应先被缩短以满足字节预算
    const arrayStringsBudget = 120;
    const arrayStrings = sanitizeProviderExtras(
      { notes: ["a".repeat(80), "b".repeat(80)] },
      [],
      arrayStringsBudget,
    );
    expect(arrayStrings).toBeDefined();
    expect(arrayStrings?.["extras_truncated"]).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(arrayStrings), "utf8")).toBeLessThanOrEqual(
      arrayStringsBudget,
    );

    // 无长字符串时应从最长数组尾部裁剪元素以满足字节预算
    const numericArrayBudget = 100;
    const numericArray = sanitizeProviderExtras(
      { items: Array.from({ length: 60 }, (_, i) => i) },
      [],
      numericArrayBudget,
    );
    expect(numericArray).toBeDefined();
    expect(numericArray?.["extras_truncated"]).toBe(true);
    expect((numericArray?.["items"] as unknown[]).length).toBeLessThan(60);
    expect(Buffer.byteLength(JSON.stringify(numericArray), "utf8")).toBeLessThanOrEqual(
      numericArrayBudget,
    );

    // 默认上限小于 25 字节无法容纳截断标记时返回 undefined，绝不越界
    expect(DEFAULT_MAX_PROVIDER_EXTRAS_BYTES).toBe(16_384);
    expect(sanitizeProviderExtras({ a: "1234567890123456789012345" }, [], 10)).toBeUndefined();
    expect(sanitizeProviderExtras({ a: "12345" }, [], 0)).toBeUndefined();
    expect(sanitizeProviderExtras({ a: "12345" }, [], 3)).toBeUndefined();
  });

  it("sanitizeProviderExtras 在默认字符截断边界前完成脱敏，避免泄露密钥前缀", () => {
    const secret = "sk-boundary-secret-987654321";
    const prefixLen = DEFAULT_MAX_EXTRAS_STRING_LENGTH - 10;
    const raw = `${"p".repeat(prefixLen)}${secret}${"z".repeat(40)}`;

    const sanitized = sanitizeProviderExtras({ summary: raw }, [secret]);
    expect(sanitized).toBeDefined();
    expect(sanitized?.["extras_truncated"]).toBe(true);
    const summary = sanitized?.["summary"] as string;
    expect(summary.length).toBeLessThanOrEqual(DEFAULT_MAX_EXTRAS_STRING_LENGTH);
    expect(summary).not.toContain("sk-boun");
    expect(summary).toContain("[REDACT");
  });

  it("truncateText 与 redactAndTruncate 正确处理小上限、空白与跨边界脱敏", () => {
    expect(truncateText("abcdef", 0)).toBe("");
    expect(truncateText("abcdef", -3)).toBe("");
    expect(truncateText("abcdef", 2)).toBe("ab");
    expect(truncateText("abcdef", 3)).toBe("abc");
    expect(truncateText("abcdef", 4)).toBe("a...");
    expect(truncateText("abc", 3)).toBe("abc");

    const secret = "sk-adapter-boundary-12345";
    expect(redactAndTruncate("   ", 20, [secret])).toBeUndefined();
    expect(redactAndTruncate("hello", 0, [secret])).toBeUndefined();
    expect(redactAndTruncate("  hello world  ", 3, [secret])).toBe("hel");
    const redacted = redactAndTruncate(`${"x".repeat(15)}${secret}tail`, 25, [secret]);
    expect(redacted).toBe(`${"x".repeat(15)}[REDACT...`);
    expect(redacted).not.toContain("sk-");
  });
});
