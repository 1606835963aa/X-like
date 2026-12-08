import { BlockList, isIP } from 'node:net';

const privateNetworks = new BlockList();
for (const range of [
  '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16',
]) {
  const [address, prefix] = range.split('/');
  privateNetworks.addSubnet(address, Number(prefix), 'ipv4');
}
privateNetworks.addAddress('::1', 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');
privateNetworks.addSubnet('fe80::', 10, 'ipv6');

export function isPrivateHost(value: string): boolean {
  const host = value.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const family = isIP(host);
  return family !== 0 && privateNetworks.check(host, family === 4 ? 'ipv4' : 'ipv6');
}
