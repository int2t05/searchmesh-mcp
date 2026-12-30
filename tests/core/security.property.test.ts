import assert from "node:assert/strict";
import * as fc from "fast-check";
import { test } from "vitest";
import { redactAndTruncate, redactSecrets, truncateText } from "../../src/core/errors.js";
import {
  canonicalizeProviderOptions, DEFAULT_MAX_EXTRAS_STRING_LENGTH,
  findForbiddenOptionKey, sanitizeProviderExtras,
} from "../../src/core/extras.js";
import {
  ipv4ToUint32, ipv6HextetsToBigInt, parseIpv4ToUint32, parseIpv6ToHextets,
  splitIpv6ZoneId, stripBrackets,
} from "../../src/core/ip.js";
import { shouldBypassProxy, shouldUseProxyForUrl } from "../../src/core/proxy.js";
import { normalizeUrl, parseHttpUrl } from "../../src/core/url.js";

const FC_OPTS = { seed: 20261230, numRuns: 200 } as const;
const byte = fc.nat(255);
const word = fc.nat(65535);
const scheme = fc.constantFrom("http", "https");

test("IPv4 点分十进制与无符号整数一致，拒绝非法尾缀", () => {
  void fc.assert(fc.property(byte, byte, byte, byte, fc.string(), (a, b, c, d, tail) => {
    const ip = [a, b, c, d].join(".");
    const value = parseIpv4ToUint32(ip);
    assert.equal(value, ipv4ToUint32(a, b, c, d));
    assert.equal(value, Buffer.from([a, b, c, d]).readUInt32BE());
    assert.equal(parseIpv4ToUint32(ip + "%" + tail), undefined);
    assert.equal(parseIpv4ToUint32(ip + "g" + tail), undefined);
  }), FC_OPTS);
});

test("IPv6 八段保序，括号和区域标识独立解析，拒绝多余分隔符", () => {
  const words = fc.array(word, { minLength: 8, maxLength: 8 });
  void fc.assert(fc.property(words, byte, fc.string(), (parts, index, tail) => {
    const hex = parts.map(n => n.toString(16).padStart(4, "0"));
    const address = hex.join(":");
    const zone = "eth" + String(index);
    const scoped = address + "%" + zone;
    assert.equal(stripBrackets("[" + scoped + "]"), scoped);
    assert.deepEqual(splitIpv6ZoneId(scoped), { address, zone });
    assert.deepEqual(splitIpv6ZoneId(address), { address });
    const parsed = parseIpv6ToHextets(address);
    assert.ok(parsed);
    assert.deepEqual(parsed, parts);
    assert.equal(ipv6HextetsToBigInt(parsed), BigInt("0x" + hex.join("")));
    assert.equal(splitIpv6ZoneId(scoped + "%" + tail), undefined);
    assert.equal(parseIpv6ToHextets(scoped + "%" + tail), undefined);
    assert.equal(parseIpv6ToHextets("g" + address.slice(1)), undefined);
  }), FC_OPTS);
});

test("URL 归一化幂等，保留路径和业务参数，协议校验独立", () => {
  void fc.assert(fc.property(scheme, fc.uuid(), fc.string(), (protocol, id, query) => {
    const path = "example.org/items/" + id;
    const params = new URLSearchParams({ q: query, z: id }).toString();
    const raw = protocol + "://" + path + "/?UTM_source=x&" + params + "&FbClId=y#frag";
    const normalized = normalizeUrl(raw);
    assert.equal(normalized, protocol + "://" + path + "?" + params);
    assert.equal(normalizeUrl(normalized), normalized);
    assert.equal(parseHttpUrl(raw), raw);
    const invalid = "bad url " + id;
    assert.equal(normalizeUrl(" " + invalid + " "), invalid);
    assert.equal(parseHttpUrl(invalid), undefined);
    const ftp = "ftp://" + path;
    assert.equal(parseHttpUrl(ftp), undefined);
    assert.equal(normalizeUrl(ftp + "#frag"), ftp);
  }), FC_OPTS);
});

