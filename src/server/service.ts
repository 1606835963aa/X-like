import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
  createReadStream,
  createWriteStream,
  unlinkSync,
} from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolve, join, extname, relative, isAbsolute, sep } from 'node:path';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { Store } from './store';
import { APP_VERSION } from '../shared/version';
import { parseImport } from '../shared/x-parser';
import { xMediaUrl } from '../shared/media';
import { MediaFiles, type VideoIdentity } from './media-files';
import type { DecoratedPost, Post, Source } from '../shared/types';

type Options = {
  dataDir: string;
  uiDir?: string;
  host?: string;
  port?: number;
  name?: string;
  pairingKey?: string;
  allowedOrigins?: string[];
  trustProxy?: boolean;
};

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_VIDEO_BYTES = 250 * 1024 * 1024;
const MAX_PAIR_FAILURES = 6;
const PAIR_LOCK_MS = 60_000;

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' blob: http: https:; connect-src 'self' http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function isAllowedOrigin(origin: string, req: IncomingMessage, extraOrigins: Set<string>): boolean {
  if (extraOrigins.has(origin)) return true;
  if (origin === 'capacitor://localhost' || origin === 'ionic://localhost') return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  if (parsed.origin !== origin) return false;
  // Electron 桌面窗口和本地开发环境始终运行在回环地址
  if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return true;
  }
  const hostHeader = req.headers.host;
  if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) return true;
  return false;
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const first = raw?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function generatePairingKey(): string {
  return randomBytes(9).toString('hex').toUpperCase();
}

