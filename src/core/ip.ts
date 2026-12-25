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
  if (parts.length !== 4) {
    return undefined;
  }
  return ipv4ToUint32(
    Number(parts[0]),
    Number(parts[1]),
    Number(parts[2]),
    Number(parts[3]),
  );
}

function parseIpv6SegmentGroup(group: string): number[] | undefined {
  if (group.length === 0) {
    return [];
  }
  const parts = group.split(":");
  const hextets: number[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part.length === 0) {
      return undefined;
    }
    if (part.includes(".")) {
      if (i !== parts.length - 1) {
        return undefined;
      }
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
  const halves = ip.split("::");
  if (halves.length > 2) {
    return undefined;
  }

  let merged: number[];
  if (halves.length === 2) {
    const left = parseIpv6SegmentGroup(halves[0] ?? "");
    const right = parseIpv6SegmentGroup(halves[1] ?? "");
    if (left === undefined || right === undefined) {
      return undefined;
    }
    const zeroCount = 8 - left.length - right.length;
    if (zeroCount < 1) {
      return undefined;
    }
    merged = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    const all = parseIpv6SegmentGroup(ip);
    if (all === undefined) {
      return undefined;
    }
    merged = all;
  }

  if (merged.length !== 8) {
    return undefined;
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = merged;
  if (
    h0 === undefined ||
    h1 === undefined ||
    h2 === undefined ||
    h3 === undefined ||
    h4 === undefined ||
    h5 === undefined ||
    h6 === undefined ||
    h7 === undefined
  ) {
    return undefined;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7];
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
