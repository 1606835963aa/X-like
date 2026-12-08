import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { MediaFiles } from '../src/server/media-files';
import { Store } from '../src/server/store';
import { startService } from '../src/server/service';

mkdirSync('tmp', { recursive: true });
const url = 'https://video.twimg.com/saved-video.mp4';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = { id: '1001', author: 'demo', index: 0 };
const fixture = () => mkdtempSync(resolve('tmp/video-files-'));
function legacy(directory: string, source: string, type: string, contents: string) {
  const media = join(directory, 'media'); mkdirSync(media, { recursive: true });
  const file = join(media, hash(source));
  writeFileSync(file, contents);
  writeFileSync(file + '.json', JSON.stringify({ type, url: source }));
  return file;
}

test('旧视频自动移入独立目录，旧图片保持原样，迁移及重启后仍可分段播放', async () => {
  const directory = fixture();
  const db = new Store(join(directory, 'library.sqlite'));
  db.ingest([{ ...identity, authorName: '演示', text: '已保存', publishedAt: null, url: 'https://x.com/demo/status/1001', media: [{ type: 'video', url, thumbnail: '' }] }], 'demo', 'bookmark');
  db.close();
  const oldVideo = legacy(directory, url, 'video/mp4', 'saved-video-data');
  const oldImage = legacy(directory, 'https://pbs.twimg.com/old-image.jpg', 'image/jpeg', 'old-image-data');
  legacy(directory, 'https://video.twimg.com/unlisted.webm', 'video/webm', 'unlisted-video');
  const imageBefore = readFileSync(oldImage), imageMetaBefore = readFileSync(oldImage + '.json');
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    service = await startService({ dataDir: directory });
    assert.deepEqual(service.videoMigration, { moved: 2, failed: 0 });
    const videos = readdirSync(join(directory, 'videos'));
    assert.equal(videos.length, 2);
    assert.ok(videos.some(name => /^demo_1001_1_[a-f0-9]{12}\.mp4$/.test(name)));
    assert.ok(videos.some(name => name.endsWith('.webm')));
    assert.equal(existsSync(oldVideo), false); assert.equal(existsSync(oldVideo + '.json'), false);
    assert.deepEqual(readFileSync(oldImage), imageBefore); assert.deepEqual(readFileSync(oldImage + '.json'), imageMetaBefore);
    for (let attempt = 0; attempt < 2; attempt++) {
      const active: Awaited<ReturnType<typeof startService>> = service!;
      const base: string = `http://127.0.0.1:${active.port}`;
      const headers = { Authorization: 'Bearer ' + active.createDevice('迁移检查') };
      const post = await (await fetch(base + '/api/posts/1001', { headers })).json();
      assert.equal(post.media[0].cachedOriginal, true);
      const result = await fetch(base + post.media[0].filePath, { headers: { Range: 'bytes=6-10' } });
      assert.equal(result.status, 206); assert.equal(await result.text(), 'video');
      await active.close(); service = undefined;
      if (!attempt) { service = await startService({ dataDir: directory }); assert.deepEqual(service.videoMigration, { moved: 0, failed: 0 }); }
    }
    assert.deepEqual(readdirSync(join(directory, 'videos')), videos);
  } finally { await service?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('迁移保留同名但内容不同的文件，旧视频仍可读取；中断状态可重试', () => {
  const directory = fixture();
  try {
    const file = legacy(directory, url, 'video/mp4', 'original-video');
    const files = new MediaFiles(directory), identities = new Map([[url, identity]]);
    assert.deepEqual(files.migrateVideos(identities), { moved: 1, failed: 0 });
    const migrated = files.cached(url)!;
    const record = readFileSync(join(files.videoIndexDirectory, hash(url) + '.json'));
    legacy(directory, url, 'video/mp4', 'original-video');
    assert.deepEqual(files.migrateVideos(identities), { moved: 1, failed: 0 });
    assert.equal(existsSync(file), false); assert.equal(readFileSync(migrated.path, 'utf8'), 'original-video');
    legacy(directory, url, 'video/mp4', 'original-video');
    rmSync(join(files.videoIndexDirectory, hash(url) + '.json'));
    writeFileSync(migrated.path, 'another-file');
    assert.deepEqual(files.migrateVideos(identities), { moved: 0, failed: 1 });
    assert.equal(readFileSync(migrated.path, 'utf8'), 'another-file');
    assert.equal(readFileSync(file, 'utf8'), 'original-video');
    assert.equal(files.cached(url)!.path, file);
    rmSync(migrated.path);
    writeFileSync(join(files.videoIndexDirectory, hash(url) + '.json'), record);
    assert.equal(files.cached(url)!.path, file);
    assert.deepEqual(files.migrateVideos(identities), { moved: 1, failed: 0 });
    assert.equal(readFileSync(files.cached(url)!.path, 'utf8'), 'original-video');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('视频索引拒绝目录逃逸，损坏的旧信息不会阻止其他视频迁移', () => {
  const directory = fixture();
  try {
    const files = new MediaFiles(directory);
    mkdirSync(files.videoIndexDirectory, { recursive: true });
    writeFileSync(join(directory, 'private.mp4'), 'private-content');
    writeFileSync(join(files.videoIndexDirectory, hash(url) + '.json'), JSON.stringify({ type: 'video/mp4', url, file: '../private.mp4' }));
    assert.equal(files.cached(url), null);
    writeFileSync(join(files.mediaDirectory, 'a'.repeat(64) + '.json'), '{broken');
    legacy(directory, url, 'video/mp4', 'video-data');
    assert.deepEqual(files.migrateVideos(new Map([[url, identity]])), { moved: 1, failed: 0 });
    assert.equal(readFileSync(files.cached(url)!.path, 'utf8'), 'video-data');
    assert.equal(readFileSync(join(directory, 'private.mp4'), 'utf8'), 'private-content');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
