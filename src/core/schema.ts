import { z } from "zod";

const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isForbiddenOptionKey(key: string): boolean {
  return FORBIDDEN_OPTION_KEYS.has(key);
}

// 选项预检先于各适配器的深度限制，不能依赖调用栈递归。
export function findForbiddenOptionKey(value: unknown): string | undefined {
  const pending = [value];
  const seen = new WeakSet();
  while (pending.length > 0) {
    const entry = pending.pop();
    if (typeof entry !== "object" || entry === null || seen.has(entry)) continue;
    seen.add(entry);
    for (const key of Object.keys(entry)) {
      if (isForbiddenOptionKey(key)) return key;
      pending.push((entry as Record<string, unknown>)[key]);
    }
  }
  return undefined;
}

function isJsonValue(value: unknown, depth: number): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value !== "object") return Number.isFinite(value);
  if (depth > 6) return false;
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  return Object.entries(value).every(([key, child]) =>
    !isForbiddenOptionKey(key) && isJsonValue(child, depth + 1)
  );
}

// z.record 会过滤 __proto__，须先验证原始输入，再交给 Zod 生成可发现的对象契约。
export const BOUNDED_JSON_SCHEMA = z.unknown()
  .refine((value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    isJsonValue(value, 1) && Buffer.byteLength(JSON.stringify(value)) <= 8192,
    "Expected a safe JSON Schema object (depth <= 6, UTF-8 <= 8192 bytes)",
  )
  .meta({ type: "object" })
  .pipe(z.record(z.string(), z.unknown()));
