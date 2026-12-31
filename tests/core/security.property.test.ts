// 确定性安全属性测试：固定 seed 与 numRuns，穿过导出纯函数校验不变量且零外网依赖。
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  redactAndSummarizeErrorText,
  redactAndTruncate,
  redactSecrets,
} from "../../src/core/errors.js";
import {
  canonicalizeProviderOptions,
  DEFAULT_MAX_EXTRAS_STRING_LENGTH,
  sanitizeProviderExtras,
} from "../../src/core/extras.js";
import { findForbiddenOptionKey } from "../../src/core/schema.js";
import {
  ipv4ToUint32,
  ipv6HextetsToBigInt,
  parseIpv4ToUint32,
  parseIpv6ToHextets,
  splitIpv6ZoneId,
  stripBrackets,
} from "../../src/core/ip.js";
import { shouldBypassProxy, shouldUseProxyForUrl } from "../../src/core/proxy.js";
import { isBlockedIp } from "../../src/core/ssrf.js";
import { normalizeUrl, parseHttpUrl } from "../../src/core/url.js";
import { required } from "../required.js";

const FC_OPTS = { seed: 20261230, numRuns: 200 } as const;
const octet = fc.nat(255);
const hextet = fc.nat(65535);
const scheme = fc.constantFrom("http", "https");

function uint32ToIpv4(value: number): string {
  const unsigned = value >>> 0;
  return [
    (unsigned >>> 24) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 8) & 0xff,
    unsigned & 0xff,
  ].join(".");
}

function bigIntToIpv6Hextets(value: bigint): number[] {
  const out: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    out.push(Number((value >> shift) & 0xffffn));
  }
  return out;
}

