/**
 * 五域单向依赖与六条硬禁边的 TypeScript AST 边界检查脚本。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { staticString } from "./ast-utils.mjs";

const GLOBAL_PREFIXES = ["globalThis.", "global.", "self."];

function selfTest() {
  const search = "providers/search/a.ts";
  const fetch = "providers/fetch/a.ts";
  const safe = 'import { ssrfSafeFetch } from "../../core/ssrf.js"';
  const assembly = 'import "./providers/index.js"; import "./core/config.js"; import "./core/mesh.js"';
  const negative = [
    ["foundation", "core/types.ts", 'import "./mesh.js"'],
    ["foundation", "core/errors.ts", 'import "./ip.js"'],
    ["foundation", "core/url.ts", 'import "./http.js"'],
    ["unknown", "server.ts", 'import "./core/missing.js"'],
    ["shell", "core/mesh.ts", 'import "../server.js"'],
    ["shell", "core/registry.ts", 'export * from "../index.js"'],
    ["assembly", "index.ts", assembly],
    ["assembly", "index.ts", 'import "./core/config.js"; import "./core/proxy.js"; import "./core/ssrf.js"'],
    ["orchestration", "core/mesh.ts", 'import("./ssrf.js")'],
    ["orchestration", "core/mesh.ts", 'require("../providers/index.js")'],
    ["orchestration", "core/mesh.ts", 'import s = require("./ssrf.js")'],
    ["orchestration", "core/mesh.ts", 'type T = import("./ssrf.js").Foo'],
    ["adapter", search, 'import "../fetch/a.js"'],
    ["adapter", fetch, 'import "../search/a.js"'],
    ["adapter", search, 'import "./b.js"'],
    ["adapter", fetch, 'import "./b.js"'],
    ["adapter", "providers/search/shared.ts", 'import "./exa.js"'],
    ["adapter", "providers/index.ts", 'import "./search/exa.js"'],
    ["adapter", search, 'import "../../core/extras.js"'],
    ["adapter", search, 'import "../../core/request.js"'],
    ["adapter", fetch, 'import "../../core/registry.js"'],
    ["adapter", fetch, 'import "../../core/config.js"'],
    ["adapter", search, 'import "../../core/proxy.js"'],
    ["adapter", fetch, safe],
    ["adapter", "providers/fetch/readability.ts", safe.replace("ssrfSafeFetch", "other as ssrfSafeFetch")],
    ["adapter", "providers/fetch/readability.ts", 'export { ssrfSafeFetch } from "../../core/ssrf.js"'],
    ["adapter", "providers/fetch/readability.ts", 'import def, { ssrfSafeFetch } from "../../core/ssrf.js"'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch, assertSafePublicUrl } from "../../core/ssrf.js"'],
    ["adapter", "providers/fetch/readability.ts", `${safe}; export { ssrfSafeFetch }`],
    ["adapter", "providers/index.ts", 'import { other as ProviderRegistry } from "../core/registry.js"'],
    ["adapter", "providers/index.ts", 'import * as reg from "../core/registry.js"'],
    ["adapter", "providers/index.ts", 'import { ProviderRegistry } from "../core/extras.js"'],
    ["adapter", "providers/index.ts", 'import { ProviderRegistry } from "../core/registry.js"; export { ProviderRegistry }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export { s }'],
    ["adapter", "providers/fetch/readability.ts", 'export { s }; import { ssrfSafeFetch as s } from "../../core/ssrf.js"'],
    ["adapter", "providers/fetch/readability.ts", 'export default (s); import { ssrfSafeFetch as s } from "../../core/ssrf.js"'],
    ["adapter", "providers/index.ts", 'import { ProviderRegistry as R } from "../core/registry.js"; export { R as Reg }'],
    ["adapter", "providers/index.ts", 'export { R }; import { ProviderRegistry as R } from "../core/registry.js"'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export default (s)'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = s'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; const leak = s; export { leak }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export default { s }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = s.foo'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = s["foo"]'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export default { ...s }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = [...[s]]'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = `${s}`'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = obj[s]'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = (0, s)'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; const leak = s.foo; export { leak }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; const leak = { s }; export { leak }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = { [s]: 1 }'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = cond ? s : other'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = cond && s'],
    ["adapter", "providers/fetch/readability.ts", 'import { ssrfSafeFetch as s } from "../../core/ssrf.js"; export const leak = s ?? other'],
    ["env", "server.ts", "process.env"],
    ["env", "core/proxy.ts", 'process["env"]'],
    ["env", "core/proxy.ts", 'process["en" + "v"]'],
    ["env", "core/proxy.ts", 'process[`${"env"}`]'],
    ["env", search, "globalThis.process.env"],
    ["env", search, 'globalThis[`${"pro" + "cess"}`]["en" + "v"]'],
    ["env", search, "global.process.env.FOO"],
    ["env", search, "const {env} = process"],
    ["env", search, 'const { ["en" + "v"]: e } = process'],
    ["env", search, "const { process: { env } } = globalThis"],
    ["env", search, "let env; ({ env } = process)"],
    ["env", search, "for (const { env } of [process]) { void env; }"],
    ["env", search, 'import { env } from "node:process"'],
    ["env", search, 'import { env as e } from "process"'],
    ["fetch", search, "const {fetch: f} = globalThis"],
    ["fetch", search, 'const { [`${"fet" + "ch"}`]: f } = globalThis'],
    ["fetch", fetch, "globalThis.fetch()"],
    ["fetch", fetch, "global.fetch(url)"],
    ["fetch", fetch, "globalThis.globalThis.fetch(url)"],
    ["fetch", fetch, "self.fetch(url)"],
    ["fetch", fetch, "let f; ({ fetch: f } = globalThis)"],
    ["fetch", fetch, "function g({ fetch: f } = globalThis) { return f; }"],
    ["fetch", search, 'import { fetch as uFetch } from "undici"'],
    ["fetch", search, "const f = globalThis.fetch"],
    ["fetch", search, "fetch(url)"],
    ["fetch", search, "const f = fetch"],
    ["fetch", fetch, 'globalThis["fetch"]'],
    ["fetch", fetch, '(globalThis as unknown as Record<string, unknown>)["fet" + "ch"]'],
    ["network", "core/proxy.ts", 'export * from "./ssrf.js"'],
    ["network", "core/ssrf.ts", 'import "./mesh.js"'],
    ["dynamic", search, "import(expr)"],
    ["unknown", "core/new.ts", ""],
  ];
  const positive = [
    [search, '// process.env\nconst s = "process.env"; type T = typeof process.env'],
    [fetch, "const o = { async fetch() { return ctx.fetch(url) } }; o.fetch()"],
    [fetch, "type fetch = typeof globalThis.fetch; const o = {fetch: ctx.fetch}"],
    [search, "type T = { [process.env.X]: string }"],
    [search, 'const { ["other" + "Key"]: v } = process; void v'],
    [fetch, 'const o = { ["fet" + "ch"]: ctx.fetch }; void o'],
    [fetch, 'import "./text.js"'],
    [search, 'import "./shared.js"'],
    ["providers/search/index.ts", 'import "./a.js"'],
    ["providers/fetch/readability.ts", safe],
    ["providers/fetch/readability.ts", `${safe}; export class R { run() { return ssrfSafeFetch; } }`],
    ["providers/fetch/readability.ts", `${safe}; export const fn = () => ssrfSafeFetch`],
    ["providers/fetch/readability.ts", 'import { ssrfSafeFetch as other } from "./text.js"; export { other }'],
    ["providers/index.ts", 'import { ProviderRegistry } from "../core/registry.js"'],
    ["core/config.ts", 'import { env } from "node:process"; void env; void process.env'],
    ["server.ts", assembly],
    ["core/ssrf.ts", 'import "./proxy.js"'],
  ];
  for (const [rule, path, content] of negative) {
    const errors = checkBoundaries([{ path: "src\\" + path, content }]);
    assert.ok(errors.some(e => e.startsWith("[" + rule + "]")), path + " " + content + " " + errors);
  }
  for (const [path, content] of positive) {
    assert.deepEqual(checkBoundaries([{ path: "src/" + path, content }]), [], path + " " + content);
  }
  const cycles = [
    ['export * from "./request.js"', 'import("./mesh.js")'],
    ['import type { T } from "./request.js"', 'import type { U } from "./mesh.js"'],
  ];
  for (const [mesh, request] of cycles) {
    assert.deepEqual(checkBoundaries([
      { path: "src/core/mesh.ts", content: mesh },
      { path: "src/core/request.ts", content: request },
    ]), ["[cycle] src/core/mesh.ts -> src/core/request.ts -> src/core/mesh.ts"]);
  }
  console.log("self-test OK: negative=" + (negative.length + cycles.length) + ", positive=" + positive.length);
}

const layers = [
  ["meta", "types"],
  ["errors", "url", "ip"],
  ["http", "config", "schema"],
];
const levels = new Map(layers.flatMap((names, level) =>
  names.map(name => ["src/core/" + name + ".ts", level])
));

const GUARDED_REEXPORTS = new Map([
  ["src/providers/fetch/readability.ts", { source: "src/core/ssrf.ts", name: "ssrfSafeFetch" }],
  ["src/providers/index.ts", { source: "src/core/registry.ts", name: "ProviderRegistry" }],
]);

/** @param {string} path */
function domain(path) {
  if (levels.has(path)) return "foundation";
  if (/^src\/(index|server)\.ts$/.test(path)) return "shell";
  if (/^src\/core\/(proxy|ssrf)\.ts$/.test(path)) return "network";
  if (/^src\/core\/(mesh|registry|resilience|fusion|extras|request)\.ts$/.test(path)) return "orchestration";
  if (path.startsWith("src/providers/")) return "adapter";
  return "unknown";
}

