// 确定性规范检查：校验 Markdown 相对死链、已退役标识与 doc/impl 双向一致性（随 verify 必跑）
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const RETIRED_TOKENS = ["degraded_reason", "核心业务功能尚未实现"];

const ARCH_DOC = path.join(ROOT, "docs", "architecture.md");
const CONFIG_FILE = path.join(ROOT, "src", "core", "config.ts");
const META_FILE = path.join(ROOT, "src", "core", "meta.ts");
const PACKAGE_JSON = path.join(ROOT, "package.json");
const SERVER_FILE = path.join(ROOT, "src", "server.ts");
const ADR_DIR = path.join(ROOT, "docs", "adr");
const ADR_README = path.join(ADR_DIR, "README.md");

const ADR_FILE_PATTERN = /^\d{4}-.+\.md$/;
const LINK_PATTERN = /\[[^\]]*\]\(([^)]+)\)/g;

function walkMarkdown(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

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

function isFenceClose(line, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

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
      const closer = "`".repeat(tickCount);
      const end = content.indexOf(closer, i + tickCount);
      if (end !== -1) {
        out += " ";
        i = end + tickCount;
        continue;
      }
      out += closer;
      i += tickCount;
      continue;
    }
    out += content[i];
    i += 1;
  }

  return out;
}

// 剥离 JS/TS 单行与块注释，同时保留单/双引号与模板字符串字面量（含 ${...} 嵌套）。
function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  const templateBraceStack = [];

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }

    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === "$" && source[i] === "{") {
          out += "{";
          i += 1;
          templateBraceStack.push(1);
          break;
        }
        if (c === "`") break;
      }
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          out += ch;
          i += 1;
          // 退出插值后继续扫描外层模板字符串剩余部分。
          while (i < len) {
            const c = source[i];
            out += c;
            i += 1;
            if (c === "\\" && i < len) {
              out += source[i];
              i += 1;
              continue;
            }
            if (c === "$" && source[i] === "{") {
              out += "{";
              i += 1;
              templateBraceStack.push(1);
              break;
            }
            if (c === "`") break;
          }
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function isExternalOrAnchorLink(rawTarget) {
  return (
    rawTarget.startsWith("http://") ||
    rawTarget.startsWith("https://") ||
    rawTarget.startsWith("mailto:") ||
    rawTarget.startsWith("#") ||
    rawTarget.startsWith("file://")
  );
}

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

function extractFirstColumnCodeTokens(sectionMarkdown, tokenPattern) {
  const tokens = new Set();
  const lines = stripFencedCode(sectionMarkdown).split(/\r?\n/);
  let seenHeader = false;
  let seenSeparator = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) {
      if (seenSeparator) break;
      continue;
    }
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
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
    const firstCell = cells[0];
    const match = /`([^`]+)`/.exec(firstCell);
    if (match && tokenPattern.test(match[1])) {
      tokens.add(match[1]);
    }
  }

  return tokens;
}

function diffSets(label, leftName, leftSet, rightName, rightSet, errors) {
  for (const item of leftSet) {
    if (!rightSet.has(item)) {
      errors.push(`${label}: present in ${leftName} but missing in ${rightName}: "${item}"`);
    }
  }
  for (const item of rightSet) {
    if (!leftSet.has(item)) {
      errors.push(`${label}: present in ${rightName} but missing in ${leftName}: "${item}"`);
    }
  }
}

function extractConfigEnvVars(source) {
  const stripped = stripJsComments(source);
  const vars = new Set();
  const helperOrBracketPattern =
    /(?:\bread[A-Z]\w*\s*\(\s*env\s*,\s*|env\[\s*)["']([A-Z][A-Z0-9_]+)["']/g;
  const dotPattern = /\benv\.([A-Z][A-Z0-9_]+)\b/g;

  let match;
  while ((match = helperOrBracketPattern.exec(stripped)) !== null) {
    vars.add(match[1]);
  }
  while ((match = dotPattern.exec(stripped)) !== null) {
    vars.add(match[1]);
  }
  return vars;
}

function extractRegisteredTools(source) {
  const stripped = stripJsComments(source);
  const tools = new Set();
  const toolPattern = /\.registerTool\(\s*["']([^"']+)["']/g;

  let match;
  while ((match = toolPattern.exec(stripped)) !== null) {
    tools.add(match[1]);
  }
  return tools;
}

function extractMetaVersion(source) {
  const stripped = stripJsComments(source);
  const match = /\bexport\s+const\s+PACKAGE_VERSION\s*=\s*["']([^"']+)["']/.exec(stripped);
  return match ? match[1] : null;
}

function extractIndexedAdrs(readmeContent) {
  const indexed = new Set();
  const withoutCode = stripInlineCode(stripFencedCode(readmeContent));
  LINK_PATTERN.lastIndex = 0;

  let match;
  while ((match = LINK_PATTERN.exec(withoutCode)) !== null) {
    const rawTarget = match[1].trim();
    if (isExternalOrAnchorLink(rawTarget)) continue;
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    const resolved = path.resolve(ADR_DIR, targetPath);
    const base = path.basename(resolved);
    if (path.dirname(resolved) === ADR_DIR && ADR_FILE_PATTERN.test(base)) {
      indexed.add(base);
    }
  }
  return indexed;
}

const errors = [];

// 1. Markdown 相对死链与已退役标识校验
for (const file of walkMarkdown(ROOT)) {
  const rel = path.relative(ROOT, file);
  const content = readFileSync(file, "utf8");

  for (const token of RETIRED_TOKENS) {
    if (content.includes(token)) {
      errors.push(`${rel}: contains retired token "${token}"`);
    }
  }

  // 跳过 fenced code block 与行内反引号，避免把示例链接误报为死链
  const withoutCode = stripInlineCode(stripFencedCode(content));
  LINK_PATTERN.lastIndex = 0;
  let match;
  while ((match = LINK_PATTERN.exec(withoutCode)) !== null) {
    const rawTarget = match[1].trim();
    if (isExternalOrAnchorLink(rawTarget)) continue;
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    const resolved = path.resolve(path.dirname(file), targetPath);
    if (!existsSync(resolved)) {
      errors.push(`${rel}: broken relative link "${rawTarget}"`);
    }
  }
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
  diffSets("env contract", "src/core/config.ts", configEnvVars, "docs/architecture.md", docEnvVars, errors);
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
const adrFiles = new Set(
  readdirSync(ADR_DIR).filter((entry) => ADR_FILE_PATTERN.test(entry)),
);
const indexedAdrs = extractIndexedAdrs(readFileSync(ADR_README, "utf8"));
diffSets("ADR index", "docs/adr/", adrFiles, "docs/adr/README.md", indexedAdrs, errors);

// 2d. 版本号单点一致性校验（package.json vs src/core/meta.ts）
const pkgJson = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
const packageVersion = typeof pkgJson.version === "string" ? pkgJson.version : null;
const metaVersion = extractMetaVersion(readFileSync(META_FILE, "utf8"));
if (!packageVersion) {
  errors.push("package.json: missing string field \"version\"");
}
if (!metaVersion) {
  errors.push("src/core/meta.ts: missing exported PACKAGE_VERSION string literal");
}
if (packageVersion && metaVersion && packageVersion !== metaVersion) {
  errors.push(
    `version mismatch: package.json has "${packageVersion}", src/core/meta.ts has "${metaVersion}"`,
  );
}

if (errors.length > 0) {
  console.error("Spec/doc checks failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `check:docs OK (version=${packageVersion}, env=${configEnvVars.size}, tools=${serverTools.size}, adrs=${adrFiles.size})`,
);