export async function startService(options: Options) {
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(join(options.dataDir, 'library.sqlite'));
  try {
    const keyFile = join(options.dataDir, 'pairing-key');
    let pairingKey =
      options.pairingKey ||
      (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : generatePairingKey());
    if (!existsSync(keyFile)) writeFileSync(keyFile, pairingKey, { mode: 0o600 });

    const signKeyFile = join(options.dataDir, 'media-key');
    const signKey = existsSync(signKeyFile)
      ? readFileSync(signKeyFile, 'utf8')
      : randomBytes(32).toString('hex');
    if (!existsSync(signKeyFile)) writeFileSync(signKeyFile, signKey, { mode: 0o600 });

    const mediaFiles = new MediaFiles(options.dataDir);
    const identities = new Map<string, VideoIdentity>();
    for (const row of store.db.prepare('SELECT id, author, media FROM posts').all() as {
      id: string;
      author: string;
      media: string;
    }[]) {
      const media = JSON.parse(row.media) as Post['media'];
      media.forEach((item, index) => {
        if (item.type === 'video' || item.type === 'gif') {
          identities.set(item.url, { id: row.id, author: row.author, index });
        }
      });
    }
    const videoMigration = mediaFiles.migrateVideos(identities);
    if (videoMigration.failed) {
      console.warn(`${videoMigration.failed} 个视频尚未迁移，仍可从原位置读取。`);
    }

    const extraOrigins = new Set((options.allowedOrigins ?? []).map(item => item.trim()).filter(Boolean));
    const trustProxy = options.trustProxy === true;
    const failures = new Map<string, { count: number; until: number }>();
    let server: http.Server;

    const equal = (a: string, b: string) => {
      const aa = Buffer.from(a);
      const bb = Buffer.from(b);
      return aa.length === bb.length && timingSafeEqual(aa, bb);
    };

    const sign = (path: string, expires: string) =>
      createHmac('sha256', signKey)
        .update(path + '|' + expires)
        .digest('hex')
        .slice(0, 32);

    const signed = (path: string) => {
      const expires = String(Math.floor(Date.now() / 1000) + 86400);
      return `${path}?expires=${expires}&key=${sign(path, expires)}`;
    };

    const decorate = (p: Post): DecoratedPost => ({
      ...p,
      avatarPath: xMediaUrl(p.avatar),
      media: p.media.map((m, i) => ({
        ...m,
        // 图片和缩略图按政策由当前设备直接读取 X，只对视频/动图检查本地资料库缓存
        cachedOriginal: m.type === 'photo' ? false : !!mediaFiles.cached(m.url),
        cachedPreview: false,
        thumbnailPath: xMediaUrl(m.thumbnail || (m.type === 'photo' ? m.url : '')),
        filePath: m.type === 'photo' ? xMediaUrl(m.url) : signed(`/api/media/${p.id}/${i}/file`),
      })),
    });

    function pruneFailures(nowMs: number) {
      for (const [ip, record] of failures) {
        if (record.until <= nowMs) failures.delete(ip);
      }
    }

    function send(res: ServerResponse, status: number, value: unknown) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(value));
    }

    async function body(req: IncomingMessage, limit = MAX_BODY_BYTES) {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > limit) throw new Error('文件超过 50 MB，请分批导入');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    }

    async function request(req: IncomingMessage, res: ServerResponse) {
      try {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');

        const origin = req.headers.origin;
        if (origin && isAllowedOrigin(origin, req, extraOrigins)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
          res.setHeader('Access-Control-Max-Age', '600');
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://localhost');
        } catch {
          send(res, 400, { error: '请求地址格式不正确' });
          return;
        }
        const path = url.pathname;

        if (path === '/api/health') {
          send(res, 200, {
            ok: true,
            app: 'shizang',
            version: APP_VERSION,
            name: options.name ?? '拾藏资料库',
          });
          return;
        }

        if (path === '/api/pair' && req.method === 'POST') {
          const nowMs = Date.now();
          pruneFailures(nowMs);
          const ip = clientAddress(req, trustProxy);
          const record = failures.get(ip);
          if (record && record.count >= MAX_PAIR_FAILURES && record.until > nowMs) {
            send(res, 429, { error: '连接码尝试过多，请稍后再试' });
            return;
          }
          const payload = await body(req, 10000);
          if (!equal(String(payload.key ?? '').replace(/\s/g, '').toUpperCase(), pairingKey.toUpperCase())) {
            const oldCount = record && record.until > nowMs ? record.count : 0;
            failures.set(ip, { count: oldCount + 1, until: nowMs + PAIR_LOCK_MS });
            send(res, 401, { error: '连接码不正确' });
            return;
          }
          failures.delete(ip);
          const token = randomBytes(32).toString('base64url');
          const id = store.addDevice(payload.name ?? '新设备', token);
          send(res, 200, { token, deviceId: id, name: options.name ?? '拾藏资料库' });
          return;
        }

        if (path.startsWith('/api/media/')) {
          const expires = url.searchParams.get('expires') ?? '';
          const key = url.searchParams.get('key') ?? '';
          if (Number(expires) < Date.now() / 1000 || !equal(key, sign(path, expires))) {
            send(res, 401, { error: '图片链接已过期，请刷新资料库' });
            return;
          }
          const [, , , id, index, kind] = path.split('/');
          const post = store.getPost(id);
          if (!post) {
            send(res, 404, { error: '资料不存在' });
            return;
          }
          const mediaItem = index === 'avatar' ? undefined : post.media[Number(index)];
          const remote =
            index === 'avatar'
              ? post.avatar
              : kind === 'thumbnail'
                ? mediaItem?.thumbnail
                : mediaItem?.url;
          if (!remote) {
            send(res, 404, { error: '媒体不存在' });
            return;
          }
          const alternative =
            mediaItem
              ? kind === 'thumbnail'
                ? mediaItem.url
                : mediaItem.type === 'photo'
                  ? mediaItem.thumbnail
                  : ''
              : '';
          const file = mediaFiles.cached(remote) || mediaFiles.cached(alternative ?? '');
          if (!file) {
            send(res, 404, { error: '这个媒体尚未保存到资料库' });
            return;
          }
          const size = statSync(file.path).size;
          const range = req.headers.range;
          if (range && /^bytes=\d*-\d*$/.test(range)) {
            const [, startText, endText] = /bytes=(\d*)-(\d*)/.exec(range)!;
            const start = startText ? Number(startText) : Math.max(0, size - Number(endText));
            const end = endText && startText ? Math.min(size - 1, Number(endText)) : size - 1;
            if (start > end || start >= size) {
              res.writeHead(416, { 'Content-Range': `bytes */${size}` });
              res.end();
              return;
            }
            res.writeHead(206, {
              'Content-Type': file.type,
              'Content-Length': end - start + 1,
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private,max-age=86400',
            });
            createReadStream(file.path, { start, end }).pipe(res);
          } else {
            res.writeHead(200, {
              'Content-Type': file.type,
              'Content-Length': size,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private,max-age=86400',
            });
            createReadStream(file.path).pipe(res);
          }
          return;
        }

        if (path.startsWith('/api/')) {
          const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
          const device = token ? store.authorize(token) : null;
          if (!device) {
            send(res, 401, { error: '请重新连接资料库' });
            return;
          }
          const q = Object.fromEntries(url.searchParams);

          if (path === '/api/media-cache/plan' && req.method === 'POST') {
            const payload = await body(req, 100000);
            if (
              payload.originals !== true ||
              !Array.isArray(payload.ids) ||
              !payload.ids.length ||
              payload.ids.length > 1000 ||
              payload.ids.some((id: unknown) => typeof id !== 'string' || !/^\d{1,25}$/.test(id))
            ) {
              throw new Error('请选择需要手动保存的视频');
            }
            const assets = new Map<string, { id: string; index: string; kind: string; url: string }>();
            for (const row of store.getPostsMediaByIds(payload.ids)) {
              for (let i = 0; i < row.media.length; i++) {
                const item = row.media[i];
                if (item.type !== 'video' && item.type !== 'gif') continue;
                if (!item.url || mediaFiles.cached(item.url)) continue;
                try {
                  safeRemote(item.url);
                  assets.set(item.url, { id: row.id, index: String(i), kind: 'file', url: item.url });
                } catch {}
              }
            }
            send(res, 200, { assets: [...assets.values()] });
            return;
          }

          const upload = /^\/api\/media-cache\/(\d+)\/(\d+|avatar)\/(thumbnail|file)$/.exec(path);
          if (upload && req.method === 'POST') {
            const post = store.getPost(upload[1]);
            if (!post) throw new Error('资料不存在');
            const media = post.media[Number(upload[2])];
            if (upload[3] !== 'file' || !media || !['video', 'gif'].includes(media.type)) {
              throw new Error('仅支持手动保存视频');
            }
            const remote = media.url;
            if (!remote) throw new Error('媒体不存在');
            safeRemote(remote);
            const type = String(req.headers['content-type'] ?? '').split(';')[0];
            if (type !== 'video/mp4' && type !== 'video/webm') {
              throw new Error('视频文件格式不受支持');
            }
            const temporary = mediaFiles.temporaryVideo(remote);
            let size = 0;
            try {
              await pipeline(
                req,
                new Transform({
                  transform(chunk, _encoding, callback) {
                    size += chunk.length;
                    callback(size > MAX_VIDEO_BYTES ? new Error('单个媒体超过 250 MB') : null, chunk);
                  },
                }),
                createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
              );
              mediaFiles.completeVideo(temporary, remote, type, {
                id: post.id,
                author: post.author,
                index: Number(upload[2]),
              });
              send(res, 200, { ok: true, size });
            } catch (error) {
              try {
                unlinkSync(temporary);
              } catch {}
              throw error;
            }
            return;
          }

          if (path === '/api/stats') {
            send(res, 200, store.stats());
            return;
          }
          if (path === '/api/posts' && req.method === 'GET') {
            const result = store.list(q);
            send(res, 200, { ...result, items: result.items.map(decorate) });
            return;
          }
          if (path === '/api/posts' && req.method === 'PATCH') {
            const payload = await body(req);
            if (!Array.isArray(payload.ids) || typeof payload.change !== 'object' || payload.change === null) {
              throw new Error('缺少要修改的资料');
            }
            send(res, 200, store.edit(payload.ids, payload.change));
            return;
          }
          if (path.match(/^\/api\/posts\/\d+$/) && req.method === 'GET') {
            const post = store.getPost(path.split('/').at(-1)!);
            send(res, post ? 200 : 404, post ? decorate(post) : { error: '资料不存在' });
            return;
          }
          if (path === '/api/known' && req.method === 'POST') {
            const payload = await body(req);
            const ids = (payload.ids ?? []).slice(0, 1000);
            send(res, 200, {
              ids: ids.filter((id: string) =>
                payload.accountId && payload.source
                  ? store.db
                      .prepare('SELECT 1 FROM sources WHERE post_id=? AND account_id=? AND kind=? AND active=1')
                      .get(id, payload.accountId, payload.source)
                  : store.getPost(id),
              ),
            });
            return;
          }
          if (path === '/api/import' && req.method === 'POST') {
            const payload = await body(req);
            const parsed = parseImport(String(payload.content ?? ''), String(payload.filename ?? ''));
            if (!Array.isArray(parsed)) {
              send(res, 200, store.importBackup(parsed.backup));
              return;
            }
            const source: Source = payload.source === 'like' ? 'like' : 'bookmark';
            const account = { id: 'import', handle: '', name: '文件导入' };
            store.upsertAccount(account);
            let added = 0;
            for (let i = 0; i < parsed.length; i += 500) {
              added += store.ingest(parsed.slice(i, i + 500), account.id, source).added;
            }
            send(res, 200, { added, saved: parsed.length });
            return;
          }
          if (path === '/api/export' && req.method === 'GET') {
            if (q.format === 'backup') {
              send(res, 200, store.exportAll());
              return;
            }
            const items: Post[] = [];
            let page = 1;
            while (true) {
              const result = store.list({ ...q, page: String(page++), limit: '100' });
              items.push(...result.items);
              if (items.length >= result.total) break;
            }
            if (q.format === 'csv') {
              const cell = (s: unknown) => {
                const value = String(s ?? '');
                const text = /^[=+\-@\t\r']/.test(value) ? "'" + value : value;
                return '"' + text.replace(/"/g, '""') + '"';
              };
              const csv =
                '\uFEFF' +
                [
                  [
                    '推文编号',
                    '作者',
                    '用户名',
                    '发布时间',
                    '首次收录时间',
                    '正文',
                    '收藏',
                    '点赞',
                    '标签',
                    '帖子标签',
                    '文件夹',
                    '备注',
                    '已读',
                    '原文链接',
                  ],
                  ...items.map(p => [
                    p.id,
                    p.authorName,
                    p.author,
                    p.publishedAt,
                    p.firstSeenAt,
                    p.text,
                    p.sources.includes('bookmark') ? '是' : '否',
                    p.sources.includes('like') ? '是' : '否',
                    p.tags.join('、'),
                    p.hashtags.join('、'),
                    p.folder,
                    p.note,
                    p.read ? '是' : '否',
                    p.url,
                  ]),
                ]
                  .map(row => row.map(cell).join(','))
                  .join('\r\n');
              res.writeHead(200, {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="shizang.csv"',
              });
              res.end(csv);
              return;
            }
            send(res, 200, {
              format: 'shizang',
              version: 1,
              exportedAt: new Date().toISOString(),
              posts: items,
            });
            return;
          }
          if (path === '/api/jobs' && req.method === 'POST') {
            const payload = await body(req);
            if (!payload.account?.id || !['bookmark', 'like'].includes(payload.source)) {
              throw new Error('缺少同步账号或来源');
            }
            send(res, 200, {
              id: store.startJob(payload.account, payload.source, payload.mode === 'full' ? 'full' : 'recent'),
            });
            return;
          }
          const match = /^\/api\/jobs\/([\w-]+)(?:\/(batch|finish))?$/.exec(path);
          if (match) {
            const job = store.getJob(match[1]);
            if (!job) {
              send(res, 404, { error: '同步任务不存在' });
              return;
            }
            if (req.method === 'GET') {
              send(res, 200, job);
              return;
            }
            const payload = await body(req);
            if (match[2] === 'batch') {
              if (job.state !== 'running') throw new Error('任务已结束');
              if (!Array.isArray(payload.posts) || payload.posts.length > 500) {
                throw new Error('每批最多 500 条');
              }
              const result = store.ingest(payload.posts, job.account_id, job.source, job.id);
              if (typeof payload.cursor === 'string') {
                store.db.prepare('UPDATE jobs SET cursor=? WHERE id=?').run(payload.cursor, job.id);
              }
              send(res, 200, result);
              return;
            }
            if (match[2] === 'finish') {
              const state = ['complete', 'stopped', 'error', 'partial'].includes(payload.state)
                ? payload.state
                : 'partial';
              send(res, 200, store.finishJob(job.id, state, payload.verifiedEnd === true, payload.cursor, payload.message));
              return;
            }
          }
          if (path === '/api/devices' && req.method === 'GET') {
            send(res, 200, { current: device.id, devices: store.listDevices() });
            return;
          }
          if (path.startsWith('/api/devices/') && req.method === 'DELETE') {
            const targetId = path.split('/').at(-1)!;
            const removed = store.deleteDevice(targetId, device.id);
            send(res, removed ? 200 : 404, removed ? { ok: true } : { error: '设备不存在' });
            return;
          }
          if (path === '/api/connection' && req.method === 'GET') {
            send(res, 200, { name: options.name ?? '拾藏资料库', pairingKey });
            return;
          }
          if (path === '/api/connection/rotate-key' && req.method === 'POST') {
            pairingKey = generatePairingKey();
            writeFileSync(keyFile, pairingKey, { mode: 0o600 });
            failures.clear();
            send(res, 200, { name: options.name ?? '拾藏资料库', pairingKey });
            return;
          }
          send(res, 404, { error: '没有这个接口' });
          return;
        }

        if (req.method !== 'GET') {
          send(res, 405, { error: '不支持此操作' });
          return;
        }
        if (options.uiDir) {
          const root = resolve(options.uiDir);
          let filename = resolve(root, decodeURIComponent(path).replace(/^\//, ''));
          const fromRoot = relative(root, filename);
          if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
            filename = join(root, 'index.html');
          }
          if (!existsSync(filename) || statSync(filename).isDirectory()) {
            filename = join(options.uiDir, 'index.html');
          }
          if (existsSync(filename)) {
            res.writeHead(200, {
              'Content-Type': STATIC_CONTENT_TYPES[extname(filename)] ?? 'application/octet-stream',
              'Content-Security-Policy': CSP_HEADER,
            });
            createReadStream(filename).pipe(res);
            return;
          }
        }
        send(res, 404, { error: '界面文件尚未构建' });
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) {
          send(res, 400, { error: error instanceof Error ? error.message : '操作失败' });
        } else {
          res.end();
        }
      }
    }

    server = http.createServer((req, res) => {
      void request(req, res).catch(() => {
        res.destroy();
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolveListen());
    });
    const address = server.address() as import('node:net').AddressInfo;
    let closing: Promise<void> | undefined;
    return {
      server,
      store,
      videoMigration,
      port: address.port,
      pairingKey,
      createDevice(name: string) {
        const token = randomBytes(32).toString('base64url');
        store.addDevice(name, token);
        return token;
      },
      close: () =>
        (closing ??= new Promise<void>((resolveClose, rejectClose) =>
          server.close(() => {
            try {
              store.close();
              resolveClose();
            } catch (error) {
              rejectClose(error);
            }
          }),
        )),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

function safeRemote(raw: string) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || !(u.hostname === 'twimg.com' || u.hostname.endsWith('.twimg.com')) || u.username || u.password) {
    throw new Error('媒体地址不受支持');
  }
  return u;
}
