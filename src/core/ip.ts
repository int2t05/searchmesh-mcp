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

// 前置已排除 "%" 且通过 isIPv6()，每个分组均保证合法（含末尾点分 IPv4 与 16 位十六进制段）。
function parseIpv6SegmentGroup(group: string): number[] {
  if (group.length === 0) {
    return [];
  }
  const hextets: number[] = [];
  for (const part of group.split(":")) {
    if (part.includes(".")) {
      const octets = part.split(".");
      const ipv4 = ipv4ToUint32(
        Number(octets[0]),
        Number(octets[1]),
        Number(octets[2]),
        Number(octets[3]),
      );
      hextets.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      hextets.push(Number.parseInt(part, 16));
    }
  }
  return hextets;
}

export function parseIpv6ToHextets(ip: string): Ipv6Hextets | undefined {
  // node:net 的 isIPv6() 接受含 ":"/"." 的 %zone 后缀，须先拒绝 "%" 再交由分组解析。
  if (ip.includes("%") || !isIPv6(ip)) {
    return undefined;
  }
  const splitIdx = ip.indexOf("::");
  let merged: number[];
  if (splitIdx !== -1) {
    const left = parseIpv6SegmentGroup(ip.slice(0, splitIdx));
    const right = parseIpv6SegmentGroup(ip.slice(splitIdx + 2));
    const zeroCount = 8 - left.length - right.length;
    merged = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    merged = parseIpv6SegmentGroup(ip);
  }

  // 前置已排除 "%" 且通过 isIPv6()，上方补零后 merged 长度恒为 8；逐项写入定长元组避免无意义的空值回退分支。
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
