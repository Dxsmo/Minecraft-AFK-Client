import { lookup } from "node:dns/promises";
import net from "node:net";

const LOCAL = new net.BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16]] as const) {
  LOCAL.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) LOCAL.addSubnet(address, prefix, "ipv6");

/** IPv4 addresses arriving through an IPv6 socket look like "::ffff:203.0.113.7". */
function unmapped(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped && net.isIPv4(mapped[1]) ? mapped[1] : ip;
}

/**
 * What a ban applies to. An IPv4 address stands for itself. An IPv6 household
 * owns a whole /64 and its devices change the last half all the time, so the
 * address is reduced to its network ("2003:e1:7f0:12::"). Unknown text stays as is.
 */
export function ipNetwork(raw: string): string {
  const ip = unmapped(raw.trim());
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.toLowerCase().replace(/%.*$/, "").split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map(group => parseInt(group || "0", 16).toString(16)).join(":")}::`;
}

/** Private, loopback and link-local addresses: the proxy, Docker or the home network. */
export function isLocalAddress(raw: string): boolean {
  const ip = unmapped(raw.trim());
  const family = net.isIP(ip);
  return family !== 0 && LOCAL.check(ip, family === 6 ? "ipv6" : "ipv4");
}

/** True for a host inside the home network, also when a public name only points there. */
export async function isInternalHost(host: string): Promise<boolean> {
  const name = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (net.isIP(name)) return isLocalAddress(name);
  // "localhost", container names and number forms such as "127.1" or "0x7f.0.0.1".
  if (!name.includes(".") || /^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$/.test(name)) return true;
  const addresses = await lookup(name, { all: true }).catch(() => []); // Unknown names cannot be reached anyway.
  return addresses.some(entry => isLocalAddress(entry.address));
}
