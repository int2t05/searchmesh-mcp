/**
 * Provider 适配器测试共享的请求解析辅助函数。
 */

export function readJsonBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") {
    throw new Error("Expected string JSON request body");
  }
  return JSON.parse(init.body) as unknown;
}

export function readRequestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}
