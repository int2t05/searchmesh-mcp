import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BOUNDED_JSON_SCHEMA, findForbiddenOptionKey } from "../../src/core/schema.js";

describe("受限 JSON Schema", () => {
  it("MCP 可发现对象类型，原始输入的污染键在 Zod 转换前被拒绝", () => {
    expect(z.toJSONSchema(BOUNDED_JSON_SCHEMA, { io: "input" })).toMatchObject({ type: "object" });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(BOUNDED_JSON_SCHEMA.safeParse({ [key]: {} }).success).toBe(false);
      expect(BOUNDED_JSON_SCHEMA.safeParse({ entries: [{ [key]: {} }] }).success).toBe(false);
    }
  });

  it("只接受 JSON 普通对象，根对象及嵌套数组均计入六层", () => {
    const six = { a: [{ b: [{ c: ["leaf"] }] }] };
    expect(BOUNDED_JSON_SCHEMA.parse(six)).toEqual(six);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    for (const value of [null, [], "text", new Date(), { x: new Map() }, { x: NaN },
      { x: 1n }, { x: undefined }, { x: six }, cyclic]) {
      expect(BOUNDED_JSON_SCHEMA.safeParse(value).success).toBe(false);
    }
    let deep: unknown = {};
    for (let i = 0; i < 20_000; i++) deep = { child: deep };
    expect(findForbiddenOptionKey(deep)).toBeUndefined();
    expect(BOUNDED_JSON_SCHEMA.safeParse(deep).success).toBe(false);
  });

  it("序列化后恰好 8192 UTF-8 字节通过，多一字节拒绝", () => {
    const x = "汉".repeat(2728);
    expect(BOUNDED_JSON_SCHEMA.safeParse({ x }).success).toBe(true);
    expect(BOUNDED_JSON_SCHEMA.safeParse({ x: x + "!" }).success).toBe(false);
  });
});
