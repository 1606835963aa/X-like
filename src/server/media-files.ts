import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

type VideoType = 'video/mp4' | 'video/webm';
export type VideoIdentity = { id: string; author: string; index: number };
type VideoRecord = { type: VideoType; url: string; file: string };
type CachedFile = { path: string; type: string };
const digest = (url: string) => createHash('sha256').update(url).digest('hex');
const isVideo = (type: unknown): type is VideoType => type === 'video/mp4' || type === 'video/webm';
const regularFile = (file: string) => { try { return lstatSync(file).isFile(); } catch { return false; } };

function sameContents(a: string, b: string) {
  if (lstatSync(a).size !== lstatSync(b).size) return false;
  const first = openSync(a, 'r');
  try {
    const second = openSync(b, 'r');
    try {
      const left = Buffer.alloc(65536), right = Buffer.alloc(65536);
      for (;;) {
        const count = readSync(first, left, 0, left.length, null);
        const other = readSync(second, right, 0, right.length, null);
        if (count !== other || !left.subarray(0, count).equals(right.subarray(0, other))) return false;
        if (!count) return true;
      }
    } finally { closeSync(second); }
  } finally { closeSync(first); }
}

export class MediaFiles {
  readonly mediaDirectory: string;
  readonly videoDirectory: string;
  readonly videoIndexDirectory: string;

  constructor(dataDirectory: string) {
    this.mediaDirectory = join(dataDirectory, 'media');
    this.videoDirectory = join(dataDirectory, 'videos');
    this.videoIndexDirectory = join(this.mediaDirectory, '.video-index');
    mkdirSync(this.mediaDirectory, { recursive: true });
    mkdirSync(this.videoDirectory, { recursive: true, mode: 0o700 });
  }

  private indexPath(url: string) { return join(this.videoIndexDirectory, digest(url) + '.json'); }

  private savedVideo(url: string): CachedFile | null {
    try {
      const record: VideoRecord = JSON.parse(readFileSync(this.indexPath(url), 'utf8'));
      if (record.url !== url || !isVideo(record.type) || typeof record.file !== 'string' || basename(record.file) !== record.file || /[\\/]/.test(record.file)) return null;
      if (!record.file.endsWith(record.type === 'video/mp4' ? '.mp4' : '.webm')) return null;
      const file = join(this.videoDirectory, record.file);
      return regularFile(file) ? { path: file, type: record.type } : null;
    } catch { return null; }
  }

  cached(url: string): CachedFile | null {
    if (!url) return null;
    const video = this.savedVideo(url);
    if (video) return video;
    const file = join(this.mediaDirectory, digest(url));
    if (!regularFile(file) || !regularFile(file + '.json')) return null;
    try {
      const meta = JSON.parse(readFileSync(file + '.json', 'utf8'));
      return typeof meta.type === 'string' ? { path: file, type: meta.type } : null;
    } catch { return null; }
  }

  private filename(url: string, type: VideoType, identity?: VideoIdentity) {
    const hash = digest(url);
    const author = identity?.author.normalize('NFKC').replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 32) || 'video';
    const id = identity?.id.replace(/\D/g, '').slice(0, 25);
    const label = id ? `${author}_${id}_${identity!.index + 1}` : 'video';
    return `${label}_${hash.slice(0, 12)}.${type === 'video/mp4' ? 'mp4' : 'webm'}`;
  }

  private writeIndex(url: string, type: VideoType, file: string) {
    mkdirSync(this.videoIndexDirectory, { recursive: true, mode: 0o700 });
    const target = this.indexPath(url), temporary = target + '.' + randomBytes(6).toString('hex') + '.part';
    try {
      writeFileSync(temporary, JSON.stringify({ type, url, file }), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, target);
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }

  temporaryVideo(url: string) {
    mkdirSync(this.videoIndexDirectory, { recursive: true, mode: 0o700 });
    return join(this.videoIndexDirectory, digest(url) + '.' + randomBytes(6).toString('hex') + '.part');
  }

  completeVideo(temporary: string, url: string, type: VideoType, identity: VideoIdentity) {
    const cached = this.savedVideo(url);
    if (cached) { unlinkSync(temporary); return cached.path; }
    const filename = this.filename(url, type, identity), target = join(this.videoDirectory, filename);
    if (existsSync(target)) throw new Error('同名视频文件已存在，未覆盖，请检查视频目录');
    this.writeIndex(url, type, filename);
    try { renameSync(temporary, target); }
    catch (error) { if (!existsSync(target)) unlinkSync(this.indexPath(url)); throw error; }
    return target;
  }

  migrateVideos(identities: Map<string, VideoIdentity>) {
    let moved = 0, failed = 0;
    for (const entry of readdirSync(this.mediaDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const oldMetadata = join(this.mediaDirectory, entry.name);
      let record: { type: unknown; url: unknown };
      try { record = JSON.parse(readFileSync(oldMetadata, 'utf8')); } catch { continue; }
      if (!isVideo(record.type) || typeof record.url !== 'string' || digest(record.url) + '.json' !== entry.name) continue;
      const original = join(this.mediaDirectory, entry.name.slice(0, -5));
      try {
        const cached = this.savedVideo(record.url);
        if (cached) {
          if (regularFile(original)) {
            if (!sameContents(original, cached.path)) throw new Error('视频内容不一致');
            unlinkSync(original);
          }
          unlinkSync(oldMetadata); moved++; continue;
        }
        if (!regularFile(original)) continue;
        const filename = this.filename(record.url, record.type, identities.get(record.url));
        const target = join(this.videoDirectory, filename);
        if (existsSync(target)) throw new Error('视频文件已存在');
        this.writeIndex(record.url, record.type, filename);
        try { renameSync(original, target); }
        catch (error) { if (!existsSync(target)) unlinkSync(this.indexPath(record.url)); throw error; }
        unlinkSync(oldMetadata); moved++;
      } catch { failed++; }
    }
    return { moved, failed };
  }
}