/**
 * @param {ts.Node} node
 * @param {string} expectedName
 */
function isOnlyNamedImport(node, expectedName) {
  if (!ts.isImportDeclaration(node)) return false;
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  return !clause?.name && bindings && ts.isNamedImports(bindings) &&
    bindings.elements.length === 1 &&
    (bindings.elements[0].propertyName ?? bindings.elements[0].name).text === expectedName;
}

/**
 * @param {string} from
 * @param {string} to
 * @param {ts.Node} node
 */
function adapterEdge(from, to, node) {
  if (domain(to) === "foundation") return to !== "src/core/config.ts";
  if (from === "src/providers/fetch/readability.ts" && to === "src/core/ssrf.ts") {
    return isOnlyNamedImport(node, "ssrfSafeFetch");
  }
  if (from === "src/providers/index.ts") {
    // 默认注册表工厂是唯一允许具名装配 ProviderRegistry 的入口。
    if (to === "src/core/registry.ts") return isOnlyNamedImport(node, "ProviderRegistry");
    return /^src\/providers\/(search|fetch)\/index\.ts$/.test(to);
  }
  const dir = posix.dirname(from);
  if (dir !== posix.dirname(to)) return false;
  if (dir !== "src/providers/search" && dir !== "src/providers/fetch") return false;
  return posix.basename(from) === "index.ts" ||
    posix.basename(to) === (dir.endsWith("/search") ? "shared.ts" : "text.ts");
}

