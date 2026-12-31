import { describe, expect, it } from "vitest";
import {
  ipv4ToUint32,
  ipv6HextetsToBigInt,
  parseIpv4ToUint32,
  parseIpv6ToHextets,
  splitIpv6ZoneId,
  stripBrackets,
} from "../../src/core/ip.js";

describe("IPv4", () => {
  it("按网络字节序保留无符号高位", () => {
    expect(ipv4ToUint32(255, 255, 255, 255)).toBe(0xffffffff);
    expect(parseIpv4ToUint32("192.0.2.1")).toBe(0xc0000201);
    expect(parseIpv4ToUint32("0.0.0.0")).toBe(0);
  });

  it.each(["", "1.2.3", "1.2.3.4.5", "01.2.3.4", "256.0.0.1", "a.b.c.d"])(
    "拒绝非法地址 %s",
    (ip) => {
      expect(parseIpv4ToUint32(ip)).toBeUndefined();
    },
  );
});

describe("IPv6", () => {
  it.each([
    ["::", [0, 0, 0, 0, 0, 0, 0, 0]],
    ["::1", [0, 0, 0, 0, 0, 0, 0, 1]],
    ["abcd::", [0xabcd, 0, 0, 0, 0, 0, 0, 0]],
    ["1:2:3::5:6:7:8", [1, 2, 3, 0, 5, 6, 7, 8]],
    ["FFFF:2:3:4:5:6:7:8", [0xffff, 2, 3, 4, 5, 6, 7, 8]],
    ["::ffff:192.0.2.1", [0, 0, 0, 0, 0, 0xffff, 0xc000, 0x201]],
    ["1:2:3:4:5:6:192.0.2.1", [1, 2, 3, 4, 5, 6, 0xc000, 0x201]],
  ])("展开 %s", (ip, expected) => {
    expect(parseIpv6ToHextets(ip)).toEqual(expected);
  });

  it.each([
    "1::2::3", ":::1", ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7:",
    "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4::5:6:7:8",
    "10000::", "gg::", "::192.0.2.1:1", "192.0.2.1::", "::ffff:256.0.0.1",
    "::%eth0", "fe80::1%eth0", "fe80::1%a:b:c:d:e:f:1:2",
    "1:2:3:4:5:6:7:8%0:1:2", "1:2:3:4:5:6:7:8%1:2.3.4.5",
    "1::2%1:2:3:4:5:6:7", "fe80::1%1:1.2.3.4:5:6",
    "fe80::1%en.0", "1:2:3:4:5:6:7:8%en.0",
  ])("拒绝无法展开的输入 %s", (ip) => {
    expect(parseIpv6ToHextets(ip)).toBeUndefined();
  });

  it("拼接完整的 128 位整数", () => {
    expect(ipv6HextetsToBigInt([0xffff, 2, 3, 4, 5, 6, 7, 8]))
      .toBe(0xffff0002000300040005000600070008n);
  });

  it("仅移除成对的外层方括号", () => {
    expect(stripBrackets("[::1]")).toBe("::1");
    expect(stripBrackets("::1")).toBe("::1");
    expect(stripBrackets("[::1")).toBe("[::1");
    expect(stripBrackets("::1]")).toBe("::1]");
  });

  it("分离可选的单个非空 zone", () => {
    expect(splitIpv6ZoneId("::1")).toEqual({ address: "::1" });
    expect(splitIpv6ZoneId("fe80::1%eth0")).toEqual({ address: "fe80::1", zone: "eth0" });
    expect(splitIpv6ZoneId("%eth0")).toBeUndefined();
    expect(splitIpv6ZoneId("fe80::1%")).toBeUndefined();
    expect(splitIpv6ZoneId("fe80::1%eth0%1")).toBeUndefined();
  });
});
