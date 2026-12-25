import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("bootstrap", () => {
  it("exports package name", () => {
    expect(PACKAGE_NAME).toBe("searchmesh-mcp");
  });
});
