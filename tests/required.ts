// 测试通用空值断言与工具 JSON 解析返回形状，替代非空断言并消除泛型参数冗余。
export function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) {
    throw new Error("Expected a value");
  }
  return value;
}

export interface ParsedResult<T> {
  payload: T;
  isError: boolean;
}