/**
 * @param {string} from
 * @param {string} to
 * @param {ts.Node} node
 */
function forbiddenEdge(from, to, node) {
  const source = domain(from);
  const target = domain(to);
  if (target === "unknown") return target;
  if (target === "shell" && source !== "shell") return target;
  switch (source) {
    case "foundation": {
      const toLevel = levels.get(to);
      const fromLevel = levels.get(from);
      return (toLevel === undefined || fromLevel === undefined || !(toLevel < fromLevel)) && source;
    }
    case "network":
      return target !== "foundation" && !(from === "src/core/ssrf.ts" && to === "src/core/proxy.ts") && source;
    case "orchestration":
      return target !== source && target !== "foundation" && source;
    case "adapter":
      return !adapterEdge(from, to, node) && source;
    default:
      return false;
  }
}

/**
 * @param {Map<string, Set<string>>} graph
 * @param {string[]} errors
 */
function checkCycles(graph, errors) {
  const visited = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @param {string} path */
  function visit(path) {
    const start = stack.indexOf(path);
    if (start >= 0) errors.push("[cycle] " + [...stack.slice(start), path].join(" -> "));
    if (visited.has(path)) return;
    visited.add(path);
    stack.push(path);
    for (const next of graph.get(path) ?? []) visit(next);
    stack.pop();
  }
  for (const path of graph.keys()) visit(path);
}

