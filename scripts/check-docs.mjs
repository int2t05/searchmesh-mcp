// 确定性规范检查：校验 Markdown 相对死链、过程性文档、已退役标识、测试 skip/todo/only/skipIf/runIf（含 .each 链）与 doc/impl 双向一致性（随 verify 必跑）
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { staticString } from "./ast-utils.mjs";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  "release-assets",
  ".stryker-tmp",
  "reports",
]);
const RETIRED_TOKENS = ["degraded_reason", "核心业务功能尚未实现"];

const ARCH_DOC = path.join(ROOT, "docs", "architecture.md");
const CONFIG_FILE = path.join(ROOT, "src", "core", "config.ts");
const EXTRAS_FILE = path.join(ROOT, "src", "core", "extras.ts");
const META_FILE = path.join(ROOT, "src", "core", "meta.ts");
const PACKAGE_JSON = path.join(ROOT, "package.json");
const SERVER_FILE = path.join(ROOT, "src", "server.ts");
const SMOKE_LIVE_FILE = path.join(ROOT, "scripts", "smoke-live.mjs");
const ADR_DIR = path.join(ROOT, "docs", "adr");
const ADR_README = path.join(ADR_DIR, "README.md");
const TESTS_DIR = path.join(ROOT, "tests");

const ADR_FILE_PATTERN = /^\d{4}-.+\.md$/;
const LINK_PATTERN = /\[[^\]]*\]\(([^)]+)\)/g;
// docs/ 仅保留正式长期文档，拦截常见过程性文件名
const PROCESS_DOC_PATTERN = /(^|[-_.])(plan|spec|ticket|todo|wip|notes)([-_.]|\.md$)/i;

const TEST_SKIP_RECEIVERS = new Set(["test", "it", "describe", "suite", "t"]);
const TEST_OPTION_CALLEES = new Set(["test", "it", "describe", "suite"]);
const TEST_SKIP_KEYS = new Set(["skip", "todo", "skipIf", "runIf"]);
const TEST_OPTION_SKIP_KEYS = new Set(["skip", "todo"]);
const TEST_CHAIN_WRAPPERS = new Set(["call", "apply", "bind", "only", "concurrent", "each"]);
const NO_TEST_SKIP_HINT = "严禁静默跳过或聚焦单个测试";

/** @param {string} filePath */
function toPosix(filePath) {
  return filePath.split("\\").join("/");
}

/**
 * @param {string} dir
 * @param {(path:string)=>boolean} predicate
 * @returns {string[]}
 */
function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (predicate(entry)) {
      results.push(full);
    }
  }
  return results;
}

/** @param {string} line */
function parseFenceOpen(line) {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const char = marker[0];
  // 按 CommonMark 规范，反引号 info string 不能包含反引号。
  if (char === "`" && line.slice(match[0].length).includes("`")) {
    return null;
  }
  return { char, length: marker.length };
}

/**
 * @param {string} line
 * @param {NonNullable<ReturnType<typeof parseFenceOpen>>} fence
 */
