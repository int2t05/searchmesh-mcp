// 确定性规范检查：校验仓库内 Markdown 相对死链与已退役标识（随 verify 必跑）
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "coverage"]);
const RETIRED_TOKENS = [];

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

const errors = [];
const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g;

for (const file of walkMarkdown(ROOT)) {
  const rel = path.relative(ROOT, file);
  const content = readFileSync(file, "utf8");

  for (const token of RETIRED_TOKENS) {
    if (content.includes(token)) {
      errors.push(`${rel}: contains retired token "${token}"`);
    }
  }

  // 跳过 fenced code block，避免把示例链接误报为死链
  const withoutCode = content.replace(/```[\s\S]*?```/g, "");
  let match;
  while ((match = linkPattern.exec(withoutCode)) !== null) {
    const rawTarget = match[1].trim();
    if (
      rawTarget.startsWith("http://") ||
      rawTarget.startsWith("https://") ||
      rawTarget.startsWith("mailto:") ||
      rawTarget.startsWith("#") ||
      rawTarget.startsWith("file://")
    ) {
      continue;
    }
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    const resolved = path.resolve(path.dirname(file), targetPath);
    if (!existsSync(resolved)) {
      errors.push(`${rel}: broken relative link "${rawTarget}"`);
    }
  }
}

if (errors.length > 0) {
  console.error("Spec/doc checks failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log("check:docs OK");
