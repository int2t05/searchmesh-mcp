import { describe, expect, it } from "vitest";
import {
  extractHostname,
  matchesDomainFilter,
  normalizeDomainPattern,
  normalizeUrl,
  parseHttpUrl,
} from "../../src/core/url.js";

describe("normalizeUrl", () => {
  it("规范化协议/主机大小写、默认端口、片段与非根路径末尾斜杠", () => {
    expect(normalizeUrl("HTTPS://EXAMPLE.COM:443/docs/guide/#section-1")).toBe(
      "https://example.com/docs/guide",
    );
    expect(normalizeUrl("HTTP://Example.COM:80/")).toBe("http://example.com/");
    expect(normalizeUrl("https://example.com///")).toBe("https://example.com/");
    expect(normalizeUrl("https://example.com:8443/api/")).toBe("https://example.com:8443/api");
  });

  it("移除追踪参数并对剩余参数稳定排序，同时保留 ref 参数", () => {
    expect(
      normalizeUrl(
        "https://example.com/article?z=1&utm_source=x&fbclid=abc&gclid=def&ref=nav&mc_cid=1&mc_eid=2&spm=3&igshid=4&a=2&a=1&utm_campaign=c",
      ),
    ).toBe("https://example.com/article?a=1&a=2&ref=nav&z=1");
  });

  it("非法 URL 原样 trim 返回", () => {
    expect(normalizeUrl("  not a valid url  ")).toBe("not a valid url");
  });
});

describe("parseHttpUrl", () => {
  it("仅接受 http/https 协议并返回 trim 后字符串", () => {
    expect(parseHttpUrl("  https://example.com/path?a=1  ")).toBe("https://example.com/path?a=1");
    expect(parseHttpUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(parseHttpUrl(undefined)).toBeUndefined();
    expect(parseHttpUrl("   ")).toBeUndefined();
    expect(parseHttpUrl("ftp://example.com/file")).toBeUndefined();
    expect(parseHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(parseHttpUrl("not a url")).toBeUndefined();
  });
});

describe("extractHostname", () => {
  it("提取小写 hostname，无效输入返回 undefined", () => {
    expect(extractHostname("https://Docs.Example.COM:8080/page")).toBe("docs.example.com");
    expect(extractHostname("invalid")).toBeUndefined();
    expect(extractHostname("mailto:user@example.com")).toBeUndefined();
  });
});

describe("matchesDomainFilter", () => {
  it("按域或子域匹配且不误匹配同后缀域", () => {
    expect(matchesDomainFilter("https://example.com/a", ["example.com"])).toBe(true);
    expect(matchesDomainFilter("https://docs.example.com/a", ["example.com"])).toBe(true);
    expect(matchesDomainFilter("https://badexample.com/a", ["example.com"])).toBe(false);
  });

  it("规范化过滤项中的大小写、前导点、协议与路径", () => {
    expect(
      matchesDomainFilter("https://api.example.com/v1", [" HTTPS://.Example.COM/docs "]),
    ).toBe(true);
  });

  it("exclude 优先于 include", () => {
    expect(
      matchesDomainFilter(
        "https://ads.example.com/item",
        ["example.com"],
        ["ads.example.com"],
      ),
    ).toBe(false);
    expect(
      matchesDomainFilter(
        "https://docs.example.com/item",
        ["example.com"],
        ["ads.example.com"],
      ),
    ).toBe(true);
  });

  it("无有效过滤项时放行，有过滤项但 URL 非法时拒绝，仅 exclude 且未命中时放行", () => {
    expect(matchesDomainFilter("not-a-url")).toBe(true);
    expect(matchesDomainFilter("not-a-url", [], ["  ", "http://[invalid"])).toBe(true);
    expect(matchesDomainFilter("https://ok.example.com/a", undefined, ["spam.example.com"])).toBe(
      true,
    );
    expect(matchesDomainFilter("not-a-url", ["example.com"])).toBe(false);
    expect(matchesDomainFilter("not-a-url", undefined, ["example.com"])).toBe(false);
  });
});

it("域名模式清理两端点号和空白，忽略无效项", () => {
  for (const raw of ["  .Example.COM  ", "example.com...", " HTTPS://..Example.com.../x "]) {
    expect(normalizeDomainPattern(raw)).toBe("example.com");
  }
  const invalid = ["...", "", "https://...", "bad host"];
  for (const raw of invalid) {
    expect(normalizeDomainPattern(raw)).toBeUndefined();
  }
  const include = [...invalid, ".example.com"];
  const exclude = [...invalid, "private.example.com"];
  expect(matchesDomainFilter("https://api.example.com", include, exclude)).toBe(true);
  expect(matchesDomainFilter("https://private.example.com", include, exclude)).toBe(false);
  expect(matchesDomainFilter("https://badexample.com", include, exclude)).toBe(false);
  expect(matchesDomainFilter("https://x.undefined", invalid, invalid)).toBe(true);
  expect(matchesDomainFilter("https://x.undefined", include, invalid)).toBe(false);
});

it("解析保留原始大小写，归一化只移除非根路径尾斜杠", () => {
  expect(parseHttpUrl(" \t\n ")).toBeUndefined();
  expect(parseHttpUrl("  HTTP://Example.COM/A  ")).toBe("HTTP://Example.COM/A");
  expect(extractHostname("  https://Example.COM/A  ")).toBe("example.com");
  expect(extractHostname("mailto:name@example.com")).toBeUndefined();
  expect(normalizeUrl("https://example.com/")).toBe("https://example.com/");
  expect(normalizeUrl("https://example.com/a/b///?x=1")).toBe("https://example.com/a/b?x=1");
  expect(normalizeUrl("https://example.com/a/b")).toBe("https://example.com/a/b");
});
