import { describe, expect, it } from "vitest";
import {
  checkMarkdownContent,
  checkNoTestSkips,
  checkProcessDocPath,
  checkSmokeLiveSync,
  extractConfigEnvVars,
  extractIndexedAdrs,
  extractMetaVersion,
  extractRegisteredTools,
} from "../../scripts/check-docs.mjs";

describe("checkProcessDocPath", () => {
  it("blocks process-oriented filenames under docs/", () => {
    const blocked = [
      "docs/plan.md",
      "docs/routing-spec.md",
      "docs/auth_ticket.md",
      "docs/todo.md",
      "docs/wip-notes.md",
      "docs/design.notes.md",
    ];
    for (const file of blocked) {
      const errors = checkProcessDocPath(file);
      expect(errors, `expected block for ${file}`).toHaveLength(1);
      expect(errors[0]).toMatch(/\[process-doc\]/);
    }
  });

  it("allows permanent docs and paths outside docs/", () => {
    const allowed = [
      "docs/architecture.md",
      "docs/adr/0001-minimal-tool-surface-and-fallback-first.md",
      "docs/adr/README.md",
      "README.md",
      "AGENTS.md",
      "notes.md",
    ];
    for (const file of allowed) {
      expect(checkProcessDocPath(file), `expected allow for ${file}`).toEqual([]);
    }
  });
});

