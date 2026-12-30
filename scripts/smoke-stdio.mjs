// 构建后真实 stdio 子进程、软链入口与本地 HTTP 集成冒烟（纯离线、零外网、零真实 API Key）
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers";
import { URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = process.cwd();
const DIST_ENTRY = path.resolve(ROOT, "dist", "index.js");
const EXPECTED_TOOLS = ["web_search", "web_fetch", "providers_status"];
const FAKE_SECRET = "fake-secret-token-xyz";
const PUBLIC_SMOKE_HOST = "public.smoke.test";
const PRIVATE_SMOKE_HOST = "private.smoke.test";

const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Smoke Article Title</title>
  <style>.hidden-smoke-style { display: none; }</style>
</head>
<body>
  <nav>
    <a href="/home">NavSmokeHome</a>
    <a href="/pricing">NavSmokePricing</a>
  </nav>
  <main>
    <article>
      <h1>Smoke Article Heading</h1>
      <p>SearchMesh executes offline verification against a local HTTP server to ensure HTML extraction, markdown formatting, and DOM utility compatibility remain completely intact across runtime upgrades.</p>
      <p>By exercising linkedom, Mozilla Readability, domutils, and Turndown together, this smoke test verifies that navigation chrome and inline executable scripts are excluded while structured prose, links, and code blocks remain readable.</p>
      <p>Read the <a href="https://example.com/guide">offline smoke guide</a> for additional verification notes and test fixture design principles.</p>
      <pre><code class="language-ts">const smokeAnswer = 42;</code></pre>
    </article>
  </main>
  <script>window.__smoke_xss__ = true; alert("script-leak");</script>
  <footer>Copyright Smoke Footer</footer>
</body>
</html>`;

const NESTED_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Nested Smoke</title></head>
<body>${"<div>".repeat(300)}<p>Deep nested paragraph survives safely without stack overflow.</p>${"</div>".repeat(300)}</body>
</html>`;

// 默认将外网流量导向本机不可达代理端口并放行 loopback，防止离线冒烟在直连公网的 CI 上意外回退外网。
const OFFLINE_PROXY_ENV = {
  HTTP_PROXY: "http://127.0.0.1:1",
  HTTPS_PROXY: "http://127.0.0.1:1",
  NO_PROXY: "127.0.0.1,localhost",
};

function createCleanEnv(overrides = {}, { isolateOutbound = true } = {}) {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    ...(isolateOutbound ? OFFLINE_PROXY_ENV : {}),
    ...overrides,
  };
}

function parseToolPayload(result) {
  assert.ok(Array.isArray(result.content) && result.content.length > 0, "tool returned empty content");
  const first = result.content[0];
  assert.equal(first.type, "text", "expected text content block");
  return JSON.parse(first.text);
}

async function withStdioClient(entryPath, envOverrides, fn, options = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath],
    env: createCleanEnv(envOverrides, options),
    stderr: "pipe",
  });
  let stderr = "";
  const stderrStream = transport.stderr;
  if (stderrStream !== null) {
    stderrStream.setEncoding("utf8");
    stderrStream.on("data", (chunk) => {
      stderr += String(chunk);
    });
  }

  const client = new Client({ name: "searchmesh-smoke", version: "0.1.0" });
  try {
    await client.connect(transport);
    await fn(client);
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
  assert.equal(stderr.trim(), "", `expected empty stderr, got: ${stderr}`);
}

function assertProvidersShape(payload) {
  assert.ok(Array.isArray(payload.providers), "providers must be an array");
  assert.equal(payload.providers.length, 10, `expected 10 providers, got ${payload.providers.length}`);
  const searchCount = payload.providers.filter((p) => p.kind === "search").length;
  const fetchCount = payload.providers.filter((p) => p.kind === "fetch").length;
  assert.equal(searchCount, 6, `expected 6 search providers, got ${searchCount}`);
  assert.equal(fetchCount, 4, `expected 4 fetch providers, got ${fetchCount}`);
}

