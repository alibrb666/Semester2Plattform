/**
 * Decides whether the ICS fetcher may connect to an IP address.
 * Only globally routable unicast addresses are allowed. Everything private,
 * loopback, link-local, shared (CGNAT), documentation, benchmarking, multicast,
 * reserved, and IPv6 transition ranges that can embed IPv4 (6to4, Teredo, NAT64)
 * is rejected. IPv4-mapped IPv6 addresses are checked against the IPv4 rules.
 */
import net from 'node:net';

const blocked = new net.BlockList();
const V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32]
];
const V6 = [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20], ['5f00::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
];
V4.forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
V6.forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));

const globalUnicastV6 = new net.BlockList();
globalUnicastV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '').split('%')[0];   // strip brackets / zone id
  const family = net.isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) is matched against the IPv4 rules by BlockList and lies outside
    // 2000::/3, so it is never allowed. (Do NOT add ::ffff:0:0/96 to the list: BlockList would then
    // treat every plain IPv4 address as blocked.)
    if (blocked.check(ip, 'ipv6')) return false;
    return globalUnicastV6.check(ip, 'ipv6');
  }
  return false;
}