describe("checkNoTestSkips (AST)", () => {
  it("detects skip/todo/only/skipIf/runIf calls across wrappers, .each chains, and static expressions", () => {
    const skipCases = [
      'it.skip("x", () => {});',
      'test.todo("x");',
      'describe.skip("s", () => {});',
      'suite?.["skip"]("s", () => {});',
      't.skip("subtest");',
      'it.skip.call(null, "x", () => {});',
      'test.skip.bind(null)("x", () => {});',
      'it.concurrent.skip("x", () => {});',
      'it.only.skip("x", () => {});',
      'test.skipIf(cond)("x", () => {});',
      'it.runIf(cond)("x", () => {});',
      'describe["skip" + "If"](cond)("s", () => {});',
      'it[`${"sk"}ip`]("x", () => {});',
      'it.each([1, 2]).skip("x %i", () => {});',
      'test.concurrent.each([1]).todo("x %i");',
      'describe.each([1]).skipIf(cond)("s %i", () => {});',
      'it.each`a\n${1}`.skip("x", () => {});',
      'it.skip.each`a\n${1}`("x", () => {});',
      'it.each.call(it, [1]).skip("x", () => {});',
      'it.each.bind(it)`a\n${1}`.skip("x", () => {});',
    ];
    for (const code of skipCases) {
      const errors = checkNoTestSkips("tests/sample.test.ts", code);
      expect(errors, `expected skip violation for ${code}`).toHaveLength(1);
      expect(errors[0]).toMatch(/\[no-test-skip\]/);
    }

    const onlyCases = [
      'it.only("x", () => {});',
      'test.only("x", () => {});',
      'describe["only"]("s", () => {});',
      'it.only.apply(null, ["x", () => {}]);',
      'test.concurrent.only("x", () => {});',
      'it.each([1, 2]).only("x %i", () => {});',
      'test.each`a\n${1}`.only("x", () => {});',
      'it.only.each`a\n${1}`("x", () => {});',
    ];
    for (const code of onlyCases) {
      const errors = checkNoTestSkips("tests/sample.test.ts", code);
      expect(errors, `expected only violation for ${code}`).toHaveLength(1);
      expect(errors[0]).toMatch(/\[no-test-only\]/);
    }
  });

  it("detects skip/todo/only properties inside test option objects", () => {
    const bad = [
      { code: 'it("x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'test("x", { ["todo"]: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'describe("s", ({ only: true }) as { only: boolean }, () => {});', tags: [/\[no-test-only\]/] },
      { code: 'it.only("x", { skip: true }, () => {});', tags: [/\[no-test-only\]/, /\[no-test-skip\]/] },
      { code: 'it.each([1])("x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'test.concurrent("x", { todo: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'it.call(it, "x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'test.apply(test, ["x", { todo: true }, () => {}]);', tags: [/\[no-test-skip\]/] },
      { code: 'it.each([1]).bind(null)("x", { only: true }, () => {});', tags: [/\[no-test-only\]/] },
      { code: 'it.bind.call(it, null)("x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'it.bind.apply(it, [null, "x", { skip: true }, () => {}]);', tags: [/\[no-test-skip\]/] },
      { code: 'it.apply.bind(it)(null, ["x", { skip: true }, () => {}]);', tags: [/\[no-test-skip\]/] },
      { code: 'it.each.bind(it)([1])("x", { only: true }, () => {});', tags: [/\[no-test-only\]/] },
      { code: 'it.each.bind(it).bind(it)([1])("x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
      { code: 'it.each.bind(it)`a\n${1}`("x", { skip: true }, () => {});', tags: [/\[no-test-skip\]/] },
    ];
    for (const { code, tags } of bad) {
      const errors = checkNoTestSkips("tests/opts.test.ts", code);
      expect(errors.length, `expected option violation for ${code}`).toBeGreaterThanOrEqual(tags.length);
      const joined = errors.join("\n");
      for (const tag of tags) {
        expect(joined, `expected ${String(tag)} for ${code}`).toMatch(tag);
      }
    }
  });

  it("ignores mentions in comments, strings, templates, normal .each, and non-test objects", () => {
    const code = [
      '// it.skip("comment", () => {})',
      '/* describe.only("block", () => {}) */',
      'const s = "test.todo()";',
      "const t = `it.only()`;",
      'it.each([1, 2])("ok %i", () => {});',
      'it.apply({ skip: true }, ["x", () => {}]);',
      'it.bind.call(it, { skip: true })("x", () => {});',
      'it.call.call(it, { skip: true }, "x", () => {});',
      'obj.call(obj, "x", { skip: true }, () => {});',
      'sanitizeProviderExtras({ only: undefined }, ["secret"]);',
      'obj.skip("not a test");',
      'obj.skipIf(cond)("not a test");',
      'items.each([1]).skip("not a test");',
    ].join("\n");
    expect(checkNoTestSkips("tests/clean.test.ts", code)).toEqual([]);
  });
});

describe("checkMarkdownContent", () => {
  it("flags retired tokens and broken relative links while skipping code spans", () => {
    const md = [
      "See [broken](./missing.md) and [ok](./exists.md).",
      "Ignore `[code](./missing-in-inline.md)` and https://example.com.",
      "```md",
      "[fence](./missing-in-fence.md)",
      "```",
      "Retired: degraded_reason",
    ].join("\n");
    const errors = checkMarkdownContent(
      "docs/sample.md",
      md,
      "/virtual/docs",
      (target) => target.endsWith("exists.md"),
    );
    expect(errors).toEqual([
      'docs/sample.md: contains retired token "degraded_reason"',
      'docs/sample.md: broken relative link "./missing.md"',
    ]);
  });
});

describe("doc/impl extractors", () => {
  it("extracts env vars, MCP tools, package version, and ADR links", () => {
    const configSrc = [
      'const a = readOptionalString(env, "EXA_API_KEY");',
      'const b = env["TAVILY_API_KEY"];',
      "const c = env.BRAVE_API_KEY;",
    ].join("\n");
    expect([...extractConfigEnvVars(configSrc)].sort()).toEqual([
      "BRAVE_API_KEY",
      "EXA_API_KEY",
      "TAVILY_API_KEY",
    ]);

    const serverSrc = [
      'server.registerTool("web_search", {});',
      'server.registerTool("web_fetch", {});',
    ].join("\n");
    expect([...extractRegisteredTools(serverSrc)].sort()).toEqual(["web_fetch", "web_search"]);

    expect(extractMetaVersion('export const PACKAGE_VERSION = "0.2.0";')).toBe("0.2.0");

    const adrDir = "/virtual/docs/adr";
    const readme = [
      "- [0001](0001-minimal-tool-surface-and-fallback-first.md)",
      "- `[0002](0002-ignored.md)`",
      "- [arch](../architecture.md)",
    ].join("\n");
    expect([...extractIndexedAdrs(readme, adrDir)]).toEqual([
      "0001-minimal-tool-surface-and-fallback-first.md",
    ]);
  });

  it("checks smoke-live constants and allowed extras against extras.ts and architecture.md", () => {
    const extrasSrc = "export const DEFAULT_MAX_PROVIDER_EXTRAS_BYTES = 16_384;";
    const okSmokeSrc = [
      'const EXTRAS_ALLOWED = new Set(["search:exa", "fetch:my-engine"]);',
      "const MAX_PROVIDER_EXTRAS_BYTES = 16_384;",
    ].join("\n");
    const archDoc = [
      "## 命名空间扩展契约与默认平衡档",
      "",
      "| 能力 / **Provider** | 默认平衡档 | `provider_options.<id>` | `provider_extras.<id>` |",
      "| --- | --- | --- | --- |",
      "| Search · `exa` | a | b | `request_id` |",
      "| Search · `opts-only` | a | b | — |",
      "",
      "抓取选项",
      "",
      "| 能力 / **Provider** | 默认平衡档 | `provider_options.<id>` | `provider_extras.<id>` |",
      "| --- | --- | --- | --- |",
      "| Fetch · `my-engine` | a | `boolean \\| \"all\"` | `metadata` |",
      "",
      "## 下一节",
    ].join("\n");

    expect(checkSmokeLiveSync(extrasSrc, okSmokeSrc, archDoc)).toEqual([]);

    const escapedPipeDrift = archDoc.replace("| `metadata` |", "| — |");
    expect(checkSmokeLiveSync(extrasSrc, okSmokeSrc, escapedPipeDrift).join("\n")).toMatch(
      /\[smoke-live-sync\].*fetch:my-engine/,
    );

    const driftBytes = okSmokeSrc.replace("16_384", "8_192");
    expect(checkSmokeLiveSync(extrasSrc, driftBytes, archDoc).join("\n")).toMatch(
      /\[smoke-live-sync\].*MAX_PROVIDER_EXTRAS_BYTES/,
    );

    const driftAllowed = okSmokeSrc.replace('"fetch:my-engine"', '"fetch:brave"');
    const allowedErrors = checkSmokeLiveSync(extrasSrc, driftAllowed, archDoc).join("\n");
    expect(allowedErrors).toMatch(/\[smoke-live-sync\]/);
    expect(allowedErrors).toMatch(/fetch:my-engine/);
    expect(allowedErrors).toMatch(/fetch:brave/);

    const dynamicSet = okSmokeSrc.replace(
      '["search:exa", "fetch:my-engine"]',
      '["search:exa", DYNAMIC_EXTRA]',
    );
    expect(checkSmokeLiveSync(extrasSrc, dynamicSet, archDoc).join("\n")).toMatch(
      /\[smoke-live-sync\].*非静态/,
    );

    const spreadSet = okSmokeSrc.replace(
      '["search:exa", "fetch:my-engine"]',
      '["search:exa", ...more]',
    );
    expect(checkSmokeLiveSync(extrasSrc, spreadSet, archDoc).join("\n")).toMatch(
      /\[smoke-live-sync\].*非静态/,
    );

    const notSet = 'const EXTRAS_ALLOWED = ["search:exa"];\nconst MAX_PROVIDER_EXTRAS_BYTES = 16_384;';
    expect(checkSmokeLiveSync(extrasSrc, notSet, archDoc).join("\n")).toMatch(
      /\[smoke-live-sync\].*必须为静态 new Set/,
    );

    const nonArraySet = "const EXTRAS_ALLOWED = new Set(items);\nconst MAX_PROVIDER_EXTRAS_BYTES = 16_384;";
    expect(checkSmokeLiveSync(extrasSrc, nonArraySet, archDoc).join("\n")).toMatch(
      /\[smoke-live-sync\].*必须为静态数组字面量/,
    );

    const zeroArchRows = [
      "## 命名空间扩展契约与默认平衡档",
      "| 能力 / **Provider** | 默认平衡档 | `provider_options.<id>` | `provider_extras.<id>` |",
      "| --- | --- | --- | --- |",
      "| Search · `opts-only` | a | b | — |",
    ].join("\n");
    expect(checkSmokeLiveSync(extrasSrc, okSmokeSrc, zeroArchRows).join("\n")).toMatch(
      /\[smoke-live-sync\].*0 条 provider_extras/,
    );

    const emptySet = "const EXTRAS_ALLOWED = new Set([]);";
    const missingAll = checkSmokeLiveSync("", emptySet, "# no section").join("\n");
    expect(missingAll).toMatch(/\[smoke-live-sync\].*DEFAULT_MAX_PROVIDER_EXTRAS_BYTES/);
    expect(missingAll).toMatch(/\[smoke-live-sync\].*MAX_PROVIDER_EXTRAS_BYTES/);
    expect(missingAll).toMatch(/\[smoke-live-sync\].*命名空间扩展契约与默认平衡档/);
    expect(missingAll).toMatch(/\[smoke-live-sync\].*EXTRAS_ALLOWED.*0 条/);
  });
});
