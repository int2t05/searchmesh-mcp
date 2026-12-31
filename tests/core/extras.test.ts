import { required } from "../required.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_EXTRAS_STRING_LENGTH,
  DEFAULT_MAX_PROVIDER_EXTRAS_BYTES,
  canonicalizeProviderOptions,
  sanitizeProviderExtras,
} from "../../src/core/extras.js";
import { findForbiddenOptionKey } from "../../src/core/schema.js";

describe("extras helpers", () => {
  it("允许仅含安全选项的嵌套数组", () => {
    expect(findForbiddenOptionKey([{ filters: ["news", "books"] }, []])).toBeUndefined();
  });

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
    expect("missing" in required(sanitized)).toBe(false);
    expect("nan" in required(sanitized)).toBe(false);
    expect("fn" in required(sanitized)).toBe(false);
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
      manyKeys[`k${String(i)}`] = "v";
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
});

describe("extras 精确字节预算", () => {
  function checkBudget(raw: Record<string, unknown>, kept: Record<string, unknown>): void {
    const expected = { ...kept, extras_truncated: true };
    const budget = Buffer.byteLength(JSON.stringify(expected));
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(budget);
    expect(sanitizeProviderExtras(raw, [], budget)).toStrictEqual(expected);
  }

  it("按 UTF-8 字节优先缩短数组内最大字符串，同长保留后者", () => {
    const large = "界".repeat(40);
    const other = { short: ["a".repeat(50)], numbers: [1, 2, 3] };
    checkBudget(
      { ...other, values: ["", large, large, "end"] },
      { ...other, values: ["", "界".repeat(17) + "...", large, "end"] },
    );
  });

  it("跨顶层、数组与嵌套对象比较字符串大小", () => {
    const large = "x".repeat(81);
    const reduced = "x".repeat(37) + "...";
    const fields = { a: "first", b: "last" };
    checkBudget(
      { ...fields, nested: [{ text: large }], tail: "tail" },
      { ...fields, nested: [{ text: reduced }], tail: "tail" },
    );
    checkBudget(
      { a: "a", text: large, nested: { text: large }, b: "b" },
      { a: "a", text: reduced, nested: { text: large }, b: "b" },
    );
  });

  it("四字符清空，五字符减半，刚好够用时停止", () => {
    for (const [value, kept] of [["abcd", ""], ["abcde", "ab"]] as const) {
      const raw = { value, extras_truncated: true };
      const expected = { value: kept, extras_truncated: true };
      expect(sanitizeProviderExtras(raw, [], Buffer.byteLength(JSON.stringify(expected))))
        .toStrictEqual(expected);
    }
  });

  it("优先弹出最长数组末项，同长时先处理首个数组", () => {
    const tail = { a: 123456789, b: 987654321, c: true };
    const rest = { other: [1, 2, 3], end: [1] };
    checkBudget(
      { start: [0], nested: { items: [1, 2, tail] }, ...rest },
      { start: [0], nested: { items: [1, 2] }, ...rest },
    );
  });

  it("先删除最大顶层键，预算不足以保留标记时返回 undefined", () => {
    const key = "k".repeat(40);
    checkBudget({ a: 1, [key]: true, b: [] }, { a: 1, b: [] });
    checkBudget({ [key]: 1 }, {});
    expect(sanitizeProviderExtras({ [key]: 1 }, [], 24)).toBeUndefined();
    expect(sanitizeProviderExtras({ constructor: 1, prototype: [], ["__proto__"]: 2 }, []))
      .toBeUndefined();
    expect(sanitizeProviderExtras({ items: [] }, [])).toStrictEqual({ items: [] });
  });

  it("跳过循环引用后继续检查数组后续元素", () => {
    const items: unknown[] = [];
    const root = { items };
    items.push(root, items, null);
    expect(findForbiddenOptionKey(root)).toBeUndefined();
    items.push({ nested: { prototype: true } });
    expect(findForbiddenOptionKey(root)).toBe("prototype");
  });
});