function isFenceClose(line, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

/** @param {string} content */
function stripFencedCode(content) {
  const lines = content.split(/\r?\n/);
  const kept = [];
  let activeFence = null;

  for (const line of lines) {
    if (activeFence === null) {
      const opened = parseFenceOpen(line);
      if (opened !== null) {
        activeFence = opened;
        continue;
      }
      kept.push(line);
    } else if (isFenceClose(line, activeFence)) {
      activeFence = null;
    }
  }

  return kept.join("\n");
}

/** @param {string} content */
function stripInlineCode(content) {
  let out = "";
  let i = 0;
  const len = content.length;

  while (i < len) {
    if (content[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < len && content[i + tickCount] === "`") {
        tickCount += 1;
      }
      // 按 CommonMark 规范，仅匹配长度完全相等的连续反引号闭合符。
      let search = i + tickCount;
      let end = -1;
      while (search < len) {
        if (content[search] === "`") {
          let runLen = 0;
          while (search + runLen < len && content[search + runLen] === "`") {
            runLen += 1;
          }
          if (runLen === tickCount) {
            end = search;
            break;
          }
          search += runLen;
          continue;
        }
        search += 1;
      }
      if (end !== -1) {
        out += " ";
        i = end + tickCount;
        continue;
      }
      out += "`".repeat(tickCount);
      i += tickCount;
      continue;
    }
    out += content[i];
    i += 1;
  }

  return out;
}

/** @param {string} rawTarget */
function isExternalOrAnchorLink(rawTarget) {
  return (
    rawTarget.startsWith("http://") ||
    rawTarget.startsWith("https://") ||
    rawTarget.startsWith("mailto:") ||
    rawTarget.startsWith("#") ||
    rawTarget.startsWith("file://")
  );
}

/**
 * @param {string} markdown
 * @param {string} headingPrefix
 */
function extractSection(markdown, headingPrefix) {
  const lines = markdown.split(/\r?\n/);
  let activeFence = null;
  let start = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFence === null) {
      const opened = parseFenceOpen(line);
      if (opened !== null) {
        activeFence = opened;
        continue;
      }
      if (line.trimStart().startsWith(headingPrefix)) {
        start = i;
        break;
      }
    } else if (isFenceClose(line, activeFence)) {
      activeFence = null;
    }
  }

  if (start === -1) {
    return null;
  }

  let end = lines.length;
  activeFence = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFence === null) {
      const opened = parseFenceOpen(line);
      if (opened !== null) {
        activeFence = opened;
        continue;
      }
      if (/^##\s+/.test(line)) {
        end = i;
        break;
      }
    } else if (isFenceClose(line, activeFence)) {
      activeFence = null;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/**
 * 按未转义竖线切分 GFM 表格行，保留 `\|` 字面量且兼容省略尾竖线。
 * @param {string} line
 */
function splitMarkdownTableRow(line) {
  /** @type {string[]} */
  const cells = [];
  let current = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      current += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());

  if (line.startsWith("|")) {
    cells.shift();
  }
  // 仅当末尾存在未转义分隔符 `|` 时裁掉其右侧空尾项。
  let trailingBackslashes = 0;
  for (let i = line.length - 2; i >= 0 && line[i] === "\\"; i -= 1) {
    trailingBackslashes += 1;
  }
  if (line.endsWith("|") && trailingBackslashes % 2 === 0) {
    cells.pop();
  }
  return cells;
}

/** @param {string} sectionMarkdown */
function readMarkdownTableRows(sectionMarkdown) {
  /** @type {string[][]} */
  const rows = [];
  const lines = stripFencedCode(sectionMarkdown).split(/\r?\n/);
  let seenHeader = false;
  let seenSeparator = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) {
      if (seenSeparator) break;
      continue;
    }
    const cells = splitMarkdownTableRow(line);
    if (cells.length === 0) continue;
    if (!seenHeader) {
      seenHeader = true;
      continue;
    }
    if (!seenSeparator) {
      if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
        seenSeparator = true;
      }
      continue;
    }
    rows.push(cells);
  }

  return rows;
}

/**
 * @param {string} sectionMarkdown
 * @param {RegExp} tokenPattern
 */
