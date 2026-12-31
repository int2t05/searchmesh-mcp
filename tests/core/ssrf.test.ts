import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../../src/core/errors.js";
import {
  assertSafePublicUrl,
  isBlockedIp,
  ssrfSafeFetch,
} from "../../src/core/ssrf.js";
import type { DnsLookupFn, FetchLike } from "../../src/core/types.js";

describe("defaultDnsLookup", () => {
  afterEach(() => {
    vi.doUnmock("node:dns/promises");
    vi.resetModules();
  });

  it("按原顺序请求全部地址并检查第二条记录", async () => {
    vi.resetModules();
    const lookup = vi.fn()
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([
        { address: "8.8.8.8", family: 4 },
        { address: "::1", family: 6 },
      ]);
    vi.doMock("node:dns/promises", () => ({ lookup }));
    const ssrf = await import("../../src/core/ssrf.js");
    const url = "https://example.com/";
    await expect(ssrf.assertSafePublicUrl(url)).resolves.toEqual(new URL(url));
    expect(lookup).toHaveBeenCalledWith("example.com", { all: true, order: "verbatim" });
    await expect(ssrf.assertSafePublicUrl(url)).rejects.toThrow("private or reserved IP");
  });
});

describe("isBlockedIp", () => {
  it("拦截全部 IPv4 私网、保留、链路本地、云元数据、CGNAT 与组播地址段", () => {
    const blocked = [
      "0.0.0.0",
      "0.12.34.56",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.0",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.0.1",
      "169.254.169.254",
      "172.16.0.0",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.0.1",
      "192.168.255.255",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.0",
      "255.255.255.255",
    ];

    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("放行公网 IPv4 及私网边界相邻公网地址", () => {
    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.0",
      "172.15.255.255",
      "172.32.0.0",
      "198.20.0.0",
    ];

    for (const ip of allowed) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
  });

  it("拦截 IPv6 回环、ULA、link-local（含 zone id）、site-local、组播、文档段", () => {
    const blocked = [
      "::",
      "0:0:0:0:0:0:0:0",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "fe80::1%25eth0",
      "febf::ffff",
      "fec0::1",
      "feff::1",
      "ff00::",
      "ff02::1",
      "2001:db8::1",
      "2001:0db8:85a3::8a2e:370:7334",
    ];

    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it("解包校验 IPv4-mapped IPv6 与 NAT64 64:ff9b::/96 地址", () => {
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIp("::ffff:a9fe:a9fe")).toBe(true);
    expect(isBlockedIp("::FFFF:A9FE:A9FE")).toBe(true);
    expect(isBlockedIp("0:0:0:0:0:ffff:10.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:8.8.8.8")).toBe(false);
    expect(isBlockedIp("::ffff:0808:0808")).toBe(false);

    expect(isBlockedIp("64:ff9b::7f00:1")).toBe(true);
    expect(isBlockedIp("64:ff9b::169.254.169.254")).toBe(true);
    expect(isBlockedIp("64:ff9b::a9fe:a9fe")).toBe(true);
    expect(isBlockedIp("64:ff9b::93.184.216.34")).toBe(false);
    expect(isBlockedIp("64:ff9b::5db8:d822")).toBe(false);

    // 额外保留 / 过渡 IPv6 网段：IPv4-compatible、IPv4-translated、6to4、NAT64 local-use、Teredo、discard-only。
    for (const specialIpv6 of [
      "::127.0.0.1",
      "::169.254.169.254",
      "::ffff:0:127.0.0.1",
      "2002:7f00:1::",
      "64:ff9b:1::1",
      "2001:0::1",
      "100::1",
    ]) {
      expect(isBlockedIp(specialIpv6), specialIpv6).toBe(true);
    }

    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  it("非法 IP 输入保守返回 true（fail-closed）", () => {
    for (const invalid of [
      "",
      "   ",
      "not-an-ip",
      "999.999.999.999",
      "127.0.0.1%eth0",
      "fe80::1%",
      "%eth0",
      "fe80::1%a%b",
      "2001:db8:::1",
      "2001:db8::1:2:3:4:5:6:7",
      "1::2::3",
      "2001:db8::127.0.0.1:1",
      "2001:db8::999.0.0.1",
      "fe80::zzzz",
    ]) {
      expect(isBlockedIp(invalid), invalid).toBe(true);
    }

    expect(isBlockedIp("2606:2800:0220:0001:0248:1893:25c8:1946")).toBe(false);
  });
});

describe("assertSafePublicUrl", () => {
  it("拒绝非法 URL、非 http(s) 协议与内嵌凭证", async () => {
    const lookup = vi.fn<DnsLookupFn>();

    await expect(assertSafePublicUrl("not a url", lookup)).rejects.toMatchObject({
      reason: "blocked_url",
    });
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/resource",
      "gopher://127.0.0.1:6379/",
      "javascript:alert(1)",
      "https://user:secret-pass@example.com/path",
      "https://token@example.com/path",
    ]) {
      await expect(assertSafePublicUrl(url, lookup), url).rejects.toMatchObject({
        reason: "blocked_url",
      });
    }

    try {
      await assertSafePublicUrl("https://user:super-secret@example.com/", lookup);
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).not.toContain("super-secret");
    }

    expect(lookup).not.toHaveBeenCalled();
  });

  it("拒绝保留域名（忽略大小写与末尾点）与直接私网 IP 字面量", async () => {
    const lookup = vi.fn<DnsLookupFn>();

    for (const url of [
      "http://localhost/",
      "http://LOCALHOST./api",
      "http://app.sub.localhost/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://METADATA.GOOGLE.INTERNAL./",
      "http://./",
      "http://127.0.0.1/",
      "http://127.0.0.1./",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://[::1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[64:ff9b::7f00:1]/",
    ]) {
      await expect(assertSafePublicUrl(url, lookup), url).rejects.toMatchObject({
        reason: "blocked_url",
      });
    }
    expect(lookup).not.toHaveBeenCalled();

    const parsed = await assertSafePublicUrl("https://93.184.216.34/doc", lookup);
    expect(parsed.hostname).toBe("93.184.216.34");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("DNS 解析失败、空结果或多记录中混入私网 IP 时拦截", async () => {
    const failingLookup = vi.fn<DnsLookupFn>().mockRejectedValue(new Error("ENOTFOUND"));
    await expect(assertSafePublicUrl("https://example.com/", failingLookup)).rejects.toMatchObject({
      reason: "blocked_url",
    });

    const emptyLookup = vi.fn<DnsLookupFn>().mockResolvedValue([]);
    await expect(assertSafePublicUrl("https://example.com/", emptyLookup)).rejects.toMatchObject({
      reason: "blocked_url",
    });

    const mixedLookup = vi.fn<DnsLookupFn>().mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ]);
    await expect(assertSafePublicUrl("https://example.com/", mixedLookup)).rejects.toMatchObject({
      reason: "blocked_url",
    });

    const publicLookup = vi.fn<DnsLookupFn>().mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    const parsed = await assertSafePublicUrl("https://example.com/article", publicLookup);
    expect(parsed.toString()).toBe("https://example.com/article");
  });

  it("悬挂 DNS lookup 在 AbortSignal 触发时立刻抛 timeout 且不挂死", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const shouldNotRun = vi.fn<DnsLookupFn>();
    await expect(
      assertSafePublicUrl("https://example.com/pre", shouldNotRun, preAborted.signal),
    ).rejects.toMatchObject({ reason: "timeout" });
    expect(shouldNotRun).not.toHaveBeenCalled();

    const controller = new AbortController();
    let rejectLate: ((reason?: unknown) => void) | undefined;
    const hangingLookup: DnsLookupFn = () =>
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      });

    const pending = assertSafePublicUrl("https://slow.example.com/", hangingLookup, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: "timeout" });
    // abort 胜出后延迟 reject 不应产生未捕获 rejection。
    rejectLate?.(new Error("late dns failure"));
    await Promise.resolve();
  });
});

