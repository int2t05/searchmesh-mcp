import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 97,
        branches: 95,
        functions: 95,
        lines: 97,
        "src/core/ip.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/ssrf.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/proxy.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/errors.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/url.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/http.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/config.ts": { branches: 95, lines: 98, functions: 95 },
        "src/core/extras.ts": { branches: 95, lines: 98, functions: 95 },
      },
    },
  },
});