function extractFirstColumnCodeTokens(sectionMarkdown, tokenPattern) {
  const tokens = new Set();
  for (const cells of readMarkdownTableRows(sectionMarkdown)) {
    const match = /`([^`]+)`/.exec(cells[0]);
    if (match && tokenPattern.test(match[1])) {
      tokens.add(match[1]);
    }
  }
  return tokens;
}

/**
 * @param {string} label
 * @param {string} leftName
 * @param {Set<string>} leftSet
 * @param {string} rightName
 * @param {Set<string>} rightSet
 * @param {string[]} errors
 */
function diffSets(label, leftName, leftSet, rightName, rightSet, errors) {
  for (const item of leftSet) {
    if (!rightSet.has(item)) {
      errors.push(`${label}: ${leftName} 中存在但 ${rightName} 中缺失 "${item}"`);
    }
  }
  for (const item of rightSet) {
    if (!leftSet.has(item)) {
      errors.push(`${label}: ${rightName} 中存在但 ${leftName} 中缺失 "${item}"`);
    }
  }
}

/** @param {ts.Node} node */
function getMemberAccess(node) {
  const unwrapped = ts.skipOuterExpressions(node);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return { target: unwrapped.expression, name: unwrapped.name.text };
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const name = staticString(unwrapped.argumentExpression);
    if (name !== null) return { target: unwrapped.expression, name };
  }
  return null;
}

/** @param {ts.Node} node */
function unwrapBoundCallee(node) {
  const unwrapped = ts.skipOuterExpressions(node);
  if (!ts.isCallExpression(unwrapped)) return null;
  let member = getMemberAccess(unwrapped.expression);
  // 剥离 .bind(...) 以及 .bind.call(...) / .bind.apply(...) 等间接绑定包装。
  while (member !== null && (member.name === "call" || member.name === "apply")) {
    member = getMemberAccess(member.target);
  }
  return member !== null && member.name === "bind" ? member.target : null;
}

/** @param {ts.Node} node */
function unwrapBoundChain(node) {
  let cur = ts.skipOuterExpressions(node);
  for (;;) {
    const next = unwrapBoundCallee(cur);
    if (next === null) return cur;
    cur = ts.skipOuterExpressions(next);
  }
}

/** @param {ts.Node} node */
function unwrapEachCall(node) {
  const unwrapped = ts.skipOuterExpressions(node);
  let inner = null;
  if (ts.isCallExpression(unwrapped)) {
    inner = getMemberAccess(unwrapBoundChain(unwrapped.expression));
  } else if (ts.isTaggedTemplateExpression(unwrapped)) {
    inner = getMemberAccess(unwrapBoundChain(unwrapped.tag));
  }
  while (inner !== null) {
    if (inner.name === "each") return inner;
    if (inner.name === "call" || inner.name === "apply" || inner.name === "bind") {
      inner = getMemberAccess(unwrapBoundChain(inner.target));
      continue;
    }
    break;
  }
  return null;
}

/**
 * 提取测试调用中实际传入目标函数的候选实参，跳过 call/bind/apply 的 thisArg 层。
 * @param {ts.Expression} callee
 * @param {ts.NodeArray<ts.Expression>} args
 * @returns {ts.Expression[]}
 */
function extractTestOptionArgs(callee, args) {
  const member = getMemberAccess(callee);
  if (member !== null) {
    if (member.name === "apply") {
      const inner = getMemberAccess(member.target);
      if (inner !== null && (inner.name === "call" || inner.name === "bind" || inner.name === "apply")) {
        const forwarded = args.length >= 2 ? ts.skipOuterExpressions(args[1]) : undefined;
        return forwarded !== undefined && ts.isArrayLiteralExpression(forwarded)
          ? [...forwarded.elements.slice(1)]
          : [];
      }
      const applyArgs = args.length >= 2 ? ts.skipOuterExpressions(args[1]) : undefined;
      return applyArgs !== undefined && ts.isArrayLiteralExpression(applyArgs)
        ? [...applyArgs.elements]
        : [];
    }
    if (member.name === "call" || member.name === "bind") {
      const inner = getMemberAccess(member.target);
      if (inner !== null && (inner.name === "call" || inner.name === "bind")) {
        return args.slice(2);
      }
      return args.slice(1);
    }
  }
  const boundTarget = unwrapBoundCallee(callee);
  if (boundTarget !== null && getMemberAccess(boundTarget)?.name === "apply") {
    const applyArgs = args.length >= 2 ? ts.skipOuterExpressions(args[1]) : undefined;
    return applyArgs !== undefined && ts.isArrayLiteralExpression(applyArgs)
      ? [...applyArgs.elements]
      : [];
  }
  return [...args];
}

/** @param {ts.Expression} callee */
function isOptionTestCallee(callee) {
  let cur = ts.skipOuterExpressions(callee);
  // 剥离 .call / .apply / .bind(...) / .only / .concurrent / .each(...) 链式包装，覆盖选项对象写法。
  for (;;) {
    if (ts.isIdentifier(cur) && TEST_OPTION_CALLEES.has(cur.text)) return true;
    const boundTarget = unwrapBoundCallee(cur);
    if (boundTarget !== null) {
      cur = ts.skipOuterExpressions(boundTarget);
      continue;
    }
    const member = getMemberAccess(cur) ?? unwrapEachCall(cur);
    if (member === null || !TEST_CHAIN_WRAPPERS.has(member.name)) {
      return false;
    }
    cur = ts.skipOuterExpressions(member.target);
  }
}

/** @param {ts.PropertyName} name */
function propNameText(name) {
  if (ts.isComputedPropertyName(name)) {
    return staticString(name.expression);
  }
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

/**
 * @param {ts.SourceFile} source
 * @param {ts.Node} node
 */
function lineOfNode(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

// 校验 docs/ 下文档命名，拦截过程性文档（过程契约应放 GitHub Issues）。
/** @type {typeof import("./check-docs.mjs").checkProcessDocPath} */
export function checkProcessDocPath(relPath) {
  const norm = toPosix(relPath);
  if (!norm.startsWith("docs/")) return [];
  const base = path.posix.basename(norm);
  if (PROCESS_DOC_PATTERN.test(base)) {
    return [`[process-doc] ${norm}: 疑似过程性文档，请改放 GitHub Issues`];
  }
  return [];
}

// 剥离 .call / .apply / .bind / .only / .concurrent / .each(...) 包装，提取内层 test/it/describe/suite/t 的 skip/todo/skipIf/runIf 及测试入口的 only。
/** @param {ts.Expression} callee */
function findTestSkipAccess(callee) {
  let cur = getMemberAccess(callee);
  let matched = null;
  while (cur !== null) {
    const target = ts.skipOuterExpressions(cur.target);
    if (cur.name === "only" || TEST_SKIP_KEYS.has(cur.name)) {
      matched = matched ?? cur.name;
      const allowedReceivers = matched === "only" ? TEST_OPTION_CALLEES : TEST_SKIP_RECEIVERS;
      if (ts.isIdentifier(target) && allowedReceivers.has(target.text)) {
        return { receiver: target.text, key: matched };
      }
      cur = getMemberAccess(target) ?? unwrapEachCall(target);
      continue;
    }
    if (TEST_CHAIN_WRAPPERS.has(cur.name)) {
      if (matched !== null) {
        const allowedReceivers = matched === "only" ? TEST_OPTION_CALLEES : TEST_SKIP_RECEIVERS;
        if (ts.isIdentifier(target) && allowedReceivers.has(target.text)) {
          return { receiver: target.text, key: matched };
        }
      }
      cur = getMemberAccess(target) ?? unwrapEachCall(target);
      continue;
    }
    break;
  }
  return null;
}

/**
 * @param {string[]} violations
 * @param {ts.SourceFile} source
 * @param {string} normFile
 * @param {ts.Node} node
 * @param {ReturnType<typeof findTestSkipAccess>} skipAccess
 */
function reportTestSkipAccess(violations, source, normFile, node, skipAccess) {
  if (skipAccess?.key === "only") {
    violations.push(
      `[no-test-only] ${normFile}:${lineOfNode(source, node)} 禁止聚焦测试 ${skipAccess.receiver}.only()`,
    );
  } else if (skipAccess !== null) {
    violations.push(
      `[no-test-skip] ${normFile}:${lineOfNode(source, node)} 禁止使用 ${skipAccess.receiver}.${skipAccess.key}()，${NO_TEST_SKIP_HINT}`,
    );
  }
}

// 基于 TypeScript AST 禁止测试代码出现 skip / todo / only / skipIf / runIf：
// - 拦截 test/it/describe/suite/t 的 .skip() / .todo() / .skipIf() / .runIf() 及 test/it/describe/suite 的 .only()
//   （含括号、可选链、静态下标/拼接/模板字面量及 .call/.apply/.bind/.only/.concurrent/.each() 链式调用）；
// - 拦截 test/it/describe/suite 及其链式包装选项对象（含 .apply 参数数组）中的 skip / todo / only 属性。
/** @type {typeof import("./check-docs.mjs").checkNoTestSkips} */
export function checkNoTestSkips(file, code) {
  const normFile = toPosix(file);
  const source = ts.createSourceFile(normFile, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {string[]} */
  const violations = [];

  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isTaggedTemplateExpression(node)) {
      // 覆盖 it.skip.each`...`(...) 等以标签模板作为修饰入口的写法，且避免与外层 CallExpression 重复计数。
      const tagSkip = findTestSkipAccess(ts.skipOuterExpressions(node.tag));
      reportTestSkipAccess(violations, source, normFile, node, tagSkip);
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.skipOuterExpressions(node.expression);
      const skipAccess = ts.isTaggedTemplateExpression(callee) ? null : findTestSkipAccess(callee);
      reportTestSkipAccess(violations, source, normFile, node, skipAccess);
      if (isOptionTestCallee(callee)) {
        for (const rawArg of extractTestOptionArgs(callee, node.arguments)) {
          const arg = ts.skipOuterExpressions(rawArg);
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const prop of arg.properties) {
            if (
              !(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) ||
              !prop.name
            ) {
              continue;
            }
            const key = propNameText(prop.name);
            if (key === "only") {
              violations.push(
                `[no-test-only] ${normFile}:${lineOfNode(source, prop)} 禁止在测试选项中使用 only`,
              );
            } else if (key !== null && TEST_OPTION_SKIP_KEYS.has(key)) {
              violations.push(
                `[no-test-skip] ${normFile}:${lineOfNode(source, prop)} 禁止在测试选项中使用 ${key}，${NO_TEST_SKIP_HINT}`,
              );
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return violations;
}

// 校验单个 Markdown 文件中的已退役标识与相对死链（跳过 fenced/inline code）。
/** @type {typeof import("./check-docs.mjs").checkMarkdownContent} */
export function checkMarkdownContent(relPath, content, baseDir, pathExists = existsSync) {
  const normRel = toPosix(relPath);
  const errors = [];

  for (const token of RETIRED_TOKENS) {
    if (content.includes(token)) {
      errors.push(`${normRel}: contains retired token "${token}"`);
    }
  }

  const withoutCode = stripInlineCode(stripFencedCode(content));
  LINK_PATTERN.lastIndex = 0;
  let match;
  while ((match = LINK_PATTERN.exec(withoutCode)) !== null) {
    const rawTarget = match[1].trim();
    if (isExternalOrAnchorLink(rawTarget)) continue;
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    const resolved = path.resolve(baseDir, targetPath);
    if (!pathExists(resolved)) {
      errors.push(`${normRel}: broken relative link "${rawTarget}"`);
    }
  }
  return errors;
}

/** @type {typeof import("./check-docs.mjs").extractConfigEnvVars} */
export function extractConfigEnvVars(source) {
  const sourceFile = ts.createSourceFile(
    "src/core/config.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const vars = new Set();
  const envNamePattern = /^[A-Z][A-Z0-9_]+$/;

  /** @param {ts.Node} node */
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /^read[A-Z]\w*$/.test(node.expression.text) &&
      node.arguments.length >= 2 &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === "env"
    ) {
      const name = staticString(node.arguments[1]);
      if (name !== null && envNamePattern.test(name)) {
        vars.add(name);
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "env" &&
      node.argumentExpression !== undefined
    ) {
      const name = staticString(node.argumentExpression);
      if (name !== null && envNamePattern.test(name)) {
        vars.add(name);
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "env" &&
      envNamePattern.test(node.name.text)
    ) {
      vars.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return vars;
}

/** @type {typeof import("./check-docs.mjs").extractRegisteredTools} */
export function extractRegisteredTools(source) {
  const sourceFile = ts.createSourceFile(
    "src/server.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const tools = new Set();

  /** @param {ts.Node} node */
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "registerTool" &&
      node.arguments.length >= 1
    ) {
      const name = staticString(node.arguments[0]);
      if (name !== null) {
        tools.add(name);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return tools;
}

/** @type {typeof import("./check-docs.mjs").extractMetaVersion} */
export function extractMetaVersion(source) {
  const sourceFile = ts.createSourceFile(
    "src/core/meta.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let version = null;

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === "PACKAGE_VERSION" &&
        decl.initializer !== undefined
      ) {
        version = staticString(decl.initializer);
      }
    }
  }

  return version;
}

/** @type {typeof import("./check-docs.mjs").extractIndexedAdrs} */
export function extractIndexedAdrs(readmeContent, adrDir = ADR_DIR) {
  const indexed = new Set();
  const resolvedAdrDir = path.resolve(adrDir);
  const withoutCode = stripInlineCode(stripFencedCode(readmeContent));
  LINK_PATTERN.lastIndex = 0;

  let match;
  while ((match = LINK_PATTERN.exec(withoutCode)) !== null) {
    const rawTarget = match[1].trim();
    if (isExternalOrAnchorLink(rawTarget)) continue;
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    const resolved = path.resolve(resolvedAdrDir, targetPath);
    const base = path.basename(resolved);
    if (path.dirname(resolved) === resolvedAdrDir && ADR_FILE_PATTERN.test(base)) {
      indexed.add(base);
    }
  }
  return indexed;
}

/**
 * @param {string} source
 * @param {string} fileName
 * @param {string} constName
 */
function findTopLevelConstInitializer(source, fileName, constName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === constName &&
        decl.initializer !== undefined
      ) {
        return ts.skipOuterExpressions(decl.initializer);
      }
    }
  }
  return null;
}

/**
 * @param {string} source
 * @param {string} fileName
 * @param {string} constName
 */
function extractNumericConst(source, fileName, constName) {
  const init = findTopLevelConstInitializer(source, fileName, constName);
  if (init !== null && ts.isNumericLiteral(init)) {
    return Number(init.text.replaceAll("_", ""));
  }
  return null;
}

/**
 * @param {string} source
 * @param {string} fileName
 * @param {string} constName
 */
function extractStringSetConst(source, fileName, constName) {
  const items = new Set();
  /** @type {string[]} */
  const errors = [];
  const init = findTopLevelConstInitializer(source, fileName, constName);
  if (init === null) {
    return { items, errors };
  }
  if (
    !ts.isNewExpression(init) ||
    !ts.isIdentifier(init.expression) ||
    init.expression.text !== "Set" ||
    init.arguments === undefined ||
    init.arguments.length < 1
  ) {
    errors.push(`[smoke-live-sync] ${fileName}: ${constName} 必须为静态 new Set([...]) 字面量`);
    return { items, errors };
  }
  const arg = ts.skipOuterExpressions(init.arguments[0]);
  if (!ts.isArrayLiteralExpression(arg)) {
    errors.push(`[smoke-live-sync] ${fileName}: ${constName} 参数必须为静态数组字面量`);
    return { items, errors };
  }
  for (const el of arg.elements) {
    const value = staticString(el);
    if (value === null) {
      errors.push(`[smoke-live-sync] ${fileName}: ${constName} 含非静态或展开元素`);
      continue;
    }
    items.add(value);
  }
  return { items, errors };
}

/** @param {string} archContent */
function extractArchExtrasAllowed(archContent) {
  const section = extractSection(archContent, "## 命名空间扩展契约与默认平衡档");
  if (section === null) return null;
  const allowed = new Set();
  const tables = stripFencedCode(section).split(/\r?\n\s*\r?\n/);
  for (const cells of tables.flatMap(readMarkdownTableRows)) {
    const match = /^(Search|Fetch)\s*·\s*`([a-z0-9_-]+)`$/.exec(cells[0]);
    if (!match) continue;
    const extrasCell = cells[3] ?? "";
    if (!extrasCell || extrasCell === "—" || extrasCell === "-" || extrasCell === "无") {
      continue;
    }
    allowed.add(`${match[1].toLowerCase()}:${match[2]}`);
  }
  return allowed;
}

// 校验 scripts/smoke-live.mjs 常量与 src/core/extras.ts 及 docs/architecture.md 单点一致性（不依赖 build 产物）。
/** @type {typeof import("./check-docs.mjs").checkSmokeLiveSync} */
export function checkSmokeLiveSync(extrasSrc, smokeLiveSrc, archContent) {
  const errors = [];
  const coreMaxBytes = extractNumericConst(
    extrasSrc,
    "src/core/extras.ts",
    "DEFAULT_MAX_PROVIDER_EXTRAS_BYTES",
  );
  const smokeMaxBytes = extractNumericConst(
    smokeLiveSrc,
    "scripts/smoke-live.mjs",
    "MAX_PROVIDER_EXTRAS_BYTES",
  );
  if (coreMaxBytes === null) {
    errors.push(
      "[smoke-live-sync] src/core/extras.ts: 缺少数值常量 DEFAULT_MAX_PROVIDER_EXTRAS_BYTES",
    );
  }
  if (smokeMaxBytes === null) {
    errors.push(
      "[smoke-live-sync] scripts/smoke-live.mjs: 缺少数值常量 MAX_PROVIDER_EXTRAS_BYTES",
    );
  }
  if (coreMaxBytes !== null && smokeMaxBytes !== null && coreMaxBytes !== smokeMaxBytes) {
    errors.push(
      `[smoke-live-sync] MAX_PROVIDER_EXTRAS_BYTES 不一致: src/core/extras.ts=${coreMaxBytes}, scripts/smoke-live.mjs=${smokeMaxBytes}`,
    );
  }

  const archAllowed = extractArchExtrasAllowed(archContent);
  const { items: smokeAllowed, errors: smokeSetErrors } = extractStringSetConst(
    smokeLiveSrc,
    "scripts/smoke-live.mjs",
    "EXTRAS_ALLOWED",
  );
  errors.push(...smokeSetErrors);
  if (smokeAllowed.size === 0 && smokeSetErrors.length === 0) {
    errors.push("[smoke-live-sync] scripts/smoke-live.mjs: EXTRAS_ALLOWED 提取到 0 条记录");
  }
  if (archAllowed === null) {
    errors.push(
      '[smoke-live-sync] docs/architecture.md: 缺少章节 "## 命名空间扩展契约与默认平衡档"',
    );
  } else {
    if (archAllowed.size === 0) {
      errors.push("[smoke-live-sync] docs/architecture.md: 提取到 0 条 provider_extras 记录");
    }
    diffSets(
      "[smoke-live-sync] EXTRAS_ALLOWED",
      "docs/architecture.md",
      archAllowed,
      "scripts/smoke-live.mjs",
      smokeAllowed,
      errors,
    );
  }
  return errors;
}

function runCli() {
  const errors = [];

  // 1. Markdown 相对死链、过程性文档命名与已退役标识校验
  const mdFiles = walkFiles(ROOT, (entry) => entry.endsWith(".md"));
  for (const file of mdFiles) {
    const rel = path.relative(ROOT, file);
    const content = readFileSync(file, "utf8");
    errors.push(...checkProcessDocPath(rel));
    errors.push(...checkMarkdownContent(rel, content, path.dirname(file)));
  }

  // 2. doc/impl 双向一致性校验
  const archContent = readFileSync(ARCH_DOC, "utf8");

  // 2a. 环境变量契约双向对齐
  const configEnvVars = extractConfigEnvVars(readFileSync(CONFIG_FILE, "utf8"));
  const envSection = extractSection(archContent, "## 环境变量契约");
  if (envSection === null) {
    errors.push('docs/architecture.md: missing section "## 环境变量契约"');
  } else {
    const docEnvVars = extractFirstColumnCodeTokens(envSection, /^[A-Z][A-Z0-9_]+$/);
    if (configEnvVars.size === 0) {
      errors.push("src/core/config.ts: extracted 0 environment variables (check extractor pattern)");
    }
    if (docEnvVars.size === 0) {
      errors.push('docs/architecture.md: extracted 0 environment variables from "## 环境变量契约"');
    }
    diffSets(
      "env contract",
      "src/core/config.ts",
      configEnvVars,
      "docs/architecture.md",
      docEnvVars,
      errors,
    );
  }

  // 2b. MCP 工具集合双向对齐
  const serverTools = extractRegisteredTools(readFileSync(SERVER_FILE, "utf8"));
  const toolsSection = extractSection(archContent, "## 对外 MCP 工具面");
  if (toolsSection === null) {
    errors.push('docs/architecture.md: missing section "## 对外 MCP 工具面"');
  } else {
    const docTools = extractFirstColumnCodeTokens(toolsSection, /^[a-z0-9_]+$/);
    if (serverTools.size === 0) {
      errors.push("src/server.ts: extracted 0 registered MCP tools (check extractor pattern)");
    }
    if (docTools.size === 0) {
      errors.push('docs/architecture.md: extracted 0 MCP tools from "## 对外 MCP 工具面"');
    }
    diffSets("MCP tools", "src/server.ts", serverTools, "docs/architecture.md", docTools, errors);
  }

  // 2c. ADR 索引双向对齐
  const adrFiles = new Set(readdirSync(ADR_DIR).filter((entry) => ADR_FILE_PATTERN.test(entry)));
  const indexedAdrs = extractIndexedAdrs(readFileSync(ADR_README, "utf8"));
  diffSets("ADR index", "docs/adr/", adrFiles, "docs/adr/README.md", indexedAdrs, errors);

  // 2d. 版本号单点一致性校验（package.json vs src/core/meta.ts）
  const pkgJson = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  const packageVersion = typeof pkgJson.version === "string" ? pkgJson.version : null;
  const metaVersion = extractMetaVersion(readFileSync(META_FILE, "utf8"));
  if (!packageVersion) {
    errors.push('package.json: missing string field "version"');
  }
  if (!metaVersion) {
    errors.push("src/core/meta.ts: missing exported PACKAGE_VERSION string literal");
  }
  if (packageVersion && metaVersion && packageVersion !== metaVersion) {
    errors.push(
      `version mismatch: package.json has "${packageVersion}", src/core/meta.ts has "${metaVersion}"`,
    );
  }

  // 2e. smoke:live 常量与架构扩展表一致性校验
  errors.push(
    ...checkSmokeLiveSync(
      readFileSync(EXTRAS_FILE, "utf8"),
      readFileSync(SMOKE_LIVE_FILE, "utf8"),
      archContent,
    ),
  );

  // 3. 禁止测试代码使用 skip / todo / only / skipIf / runIf 及 .each 链变体（覆盖 tests/ 全部 .ts 文件）
  const testFiles = walkFiles(TESTS_DIR, (entry) => entry.endsWith(".ts"));
  for (const file of testFiles) {
    const rel = toPosix(path.relative(ROOT, file));
    errors.push(...checkNoTestSkips(rel, readFileSync(file, "utf8")));
  }

  if (errors.length > 0) {
    console.error("Spec/doc checks failed:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `check:docs OK (version=${packageVersion}, env=${configEnvVars.size}, tools=${serverTools.size}, adrs=${adrFiles.size}, tests=${testFiles.length})`,
  );
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
