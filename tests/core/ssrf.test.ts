import { describe, expect, it, vi } from "vitest";
import { ProviderError } from "../../src/core/errors.js";
import {
  assertSafePublicUrl,
  type DnsLookupFn,
  isBlockedIp,
  ssrfSafeFetch,
} from "../../src/core/ssrf.js";
import type { FetchLike } from "../../src/core/types.js";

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
    const seen: Array<{ url: string; redirect?: RequestRedirect }> = [];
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
        new Response(null, { status: 301, headers: { location: `/hop/${hops}` } }),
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
});
