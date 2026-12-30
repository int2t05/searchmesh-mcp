/**
 * 共享严格 IPv4/IPv6 解析与归一化工具（供 SSRF 防护与 NO_PROXY 匹配复用）。
 */
import { isIPv4, isIPv6 } from "node:net";

export type Ipv6Hextets = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export function ipv4ToUint32(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

export function parseIpv4ToUint32(ip: string): number | undefined {
  if (!isIPv4(ip)) {
    return undefined;
  }
  const parts = ip.split(".");
  return ipv4ToUint32(
    Number(parts[0]),
    Number(parts[1]),
    Number(parts[2]),
    Number(parts[3]),
  );
}

// 前置 isIPv6() 已确保分组格式合法且点分 IPv4 仅出现在末尾；此处仅做数值转换。
function parseIpv6SegmentGroup(group: string): number[] | undefined {
  if (group.length === 0) {
    return [];
  }
  const parts = group.split(":");
  const hextets: number[] = [];

  for (const part of parts) {
    if (part.includes(".")) {
      const ipv4 = parseIpv4ToUint32(part);
      if (ipv4 === undefined) {
        return undefined;
      }
      hextets.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      const value = Number.parseInt(part, 16);
      if (!Number.isFinite(value) || value < 0 || value > 0xffff) {
        return undefined;
      }
      hextets.push(value);
    }
  }
  return hextets;
}

export function parseIpv6ToHextets(ip: string): Ipv6Hextets | undefined {
  if (!isIPv6(ip)) {
    return undefined;
  }
  const splitIdx = ip.indexOf("::");
  let merged: number[];
  if (splitIdx !== -1) {
    const left = parseIpv6SegmentGroup(ip.slice(0, splitIdx));
    const right = parseIpv6SegmentGroup(ip.slice(splitIdx + 2));
    if (left === undefined || right === undefined) {
      return undefined;
    }
    const zeroCount = 8 - left.length - right.length;
    merged = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    const all = parseIpv6SegmentGroup(ip);
    if (all === undefined) {
      return undefined;
    }
    merged = all;
  }

  // isIPv6() 与上方补零已保证 merged 长度恒为 8；逐项写入定长元组避免无意义的空值回退分支。
  const hextets: [number, number, number, number, number, number, number, number] = [
    0, 0, 0, 0, 0, 0, 0, 0,
  ];
  merged.forEach((value, index) => {
    hextets[index] = value;
  });
  return hextets;
}

export function ipv6HextetsToBigInt(hextets: Ipv6Hextets): bigint {
  let value = 0n;
  for (const hextet of hextets) {
    value = (value << 16n) | BigInt(hextet);
  }
  return value;
}

export function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function splitIpv6ZoneId(ip: string): { address: string; zone?: string } | undefined {
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex === -1) {
    return { address: ip };
  }
  const address = ip.slice(0, zoneIndex);
  const zone = ip.slice(zoneIndex + 1);
  if (address.length === 0 || zone.length === 0 || zone.includes("%")) {
    return undefined;
  }
  return { address, zone };
}