describe("ssrfSafeFetch", () => {
  const publicLookup: DnsLookupFn = (hostname) => {
    if (hostname === "internal.example") {
      return Promise.resolve([{ address: "169.254.169.254", family: 4 }]);
    }
    return Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
  };

  it("强制 redirect: manual 并逐跳解析相对重定向", async () => {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const fetchStub: FetchLike = (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({
        url,
        ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
      });
      if (url === "https://example.com/start") {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "/step/two" } }));
      }
      return Promise.resolve(new Response("done", { status: 200 }));
    };

    const result = await ssrfSafeFetch(
      "https://example.com/start",
      { method: "GET" },
      { fetch: fetchStub, lookup: publicLookup },
    );

    expect(result.finalUrl).toBe("https://example.com/step/two");
    expect(await result.response.text()).toBe("done");
    expect(seen).toEqual([
      { url: "https://example.com/start", redirect: "manual" },
      { url: "https://example.com/step/two", redirect: "manual" },
    ]);
  });

  it("重定向跳转到私网或元数据地址时立即拦截并取消响应体", async () => {
    let cancelled = false;
    const fetchStub = vi.fn<FetchLike>(() => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 307,
          headers: { location: "http://internal.example/latest/meta-data/" },
        }),
      );
    });

    await expect(
      ssrfSafeFetch("https://example.com/go", {}, { fetch: fetchStub, lookup: publicLookup }),
    ).rejects.toMatchObject({ reason: "blocked_url" });
    expect(cancelled).toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("缺少 Location 或超出重定向上限时抛 http_error", async () => {
    const missingLocationFetch: FetchLike = () =>
      Promise.resolve(new Response(null, { status: 302 }));
    await expect(
      ssrfSafeFetch(
        "https://example.com/missing",
        {},
        { fetch: missingLocationFetch, lookup: publicLookup },
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 302 });

    let hops = 0;
    const loopFetch: FetchLike = () => {
      hops += 1;
      return Promise.resolve(
        new Response(null, { status: 301, headers: { location: `/hop/${String(hops)}` } }),
      );
    };
    await expect(
      ssrfSafeFetch(
        "https://example.com/hop/0",
        {},
        { fetch: loopFetch, lookup: publicLookup, maxRedirects: 2 },
      ),
    ).rejects.toMatchObject({ reason: "http_error", statusCode: 301 });
    expect(hops).toBe(3);

    const badLocationFetch: FetchLike = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "http://[::1" } }));
    await expect(
      ssrfSafeFetch(
        "https://example.com/bad-loc",
        {},
        { fetch: badLocationFetch, lookup: publicLookup },
      ),
    ).rejects.toMatchObject({ reason: "blocked_url", statusCode: 302 });
  });

  it("直连路径（globalThis.fetch）在连接期固定 DNS：拒绝私网 IP 时不建立 TCP 连接且仅解析一次", async () => {
    const { createServer } = await import("node:http");
    let connections = 0;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("should-not-reach");
    });
    server.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }

    const privateLookup = vi.fn<DnsLookupFn>(() =>
      Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    );

    try {
      await expect(
        ssrfSafeFetch(
          `http://rebind.example.invalid:${String(addr.port)}/secret`,
          { method: "GET" },
          { fetch: globalThis.fetch, lookup: privateLookup },
        ),
      ).rejects.toMatchObject({ reason: "blocked_url" });

      expect(privateLookup).toHaveBeenCalledTimes(1);
      expect(connections).toBe(0);

      // 已中止的 signal 应返回 timeout 且不发起连接。
      const preAborted = new AbortController();
      preAborted.abort();
      const abortLookup = vi.fn<DnsLookupFn>();
      await expect(
        ssrfSafeFetch(
          `http://rebind.example.invalid:${String(addr.port)}/aborted`,
          { method: "GET", signal: preAborted.signal },
          { fetch: globalThis.fetch, lookup: abortLookup },
        ),
      ).rejects.toMatchObject({ reason: "timeout" });
      expect(abortLookup).not.toHaveBeenCalled();
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
      });
    }
  });

  it("直连路径支持 options.all 与单地址回调、family 过滤、重定向与完整流式响应体", async () => {
    const { createServer } = await import("node:http");
    let step1Hits = 0;
    let step2Hits = 0;
    let postBody = "";
    const server = createServer((req, res) => {
      if (req.url === "/step1") {
        step1Hits += 1;
        res.writeHead(302, { location: "/step2" });
        res.end();
        return;
      }
      if (req.url === "/step2") {
        step2Hits += 1;
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk1-");
        setTimeout(() => {
          res.end("chunk2");
        }, 30);
        return;
      }
      if (req.url === "/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          postBody = Buffer.concat(chunks).toString("utf8");
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("echo-ok");
        });
        return;
      }
      res.writeHead(404);
      res.end("missing");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }

    const observedLookups: { all: boolean; family: number | undefined; result: unknown }[] = [];
    let forceSingleMode = false;
    let forceFamily: number | undefined;

    vi.resetModules();
    vi.doMock("undici", async (importOriginal) => {
      const actual = await importOriginal<typeof import("undici")>();
      class RedirectedAgent extends actual.Agent {
        constructor(opts?: ConstructorParameters<typeof actual.Agent>[0]) {
          const connectOpts =
            typeof opts?.connect === "object" ? opts.connect : undefined;
          const innerLookup =
            connectOpts !== undefined &&
            "lookup" in connectOpts &&
            typeof connectOpts.lookup === "function"
              ? connectOpts.lookup
              : undefined;
          super({
            ...opts,
            connect: {
              ...connectOpts,
              lookup(hostname, options, callback) {
                if (innerLookup === undefined) {
                  callback(new Error("missing lookup"), "", 4);
                  return;
                }
                const all = forceSingleMode ? false : Boolean(options.all);
                const family = forceFamily ?? options.family;
                innerLookup(
                  hostname,
                  { ...options, all, ...(family !== undefined ? { family } : {}) },
                  (err, address, resolvedFamily) => {
                    observedLookups.push({
                      all,
                      family: typeof family === "number" ? family : undefined,
                      result: err ?? address,
                    });
                    if (err !== null) {
                      callback(err, "", 4);
                      return;
                    }
                    if (options.all) {
                      callback(null, [{ address: "127.0.0.1", family: 4 }]);
                      return;
                    }
                    callback(null, "127.0.0.1", resolvedFamily ?? 4);
                  },
                );
              },
            },
          });
        }
      }
      return {
        ...actual,
        Agent: RedirectedAgent,
      };
    });

    try {
      const { ssrfSafeFetch: pinnedSsrfSafeFetch } = await import("../../src/core/ssrf.js");
      const lookup = vi.fn<DnsLookupFn>(() =>
        Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
      );

      // 1. options.all=true + 302 重定向 + 延迟分块响应体不被 agent.close() 截断。
      const redirected = await pinnedSsrfSafeFetch(
        `http://pinned.example.invalid:${String(addr.port)}/step1`,
        { method: "GET", headers: { "User-Agent": "searchmesh-test" } },
        { fetch: globalThis.fetch, lookup },
      );
      expect(redirected.finalUrl).toBe(`http://pinned.example.invalid:${String(addr.port)}/step2`);
      expect(await redirected.response.text()).toBe("chunk1-chunk2");
      expect(step1Hits).toBe(1);
      expect(step2Hits).toBe(1);
      // 每跳恰好解析一次，消除入口预检 + 连接期二次解析的 TOCTOU。
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(observedLookups[0]?.result).toEqual([{ address: "93.184.216.34", family: 4 }]);

      // 2. options.all=false 单地址回调分支 + POST 请求体透传。
      forceSingleMode = true;
      const echoed = await pinnedSsrfSafeFetch(
        `http://pinned.example.invalid:${String(addr.port)}/echo`,
        { method: "POST", body: "hello-pinned" },
        { fetch: globalThis.fetch, lookup },
      );
      expect(await echoed.response.text()).toBe("echo-ok");
      expect(postBody).toBe("hello-pinned");
      expect(observedLookups[2]?.all).toBe(false);
      expect(observedLookups[2]?.result).toBe("93.184.216.34");

      // 3. options.family=6 但解析结果仅含 IPv4 时抛 network_error，避免误中止回退。
      forceSingleMode = false;
      forceFamily = 6;
      await expect(
        pinnedSsrfSafeFetch(
          `http://pinned.example.invalid:${String(addr.port)}/step2`,
          { method: "GET" },
          { fetch: globalThis.fetch, lookup },
        ),
      ).rejects.toMatchObject({
        reason: "network_error",
        message: "DNS lookup returned no IPv6 addresses for host: pinned.example.invalid",
      });
      forceFamily = 4;
      lookup.mockResolvedValueOnce([{ address: "2606:4700:4700::1111", family: 6 }]);
      await expect(
        pinnedSsrfSafeFetch(
          `http://pinned.example.invalid:${String(addr.port)}/step2`,
          {},
          { fetch: globalThis.fetch, lookup },
        ),
      ).rejects.toMatchObject({
        reason: "network_error",
        message: "DNS lookup returned no IPv4 addresses for host: pinned.example.invalid",
      });
    } finally {
      vi.doUnmock("undici");
      vi.resetModules();
      await new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
      });
    }
  });

  it("启用代理但命中 NO_PROXY 或单协议不匹配直连时仍进入连接期 DNS 固定（含代理 302 跳转直连与 lookup 超时）", async () => {
    const { createServer } = await import("node:http");
    let targetHits = 0;
    let proxyConnects = 0;

    const targetServer = createServer((req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.url ?? ""}`);
    });
    await new Promise<void>((resolve) => {
      targetServer.listen(0, "127.0.0.1", resolve);
    });
    const targetAddr = targetServer.address();
    if (targetAddr === null || typeof targetAddr === "string") {
      throw new Error("Expected TCP target address");
    }

    const proxyServer = createServer();
    proxyServer.on("connect", (req, clientSocket) => {
      proxyConnects += 1;
      const authority = req.url ?? "";
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.once("data", () => {
        if (authority.startsWith("proxied.example.invalid:")) {
          clientSocket.end(
            `HTTP/1.1 302 Found\r\nLocation: http://rebind.example.invalid:${String(targetAddr.port)}/after-redirect\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
          );
          return;
        }
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, "127.0.0.1", resolve);
    });
    const proxyAddr = proxyServer.address();
    if (proxyAddr === null || typeof proxyAddr === "string") {
      throw new Error("Expected TCP proxy address");
    }

    // 只有真正走 fetchWithPinnedDns 才会实例化带 connect.lookup 的 Agent，删掉 B-1 分支会直接令断言失败。
    const pinnedHosts: string[] = [];
    vi.resetModules();
    vi.doMock("undici", async (importOriginal) => {
      const actual = await importOriginal<typeof import("undici")>();
      class ObservingAgent extends actual.Agent {
        constructor(opts?: ConstructorParameters<typeof actual.Agent>[0]) {
          const connectOpts =
            typeof opts?.connect === "object" ? opts.connect : undefined;
          const innerLookup =
            connectOpts !== undefined &&
            "lookup" in connectOpts &&
            typeof connectOpts.lookup === "function"
              ? connectOpts.lookup
              : undefined;
          if (innerLookup === undefined) {
            super(opts);
            return;
          }
          super({
            ...opts,
            connect: {
              ...connectOpts,
              lookup(hostname, options, callback) {
                pinnedHosts.push(hostname);
                innerLookup(hostname, options, (err, _address, family) => {
                  if (err !== null) {
                    callback(err, "", 4);
                    return;
                  }
                  if (options.all) {
                    callback(null, [{ address: "127.0.0.1", family: 4 }]);
                    return;
                  }
                  callback(null, "127.0.0.1", family ?? 4);
                });
              },
            },
          });
        }
      }
      return {
        ...actual,
        Agent: ObservingAgent,
      };
    });

    const { createProxyFetch: mockedCreateProxyFetch } = await import("../../src/core/proxy.js");
    const { ssrfSafeFetch: mockedSsrfSafeFetch } = await import("../../src/core/ssrf.js");

    const noProxyClient = mockedCreateProxyFetch({
      httpProxy: `http://127.0.0.1:${String(proxyAddr.port)}`,
      noProxy: "rebind.example.invalid,blocked.example.invalid,timeout.example.invalid",
    });
    const httpsOnlyClient = mockedCreateProxyFetch({
      httpsProxy: `http://127.0.0.1:${String(proxyAddr.port)}`,
    });

    try {
      // 1. 命中 NO_PROXY 直连：必须进入 connect.lookup 且仅解析 1 次。
      const noProxyLookup = vi.fn<DnsLookupFn>(() =>
        Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
      );
      const noProxyRes = await mockedSsrfSafeFetch(
        `http://rebind.example.invalid:${String(targetAddr.port)}/bypass`,
        { method: "GET" },
        { fetch: noProxyClient.fetch, lookup: noProxyLookup },
      );
      expect(await noProxyRes.response.text()).toBe("ok:/bypass");
      expect(noProxyLookup).toHaveBeenCalledTimes(1);
      expect(pinnedHosts).toEqual(["rebind.example.invalid"]);

      // 2. 仅配 HTTPS_PROXY 抓取 HTTP 直连：必须进入 connect.lookup 且仅解析 1 次。
      const mismatchLookup = vi.fn<DnsLookupFn>(() =>
        Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
      );
      const mismatchRes = await mockedSsrfSafeFetch(
        `http://mismatch.example.invalid:${String(targetAddr.port)}/direct`,
        { method: "GET" },
        { fetch: httpsOnlyClient.fetch, lookup: mismatchLookup },
      );
      expect(await mismatchRes.response.text()).toBe("ok:/direct");
      expect(mismatchLookup).toHaveBeenCalledTimes(1);
      expect(pinnedHosts).toEqual(["rebind.example.invalid", "mismatch.example.invalid"]);
      expect(proxyConnects).toBe(0);

      // 3. 首跳经代理 → 302 跳转至 NO_PROXY 地址：第二跳必须复算并进入 connect.lookup。
      const hopLookup = vi.fn<DnsLookupFn>(() =>
        Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
      );
      const hopped = await mockedSsrfSafeFetch(
        `http://proxied.example.invalid:${String(targetAddr.port)}/start`,
        { method: "GET" },
        { fetch: noProxyClient.fetch, lookup: hopLookup },
      );
      expect(hopped.finalUrl).toBe(
        `http://rebind.example.invalid:${String(targetAddr.port)}/after-redirect`,
      );
      expect(await hopped.response.text()).toBe("ok:/after-redirect");
      expect(proxyConnects).toBe(1);
      expect(hopLookup).toHaveBeenCalledTimes(2);
      expect(pinnedHosts).toEqual([
        "rebind.example.invalid",
        "mismatch.example.invalid",
        "rebind.example.invalid",
      ]);

      // 4. connect.lookup 内拦截私网 IP 时重抛 pinnedError（ProviderError），且不触发连接。
      const blockedLookup = vi.fn<DnsLookupFn>(() =>
        Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
      );
      await expect(
        mockedSsrfSafeFetch(
          `http://blocked.example.invalid:${String(targetAddr.port)}/private`,
          { method: "GET" },
          { fetch: noProxyClient.fetch, lookup: blockedLookup },
        ),
      ).rejects.toMatchObject({ reason: "blocked_url" });
      expect(blockedLookup).toHaveBeenCalledTimes(1);

      // 5. connect.lookup 内挂起并触发 abort 时立刻中止（undici 同步抛出 AbortError 或 pinnedError timeout）。
      const controller = new AbortController();
      const hangingLookup = vi.fn<DnsLookupFn>(
        () =>
          new Promise(() => {
            // 故意挂起，由 AbortSignal 触发取消。
          }),
      );
      const pending = mockedSsrfSafeFetch(
        `http://timeout.example.invalid:${String(targetAddr.port)}/slow-dns`,
        { method: "GET", signal: controller.signal },
        { fetch: noProxyClient.fetch, lookup: hangingLookup },
      );
      await vi.waitFor(() => {
        expect(pinnedHosts).toHaveLength(5);
      });
      controller.abort();
      await expect(pending).rejects.toSatisfy(
        (err: unknown) =>
          (err instanceof Error && err.name === "AbortError") ||
          (err instanceof Object && "reason" in err && err.reason === "timeout"),
      );
      expect(pinnedHosts[3]).toBe("blocked.example.invalid");
      expect(pinnedHosts[4]).toBe("timeout.example.invalid");
      expect(targetHits).toBe(3);
    } finally {
      vi.doUnmock("undici");
      vi.resetModules();
      await Promise.all([
        noProxyClient.close(),
        httpsOnlyClient.close(),
        new Promise<void>((resolve) => targetServer.close(() => { resolve(); })),
        new Promise<void>((resolve) => proxyServer.close(() => { resolve(); })),
      ]);
    }
  });

  it("重定向响应 body.cancel 抛错时仍安全跟随下一跳", async () => {
    let cancelled = false;
    const mockFetch = vi
      .fn<FetchLike>()
      .mockImplementationOnce(() => {
        const res = new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
              return Promise.reject(new Error("cancel boom"));
            },
          }),
          { status: 302, headers: { location: "https://example.com/final" } },
        );
        return Promise.resolve(res);
      })
      .mockResolvedValueOnce(new Response("done", { status: 200 }));

    const out = await ssrfSafeFetch(
      "https://example.com/start",
      { method: "GET" },
      { fetch: mockFetch, lookup: publicLookup },
    );

    expect(cancelled).toBe(true);
    expect(out.finalUrl).toBe("https://example.com/final");
    expect(await out.response.text()).toBe("done");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("IP 前缀边界", () => {
  it.each([
    ["100.63.255.255", "100.64.0.0", "100.127.255.255", "100.128.0.0"],
    ["172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0"],
    ["198.17.255.255", "198.18.0.0", "198.19.255.255", "198.20.0.0"],
    ["169.253.255.255", "169.254.0.0", "169.254.255.255", "169.255.0.0"],
    ["192.167.255.255", "192.168.0.0", "192.168.255.255", "192.169.0.0"],
    ["191.255.255.255", "192.0.0.0", "192.0.0.255", "192.0.1.0"],
    ["192.0.1.255", "192.0.2.0", "192.0.2.255", "192.0.3.0"],
    ["192.88.98.255", "192.88.99.0", "192.88.99.255", "192.88.100.0"],
    ["198.51.99.255", "198.51.100.0", "198.51.100.255", "198.51.101.0"],
    ["203.0.112.255", "203.0.113.0", "203.0.113.255", "203.0.114.0"],
  ])("从 %s 起检查保留段内外相邻地址", (before, first, last, after) => {
    expect([before, first, last, after].map(isBlockedIp)).toEqual([false, true, true, false]);
  });

  it.each(["0:0:0:0:0:0", "0:0:0:0:ffff:0", "0:0:0:0:0:ffff", "64:ff9b:0:0:0:0"])(
    "%s 的六段前缀均须精确匹配",
    (prefix) => {
      expect(isBlockedIp(prefix + ":10.0.0.1")).toBe(true);
      const parts = prefix.split(":");
      parts.forEach((part, index) => {
        const changed = [...parts];
        // 避开本地 NAT64 保留段 64:ff9b:1::/48。
        const bit = prefix.startsWith("64:") && index === 2 ? 2 : 1;
        changed[index] = (Number.parseInt(part, 16) ^ bit).toString(16);
        for (const suffix of ["10.0.0.1", "93.184.216.34"]) {
          const ip = [...changed, suffix].join(":");
          expect(isBlockedIp(ip), ip).toBe(false);
        }
      });
    },
  );

  it("区分本地 NAT64、Teredo、丢弃段及相邻前缀", () => {
    expect(isBlockedIp("64:ff9b:1::127.0.0.1")).toBe(true);
    expect(isBlockedIp("100:0:0:0:1::1")).toBe(true);
    for (const ip of [
      "65:ff9b:1::1", "64:ff9a:1::1", "2000::1", "2001:1::1", "2000:db8::1",
      "101::1", "100:1::1", "100:0:1::1", "100:0:0:1::1",
    ]) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
  });
});

it("DNS 成功和失败均移除中止监听器，普通异常即使带 timeout 也转为 blocked_url", async () => {
  const { signal } = new AbortController();
  const lookup = vi.fn<DnsLookupFn>()
    .mockResolvedValueOnce([{ family: 4, address: "8.8.8.8" }])
    .mockRejectedValueOnce({ reason: "timeout" })
    .mockRejectedValueOnce(new ProviderError("network_error", "offline"));
  const url = "https://example.com/";
  await assertSafePublicUrl(url, lookup, signal);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(assertSafePublicUrl(url, lookup, signal)).rejects.toMatchObject({
      reason: "blocked_url",
      message: "DNS lookup failed for host: example.com",
    });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  }
});
