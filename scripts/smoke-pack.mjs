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
import ts from "typescript";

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

/** @param {string} rawEntry */
function isAllowedTarEntry(rawEntry) {
  const entry = rawEntry.replace(/^\.\//, "");
  if (entry === "" || entry === "package" || entry === "package/") {
    return true;
  }
  if (
    entry === "package/package.json" ||
    entry === "package/README.md" ||
    entry === "package/LICENSE"
  ) {
    return true;
  }
  if (entry === "package/dist" || entry.startsWith("package/dist/")) {
    return true;
  }
  return false;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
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

/** @param {string} specifier */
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

/** @param {ts.Node} node */
function readStringLiteral(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/**
 * @param {string} relPath
 * @param {string} source
 */
function collectModuleSpecifiers(relPath, source) {
  const sourceFile = ts.createSourceFile(
    relPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  /** @type {string[]} */
  const specifiers = [];

  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequireCall) {
        const literal = readStringLiteral(node.arguments[0]);
        if (literal !== null) {
          specifiers.push(literal);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

/** @param {string} unpackedPackageDir */
function assertRuntimeDependenciesDeclared(unpackedPackageDir) {
  const pkgJson = JSON.parse(readFileSync(path.join(unpackedPackageDir, "package.json"), "utf8"));
  const declaredDeps = new Set(Object.keys(pkgJson.dependencies ?? {}));
  const distDir = path.join(unpackedPackageDir, "dist");
  const importedDeps = new Set();

  for (const file of walkJsFiles(distDir)) {
    const rel = path.relative(unpackedPackageDir, file);
    const specifiers = collectModuleSpecifiers(rel, readFileSync(file, "utf8"));
    for (const specifier of specifiers) {
      const pkgName = toBarePackageName(specifier);
      if (pkgName === null) continue;
      importedDeps.add(pkgName);
      assert.ok(
        declaredDeps.has(pkgName),
        `${rel} imports "${specifier}" (package "${pkgName}") missing from package.json dependencies`,
      );
    }
  }

  assert.ok(importedDeps.size > 0, "expected dist/**/*.js to reference at least one runtime dependency");
  return importedDeps.size;
}

/** @param {string} tmpDir */
function runNpmPack(tmpDir) {
  // 优先通过当前 Node 调用 npm-cli.js，避免 Windows 下 execFileSync("npm") 触发 ENOENT 且无需 shell: true
  const npmExecPath = process.env.npm_execpath;
  const bundledCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const packArgs = ["pack", "--pack-destination", tmpDir];
  /** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
  const execOpts = { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };

  if (npmExecPath && /npm-cli\.c?js$/i.test(npmExecPath) && existsSync(npmExecPath)) {
    execFileSync(process.execPath, [npmExecPath, ...packArgs], execOpts);
    return;
  }
  if (process.platform === "win32" && existsSync(bundledCli)) {
    execFileSync(process.execPath, [bundledCli, ...packArgs], execOpts);
    return;
  }
  execFileSync("npm", packArgs, execOpts);
}

async function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "searchmesh-pack-"));
  const nodeModulesLink = path.join(tmpDir, "node_modules");
  let client = null;
  let transport = null;

  try {
    runNpmPack(tmpDir);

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

    if (process.platform !== "win32") {
      const mode = statSync(packedEntry).mode;
      assert.ok(
        (mode & 0o111) !== 0,
        `package/dist/index.js is not executable (mode=${mode.toString(8)})`,
      );
    }

    const depCount = assertRuntimeDependenciesDeclared(path.join(tmpDir, "package"));

    // 使用 realpathSync 兼容主仓与 worktree 下的 node_modules，Windows 使用 junction 免特权模拟安装依赖
    const realNodeModules = realpathSync(path.resolve(ROOT, "node_modules"));
    symlinkSync(realNodeModules, nodeModulesLink, process.platform === "win32" ? "junction" : "dir");

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [packedEntry],
      cwd: tmpDir,
      env: process.env.PATH !== undefined ? { PATH: process.env.PATH } : {},
      stderr: "pipe",
    });
    let stderr = "";
    if (transport.stderr !== null) {
      /** @type {import("node:stream").Readable} */ (transport.stderr).setEncoding("utf8");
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
    /** @type {{providers: {kind: string}[]}} */
    const payload = JSON.parse(/** @type {{text: string}[]} */ (statusResult.content)[0].text);
    assert.equal(payload.providers.length, 10, "expected 10 providers from packed server");
    assert.equal(payload.providers.filter((p) => p.kind === "search").length, 6);
    assert.equal(payload.providers.filter((p) => p.kind === "fetch").length, 4);
    assert.equal(stderr.trim(), "", `expected empty stderr from packed server, got: ${stderr}`);

    console.log(`smoke:pack OK (${tarballs[0]}, files=${entries.length}, deps=${depCount}, providers=10)`);
  } finally {
    await client?.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    // 先断开软链/junction 再递归删除临时目录；若非 ENOENT 失败则放弃递归删除，避免误触主仓 node_modules
    let linkRemoved = true;
    try {
      unlinkSync(nodeModulesLink);
    } catch (err) {
      if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
        linkRemoved = false;
        console.error("smoke:pack cleanup failed to unlink node_modules:", err);
        process.exitCode = 1;
      }
    }
    if (linkRemoved) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error("smoke:pack FAILED:", err);
  process.exit(1);
});
