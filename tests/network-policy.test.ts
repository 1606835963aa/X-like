import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateHost } from '../src/desktop/network-policy';

test('本机、局域网和 Tailscale 地址直接连接', () => {
  for (const host of [
    'localhost', 'LOCALHOST.', 'library.localhost', 'nas.local', 'NAS.LOCAL.',
    '127.0.0.1', '127.255.255.254', '10.0.0.0/8', '172.16.0.0/12',
    '192.168.1.100', '169.254.1.2', '100.64.0.1', '100.127.255.254',
    '[::1]', '[fd7a:115c:a1e0::12]', '[fc00::1234]', '[fe80::abcd]',
    '[::ffff:192.168.1.100]',
  ]) assert.equal(isPrivateHost(host.split('/')[0]), true, host);
});

test('公网资料库和 X 继续使用系统网络通道', () => {
  for (const host of [
    'x.com', 'pbs.twimg.com', 'video.twimg.com', 'nas.example.com', 'nas.invalid',
    'localhost.example.com', 'nas.local.example.com', '127.0.0.1.example.com',
    '100.63.255.254', '100.128.0.1', '172.15.255.254', '172.32.0.1',
    '192.169.1.2', '8.8.8.8', '[2001:4860:4860::8888]',
  ]) assert.equal(isPrivateHost(host), false, host);
});
