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
