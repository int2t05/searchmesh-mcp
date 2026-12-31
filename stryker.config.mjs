export default {
  testRunner: "vitest",
  mutate: [
    "src/core/ip.ts",
    "src/core/ssrf.ts",
    "src/core/proxy.ts",
    "src/core/errors.ts",
    "src/core/url.ts",
    "src/core/extras.ts",
  ],
  thresholds: { high: 90, low: 85, break: 85 },
  coverageAnalysis: "perTest",
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  checkers: [],
};