function startLocalSmokeServer() {
  let articleHits = 0;
  let serverPort = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${serverPort}`);

    if (reqUrl.pathname === "/search") {
      const query = reqUrl.searchParams.get("q") ?? "";
      if (query === "error-500-smoke") {
        const echoed = reqUrl.searchParams.get("token") ?? FAKE_SECRET;
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`upstream search failed: api_key=${echoed} Authorization: Bearer ${echoed}`);
        return;
      }
      if (query === "empty-smoke") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      const results = Array.from({ length: 5 }, (_, index) => ({
        title: `SearXNG Smoke Result ${index + 1}`,
        url: `https://example.org/result-${index + 1}`,
        content: `Snippet ${index + 1} for ${query}`,
        score: 1 - index * 0.1,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results }));
      return;
    }

    if (reqUrl.pathname === "/error-500") {
      const auth = req.headers.authorization ?? `Bearer ${FAKE_SECRET}`;
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`upstream error echoed secret=${FAKE_SECRET} auth=${auth}`);
      return;
    }

    if (reqUrl.pathname === "/slow") {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("too late");
        }
      }, 2000);
      req.on("close", () => clearTimeout(timer));
      res.on("close", () => clearTimeout(timer));
      return;
    }

    if (reqUrl.pathname === "/big") {
      res.writeHead(200, { "content-type": "text/plain" });
      const chunk = "X".repeat(2048);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || req.destroyed || sent >= 64) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(chunk);
        sent += 1;
      }, 1);
      req.on("close", () => clearInterval(timer));
      res.on("close", () => clearInterval(timer));
      return;
    }

    if (reqUrl.pathname === "/article") {
      articleHits += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(ARTICLE_HTML);
      return;
    }

    if (reqUrl.pathname === "/nested") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(NESTED_HTML);
      return;
    }

    if (reqUrl.pathname === "/redirect") {
      res.writeHead(302, { Location: `http://127.0.0.1:${serverPort}/article` });
      res.end();
      return;
    }

    if (reqUrl.pathname === "/redirect-private") {
      res.writeHead(302, { Location: `http://${PRIVATE_SMOKE_HOST}/article` });
      res.end();
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("failed to bind local HTTP smoke server"));
        return;
      }
      serverPort = address.port;
      resolve({
        baseUrl: `http://127.0.0.1:${serverPort}`,
        port: serverPort,
        getArticleHits: () => articleHits,
        resetArticleHits: () => {
          articleHits = 0;
        },
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

async function runDirectStdioSmoke() {
  await withStdioClient(DIST_ENTRY, {}, async (client) => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    assert.deepEqual(names, EXPECTED_TOOLS, `unexpected tools: ${JSON.stringify(names)}`);

    const statusResult = await client.callTool({ name: "providers_status", arguments: {} });
    assert.ok(!statusResult.isError, "providers_status should not return isError");
    assertProvidersShape(parseToolPayload(statusResult));

    const blockedUrls = [
      "http://127.0.0.1/secret",
      "http://169.254.169.254/latest/meta-data",
      "http://[::127.0.0.1]/secret",
      "http://[::ffff:a9fe:a9fe]/a",
    ];
    for (const url of blockedUrls) {
      const result = await client.callTool({ name: "web_fetch", arguments: { url } });
      assert.equal(result.isError, true, `expected isError=true for blocked URL ${url}`);
      const payload = parseToolPayload(result);
      assert.equal(
        payload.degraded?.[0]?.provider,
        "ssrf_guard",
        `expected ssrf_guard for ${url}, got ${JSON.stringify(payload.degraded)}`,
      );
      assert.equal(
        payload.degraded?.[0]?.reason,
        "blocked_url",
        `expected blocked_url for ${url}, got ${JSON.stringify(payload.degraded)}`,
      );
    }
  });
}

async function runSymlinkStdioSmoke() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "searchmesh-symlink-"));
  const symlinkPath = path.join(tmpDir, "searchmesh-bin");
  let linked = false;
  try {
    let aliasPath = symlinkPath;
    if (process.platform === "win32") {
      // Windows 无特权环境无法建文件软链，改用指向父目录的 junction 模拟别名入口。
      symlinkSync(path.dirname(DIST_ENTRY), symlinkPath, "junction");
      aliasPath = path.join(symlinkPath, path.basename(DIST_ENTRY));
    } else {
      symlinkSync(DIST_ENTRY, symlinkPath);
    }
    linked = true;
    assert.notEqual(path.resolve(aliasPath), path.resolve(DIST_ENTRY));
    assert.equal(realpathSync(aliasPath), realpathSync(DIST_ENTRY));
    await withStdioClient(aliasPath, {}, async (client) => {
      const statusResult = await client.callTool({ name: "providers_status", arguments: {} });
      assert.ok(!statusResult.isError, "symlink providers_status should not return isError");
      assertProvidersShape(parseToolPayload(statusResult));
    });
  } finally {
    let linkRemoved = !linked;
    if (linked) {
      try {
        unlinkSync(symlinkPath);
        linkRemoved = true;
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          linkRemoved = true;
        } else {
          console.error(`smoke:stdio failed to remove link ${symlinkPath}:`, err);
          process.exitCode = 1;
        }
      }
    }
    // 仅在链接确认移除后再递归删临时目录，避免误删 dist/。
    if (linkRemoved) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

