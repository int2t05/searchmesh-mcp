import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  getProxyConfigForFetch,
  createProxyFetch,
  shouldBypassProxy,
  shouldUseProxyForUrl,
} from "../../src/core/proxy.js";
import { splitIpv6ZoneId } from "../../src/core/ip.js";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (addr === null) {
        reject(new Error("Server address unavailable"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

describe("shouldBypassProxy", () => {
  it("跳过不匹配的 IPv4 后继续检查后续规则", () => {
    expect(shouldBypassProxy("http://192.0.2.2/", "192.0.2.1,192.0.2.2")).toBe(true);
  });

  it("支持空值、非法 URL 与通配符 *", () => {
    expect(shouldBypassProxy("http://example.com/", undefined)).toBe(false);
    expect(shouldBypassProxy("http://example.com/", " ,  , ")).toBe(false);
    expect(shouldBypassProxy("http://example.com/", "*")).toBe(true);
    expect(shouldBypassProxy("http://example.com/", "foo.local, *")).toBe(true);
    expect(shouldBypassProxy("not-a-url", "*")).toBe(false);
  });

  it("支持精确域名、后缀域（含前导点与 *.）及可选端口限定", () => {
    expect(shouldBypassProxy("http://internal.example.com/", "internal.example.com")).toBe(true);
    expect(shouldBypassProxy("http://api.example.com/", ".example.com")).toBe(true);
    expect(shouldBypassProxy("http://example.com/", ".example.com")).toBe(true);
    expect(shouldBypassProxy("http://api.example.com/", "example.com")).toBe(true);
    expect(shouldBypassProxy("http://badexample.com/", "example.com")).toBe(false);
    expect(shouldBypassProxy("http://sub.foo.test/", "*.foo.test")).toBe(true);
    expect(shouldBypassProxy("http://localhost:8080/a", "localhost:8080")).toBe(true);
    expect(shouldBypassProxy("http://localhost:9090/a", "localhost:8080")).toBe(false);
    expect(shouldBypassProxy("http://example.com/", "example.com:80")).toBe(true);
    expect(shouldBypassProxy("https://example.com/", "example.com:443")).toBe(true);
    expect(shouldBypassProxy("https://example.com/", "example.com:80")).toBe(false);
  });

  it("支持 IPv4 CIDR 匹配与非法项忽略", () => {
    expect(shouldBypassProxy("http://127.0.0.1:8080/", "127.0.0.0/8")).toBe(true);
    expect(shouldBypassProxy("http://10.20.30.40/", "10.0.0.0/8")).toBe(true);
    expect(shouldBypassProxy("http://192.168.1.5/", "192.168.0.0/16")).toBe(true);
    expect(shouldBypassProxy("http://172.16.0.1/", "172.16.0.0/12")).toBe(true);
    expect(shouldBypassProxy("http://172.31.255.254/", "172.16.0.0/12")).toBe(true);
    expect(shouldBypassProxy("http://172.32.0.1/", "172.16.0.0/12")).toBe(false);
    expect(shouldBypassProxy("http://8.8.8.8/", "0.0.0.0/0")).toBe(true);
    expect(
      shouldBypassProxy("http://127.0.0.1/", "., 127.0.0.0/33, 127.0.0.0/-1, foo/8, 999.0.0.1/8"),
    ).toBe(false);
  });

  it("支持 IPv6 精确、括号、端口与 CIDR 匹配", () => {
    expect(shouldBypassProxy("http://[::1]:3000/", "[::1]")).toBe(true);
    expect(shouldBypassProxy("http://[::1]:3000/", "::1")).toBe(true);
    expect(shouldBypassProxy("http://[0:0:0:0:0:0:0:1]:3000/", "::1")).toBe(true);
    expect(shouldBypassProxy("http://[::1]:3000/", "[::1]:3000")).toBe(true);
    expect(shouldBypassProxy("http://[::1]:3001/", "[::1]:3000")).toBe(false);
    expect(shouldBypassProxy("http://[2001:db8::1]/", "2001:db8::/32")).toBe(true);
    expect(shouldBypassProxy("http://[2001:db9::1]/", "2001:db8::/32")).toBe(false);
    expect(shouldBypassProxy("http://[::ffff:127.0.0.1]/", "::ffff:127.0.0.1/128")).toBe(true);
    expect(shouldBypassProxy("http://[::1]/", "[::1]/129, [::1]bad, ::/0")).toBe(true);
    expect(shouldBypassProxy("http://[::1]/", "[::1]/129, [::1]bad, [::1, [::1]:abc, ::2")).toBe(
      false,
    );
  });

  it("安全处理 NO_PROXY IPv6 zone id（不抛 RangeError 且不跨接口误匹配）", () => {
    expect(shouldBypassProxy("http://[fe80::1]/", "fe80::%eth0")).toBe(false);
    expect(shouldBypassProxy("http://[fe80::1]/", "fe80::%eth0/64")).toBe(false);
    expect(shouldBypassProxy("http://[fe80::1]/", "fe80::1%wlan0")).toBe(false);
    expect(shouldBypassProxy("http://[fe80::1]/", "[fe80::1%eth0]:80")).toBe(false);
    expect(shouldBypassProxy("http://[fe80::1]/", "fe80::1%")).toBe(false);
    expect(shouldBypassProxy("http://[fe80::1]/", "fe80::1%eth0, fe80::/10")).toBe(true);
    // Node WHATWG URL 不接受 IPv6 zone id，非法 URL 保守返回 false。
    expect(shouldBypassProxy("http://[fe80::1%eth0]/", "fe80::1%eth0")).toBe(false);

    expect(splitIpv6ZoneId("fe80::1%eth0")).toEqual({ address: "fe80::1", zone: "eth0" });
    expect(splitIpv6ZoneId("fe80::1")).toEqual({ address: "fe80::1" });
    expect(splitIpv6ZoneId("fe80::1%")).toBeUndefined();
    expect(splitIpv6ZoneId("%eth0")).toBeUndefined();
    expect(splitIpv6ZoneId("fe80::1%a%b")).toBeUndefined();
  });

  it("防止域名后缀误命中 IPv4 字面量，同时保留精确 IPv4 与端口匹配", () => {
    expect(shouldBypassProxy("http://127.0.0.1/", ".1")).toBe(false);
    expect(shouldBypassProxy("http://127.0.0.1/", "1")).toBe(false);
    expect(shouldBypassProxy("http://127.0.0.1/", ".0.1")).toBe(false);
    expect(shouldBypassProxy("http://192.168.1.1/", ".1")).toBe(false);
    expect(shouldBypassProxy("http://1.2.3.4/", ".4")).toBe(false);
    expect(shouldBypassProxy("http://127.0.0.1/", "127.0.0.1")).toBe(true);
    expect(shouldBypassProxy("http://127.0.0.1:8080/", "127.0.0.1:8080")).toBe(true);
    expect(shouldBypassProxy("http://127.0.0.1:9090/", "127.0.0.1:8080")).toBe(false);
  });

  it("shouldUseProxyForUrl 按协议与 NO_PROXY 判定是否走代理", () => {
    expect(shouldUseProxyForUrl("https://example.com/", { httpsProxy: "http://127.0.0.1:8080" })).toBe(true);
    expect(shouldUseProxyForUrl("http://example.com/", { httpsProxy: "http://127.0.0.1:8080" })).toBe(false);
    expect(
      shouldUseProxyForUrl("http://127.0.0.1:8080/", {
        httpProxy: "http://127.0.0.1:8080",
        noProxy: "127.0.0.0/8",
      }),
    ).toBe(false);
    expect(shouldUseProxyForUrl("not-a-url", { httpProxy: "http://127.0.0.1:8080" })).toBe(false);
  });
});

describe("createProxyFetch", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined) {
        await closeServer(server);
      }
    }
  });

  it("通过 HTTP 代理转发 string/URL/Request 请求，并在 NO_PROXY CIDR 命中时绕过代理直连", async () => {
    let targetHits = 0;
    const proxyRequests: string[] = [];

    const targetServer = http.createServer((req, res) => {
      targetHits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        const payload: Record<string, unknown> = {
          path: req.url,
          method: req.method,
        };
        if (req.headers["x-test"] !== undefined) {
          payload["header"] = req.headers["x-test"];
        }
        if (chunks.length > 0) {
          payload["body"] = Buffer.concat(chunks).toString("utf8");
        }
        res.end(JSON.stringify(payload));
      });
    });
    servers.push(targetServer);
    const targetPort = await listen(targetServer);

    // undici v7 ProxyAgent 默认对 http/https 均发起 CONNECT 隧道。
    const proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      const authority = req.url ?? "";
      proxyRequests.push(authority);
      const separator = authority.lastIndexOf(":");
      const host = authority.slice(0, separator);
      const port = Number(authority.slice(separator + 1));
      const upstream = net.connect(port, host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    servers.push(proxyServer);
    const proxyPort = await listen(proxyServer);

    const proxied = createProxyFetch({
      httpProxy: `http://127.0.0.1:${String(proxyPort)}`,
    });
    try {
      const resStr = await proxied.fetch(`http://127.0.0.1:${String(targetPort)}/from-str`, {
        headers: new Headers({ "x-test": "str" }),
      });
      expect(await resStr.json()).toEqual({
        path: "/from-str",
        method: "GET",
        header: "str",
      });

      const resUrl = await proxied.fetch(new URL(`http://127.0.0.1:${String(targetPort)}/from-url`));
      expect(await resUrl.json()).toEqual({
        path: "/from-url",
        method: "GET",
      });

      const req = new Request(`http://127.0.0.1:${String(targetPort)}/from-req`, {
        method: "POST",
        headers: { "x-test": "req" },
        body: "payload",
      });
      const resReq = await proxied.fetch(req);
      expect(await resReq.json()).toEqual({
        path: "/from-req",
        method: "POST",
        header: "req",
        body: "payload",
      });

      const resBytes = await proxied.fetch(`http://127.0.0.1:${String(targetPort)}/from-bytes`, {
        method: "POST",
        body: new TextEncoder().encode("typed-array"),
      });
      expect(await resBytes.json()).toEqual({
        path: "/from-bytes",
        method: "POST",
        body: "typed-array",
      });

      const resString = await proxied.fetch(`http://127.0.0.1:${String(targetPort)}/from-string`, {
        method: "POST",
        body: "plain-text",
      });
      expect(await resString.json()).toEqual({
        path: "/from-string",
        method: "POST",
        body: "plain-text",
      });
    } finally {
      await proxied.close();
      // close() 必须幂等，重复调用不抛 ClientDestroyedError。
      await proxied.close();
    }

    expect(proxyRequests.length).toBeGreaterThanOrEqual(1);
    expect(proxyRequests.every((authority) => authority === `127.0.0.1:${String(targetPort)}`)).toBe(true);
    const proxyCountAfterProxied = proxyRequests.length;
    expect(targetHits).toBe(5);

    const bypassed = createProxyFetch({
      httpProxy: `http://127.0.0.1:${String(proxyPort)}`,
      noProxy: "127.0.0.0/8",
    });
    try {
      const resDirect = await bypassed.fetch(`http://127.0.0.1:${String(targetPort)}/direct`);
      expect(await resDirect.json()).toEqual({
        path: "/direct",
        method: "GET",
      });
    } finally {
      await bypassed.close();
    }

    expect(proxyRequests).toHaveLength(proxyCountAfterProxied);
    expect(targetHits).toBe(6);
  });

  it("未配置对应协议代理时直连，且 close() 可干净释放", async () => {
    let targetHits = 0;
    const targetServer = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end("ok");
    });
    servers.push(targetServer);
    const targetPort = await listen(targetServer);

    const client = createProxyFetch({
      httpsProxy: "http://127.0.0.1:1",
    });
    expect(getProxyConfigForFetch(globalThis.fetch)).toBeUndefined();
    expect(getProxyConfigForFetch(client.fetch)).toEqual({
      httpsProxy: "http://127.0.0.1:1",
    });
    try {
      const res = await client.fetch(`http://127.0.0.1:${String(targetPort)}/no-http-proxy`);
      expect(await res.text()).toBe("ok");
      await expect(client.fetch("not-a-valid-url")).rejects.toThrow();
    } finally {
      await client.close();
    }
    expect(targetHits).toBe(1);
  });

  it("保留 Blob/FormData 自动生成的 Content-Type，且不覆盖显式请求头", async () => {
    const received: { path?: string; contentType?: string; body: string }[] = [];
    const targetServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry: { path?: string; contentType?: string; body: string } = {
          body: Buffer.concat(chunks).toString("utf8"),
        };
        if (req.url !== undefined) {
          entry.path = req.url;
        }
        if (typeof req.headers["content-type"] === "string") {
          entry.contentType = req.headers["content-type"];
        }
        received.push(entry);
        res.writeHead(200);
        res.end("ok");
      });
    });
    servers.push(targetServer);
    const targetPort = await listen(targetServer);

    const client = createProxyFetch({
      httpsProxy: "http://127.0.0.1:1",
    });
    try {
      const form = new FormData();
      form.append("field", "value-1");
      await client.fetch(`http://127.0.0.1:${String(targetPort)}/form`, {
        method: "POST",
        body: form,
      });

      await client.fetch(`http://127.0.0.1:${String(targetPort)}/blob`, {
        method: "POST",
        body: new Blob(["blob-data"], { type: "text/custom" }),
      });

      await client.fetch(`http://127.0.0.1:${String(targetPort)}/explicit`, {
        method: "POST",
        headers: { "Content-Type": "application/override" },
        body: new Blob(["override-data"], { type: "text/custom" }),
      });

      // 空 Blob 同样正常序列化且不丢失 Content-Type。
      await client.fetch(`http://127.0.0.1:${String(targetPort)}/empty-blob`, {
        method: "POST",
        body: new Blob([], { type: "application/octet-stream" }),
      });
      await client.fetch(`http://127.0.0.1:${String(targetPort)}/empty`, { method: "POST" });
      await client.fetch(`http://127.0.0.1:${String(targetPort)}/null`, { method: "POST", body: null });
      const base = `http://127.0.0.1:${String(targetPort)}`;
      for (const method of ["GET", "HEAD"]) {
        const response = await client.fetch(base + "/" + method, { method, body: "ignored" });
        await response.arrayBuffer();
      }
      const bodies: Record<string, BodyInit> = {
        text: "你好",
        params: new URLSearchParams({ q: "a b&c" }),
        buffer: new Uint8Array([65, 0, 66]).buffer,
        bytes: new Uint8Array([88, 89, 90]).subarray(1),
      };
      for (const [path, body] of Object.entries(bodies)) {
        const response = await client.fetch(base + "/" + path, { method: "POST", body });
        await response.arrayBuffer();
      }
    } finally {
      await client.close();
    }

    expect(received[0]?.contentType).toMatch(/^multipart\/form-data;\s*boundary=/);
    expect(received[0]?.body).toContain("value-1");
    expect(received[1]?.contentType).toBe("text/custom");
    expect(received[1]?.body).toBe("blob-data");
    expect(received[2]?.contentType).toBe("application/override");
    expect(received[2]?.body).toBe("override-data");
    expect(received[3]?.contentType).toBe("application/octet-stream");
    expect(received[3]?.body).toBe("");
    expect(received.slice(4)).toStrictEqual([
      { path: "/empty", body: "" },
      { path: "/null", body: "" },
      { path: "/GET", body: "" },
      { path: "/HEAD", body: "" },
      { path: "/text", body: "你好", contentType: "text/plain;charset=UTF-8" },
      {
        path: "/params",
        body: "q=a+b%26c",
        contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      },
      { path: "/buffer", body: "A\0B" },
      { path: "/bytes", body: "YZ" },
    ]);
  });

  it("挂起或已取消的 ReadableStream 请求体在 abort 时立刻取消流并抛错", async () => {
    const client = createProxyFetch({
      httpsProxy: "http://127.0.0.1:1",
    });
    try {
      let preCancelled = false;
      const preAborted = new AbortController();
      preAborted.abort();
      const preStream = new ReadableStream<Uint8Array>({
        cancel() {
          preCancelled = true;
        },
      });
      await expect(
        client.fetch("http://127.0.0.1:1/pre", {
          method: "POST",
          body: preStream,
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(preCancelled).toBe(true);

      let midCancelled = false;
      const midAbort = new AbortController();
      const hangingStream = new ReadableStream<Uint8Array>({
        start() {
          // 保持挂起，等待 abort 触发取消。
        },
        cancel() {
          midCancelled = true;
        },
      });
      const pending = client.fetch("http://127.0.0.1:1/mid", {
        method: "POST",
        body: hangingStream,
        signal: midAbort.signal,
      });
      await Promise.resolve();
      midAbort.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(midCancelled).toBe(true);

      // cancel()/read() 抛错时仍以 AbortError/原错误收敛，不触发未捕获拒绝。
      const rejectPreAborted = new AbortController();
      rejectPreAborted.abort();
      const rejectPreStream = new ReadableStream<Uint8Array>({
        cancel() {
          return Promise.reject(new Error("pre cancel failure"));
        },
      });
      await expect(
        client.fetch("http://127.0.0.1:1/pre-reject", {
          method: "POST",
          body: rejectPreStream,
          signal: rejectPreAborted.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });

      const rejectMidAbort = new AbortController();
      const rejectMidStream = new ReadableStream<Uint8Array>({
        cancel() {
          return Promise.reject(new Error("mid cancel failure"));
        },
      });
      const pendingMidReject = client.fetch("http://127.0.0.1:1/mid-reject", {
        method: "POST",
        body: rejectMidStream,
        signal: rejectMidAbort.signal,
      });
      await Promise.resolve();
      rejectMidAbort.abort();
      await expect(pendingMidReject).rejects.toMatchObject({ name: "AbortError" });

      const failingReadStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("stream read boom"));
        },
      });
      await expect(
        client.fetch("http://127.0.0.1:1/read-fail", {
          method: "POST",
          body: failingReadStream,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("stream read boom");
    } finally {
      await client.close();
    }
  });

  it("httpsProxy 分支向 HTTPS 代理发起 CONNECT 隧道请求", async () => {
    const connectTargets: string[] = [];
    const proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket) => {
      connectTargets.push(req.url ?? "");
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    servers.push(proxyServer);
    const proxyPort = await listen(proxyServer);

    const proxied = createProxyFetch({
      httpsProxy: `http://127.0.0.1:${String(proxyPort)}`,
    });
    try {
      await expect(proxied.fetch("https://example.invalid:8443/tunnel")).rejects.toThrow();
    } finally {
      await proxied.close();
    }

    expect(connectTargets).toEqual(["example.invalid:8443"]);
  });
});

it("IPv6 规则区分接口、末位和端口，非法规则不能绕过", () => {
  const url = "http://[fe80::1]:8080/";
  for (const entry of [
    "fe80::1%eth0", "[fe80::1%eth1]:8080", "fe80::1%eth0/128", "fe80::1%eth1/0",
    "[fe80::1]8080", "[fe80::1]:+8080", "[fe80::1]:8080x", "[fe80::1]:80",
    "[fe80::1", "[fe80:::1]", "fe80::/128", "fe80::2/127", "fe80::1/129",
  ]) {
    expect(shouldBypassProxy(url, entry), entry).toBe(false);
  }
  for (const entry of ["fe80::1", "[fe80::1]", "[fe80::1]:8080", "fe80::/127", "fe80::1/128"]) {
    expect(shouldBypassProxy(url, entry), entry).toBe(true);
  }
  expect(shouldBypassProxy("http://[fe80::2]/", "fe80::3/127")).toBe(true);
  expect(shouldBypassProxy("http://[fe80::2]/", "fe80::3/128")).toBe(false);
});

it("NO_PROXY 混合逗号、空格、制表符和换行", () => {
  const entries = "a.test,b.test c.test\td.test\ne.test";
  for (const host of ["a", "b", "c", "d", "e"]) {
    expect(shouldBypassProxy("https://" + host + ".test/", entries)).toBe(true);
  }
});