/**
 * @param {string} from
 * @param {ts.Node | undefined} spec
 */
function resolveLocalImport(from, spec) {
  if (!spec || !ts.isStringLiteralLike(spec)) return undefined;
  const name = spec.text.replaceAll("\\", "/").split(/[?#]/)[0];
  if (!name.startsWith(".") && !name.startsWith("src/")) return undefined;
  let to = name.startsWith(".") ? posix.join(posix.dirname(from), name) : normalize(name);
  if (!posix.extname(to)) to += ".ts";
  return to.replace(/\.js$/, ".ts");
}

/**
 * @param {ts.SourceFile} ast
 * @param {string} from
 * @param {{source:string, name:string}} guarded
 */
function collectGuardedLocals(ast, from, guarded) {
  const locals = new Set();
  for (const stmt of ast.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (resolveLocalImport(from, stmt.moduleSpecifier) !== guarded.source) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      if ((el.propertyName ?? el.name).text === guarded.name) {
        locals.add(el.name.text);
      }
    }
  }
  // 追踪顶层派生值别名（如 const leak = s.foo 或 const leak = { s }，任意深度不动点），防止变量绑定绕过再导出检查。
  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of ast.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        if (exprContainsGuardedLocal(decl.initializer, locals) && !locals.has(decl.name.text)) {
          locals.add(decl.name.text);
          changed = true;
        }
      }
    }
  }
  return locals;
}

/**
 * @param {ts.Expression} expr
 * @param {Set<string>} locals
 * @returns {boolean}
 */
function exprContainsGuardedLocal(expr, locals) {
  const unwrapped = ts.skipOuterExpressions(expr);
  if (ts.isIdentifier(unwrapped)) return locals.has(unwrapped.text);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    return unwrapped.properties.some((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return locals.has(prop.name.text);
      if (ts.isPropertyAssignment(prop)) {
        const computedHit =
          ts.isComputedPropertyName(prop.name) &&
          exprContainsGuardedLocal(prop.name.expression, locals);
        return computedHit || exprContainsGuardedLocal(prop.initializer, locals);
      }
      if (ts.isSpreadAssignment(prop)) return exprContainsGuardedLocal(prop.expression, locals);
      return false;
    });
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.some((el) =>
      ts.isSpreadElement(el)
        ? exprContainsGuardedLocal(el.expression, locals)
        : exprContainsGuardedLocal(el, locals),
    );
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return exprContainsGuardedLocal(unwrapped.expression, locals);
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    return (
      exprContainsGuardedLocal(unwrapped.expression, locals) ||
      exprContainsGuardedLocal(unwrapped.argumentExpression, locals)
    );
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return (
      exprContainsGuardedLocal(unwrapped.whenTrue, locals) ||
      exprContainsGuardedLocal(unwrapped.whenFalse, locals)
    );
  }
  if (ts.isBinaryExpression(unwrapped)) {
    const kind = unwrapped.operatorToken.kind;
    if (kind === ts.SyntaxKind.CommaToken) {
      return exprContainsGuardedLocal(unwrapped.right, locals);
    }
    if (
      kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      kind === ts.SyntaxKind.BarBarToken ||
      kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return (
        exprContainsGuardedLocal(unwrapped.left, locals) ||
        exprContainsGuardedLocal(unwrapped.right, locals)
      );
    }
  }
  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.templateSpans.some((span) => exprContainsGuardedLocal(span.expression, locals));
  }
  return false;
}

/**
 * @param {ts.Node} node
 * @returns {string}
 */
function access(node) {
  node = ts.skipOuterExpressions(node);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return access(node.expression) + "." + node.name.text;
  if (ts.isElementAccessExpression(node)) {
    const key = staticString(node.argumentExpression);
    if (key !== null) return access(node.expression) + "." + key;
  }
  return "";
}