async function runEofExitSmoke() {
  const result = spawnSync(process.execPath, [DIST_ENTRY], {
    input: "",
    encoding: "utf8",
    env: createCleanEnv(),
    timeout: 5000,
  });
  assert.equal(result.status, 0, `expected exit code 0 on EOF, got ${result.status}, stderr=${result.stderr}`);
  assert.equal(result.stdout, "", `expected empty stdout on EOF, got: ${result.stdout}`);
  assert.equal(result.stderr, "", `expected empty stderr on EOF, got: ${result.stderr}`);
}

function parseConnectTarget(rawTarget) {
  if (!rawTarget) return null;
  if (rawTarget.startsWith("[")) {
    const close = rawTarget.indexOf("]");
    if (close === -1 || rawTarget[close + 1] !== ":") return null;
    const host = rawTarget.slice(1, close).toLowerCase();
    const port = Number(rawTarget.slice(close + 2));
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
  }
  const sep = rawTarget.lastIndexOf(":");
  if (sep === -1) return null;
  const host = rawTarget.slice(0, sep).toLowerCase();
  const port = Number(rawTarget.slice(sep + 1));
  return Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}

function isAllowedProxyTarget(host, port, localPort) {
  const normalizedHost = host.toLowerCase();
  return (
    (normalizedHost === PUBLIC_SMOKE_HOST && port === 80) ||
    (normalizedHost === "127.0.0.1" && port === localPort)
  );
}