function ipv4InPrivateOrSpecialRange(a: number, b: number, c: number, d: number): boolean {
  const v = ipv4ToUint32(a, b, c, d);
  const ranges: readonly (readonly [number, number])[] = [
    [ipv4ToUint32(0, 0, 0, 0), 8],
    [ipv4ToUint32(10, 0, 0, 0), 8],
    [ipv4ToUint32(100, 64, 0, 0), 10],
    [ipv4ToUint32(127, 0, 0, 0), 8],
    [ipv4ToUint32(169, 254, 0, 0), 16],
    [ipv4ToUint32(172, 16, 0, 0), 12],
    [ipv4ToUint32(192, 0, 0, 0), 24],
    [ipv4ToUint32(192, 0, 2, 0), 24],
    [ipv4ToUint32(192, 88, 99, 0), 24],
    [ipv4ToUint32(192, 168, 0, 0), 16],
    [ipv4ToUint32(198, 18, 0, 0), 15],
    [ipv4ToUint32(198, 51, 100, 0), 24],
    [ipv4ToUint32(203, 0, 113, 0), 24],
    [ipv4ToUint32(224, 0, 0, 0), 4],
    [ipv4ToUint32(240, 0, 0, 0), 4],
  ];
  return ranges.some(([base, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (v & mask) === (base & mask);
  });
}

function nest(value: unknown, depth: number): Record<string, unknown> {
  let result: Record<string, unknown> = { value };
  for (let i = 0; i < depth; i += 1) {
    result = { value: i % 2 === 0 ? [result] : result };
  }
  return result;
}

function assertNoPrototypePollution(node: unknown, forbiddenKey: string, marker: string): void {
  if (typeof node !== "object" || node === null) {
    return;
  }
  if (Array.isArray(node)) {
    expect(Object.getPrototypeOf(node)).toBe(Array.prototype);
    for (const item of node) {
      assertNoPrototypePollution(item, forbiddenKey, marker);
    }
    return;
  }
  expect(Object.getPrototypeOf(node)).toBe(Object.prototype);
  expect(Object.hasOwn(node, forbiddenKey)).toBe(false);
  expect(marker in node).toBe(false);
  for (const value of Object.values(node)) {
    assertNoPrototypePollution(value, forbiddenKey, marker);
  }
}

describe("安全核心模块确定性属性测试", () => {
  it("IPv4 点分十进制与无符号整数一致，拒绝越界、尾缀与非法字符", () => {
    fc.assert(
      fc.property(octet, octet, octet, octet, fc.integer({ min: 256, max: 999 }), fc.string(), (a, b, c, d, over, tail) => {
        const ip = `${String(a)}.${String(b)}.${String(c)}.${String(d)}`;
        const value = parseIpv4ToUint32(ip);
        expect(value).toBe(ipv4ToUint32(a, b, c, d));
        expect(value).toBe(Buffer.from([a, b, c, d]).readUInt32BE());
        expect(parseIpv4ToUint32(`${String(over)}.${String(b)}.${String(c)}.${String(d)}`)).toBeUndefined();
        expect(parseIpv4ToUint32(`${ip}%${tail}`)).toBeUndefined();
        expect(parseIpv4ToUint32(`${ip}g${tail}`)).toBeUndefined();
      }),
      FC_OPTS,
    );
  });

  it("IPv6 展开、大写、压缩与 IPv4 映射形式解析一致，拒绝多余区域分隔符", () => {
    const words = fc.array(hextet, { minLength: 8, maxLength: 8 });
    fc.assert(
      fc.property(words, octet, octet, octet, octet, fc.string(), (parts, a, b, c, d, tail) => {
        const padded = parts.map((n) => n.toString(16).padStart(4, "0"));
        const compact = parts.map((n) => n.toString(16));
        const address = padded.join(":");
        const zone = `eth${String(a)}`;
        const scoped = `${address}%${zone}`;

        expect(stripBrackets(`[${scoped}]`)).toBe(scoped);
        expect(splitIpv6ZoneId(scoped)).toEqual({ address, zone });
        expect(splitIpv6ZoneId(address)).toEqual({ address });
        expect(splitIpv6ZoneId(`${scoped}%${tail}`)).toBeUndefined();

        const parsed = parseIpv6ToHextets(address);
        expect(parsed).toEqual(parts);
        expect(parseIpv6ToHextets(compact.join(":").toUpperCase())).toEqual(parts);
        expect(ipv6HextetsToBigInt(required(parsed))).toBe(BigInt(`0x${padded.join("")}`));

        const ipv4 = `${String(a)}.${String(b)}.${String(c)}.${String(d)}`;
        const mapped = parseIpv6ToHextets(`::ffff:${ipv4}`);
        expect(mapped).toEqual([0, 0, 0, 0, 0, 0xffff, (a << 8) | b, (c << 8) | d]);
        expect(parseIpv6ToHextets(`${scoped}%${tail}`)).toBeUndefined();
        expect(parseIpv6ToHextets(`g${address.slice(1)}`)).toBeUndefined();
      }),
      FC_OPTS,
    );
  });

  it("6to4 中继段的 IPv4、映射地址与 NAT64 地址均被拦截", () => {
    fc.assert(
      fc.property(octet, (last) => {
        const ip = `192.88.99.${String(last)}`;
        expect(isBlockedIp(ip)).toBe(true);
        expect(isBlockedIp(`::ffff:${ip}`)).toBe(true);
        expect(isBlockedIp(`64:ff9b::${ip}`)).toBe(true);
      }),
      FC_OPTS,
    );
  });

  it("SSRF IPv4/IPv6 CIDR 分类与压缩/映射/NAT64 表示保持严格一致", () => {
    fc.assert(
      fc.property(octet, octet, octet, octet, (a, b, c, d) => {
        const ipv4 = `${String(a)}.${String(b)}.${String(c)}.${String(d)}`;
        const expected = ipv4InPrivateOrSpecialRange(a, b, c, d);
        const hi = ((a << 8) | b).toString(16);
        const lo = ((c << 8) | d).toString(16);

        expect(isBlockedIp(`2002:${hi}:${lo}::1`)).toBe(true);
        expect(isBlockedIp(ipv4)).toBe(expected);
        expect(isBlockedIp(`::ffff:${ipv4}`)).toBe(expected);
        expect(isBlockedIp(`0:0:0:0:0:FFFF:${hi}:${lo}`)).toBe(expected);
        expect(isBlockedIp(`64:ff9b::${ipv4}`)).toBe(expected);
      }),
      FC_OPTS,
    );
  });

  it("URL 归一化幂等，参数排序、去默认端口、去追踪参数并保持协议校验独立", () => {
    const tracker = fc.constantFrom("UTM_source", "FbClId", "gclid", "mc_cid", "spm", "igshid");
    fc.assert(
      fc.property(scheme, fc.uuid(), fc.string(), fc.string(), tracker, (protocol, id, q1, q2, dropKey) => {
        const defaultPort = protocol === "https" ? ":443" : ":80";
        const base = `${protocol}://example.org/items/${id}`;
        const raw = `${protocol.toUpperCase()}://EXAMPLE.ORG${defaultPort}/items/${id}///?z=${encodeURIComponent(q2)}&${dropKey}=drop&a=${encodeURIComponent(q1)}&a=${encodeURIComponent(id)}#frag`;
        const normalized = normalizeUrl(raw);
        const expectedParams = new URLSearchParams();
        const aValues = [q1, id].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
        for (const val of aValues) {
          expectedParams.append("a", val);
        }
        expectedParams.append("z", q2);

        expect(normalized).toBe(`${base}?${expectedParams.toString()}`);
        expect(normalizeUrl(normalized)).toBe(normalized);
        expect(parseHttpUrl(raw)).toBe(raw);
        expect(parseHttpUrl(`ftp://example.org/${id}`)).toBeUndefined();
        expect(normalizeUrl(` bad url ${id} `)).toBe(`bad url ${id}`);
        expect(parseHttpUrl(`bad url ${id}`)).toBeUndefined();
      }),
      FC_OPTS,
    );
  });

  it("NO_PROXY 满足可变前缀 IPv4/IPv6 CIDR 掩码边界、通配符、端口与分隔符语义", () => {
    fc.assert(
      fc.property(
        scheme,
        fc.uuid(),
        octet,
        octet,
        octet,
        octet,
        fc.integer({ min: 0, max: 32 }),
        fc.integer({ min: 0, max: 128 }),
        hextet,
        hextet,
        (protocol, id, a, b, c, d, v4Prefix, v6Prefix, h0, h1) => {
          const domain = `${id}.test`;
          const hostUrl = `${protocol}://sub.${domain}:8443`;
          const v4Int = ipv4ToUint32(a, b, c, d);
          const v4Mask = v4Prefix === 0 ? 0 : (0xffffffff << (32 - v4Prefix)) >>> 0;
          const v4Base = uint32ToIpv4(v4Int & v4Mask);
          const v4Url = `${protocol}://${uint32ToIpv4(v4Int)}`;

          expect(shouldBypassProxy(v4Url, "")).toBe(false);
          expect(shouldBypassProxy(v4Url, "*")).toBe(true);
          expect(shouldBypassProxy(v4Url, `${v4Base}/${String(v4Prefix)}`)).toBe(true);
          expect(shouldBypassProxy(v4Url.toUpperCase(), ` \t,\n ${v4Base}/${String(v4Prefix)} ,, `)).toBe(true);
          if (v4Prefix > 0) {
            const flipped = uint32ToIpv4((v4Int ^ (1 << (32 - v4Prefix))) >>> 0);
            expect(shouldBypassProxy(`${protocol}://${flipped}`, `${v4Base}/${String(v4Prefix)}`)).toBe(false);
          }
          expect(shouldBypassProxy(v4Url, `${v4Base}/33`)).toBe(false);
          expect(shouldBypassProxy(v4Url, ".1")).toBe(false);
          expect(shouldBypassProxy(v4Url, "1")).toBe(false);

          const v6Full = (BigInt(h0) << 112n) | (BigInt(h1) << 96n) | 1n;
          const v6Shift = 128n - BigInt(v6Prefix);
          const v6Mask = v6Prefix === 0 ? 0n : (((1n << 128n) - 1n) >> v6Shift) << v6Shift;
          const v6BaseStr = bigIntToIpv6Hextets(v6Full & v6Mask)
            .map((part) => part.toString(16))
            .join(":");
          const v6Url = `${protocol}://[${bigIntToIpv6Hextets(v6Full).map((part) => part.toString(16)).join(":")}]`;
          expect(shouldBypassProxy(v6Url, `${v6BaseStr}/${String(v6Prefix)}`)).toBe(true);
          if (v6Prefix > 0) {
            const v6Flipped = v6Full ^ (1n << v6Shift);
            const v6FlipUrl = `${protocol}://[${bigIntToIpv6Hextets(v6Flipped).map((part) => part.toString(16)).join(":")}]`;
            expect(shouldBypassProxy(v6FlipUrl, `${v6BaseStr}/${String(v6Prefix)}`)).toBe(false);
          }
          expect(shouldBypassProxy(v6Url, `${v6BaseStr}/129`)).toBe(false);

          expect(shouldBypassProxy(hostUrl, `*.${domain}`)).toBe(true);
          expect(shouldBypassProxy(hostUrl, `sub.${domain}:8443`)).toBe(true);
          expect(shouldBypassProxy(hostUrl, `sub.${domain}:9443`)).toBe(false);
          expect(shouldBypassProxy(`${protocol}://other${domain}`, domain)).toBe(false);

          const proxy = { httpProxy: "http://proxy.test", httpsProxy: "http://proxy.test" };
          expect(shouldUseProxyForUrl(hostUrl, proxy)).toBe(true);
          expect(shouldUseProxyForUrl(hostUrl, { ...proxy, noProxy: domain })).toBe(false);
        },
      ),
      FC_OPTS,
    );
  });

  it("密钥、编码密钥、Bearer/键值对令牌先脱敏再截断且截断点不泄漏密钥前缀", () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), fc.string({ maxLength: 32 }), fc.integer({ min: 1, max: 16 }), (id, token, prefix, cutOffset) => {
        const shortSecret = `sec-${id}`;
        const longSecret = `${shortSecret}-extended`;
        const encoded = encodeURIComponent(longSecret);
        const raw = `${prefix} ${longSecret} ${shortSecret} ${encoded} Authorization: Bearer ${token} api_key=${shortSecret} token=${token}`;
        const clean = redactSecrets(raw, [shortSecret, longSecret]);

        expect(redactSecrets(clean, [shortSecret, longSecret])).toBe(clean);
        expect(clean).not.toContain(shortSecret);
        expect(clean).not.toContain(longSecret);
        expect(clean).not.toContain(encoded);
        expect(clean).not.toContain(token);

        const secretPos = prefix.length + 1;
        const cutInsideSecret = secretPos + cutOffset;
        const truncated = redactAndTruncate(raw, cutInsideSecret, [shortSecret, longSecret]) ?? "";
        expect(truncated.length).toBeLessThanOrEqual(cutInsideSecret);
        // 截断发生于原始密钥内部时，结果仍不得包含该密钥前 4 个字符（sec-）。
        expect(truncated).not.toContain(longSecret.slice(0, Math.max(4, cutOffset)));
        expect(redactAndTruncate(raw, 0, [shortSecret, longSecret])).toBeUndefined();

        const summary = redactAndSummarizeErrorText(raw, [shortSecret, longSecret]);
        expect(summary).not.toContain(shortSecret);
        expect(summary).not.toContain(token);
      }),
      FC_OPTS,
    );
  });

  it("嵌套危险键被检测且彻底剔除（零原型改写），规范化与对象键顺序无关", () => {
    const forbidden = fc.constantFrom("__proto__", "constructor", "prototype");
    fc.assert(
      fc.property(forbidden, fc.nat(20), fc.uuid(), (key, depth, marker) => {
        const input = nest({ [key]: { [marker]: true }, z: marker, a: depth }, depth);
        const safe = nest({ a: depth, z: marker }, depth);

        expect(findForbiddenOptionKey(input)).toBe(key);
        const sanitized = sanitizeProviderExtras(input, []);
        expect(sanitized).toEqual(safe);
        assertNoPrototypePollution(sanitized, key, marker);

        const canonical = canonicalizeProviderOptions({ z: input, a: safe });
        expect(canonical).toBe(canonicalizeProviderOptions({ a: safe, z: safe }));
        expect(JSON.parse(canonical)).toEqual({ a: safe, z: safe });
        expect(Object.hasOwn(Object.prototype, marker)).toBe(false);
      }),
      FC_OPTS,
    );
  });

  it("多键/多元素嵌套扩展脱敏后同时满足字符串长度与 UTF-8 字节预算", () => {
    const cap = DEFAULT_MAX_EXTRAS_STRING_LENGTH;
    fc.assert(
      fc.property(fc.uuid(), fc.nat(6), fc.nat(8192), (id, extraItems, budget) => {
        const secret = `key+/${id}`;
        const heavy = `${secret} ${encodeURIComponent(secret)}${"界".repeat(cap)}`;
        const raw: Record<string, unknown> = {
          primary: heavy,
          list: Array.from({ length: extraItems + 2 }, (_, idx) => ({ idx, text: heavy })),
          nested: nest(heavy, 4),
          small: id,
        };
        const limited = sanitizeProviderExtras(raw, [secret], budget);
        if (limited === undefined) {
          expect(budget).toBeLessThan(Buffer.byteLength(JSON.stringify({ extras_truncated: true })));
          return;
        }
        const json = JSON.stringify(limited, (_key, value: unknown) => {
          if (typeof value === "string") {
            expect(value.length).toBeLessThanOrEqual(Math.min(cap, budget));
          }
          return value;
        });
        expect(Buffer.byteLength(json)).toBeLessThanOrEqual(budget);
        expect(json).not.toContain(secret);
        expect(json).not.toContain(encodeURIComponent(secret));
      }),
      FC_OPTS,
    );
  });
});
