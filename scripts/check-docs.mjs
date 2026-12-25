// 确定性规范检查：校验 Markdown 相对死链、已退役标识与 doc/impl 双向一致性（随 verify 必跑）
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const RETIRED_TOKENS = ["degraded_reason", "核心业务功能尚未实现"];

const ARCH_DOC = path.join(ROOT, "docs", "architecture.md");
const CONFIG_FILE = path.join(ROOT, "src", "core", "config.ts");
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

function stripFencedCode(content) {
  return content.replace(/```[\s\S]*?```/g, "");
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
  const start = lines.findIndex((line) => line.trimStart().startsWith(headingPrefix));
  if (start === -1) {
    return null;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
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
  const vars = new Set();
  const helperOrBracketPattern =
    /(?:read(?:OptionalString|HttpBaseUrl|Order|BoundedInt)\s*\(\s*env\s*,\s*|env\[\s*)["']([A-Z][A-Z0-9_]+)["']/g;
  const dotPattern = /\benv\.([A-Z][A-Z0-9_]+)\b/g;

  let match;
  while ((match = helperOrBracketPattern.exec(source)) !== null) {
    vars.add(match[1]);
  }
  while ((match = dotPattern.exec(source)) !== null) {
    vars.add(match[1]);
  }
  return vars;
}

function extractRegisteredTools(source) {
  const tools = new Set();
  const toolPattern = /\.registerTool\(\s*["']([^"']+)["']/g;

  let match;
  while ((match = toolPattern.exec(source)) !== null) {
    tools.add(match[1]);
  }
  return tools;
}

function extractIndexedAdrs(readmeContent) {
  const indexed = new Set();
  const withoutCode = stripFencedCode(readmeContent);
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

  // 跳过 fenced code block，避免把示例链接误报为死链
  const withoutCode = stripFencedCode(content);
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

if (errors.length > 0) {
  console.error("Spec/doc checks failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `check:docs OK (env=${configEnvVars.size}, tools=${serverTools.size}, adrs=${adrFiles.size})`,
);