// 纯离线正向代理：同时支持 HTTP 绝对 URL 转发与 CONNECT 隧道，仅放行本地 smokeServer 映射目标
function startLocalProxyServer(localPort) {
  const targets = [];
  const activeSockets = new Set();

  const server = http.createServer((req, res) => {
    const rawTarget = req.url ?? "";
    targets.push(rawTarget);

    let targetUrl;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("invalid proxy target");
      return;
    }

    const targetPort =
      targetUrl.port.length > 0 ? Number(targetUrl.port) : targetUrl.protocol === "https:" ? 443 : 80;
    if (
      targetUrl.protocol !== "http:" ||
      !isAllowedProxyTarget(targetUrl.hostname, targetPort, localPort)
    ) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("blocked by offline smoke proxy");
      return;
    }

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders["proxy-connection"];
    delete forwardHeaders["proxy-authorization"];

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: localPort,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: forwardHeaders,
        timeout: 5000,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("offline proxy upstream timeout"));
    });
    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("proxy upstream error");
      } else {
        res.destroy();
      }
    });
    req.pipe(upstreamReq);
  });

  server.on("connect", (req, clientSocket, head) => {
    const rawTarget = req.url ?? "";
    targets.push(`CONNECT ${rawTarget}`);
    activeSockets.add(clientSocket);
    clientSocket.once("close", () => activeSockets.delete(clientSocket));

    const parsed = parseConnectTarget(rawTarget);
    if (parsed === null || !isAllowedProxyTarget(parsed.host, parsed.port, localPort)) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstreamSocket = net.connect(localPort, "127.0.0.1");
    activeSockets.add(upstreamSocket);
    upstreamSocket.once("close", () => activeSockets.delete(upstreamSocket));
    upstreamSocket.setTimeout(5000, () => {
      upstreamSocket.destroy(new Error("offline proxy tunnel timeout"));
    });

    const destroyBoth = () => {
      clientSocket.destroy();
      upstreamSocket.destroy();
    };
    clientSocket.on("error", destroyBoth);
    upstreamSocket.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      destroyBoth();
    });

    upstreamSocket.once("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("failed to bind local HTTP proxy server"));
        return;
      }
      resolve({
        proxyUrl: `http://127.0.0.1:${address.port}`,
        getTargets: () => [...targets],
        resetTargets: () => {
          targets.length = 0;
        },
        close: () =>
          new Promise((done) => {
            for (const socket of activeSockets) {
              socket.destroy();
            }
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function runLinkedomCjsSmoke() {
  const require = createRequire(import.meta.url);
  const { parseHTML } = require("linkedom");
  const { document } = parseHTML(NESTED_HTML);
  const paragraph = document.querySelector("p");
  assert.ok(paragraph !== null, "CJS linkedom parseHTML lost nested <p>");
  assert.ok(
    (paragraph.textContent ?? "").includes("Deep nested paragraph survives safely"),
    "CJS linkedom parseHTML returned unexpected nested text",
  );
}

async function runProxyStdioSmoke(localServer) {
  const proxyServer = await startLocalProxyServer(localServer.port);
  try {
    // 1. 不含 public.smoke.test 的 NO_PROXY + HTTP_PROXY（严禁设置 NODE_USE_ENV_PROXY）应命中代理
    proxyServer.resetTargets();
    await withStdioClient(
      DIST_ENTRY,
      {
        HTTP_PROXY: proxyServer.proxyUrl,
        NO_PROXY: "127.0.0.0/8",
        SEARXNG_BASE_URL: `http://${PUBLIC_SMOKE_HOST}`,
        SEARCHMESH_SEARCH_ORDER: "searxng",
      },
      async (client) => {
        const searchResult = await client.callTool({
          name: "web_search",
          arguments: { query: "proxy smoke", max_results: 2, mode: "fallback" },
        });
        assert.ok(!searchResult.isError, "proxied searxng smoke search should succeed");
        const payload = parseToolPayload(searchResult);
        assert.deepEqual(payload.used_providers, ["searxng"]);
        assert.equal(payload.results.length, 2, "expected max_results=2 via proxy");
        assert.equal(payload.results[0].title, "SearXNG Smoke Result 1");
      },
      { isolateOutbound: false },
    );
    const proxiedTargets = proxyServer.getTargets();
    assert.ok(
      proxiedTargets.length > 0 && proxiedTargets.some((t) => t.includes(PUBLIC_SMOKE_HOST)),
      `expected request to hit local HTTP proxy for ${PUBLIC_SMOKE_HOST}, got targets=${JSON.stringify(proxiedTargets)}`,
    );

    // 2. NO_PROXY: 127.0.0.0/8 下访问 127.0.0.1:<localPort> 应绕过代理直连
    proxyServer.resetTargets();
    await withStdioClient(
      DIST_ENTRY,
      {
        HTTP_PROXY: proxyServer.proxyUrl,
        NO_PROXY: "127.0.0.0/8",
        SEARXNG_BASE_URL: localServer.baseUrl,
        SEARCHMESH_SEARCH_ORDER: "searxng",
      },
      async (client) => {
        const searchResult = await client.callTool({
          name: "web_search",
          arguments: { query: "no-proxy smoke", max_results: 2, mode: "fallback" },
        });
        assert.ok(!searchResult.isError, "NO_PROXY direct searxng search should succeed");
        const payload = parseToolPayload(searchResult);
        assert.deepEqual(payload.used_providers, ["searxng"]);
        assert.equal(payload.results[0].title, "SearXNG Smoke Result 1");
      },
      { isolateOutbound: false },
    );
    assert.deepEqual(
      proxyServer.getTargets(),
      [],
      `expected NO_PROXY=127.0.0.0/8 to bypass proxy, got targets=${JSON.stringify(proxyServer.getTargets())}`,
    );

    // 3. 小写 http_proxy 回退同样生效
    proxyServer.resetTargets();
    await withStdioClient(
      DIST_ENTRY,
      {
        http_proxy: proxyServer.proxyUrl,
        NO_PROXY: "127.0.0.0/8",
        SEARXNG_BASE_URL: `http://${PUBLIC_SMOKE_HOST}`,
        SEARCHMESH_SEARCH_ORDER: "searxng",
      },
      async (client) => {
        const searchResult = await client.callTool({
          name: "web_search",
          arguments: { query: "lowercase proxy smoke", max_results: 1, mode: "fallback" },
        });
        assert.ok(!searchResult.isError, "lowercase http_proxy searxng search should succeed");
        const payload = parseToolPayload(searchResult);
        assert.deepEqual(payload.used_providers, ["searxng"]);
      },
      { isolateOutbound: false },
    );
    const lowercaseTargets = proxyServer.getTargets();
    assert.ok(
      lowercaseTargets.length > 0 && lowercaseTargets.some((t) => t.includes(PUBLIC_SMOKE_HOST)),
      `expected lowercase http_proxy to forward ${PUBLIC_SMOKE_HOST}, got targets=${JSON.stringify(lowercaseTargets)}`,
    );

    // 4. 无论是否配置 NO_PROXY: 127.0.0.0/8，web_fetch 访问回环与云元数据地址都必须在本地 SSRF 入口拦截且零代理命中
    for (const envOverrides of [
      { HTTP_PROXY: proxyServer.proxyUrl },
      { HTTP_PROXY: proxyServer.proxyUrl, NO_PROXY: "127.0.0.0/8" },
    ]) {
      proxyServer.resetTargets();
      localServer.resetArticleHits();
      await withStdioClient(
        DIST_ENTRY,
        envOverrides,
        async (client) => {
          const blockedUrls = [
            `${localServer.baseUrl}/article`,
            "http://169.254.169.254/latest/meta-data",
          ];
          for (const url of blockedUrls) {
            const result = await client.callTool({ name: "web_fetch", arguments: { url } });
            assert.equal(result.isError, true, `expected isError=true for blocked URL ${url}`);
            const payload = parseToolPayload(result);
            assert.equal(
              payload.degraded?.[0]?.provider,
              "ssrf_guard",
              `expected ssrf_guard for ${url}, got ${JSON.stringify(payload.degraded)}`,
            );
            assert.equal(
              payload.degraded?.[0]?.reason,
              "blocked_url",
              `expected blocked_url for ${url}, got ${JSON.stringify(payload.degraded)}`,
            );
          }
        },
        { isolateOutbound: false },
      );
      assert.deepEqual(
        proxyServer.getTargets(),
        [],
        `SSRF-blocked URLs must not touch proxy (${JSON.stringify(envOverrides)}), got targets=${JSON.stringify(proxyServer.getTargets())}`,
      );
      assert.equal(localServer.getArticleHits(), 0, "SSRF-blocked loopback fetch must not hit localServer");
    }
  } finally {
    await proxyServer.close();
  }
}

async function runLocalHttpSmoke(localServer) {
  const { baseUrl } = localServer;

  // 1. 真实 searxng 经 dist/index.js stdio 子进程验证 JSON 解析、max_results 截断与空结果
  await withStdioClient(
    DIST_ENTRY,
    {
      SEARXNG_BASE_URL: baseUrl,
      SEARCHMESH_SEARCH_ORDER: "searxng",
    },
    async (client) => {
      const searchResult = await client.callTool({
        name: "web_search",
        arguments: { query: "smoke query", max_results: 2, mode: "fallback" },
      });
      assert.ok(!searchResult.isError, "searxng smoke search should succeed");
      const searchPayload = parseToolPayload(searchResult);
      assert.deepEqual(searchPayload.used_providers, ["searxng"]);
      assert.equal(searchPayload.results.length, 2, "expected max_results=2 truncation");
      assert.equal(searchPayload.results[0].title, "SearXNG Smoke Result 1");
      assert.equal(searchPayload.results[0].url, "https://example.org/result-1");

      const emptyResult = await client.callTool({
        name: "web_search",
        arguments: { query: "empty-smoke", max_results: 5, mode: "fallback" },
      });
      assert.equal(emptyResult.isError, true, "empty searxng search should return isError=true");
      const emptyPayload = parseToolPayload(emptyResult);
      assert.deepEqual(emptyPayload.results, []);
      assert.deepEqual(emptyPayload.used_providers, []);
      assert.equal(emptyPayload.degraded?.[0]?.provider, "searxng");
      assert.equal(emptyPayload.degraded?.[0]?.reason, "empty_results");
    },
  );

  // 2. 通过 dist 模块直接驱动本地 HTTP（真实 globalThis.fetch + undici）
  const { assertHttpOk } = await import("../dist/core/http.js");
  const { createSearchMesh } = await import("../dist/server.js");

  const lookup = async (hostname) => {
    if (hostname === PRIVATE_SMOKE_HOST) {
      return [{ address: "10.0.0.8", family: 4 }];
    }
    return [{ address: "93.184.216.34", family: 4 }];
  };

  // 将验证域名重定向至本地 127.0.0.1 服务，其余任何外部域名一律阻断确保纯离线
  const localOnlyFetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const target = new URL(raw);
    if (target.hostname === PUBLIC_SMOKE_HOST) {
      const rewritten = new URL(`${target.pathname}${target.search}`, baseUrl);
      return globalThis.fetch(rewritten, init);
    }
    throw new Error(`Unexpected external fetch blocked in offline smoke: ${target.href}`);
  };

  // 2a. /error-500 脱敏验证（assertHttpOk + SearchMesh 两条路径）
  const errResponse = await globalThis.fetch(`${baseUrl}/error-500`, {
    headers: { Authorization: `Bearer ${FAKE_SECRET}` },
    signal: AbortSignal.timeout(5000),
  });
  let caughtMessage = "";
  try {
    await assertHttpOk(errResponse, "smoke", [FAKE_SECRET]);
  } catch (err) {
    caughtMessage = err instanceof Error ? err.message : String(err);
  }
  assert.ok(caughtMessage.includes("HTTP 500"), `expected HTTP 500 in error, got: ${caughtMessage}`);
  assert.ok(caughtMessage.includes("[REDACTED]"), `expected [REDACTED] in error, got: ${caughtMessage}`);
  assert.ok(!caughtMessage.includes(FAKE_SECRET), `secret leaked in assertHttpOk: ${caughtMessage}`);

  const secretMesh = createSearchMesh({
    env: createCleanEnv({
      EXA_API_KEY: FAKE_SECRET,
      SEARXNG_BASE_URL: baseUrl,
      SEARCHMESH_SEARCH_ORDER: "searxng",
    }),
  });
  let errSearchOut;
  try {
    errSearchOut = await secretMesh.search({
      query: "error-500-smoke",
      maxResults: 5,
      mode: "fallback",
    });
  } finally {
    await secretMesh.close();
  }
  assert.deepEqual(errSearchOut.usedProviders, []);
  assert.equal(errSearchOut.degraded[0]?.reason, "http_error");
  assert.ok(errSearchOut.degraded[0]?.detail?.includes("[REDACTED]"));
  assert.ok(!JSON.stringify(errSearchOut).includes(FAKE_SECRET), "secret leaked in SearchMesh output");

  // 2b. /slow 真实 AbortSignal 超时验证
  const slowMesh = createSearchMesh({
    env: {
      SEARCHMESH_FETCH_ORDER: "readability",
      SEARCHMESH_REQUEST_TIMEOUT_MS: "120",
    },
    fetch: localOnlyFetch,
    lookup,
  });
  const slowStart = Date.now();
  const slowOut = await slowMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/slow`,
    format: "markdown",
    maxChars: 5000,
    mode: "fallback",
  });
  const slowElapsed = Date.now() - slowStart;
  assert.deepEqual(slowOut.usedProviders, []);
  assert.equal(slowOut.degraded[0]?.reason, "timeout", `expected timeout, got ${JSON.stringify(slowOut.degraded)}`);
  assert.ok(slowElapsed < 1500, `slow request took too long to abort: ${slowElapsed}ms`);

  // 2c. /big 真实流式字节上限中止验证
  const bigMesh = createSearchMesh({
    env: {
      SEARCHMESH_FETCH_ORDER: "readability",
      SEARCHMESH_MAX_FETCH_BYTES: "4096",
    },
    fetch: localOnlyFetch,
    lookup,
  });
  const bigOut = await bigMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/big`,
    format: "text",
    maxChars: 5000,
    mode: "fallback",
  });
  assert.deepEqual(bigOut.usedProviders, []);
  assert.equal(
    bigOut.degraded[0]?.reason,
    "invalid_response",
    `expected invalid_response on oversized stream, got ${JSON.stringify(bigOut.degraded)}`,
  );
  assert.ok(bigOut.degraded[0]?.detail?.includes("exceeds limit"), `unexpected detail: ${bigOut.degraded[0]?.detail}`);

  // 2d. /article 真实 Readability + linkedom + domutils + turndown 验证
  const fetchMesh = createSearchMesh({
    env: {
      SEARCHMESH_FETCH_ORDER: "readability",
    },
    fetch: localOnlyFetch,
    lookup,
  });
  const articleOut = await fetchMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/article`,
    format: "markdown",
    maxChars: 10_000,
    mode: "fallback",
  });
  assert.deepEqual(articleOut.usedProviders, ["readability"]);
  assert.equal(articleOut.title, "Smoke Article Title");
  assert.ok(articleOut.content.includes("offline verification"), "missing article body text");
  assert.ok(articleOut.content.includes("const smokeAnswer = 42;"), "missing code block content");
  assert.ok(articleOut.content.includes("https://example.com/guide"), "missing markdown link target");
  assert.ok(!articleOut.content.includes("<script"), "script tag leaked into extracted content");
  assert.ok(!articleOut.content.includes("window.__smoke_xss__"), "script content leaked");
  assert.ok(!articleOut.content.includes("hidden-smoke-style"), "style content leaked");
  assert.ok(!articleOut.content.includes("NavSmokeHome"), "nav boilerplate leaked past Readability");

  // 2e. /nested 深层嵌套 div HTML 边界（不崩溃、不栈溢出）
  const nestedOut = await fetchMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/nested`,
    format: "text",
    maxChars: 5000,
    mode: "fallback",
  });
  assert.deepEqual(nestedOut.usedProviders, ["readability"]);
  assert.ok(
    nestedOut.content.includes("Deep nested paragraph survives safely"),
    "nested HTML extraction lost body content",
  );

  // 2f. /redirect 与 /redirect-private 逐跳 SSRF 拦截验证（独立实例避开 readability 2 QPS 限流）
  const redirectMesh = createSearchMesh({
    env: {
      SEARCHMESH_FETCH_ORDER: "readability",
    },
    fetch: localOnlyFetch,
    lookup,
  });
  localServer.resetArticleHits();
  const redirectLoopbackOut = await redirectMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/redirect`,
    format: "markdown",
    maxChars: 5000,
    mode: "fallback",
  });
  assert.deepEqual(redirectLoopbackOut.usedProviders, []);
  assert.equal(redirectLoopbackOut.degraded[0]?.reason, "blocked_url");
  assert.equal(localServer.getArticleHits(), 0, "loopback redirect must not follow to /article");

  const redirectPrivateOut = await redirectMesh.fetch({
    url: `http://${PUBLIC_SMOKE_HOST}/redirect-private`,
    format: "markdown",
    maxChars: 5000,
    mode: "fallback",
  });
  assert.deepEqual(redirectPrivateOut.usedProviders, []);
  assert.equal(redirectPrivateOut.degraded[0]?.reason, "blocked_url");
  assert.equal(localServer.getArticleHits(), 0, "private DNS redirect must not follow to /article");
}

async function main() {
  const localServer = await startLocalSmokeServer();
  try {
    await runDirectStdioSmoke();
    await runSymlinkStdioSmoke();
    await runEofExitSmoke();
    runLinkedomCjsSmoke();
    await runProxyStdioSmoke(localServer);
    await runLocalHttpSmoke(localServer);
  } finally {
    await localServer.close();
  }
  console.log(
    "smoke:stdio OK (direct, symlink, eof, linkedom-cjs, proxy, searxng, error-500, slow, big, article, nested, redirect)",
  );
}

main().catch((err) => {
  console.error("smoke:stdio FAILED:", err);
  process.exit(1);
});
