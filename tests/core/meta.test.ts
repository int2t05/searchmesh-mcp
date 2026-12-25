import { describe, expect, it } from "vitest";
import { DEFAULT_USER_AGENT, PACKAGE_NAME, PACKAGE_VERSION } from "../../src/core/meta.js";

describe("meta constants", () => {
  it("导出一致的包名、版本与默认 User-Agent", () => {
    expect(PACKAGE_NAME).toBe("searchmesh-mcp");
    expect(PACKAGE_VERSION).toBe("0.1.0");
    expect(DEFAULT_USER_AGENT).toBe("searchmesh-mcp/0.1.0");
  });
});
