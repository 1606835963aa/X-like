import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../src/server/store';
import { startService } from '../src/server/service';
import type { PostInput } from '../src/shared/types';

mkdirSync(resolve('tmp'), { recursive: true });

const makePost = (id: string, overrides: Partial<PostInput> = {}): PostInput => ({
  id,
  text: '普通测试正文',
  author: 'demo',
  authorName: '演示用户',
  publishedAt: '2025-05-01T08:00:00.000Z',
  url: `https://x.com/demo/status/${id}`,
  media: [],
  ...overrides,
});

test('全文搜索不误命中引用和标签的 JSON 字段名，旧库打开时自动清洗索引', () => {
  const dir = mkdtempSync(resolve('tmp/search-clean-'));
  const dbPath = join(dir, 'library.sqlite');
  try {
    const store = new Store(dbPath);
    store.ingest(
      [
        makePost('2001', {
          text: '一条中文随笔',
          quote: { id: '1999', text: '被引用的真实内容', author: 'alice', authorName: '爱丽丝' },
        }),
      ],
      '42',
      'bookmark',
    );
    store.edit(['2001'], { tags: ['工具箱'] });

    // 不应命中 JSON 键名
    assert.equal(store.list({ q: 'authorname' }).total, 0);
    assert.equal(store.list({ q: '{"id"' }).total, 0);
    // 仍应命中真实引用内容和标签
    assert.equal(store.list({ q: '真实内容' }).total, 1);
    assert.equal(store.list({ q: '爱丽丝' }).total, 1);
    assert.equal(store.list({ q: '工具箱' }).total, 1);

    // 模拟旧版库遗留的原始 JSON search_text，重新打开后自动清洗
    store.db.prepare("DELETE FROM settings WHERE key='search_text_version'").run();
    store.db.prepare("UPDATE posts SET search_text='{\"authorname\":\"dirty\"}' WHERE id='2001'").run();
    store.close();

    const reopened = new Store(dbPath);
    try {
      assert.equal(reopened.list({ q: 'authorname' }).total, 0);
      assert.equal(reopened.list({ q: '真实内容' }).total, 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stats 内存缓存隔离外部修改并在写入后及时刷新，edit 返回实际更新条数', () => {
  const store = new Store(':memory:');
  try {
    store.ingest([makePost('3001'), makePost('3002')], '42', 'bookmark');
    const first = store.stats();
    assert.equal(first.total, 2);
    // 外部修改返回值不应污染内部缓存
    first.total = 999;
    first.authors.push({
      id: 'fake',
      handle: 'fake',
      name: '假作者',
      avatar: '',
      count: 1,
      videos: 0,
      bookmarks: 0,
      likes: 0,
    });
    const second = store.stats();
    assert.equal(second.total, 2);
    assert.equal(second.authors.length, 1);

    // 含重复与不存在 ID 时返回实际更新条数
    const edited = store.edit(['3001', '3001', '999999'], { archived: true, tags: ['归档测试'] });
    assert.equal(edited.updated, 1);
    const afterEdit = store.stats();
    assert.equal(afterEdit.total, 1);
    assert.equal(afterEdit.archived, 1);
  } finally {
    store.close();
  }
});

test('importBackup 使用单一原子事务，中途报错时整体回滚不留半成品', () => {
  const store = new Store(':memory:');
  try {
    assert.throws(() => {
      store.importBackup({
        format: 'shizang',
        version: 1,
        posts: [
          { ...makePost('4001'), sources: ['bookmark'], tags: [], hashtags: [], folder: '', note: '' },
          { ...makePost('bad-id'), sources: ['bookmark'], tags: [], hashtags: [], folder: '', note: '' },
        ],
      });
    });
    assert.equal(store.getPost('4001'), null);
    assert.equal(store.stats().total, 0);
  } finally {
    store.close();
  }
});

test('CORS 拒绝任意公网来源和 null，仅放行桌面本地、同源与显式白名单', async () => {
  const dir = mkdtempSync(resolve('tmp/cors-policy-'));
  const service = await startService({
    dataDir: dir,
    allowedOrigins: ['https://trusted.example'],
  });
  const base = `http://127.0.0.1:${service.port}`;
  try {
    for (const badOrigin of ['https://evil.example', 'http://attacker.invalid', 'null']) {
      const response = await fetch(base + '/api/health', { headers: { Origin: badOrigin } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), null, `不应放行 ${badOrigin}`);
    }
    for (const goodOrigin of ['http://127.0.0.1:5173', 'http://localhost:5173', 'capacitor://localhost', 'https://trusted.example']) {
      const response = await fetch(base + '/api/health', { headers: { Origin: goodOrigin } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), goodOrigin, `应放行 ${goodOrigin}`);
    }
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('设备移除保护当前设备，重置连接码后旧码失效且已连接设备保持可用', async () => {
  const dir = mkdtempSync(resolve('tmp/device-security-'));
  const service = await startService({ dataDir: dir, pairingKey: 'INIT-PAIR-KEY' });
  const base = `http://127.0.0.1:${service.port}`;
  const call = async (path: string, token = '', body?: unknown, method?: string) => {
    const response = await fetch(base + path, {
      method: method ?? (body !== undefined ? 'POST' : 'GET'),
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };

  try {
    const dev1 = (await call('/api/pair', '', { key: 'INIT-PAIR-KEY', name: '主力电脑' })).data;
    const dev2 = (await call('/api/pair', '', { key: 'INIT-PAIR-KEY', name: '备用电脑' })).data;

    // 禁止删除当前正在使用的设备
    const selfDelete = await call('/api/devices/' + dev1.deviceId, dev1.token, undefined, 'DELETE');
    assert.equal(selfDelete.status, 400);

    // 不存在的设备返回 404
    const missingDelete = await call('/api/devices/non-existent-id', dev1.token, undefined, 'DELETE');
    assert.equal(missingDelete.status, 404);

    // 可以移除其他设备
    const otherDelete = await call('/api/devices/' + dev2.deviceId, dev1.token, undefined, 'DELETE');
    assert.equal(otherDelete.status, 200);
    assert.equal((await call('/api/stats', dev2.token)).status, 401);

    // 重置连接码
    const rotated = await call('/api/connection/rotate-key', dev1.token, undefined, 'POST');
    assert.equal(rotated.status, 200);
    const newKey = rotated.data.pairingKey;
    assert.notEqual(newKey, 'INIT-PAIR-KEY');
    assert.equal(readFileSync(join(dir, 'pairing-key'), 'utf8'), newKey);

    // 旧连接码失效，新连接码可用，原已配对设备仍可用
    assert.equal((await call('/api/pair', '', { key: 'INIT-PAIR-KEY', name: '旧码设备' })).status, 401);
    assert.equal((await call('/api/pair', '', { key: newKey, name: '新码设备' })).status, 200);
    assert.equal((await call('/api/stats', dev1.token)).status, 200);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trustProxy 开启时按客户端真实 IP 分别限流，默认忽略伪造转发头', async () => {
  const dir1 = mkdtempSync(resolve('tmp/proxy-off-'));
  const dir2 = mkdtempSync(resolve('tmp/proxy-on-'));
  const sOff = await startService({ dataDir: dir1, pairingKey: 'KEY-1', trustProxy: false });
  const sOn = await startService({ dataDir: dir2, pairingKey: 'KEY-2', trustProxy: true });
  try {
    const attempt = (port: number, ip: string) =>
      fetch(`http://127.0.0.1:${port}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ key: 'WRONG' }),
      });

    // 未开启 trustProxy：即使伪造不同 X-Forwarded-For，第 7 次仍被限流
    for (let i = 0; i < 6; i++) {
      assert.equal((await attempt(sOff.port, `203.0.113.${i + 1}`)).status, 401);
    }
    assert.equal((await attempt(sOff.port, '203.0.113.99')).status, 429);

    // 开启 trustProxy：A IP 触发限流不影响 B IP
    for (let i = 0; i < 6; i++) {
      assert.equal((await attempt(sOn.port, '203.0.113.10')).status, 401);
    }
    assert.equal((await attempt(sOn.port, '203.0.113.10')).status, 429);
    assert.equal((await attempt(sOn.port, '203.0.113.20')).status, 401);
  } finally {
    await sOff.close();
    await sOn.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('前端代码不使用在 Electron 中失效的原生 prompt() 或 confirm()', () => {
  const uiDir = resolve('src/ui');
  for (const file of readdirSync(uiDir)) {
    if (!/\.(?:ts|tsx)$/.test(file)) continue;
    const source = readFileSync(join(uiDir, file), 'utf8');
    assert.equal(/\b(?:window\.)?prompt\s*\(/.test(source), false, `${file} 不应调用 prompt()`);
    assert.equal(/\b(?:window\.)?confirm\s*\(/.test(source), false, `${file} 不应调用 confirm()`);
  }
});