/** @param {string} rawKey */
function stripGlobalPrefixes(rawKey) {
  let key = rawKey;
  let stripped = false;
  let matched = true;
  while (matched) {
    matched = false;
    for (const prefix of GLOBAL_PREFIXES) {
      if (key.startsWith(prefix)) {
        key = key.slice(prefix.length);
        stripped = true;
        matched = true;
        break;
      }
    }
  }
  return { key, stripped };
}

/** @param {ts.Node} node */
function readPropName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isComputedPropertyName(node)) {
    return staticString(node.expression) ?? undefined;
  }
  return undefined;
}

/** @param {string} path */
const normalize = path => posix.normalize(path.replaceAll("\\", "/"));

/** @param {{path:string, content:string}[]} files */
export function checkBoundaries(files) {
  const errors = [];
  const graph = new Map();
  for (const { path, content } of files) {
    const from = normalize(path);
    const source = domain(from);
    if (source === "unknown") errors.push("[unknown] " + from);
    const edges = new Set();
    graph.set(from, edges);
    const parts = new Set();
    const ast = ts.createSourceFile(from, content, ts.ScriptTarget.Latest, true);
    const guarded = GUARDED_REEXPORTS.get(from);
    // 先于单遍 DFS 预收集导入别名，避免 ESM import 提升导致的“先导出后导入”绕过。
    const guardedLocals = guarded ? collectGuardedLocals(ast, from, guarded) : undefined;

    /**
     * @param {string} rule
     * @param {ts.Node} node
     */
    function report(rule, node, detail = "") {
      const { line } = ast.getLineAndCharacterOfPosition(node.getStart());
      errors.push("[" + rule + "] " + from + ":" + (line + 1) + detail);
    }

    /**
     * @param {ts.Node} node
     * @param {ts.Node | undefined} spec
     */
    function dependency(node, spec) {
      if (!spec || !ts.isStringLiteralLike(spec)) return report("dynamic", node);
      const name = spec.text.replaceAll("\\", "/").split(/[?#]/)[0];
      if (!name.startsWith(".") && !name.startsWith("src/")) {
        if (from !== "src/core/config.ts" && (name === "node:process" || name === "process")) {
          report("env", node, " -> " + name);
        }
        if (source === "adapter" && name === "undici") {
          report("fetch", node, " -> " + name);
        }
        return;
      }
      let to = name.startsWith(".") ? posix.join(posix.dirname(from), name) : normalize(name);
      if (!posix.extname(to)) to += ".ts";
      to = to.replace(/\.js$/, ".ts");
      edges.add(to);
      const rule = forbiddenEdge(from, to, node);
      if (rule) report(rule, node, " -> " + to);
      if (domain(to) === "adapter") parts.add("providers");
      if (/^src\/core\/(config|proxy|ssrf|mesh)\.ts$/.test(to)) parts.add(to);
    }

    /**
     * @param {string} rawKey
     * @param {ts.Node} node
     */
    function checkAccess(rawKey, node) {
      if (!rawKey) return;
      const { key, stripped } = stripGlobalPrefixes(rawKey);
      if (from !== "src/core/config.ts" && (key === "process.env" || key.startsWith("process.env."))) {
        report("env", node);
      }
      if (source === "adapter" && stripped && key === "fetch") report("fetch", node);
    }

    /**
     * @param {ts.ObjectBindingPattern} pattern
     * @param {string} baseKey
     */
    function checkObjectBinding(pattern, baseKey) {
      if (!baseKey) return;
      for (const binding of pattern.elements) {
        if (binding.dotDotDotToken) continue;
        const prop = readPropName(binding.propertyName ?? binding.name);
        if (!prop) continue;
        const nextKey = baseKey + "." + prop;
        checkAccess(nextKey, binding);
        if (ts.isObjectBindingPattern(binding.name)) checkObjectBinding(binding.name, nextKey);
      }
    }

    /**
     * @param {ts.ObjectLiteralExpression} objLiteral
     * @param {string} baseKey
     */
    function checkObjectAssignment(objLiteral, baseKey) {
      if (!baseKey) return;
      for (const propNode of objLiteral.properties) {
        if (ts.isShorthandPropertyAssignment(propNode)) {
          checkAccess(baseKey + "." + propNode.name.text, propNode);
        } else if (ts.isPropertyAssignment(propNode)) {
          const prop = readPropName(propNode.name);
          if (!prop) continue;
          const nextKey = baseKey + "." + prop;
          checkAccess(nextKey, propNode);
          if (ts.isObjectLiteralExpression(propNode.initializer)) {
            checkObjectAssignment(propNode.initializer, nextKey);
          }
        }
      }
    }

    /** @param {ts.Node} node */
    function visit(node, typeOnly = false) {
      // 类型内仍需追踪 import，但不检查运行时访问。
      typeOnly ||= ts.isTypeNode(node) || ts.isInterfaceDeclaration(node);
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) {
          dependency(node, node.moduleSpecifier);
        } else if (guarded && guardedLocals && ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
          // 防止白名单入口把受限符号（含本地别名）再导出给其他适配器。
          for (const el of node.exportClause.elements) {
            if (guardedLocals.has((el.propertyName ?? el.name).text)) {
              report("adapter", el, " -> re-export " + guarded.name);
            }
          }
        }
      } else if (guarded && guardedLocals && ts.isExportAssignment(node)) {
        if (exprContainsGuardedLocal(node.expression, guardedLocals)) {
          report("adapter", node, " -> re-export " + guarded.name);
        }
      } else if (
        guarded &&
        guardedLocals &&
        ts.isVariableStatement(node) &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const decl of node.declarationList.declarations) {
          if (decl.initializer && exprContainsGuardedLocal(decl.initializer, guardedLocals)) {
            report("adapter", decl, " -> re-export " + guarded.name);
          }
        }
      } else if (ts.isExternalModuleReference(node)) {
        dependency(node, node.expression);
      } else if (ts.isImportTypeNode(node)) {
        dependency(node, ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
      } else if (typeOnly) {
        ts.forEachChild(node, child => visit(child, true));
        return;
      } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)) {
        checkObjectBinding(node.name, access(node.initializer));
      } else if (ts.isParameter(node) && node.initializer && ts.isObjectBindingPattern(node.name)) {
        checkObjectBinding(node.name, access(node.initializer));
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isObjectLiteralExpression(node.left)
      ) {
        checkObjectAssignment(node.left, access(node.right));
      } else if (
        ts.isForOfStatement(node) &&
        ts.isVariableDeclarationList(node.initializer) &&
        node.initializer.declarations[0] &&
        ts.isObjectBindingPattern(node.initializer.declarations[0].name) &&
        ts.isArrayLiteralExpression(node.expression)
      ) {
        for (const item of node.expression.elements) {
          checkObjectBinding(node.initializer.declarations[0].name, access(item));
        }
      } else if (ts.isCallExpression(node)) {
        const callee = ts.skipOuterExpressions(node.expression);
        if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
          dependency(node, node.arguments[0]);
        }
      } else if (source === "adapter" && ts.isIdentifier(node) && node.text === "fetch") {
        const parent = node.parent;
        const member = ts.isPropertyAccessExpression(parent) && parent.name === node;
        if (!member && !ts.isQualifiedName(parent) && (ts.isInExpressionContext(node) || ts.isShorthandPropertyAssignment(parent))) {
          report("fetch", node);
        }
      } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        checkAccess(access(node), node);
      }
      ts.forEachChild(node, child => visit(child, typeOnly));
    }
    visit(ast);
    if (from !== "src/server.ts" && parts.size >= 3) {
      errors.push("[assembly] " + from + " -> " + [...parts].join(", "));
    }
  }
  checkCycles(graph, errors);
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) selfTest();
  const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const srcRoot = resolve(repoRoot, "src");
  const files = readdirSync(srcRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".ts"))
    .map(entry => {
      const fullPath = resolve(entry.parentPath, entry.name);
      const rel = normalize(posix.relative(repoRoot.replaceAll("\\", "/"), fullPath.replaceAll("\\", "/")));
      return { path: rel, content: readFileSync(fullPath, "utf8") };
    });
  const errors = checkBoundaries(files);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("check:boundaries OK: files=" + files.length);
  }
}