test("代理绕过区分域名边界、IP 字面量与 CIDR，忽略大小写及空白", () => {
  void fc.assert(fc.property(scheme, fc.uuid(), byte, word, (protocol, id, n, h) => {
    const base = protocol + "://";
    const domain = id + ".test";
    const host = base + "sub." + domain;
    const v4 = base + "10." + String(n) + ".2.1";
    const v6 = base + "[2001:" + h.toString(16) + "::1]";
    function check(url: string, rule: string, expected: boolean) {
      assert.equal(shouldBypassProxy(url, rule), expected);
      assert.equal(shouldBypassProxy(url.toUpperCase(), ",, " + rule.toUpperCase() + " ,,"), expected);
    }
    for (const url of [host, v4, v6]) {
      check(url, "", false);
      check(url, "other.test", false);
      check(url, "*", true);
    }
    check(host, "." + domain, true);
    check(base + "other" + domain, domain, false);
    check(v4, ".1", false);
    check(v4, "1", false);
    check(v4, "10." + String(n) + ".0.0/16", true);
    check(v4, "10." + String(n ^ 1) + ".0.0/16", false);
    check(v6, "2001:" + h.toString(16) + "::/32", true);
    check(v6, "2001:" + (h ^ 1).toString(16) + "::/32", false);
    const proxy = { httpProxy: "http://proxy.test", httpsProxy: "http://proxy.test" };
    assert.equal(shouldUseProxyForUrl(host, proxy), true);
    assert.equal(shouldUseProxyForUrl(host, { ...proxy, noProxy: domain }), false);
  }), FC_OPTS);
});

test("原文、编码密钥和独立 Bearer 令牌先脱敏再截断，省略号计入预算", () => {
  void fc.assert(fc.property(fc.uuid(), fc.uuid(), fc.string(), byte, (id, token, noise, limit) => {
    const secret = "key+/" + id;
    const encoded = encodeURIComponent(secret);
    const raw = [secret, encoded, "Bearer", token, noise].join(" ");
    const clean = redactSecrets(raw, [secret]);
    assert.equal(redactSecrets(clean, [secret]), clean);
    assert.ok(clean.startsWith("[REDACTED] [REDACTED] Bearer [REDACTED]"));
    for (const max of [0, 3, 9, limit, raw.length]) {
      const result = redactAndTruncate(raw, max, [secret]);
      assert.equal(result, max === 0 ? undefined : truncateText(clean.trim(), max));
      const text = result ?? "";
      assert.ok(text.length <= max);
      for (const value of [secret, encoded, token]) assert.equal(text.includes(value), false);
      if (max === 9) assert.equal(text, "[REDAC...");
    }
  }), FC_OPTS);
});

function nest(value: unknown, depth: number): Record<string, unknown> {
  let result = { value };
  for (let i = 0; i < depth; i++) result = { value: i % 2 === 0 ? [result] : result };
  return result;
}

test("嵌套危险键被检测并剔除，规范化与对象键顺序无关", () => {
  const forbidden = fc.constantFrom("__proto__", "constructor", "prototype");
  void fc.assert(fc.property(forbidden, fc.nat(20), fc.uuid(), (key, depth, marker) => {
    const input = nest({ [key]: { [marker]: true }, z: marker, a: depth }, depth);
    const safe = nest({ a: depth, z: marker }, depth);
    assert.equal(findForbiddenOptionKey(input), key);
    assert.deepEqual(sanitizeProviderExtras(input, []), safe);
    const canonical = canonicalizeProviderOptions({ z: input, a: safe });
    assert.equal(canonical, canonicalizeProviderOptions({ a: safe, z: safe }));
    assert.deepEqual(JSON.parse(canonical), { a: safe, z: safe });
    assert.equal(Object.hasOwn(Object.prototype, marker), false);
  }), FC_OPTS);
});

test("嵌套扩展脱敏后同时满足字符串长度和 UTF-8 字节预算", () => {
  const cap = DEFAULT_MAX_EXTRAS_STRING_LENGTH;
  void fc.assert(fc.property(fc.uuid(), fc.nat(24), fc.nat(8192), (id, depth, budget) => {
    const secret = "key+/" + id;
    const raw = nest(secret + " " + encodeURIComponent(secret) + "界".repeat(cap), depth);
    const full = sanitizeProviderExtras(raw, [secret], cap * 4);
    const clean = "[REDACTED] [REDACTED]" + "界".repeat(cap);
    assert.deepEqual(full, { ...nest(truncateText(clean, cap), depth), extras_truncated: true });
    const limited = sanitizeProviderExtras(raw, [secret], budget);
    if (limited === undefined) {
      assert.ok(budget < Buffer.byteLength(JSON.stringify({ extras_truncated: true })));
      return;
    }
    const json = JSON.stringify(limited, (_key, value: unknown) => {
      if (typeof value === "string") assert.ok(value.length <= Math.min(cap, budget));
      return value;
    });
    assert.ok(Buffer.byteLength(json) <= budget);
    assert.equal(json.includes(id), false);
  }), FC_OPTS);
});
