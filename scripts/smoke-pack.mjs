// 打包产物白名单校验与独立解包 stdio 启动冒烟
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = process.cwd();
const EXPECTED_TOOLS = ["web_search", "web_fetch", "providers_status"];
const FORBIDDEN_PREFIXES = [
  "package/.env",
  "package/src/",
  "package/tests/",
  "package/node_modules/",
  "package/scripts/",
  "package/.git/",
  "package/docs/",
];

function isAllowedTarEntry(rawEntry) {
  const entry = rawEntry.replace(/^\.\//, "");
  if (entry === "" || entry === "package" || entry === "package/") {
    return true;
  }
  if (entry === "package/package.json" || entry === "package/README.md") {
    return true;
  }
  if (entry === "package/dist" || entry.startsWith("package/dist/")) {
    return true;
  }
  return false;
}

function walkJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...walkJsFiles(full));
    } else if (entry.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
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
    if (ch === '"' || ch === "'" || ch === "`") {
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
    out += ch;
    i += 1;
  }
  return out;
}

function toBarePackageName(specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) {
    return null;
  }
  if (specifier.startsWith("node:")) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    assert.ok(parts.length >= 2 && parts[1].length > 0, `invalid scoped specifier: ${specifier}`);
    return `${parts[0]}/${parts[1]}`;
  }
  return specifier.split("/")[0];
}

function assertRuntimeDependenciesDeclared(unpackedPackageDir) {
  const pkgJson = JSON.parse(readFileSync(path.join(unpackedPackageDir, "package.json"), "utf8"));
  const declaredDeps = new Set(Object.keys(pkgJson.dependencies ?? {}));
  const distDir = path.join(unpackedPackageDir, "dist");
  const importedDeps = new Set();

  const staticFromPattern = /(?:^|[\s;])(?:import|export)\s+[^;"']*?\bfrom\s*["']([^"']+)["']/g;
  const sideEffectImportPattern = /(?:^|[\s;])import\s*["']([^"']+)["']/g;
  const dynamicImportPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const file of walkJsFiles(distDir)) {
    const rel = path.relative(unpackedPackageDir, file);
    const source = stripJsComments(readFileSync(file, "utf8"));
    for (const pattern of [staticFromPattern, sideEffectImportPattern, dynamicImportPattern]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(source)) !== null) {
        const pkgName = toBarePackageName(match[1]);
        if (pkgName === null) continue;
        importedDeps.add(pkgName);
        assert.ok(
          declaredDeps.has(pkgName),
          `${rel} imports "${match[1]}" (package "${pkgName}") missing from package.json dependencies`,
        );
      }
    }
  }

  assert.ok(importedDeps.size > 0, "expected dist/**/*.js to reference at least one runtime dependency");
  return importedDeps.size;
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "searchmesh-pack-"));
  const nodeModulesLink = path.join(tmpDir, "node_modules");
  let client = null;
  let transport = null;

  try {
    execFileSync("npm", ["pack", "--pack-destination", tmpDir], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const tarballs = readdirSync(tmpDir).filter((name) => name.endsWith(".tgz"));
    assert.equal(tarballs.length, 1, `expected exactly 1 tarball, found: ${JSON.stringify(tarballs)}`);
    const tgzPath = path.join(tmpDir, tarballs[0]);

    const listing = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" });
    const entries = listing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    assert.ok(entries.length > 0, "tarball is empty");

    for (const entry of entries) {
      const normalized = entry.replace(/^\.\//, "");
      for (const prefix of FORBIDDEN_PREFIXES) {
        assert.ok(!normalized.startsWith(prefix), `forbidden path in tarball: ${entry}`);
      }
      assert.ok(isAllowedTarEntry(normalized), `unexpected path in tarball: ${entry}`);
    }

    execFileSync("tar", ["-xzf", tgzPath, "-C", tmpDir], { stdio: "pipe" });

    const packedEntry = path.join(tmpDir, "package", "dist", "index.js");
    assert.ok(existsSync(packedEntry), "missing package/dist/index.js in unpacked tarball");

    const firstLine = readFileSync(packedEntry, "utf8").split(/\r?\n/, 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env node", `unexpected shebang: ${firstLine}`);

    const mode = statSync(packedEntry).mode;
    assert.ok((mode & 0o111) !== 0, `package/dist/index.js is not executable (mode=${mode.toString(8)})`);

    const depCount = assertRuntimeDependenciesDeclared(path.join(tmpDir, "package"));

    // 使用 realpathSync 兼容主仓与 worktree 下的 node_modules，纯离线模拟安装依赖
    const realNodeModules = realpathSync(path.resolve(ROOT, "node_modules"));
    symlinkSync(realNodeModules, nodeModulesLink);

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [packedEntry],
      cwd: tmpDir,
      env: process.env.PATH !== undefined ? { PATH: process.env.PATH } : {},
      stderr: "pipe",
    });
    let stderr = "";
    if (transport.stderr !== null) {
      transport.stderr.setEncoding("utf8");
      transport.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
    }

    client = new Client({ name: "searchmesh-pack-smoke", version: "0.1.0" });
    await client.connect(transport);

    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      EXPECTED_TOOLS,
      "packed server exposed unexpected tools",
    );

    const statusResult = await client.callTool({ name: "providers_status", arguments: {} });
    assert.ok(!statusResult.isError, "packed providers_status returned isError");
    const payload = JSON.parse(statusResult.content[0].text);
    assert.equal(payload.providers.length, 10, "expected 10 providers from packed server");
    assert.equal(payload.providers.filter((p) => p.kind === "search").length, 6);
    assert.equal(payload.providers.filter((p) => p.kind === "fetch").length, 4);
    assert.equal(stderr.trim(), "", `expected empty stderr from packed server, got: ${stderr}`);

    console.log(`smoke:pack OK (${tarballs[0]}, files=${entries.length}, deps=${depCount}, providers=10)`);
  } finally {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    // 先断开软链再递归删除临时目录，避免误触主仓 node_modules
    try {
      unlinkSync(nodeModulesLink);
    } catch {
      // 软链可能尚未创建
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("smoke:pack FAILED:", err);
  process.exit(1);
});
