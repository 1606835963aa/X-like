import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type {
  Account,
  Author,
  DeviceInfo,
  Media,
  Post,
  PostInput,
  PostPatch,
  PostQuote,
  Query,
  Source,
  Stats,
  SyncJob,
} from '../shared/types';
import { extractHashtags, mergeTags, tagKey } from '../shared/hashtags';
import { authorId } from '../shared/directory';
import { DATABASE_VERSION, DatabaseRecoveryError, snapshotBeforeUpgrade } from './database-recovery';

const SEARCH_TEXT_VERSION = '2';
const SQL_BATCH_SIZE = 500;

const now = () => new Date().toISOString();
const clean = (v: unknown, max = 50000) => (typeof v === 'string' ? v.slice(0, max) : '');
const norm = (v: string) => v.normalize('NFKC').toLocaleLowerCase();

type PostRow = {
  id: string;
  text: string;
  author: string;
  author_name: string;
  avatar: string;
  published_at: string | null;
  url: string;
  media: string;
  quote: string | null;
  metrics: string;
  first_seen_at: string;
  updated_at: string;
  note: string;
  tags: string;
  hashtags: string;
  folder: string;
  is_read: number;
  pinned: number;
  archived: number;
};

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function buildSearchText(row: {
  text: string;
  author: string;
  author_name: string;
  note: string;
  tags: string;
  hashtags: string;
  folder: string;
  quote: string | null;
}): string {
  const tags = parseJson<unknown[]>(row.tags, []).filter((item): item is string => typeof item === 'string');
  const hashtags = parseJson<unknown[]>(row.hashtags, []).filter((item): item is string => typeof item === 'string');
  const quote = parseJson<Partial<PostQuote> | null>(row.quote, null);
  return norm(
    [
      row.text,
      row.author,
      row.author_name,
      row.note,
      ...tags,
      ...hashtags,
      row.folder,
      quote?.text,
      quote?.author,
      quote?.authorName,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

export class Store {
  db: DatabaseSync;
  upgradeBackup?: string;
  private statsCache: Stats | null = null;

  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
      if (version > DATABASE_VERSION) {
        throw new DatabaseRecoveryError('资料库由更新版本创建，请使用较新的拾藏打开。', 'DATABASE_TOO_NEW');
      }
      const hasPosts = !!this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='posts'")
        .get();
      if (filename !== ':memory:' && hasPosts && version < DATABASE_VERSION) {
        this.upgradeBackup = snapshotBeforeUpgrade(this.db, filename);
      }

      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS posts (
          id TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          author TEXT NOT NULL,
          author_name TEXT NOT NULL,
          avatar TEXT NOT NULL DEFAULT '',
          published_at TEXT,
          url TEXT NOT NULL,
          media TEXT NOT NULL DEFAULT '[]',
          quote TEXT,
          metrics TEXT NOT NULL DEFAULT '{}',
          first_seen_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '[]',
          folder TEXT NOT NULL DEFAULT '',
          is_read INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          search_text TEXT NOT NULL DEFAULT '',
          hashtags TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY,
          handle TEXT NOT NULL,
          name TEXT NOT NULL,
          avatar TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS sources (
          post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
          account_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('bookmark','like')),
          active INTEGER NOT NULL DEFAULT 1,
          seen_job TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY(post_id, account_id, kind)
        );
        CREATE INDEX IF NOT EXISTS sources_account_kind ON sources(account_id, kind, active);
        CREATE INDEX IF NOT EXISTS posts_published ON posts(published_at);
        CREATE INDEX IF NOT EXISTS posts_saved ON posts(first_seen_at);
        CREATE INDEX IF NOT EXISTS posts_archived_published ON posts(archived, published_at DESC);
        CREATE INDEX IF NOT EXISTS posts_archived_saved ON posts(archived, first_seen_at DESC);
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          source TEXT NOT NULL,
          mode TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'running',
          started_at TEXT NOT NULL,
          ended_at TEXT,
          count INTEGER NOT NULL DEFAULT 0,
          cursor TEXT,
          message TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          created_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );`);

      this.db.function('tag_key', { deterministic: true }, value => tagKey(value));
      this.db.function('author_key', { deterministic: true }, (handle, name) => authorId(handle, name));
      this.db.function('shuffle_key', { deterministic: true }, (id, seed) =>
        createHash('sha256').update(String(seed)).update('\0').update(String(id)).digest('hex'),
      );

      let rebuiltSearch = false;
      if (version < DATABASE_VERSION) {
        if (!this.db.prepare('PRAGMA table_info(posts)').all().some(column => column.name === 'hashtags')) {
          this.db.exec("ALTER TABLE posts ADD COLUMN hashtags TEXT NOT NULL DEFAULT '[]'");
        }
        const updateHashtags = this.db.prepare('UPDATE posts SET hashtags=? WHERE id=?');
        for (const row of this.db.prepare('SELECT id, text, hashtags FROM posts').all() as {
          id: string;
          text: string;
          hashtags: string;
        }[]) {
          updateHashtags.run(JSON.stringify(extractHashtags(row.text, parseJson(row.hashtags, []))), row.id);
          this.updateSearch(row.id);
        }
        rebuiltSearch = true;
        this.db.exec(`PRAGMA user_version=${DATABASE_VERSION}`);
      }

      if (this.setting('search_text_version') !== SEARCH_TEXT_VERSION) {
        if (!rebuiltSearch) {
          const updateSearchStmt = this.db.prepare('UPDATE posts SET search_text=? WHERE id=?');
          for (const row of this.db
            .prepare('SELECT id, text, author, author_name, note, tags, hashtags, folder, quote FROM posts')
            .all() as PostRow[]) {
            updateSearchStmt.run(buildSearchText(row), row.id);
          }
        }
        this.setSetting('search_text_version', SEARCH_TEXT_VERSION);
      }

      this.db
        .prepare("UPDATE jobs SET state='interrupted', ended_at=?, message='服务已重新启动，已收录内容保留' WHERE state='running'")
        .run(now());
      this.db.exec('COMMIT');
    } catch (cause) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      this.db.close();
      if (cause instanceof DatabaseRecoveryError) throw cause;
      if (this.upgradeBackup) {
        throw new DatabaseRecoveryError(
          '资料库升级未完成，原资料已回滚。可重试或从升级前备份恢复。',
          'DATABASE_MIGRATION_FAILED',
          this.upgradeBackup,
          { cause },
        );
      }
      throw cause;
    }
  }

  private invalidateStats() {
    this.statsCache = null;
  }

  close() {
    this.statsCache = null;
    this.db.close();
  }

  setting(key: string) {
    return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value as string | undefined;
  }

  setSetting(key: string, value: string) {
    this.db
      .prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }

  addDevice(name: string, token: string) {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO devices VALUES (?,?,?,?,?)')
      .run(id, clean(name, 80) || '新设备', createHash('sha256').update(token).digest('hex'), now(), now());
    return id;
  }

  listDevices(): DeviceInfo[] {
    return this.db
      .prepare('SELECT id, name, created_at, last_seen_at FROM devices ORDER BY last_seen_at DESC')
      .all() as DeviceInfo[];
  }

  deleteDevice(id: string, currentDeviceId?: string): boolean {
    if (currentDeviceId && id === currentDeviceId) {
      throw new Error('不能移除当前正在使用的设备');
    }
    const result = this.db.prepare('DELETE FROM devices WHERE id=?').run(id);
    return Number(result.changes) > 0;
  }

  authorize(token: string) {
    const hash = createHash('sha256').update(token).digest('hex');
    const device = this.db.prepare('SELECT id, name FROM devices WHERE token_hash=?').get(hash) as
      | { id: string; name: string }
      | undefined;
    if (device) {
      this.db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(now(), device.id);
    }
    return device;
  }

  upsertAccount(account: Account) {
    this.db
      .prepare(
        'INSERT INTO accounts VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET handle=excluded.handle, name=excluded.name, avatar=excluded.avatar',
      )
      .run(clean(account.id, 100), clean(account.handle, 100), clean(account.name, 200), clean(account.avatar, 2000));
    this.invalidateStats();
  }

  startJob(account: Account, source: Source, mode: string) {
    this.upsertAccount(account);
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO jobs(id, account_id, source, mode, started_at) VALUES (?,?,?,?,?)')
      .run(id, account.id, source, mode, now());
    this.invalidateStats();
    return id;
  }

  private ingestRows(inputs: PostInput[], accountId: string, source: Source, jobId = '') {
    let added = 0;
    const ids: string[] = [];
    const selectPost = this.db.prepare('SELECT * FROM posts WHERE id=?');
    const insertPost = this.db.prepare(
      'INSERT INTO posts(id, text, author, author_name, avatar, published_at, url, media, quote, metrics, first_seen_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const updatePost = this.db.prepare(
      'UPDATE posts SET text=?, author=?, author_name=?, avatar=?, published_at=?, url=?, media=?, quote=?, metrics=?, updated_at=? WHERE id=?',
    );
    const updateHashtags = this.db.prepare('UPDATE posts SET hashtags=? WHERE id=?');
    const upsertSource = this.db.prepare(
      'INSERT INTO sources(post_id, account_id, kind, active, seen_job, updated_at) VALUES (?,?,?,1,?,?) ON CONFLICT(post_id, account_id, kind) DO UPDATE SET active=1, seen_job=excluded.seen_job, updated_at=excluded.updated_at',
    );

    for (const input of inputs) {
      if (!/^\d{1,25}$/.test(input.id)) throw new Error('推文编号格式不正确');
      if (!input.url?.match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//)) {
        throw new Error('只支持 X 推文链接');
      }
      const exists = selectPost.get(input.id) as PostRow | undefined;
      const text = clean(input.text);
      const author = clean(input.author, 100).replace(/^@/, '');
      const name = clean(input.authorName, 200) || author;
      const media = (Array.isArray(input.media) ? input.media : [])
        .slice(0, 30)
        .filter(m => ['photo', 'video', 'gif'].includes(m.type))
        .map(m => ({ type: m.type, url: clean(m.url, 4000), thumbnail: clean(m.thumbnail, 4000) }));
      const published =
        input.publishedAt && Number.isFinite(Date.parse(input.publishedAt))
          ? new Date(input.publishedAt).toISOString()
          : null;
      const quote = input.quote
        ? JSON.stringify({
            id: clean(input.quote.id, 25),
            text: clean(input.quote.text),
            author: clean(input.quote.author, 100),
            authorName: clean(input.quote.authorName, 200),
          })
        : null;
      const timestamp = now();

      if (!exists) {
        insertPost.run(
          input.id,
          text,
          author,
          name,
          clean(input.avatar, 4000),
          published,
          input.url,
          JSON.stringify(media),
          quote,
          JSON.stringify(input.metrics ?? {}),
          timestamp,
          timestamp,
        );
        added++;
      } else {
        updatePost.run(
          text || exists.text,
          author || exists.author,
          name || exists.author_name,
          clean(input.avatar, 4000) || exists.avatar,
          published || exists.published_at,
          input.url,
          media.length ? JSON.stringify(media) : exists.media,
          quote || exists.quote,
          JSON.stringify(input.metrics ?? parseJson(exists.metrics, {})),
          timestamp,
          input.id,
        );
      }

      const hashtags = extractHashtags(
        text || exists?.text || '',
        input.hashtags ?? (text && text !== exists?.text ? [] : parseJson(exists?.hashtags, [])),
      );
      updateHashtags.run(JSON.stringify(hashtags), input.id);
      upsertSource.run(input.id, accountId, source, jobId, timestamp);
      this.updateSearch(input.id);
      ids.push(input.id);
    }

    if (jobId) {
      this.db
        .prepare("UPDATE jobs SET count=(SELECT COUNT(*) FROM sources WHERE seen_job=?) WHERE id=? AND state='running'")
        .run(jobId, jobId);
    }
    return { added, saved: ids.length, ids };
  }

  ingest(inputs: PostInput[], accountId: string, source: Source, jobId = '') {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.ingestRows(inputs, accountId, source, jobId);
      this.db.exec('COMMIT');
      this.invalidateStats();
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private updateSearch(id: string) {
    const row = this.db
      .prepare('SELECT text, author, author_name, note, tags, hashtags, folder, quote FROM posts WHERE id=?')
      .get(id) as PostRow | undefined;
    if (!row) return;
    this.db.prepare('UPDATE posts SET search_text=? WHERE id=?').run(buildSearchText(row), id);
  }

  finishJob(id: string, state: string, verifiedEnd: boolean, cursor?: string, message = '') {
    const job = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as SyncJob | undefined;
    if (!job || job.state !== 'running') throw new Error('同步任务不存在或已结束');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (state === 'complete' && verifiedEnd && job.mode === 'full') {
        this.db
          .prepare('UPDATE sources SET active=0, updated_at=? WHERE account_id=? AND kind=? AND seen_job<>?')
          .run(now(), job.account_id, job.source, id);
      }
      this.db
        .prepare('UPDATE jobs SET state=?, ended_at=?, cursor=?, message=? WHERE id=?')
        .run(state, now(), cursor ?? null, clean(message, 1000), id);
      this.db.exec('COMMIT');
      this.invalidateStats();
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as SyncJob;
  }

  getJob(id: string) {
    return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as SyncJob | undefined;
  }

  private toPost(row: PostRow, edges: { kind: Source; account_id: string }[]): Post {
    return {
      id: row.id,
      text: row.text,
      author: row.author,
      authorName: row.author_name,
      avatar: row.avatar,
      publishedAt: row.published_at,
      url: row.url,
      media: parseJson<Media[]>(row.media, []),
      quote: row.quote ? parseJson<PostQuote | undefined>(row.quote, undefined) : undefined,
      metrics: parseJson(row.metrics, {}),
      firstSeenAt: row.first_seen_at,
      updatedAt: row.updated_at,
      note: row.note,
      tags: parseJson<string[]>(row.tags, []),
      hashtags: parseJson<string[]>(row.hashtags, []),
      folder: row.folder,
      read: !!row.is_read,
      pinned: !!row.pinned,
      archived: !!row.archived,
      sources: [...new Set(edges.map(edge => edge.kind))],
      accountIds: [...new Set(edges.map(edge => edge.account_id))],
    };
  }

  private hydrateRows(rows: PostRow[]): Post[] {
    if (!rows.length) return [];
    const edgesByPost = new Map<string, { kind: Source; account_id: string }[]>();
    for (let i = 0; i < rows.length; i += SQL_BATCH_SIZE) {
      const batchIds = rows.slice(i, i + SQL_BATCH_SIZE).map(row => row.id);
      const placeholders = batchIds.map(() => '?').join(',');
      const edges = this.db
        .prepare(`SELECT post_id, kind, account_id FROM sources WHERE active=1 AND post_id IN (${placeholders})`)
        .all(...batchIds) as { post_id: string; kind: Source; account_id: string }[];
      for (const edge of edges) {
        const list = edgesByPost.get(edge.post_id);
        if (list) list.push(edge);
        else edgesByPost.set(edge.post_id, [edge]);
      }
    }
    return rows.map(row => this.toPost(row, edgesByPost.get(row.id) ?? []));
  }

  getPost(id: string): Post | null {
    const row = this.db.prepare('SELECT * FROM posts WHERE id=?').get(id) as PostRow | undefined;
    if (!row) return null;
    const edges = this.db
      .prepare('SELECT kind, account_id FROM sources WHERE post_id=? AND active=1')
      .all(row.id) as { kind: Source; account_id: string }[];
    return this.toPost(row, edges);
  }

  getPostsMediaByIds(ids: string[]): { id: string; media: Media[]; avatar: string }[] {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const results: { id: string; media: Media[]; avatar: string }[] = [];
    for (let i = 0; i < unique.length; i += SQL_BATCH_SIZE) {
      const batch = unique.slice(i, i + SQL_BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id, media, avatar FROM posts WHERE id IN (${placeholders})`)
        .all(...batch) as { id: string; media: string; avatar: string }[];
      for (const row of rows) {
        results.push({ id: row.id, media: parseJson<Media[]>(row.media, []), avatar: row.avatar });
      }
    }
    return results;
  }

  list(q: Query) {
    const where: string[] = ['p.archived=?'];
    const values: (string | number)[] = [q.archived === 'true' ? 1 : 0];
    const tagged =
      'EXISTS(SELECT 1 FROM json_each(p.tags) t WHERE tag_key(t.value)=? UNION ALL SELECT 1 FROM json_each(p.hashtags) h WHERE tag_key(h.value)=?)';

    for (const word of norm(clean(q.q, 500)).split(/\s+/).filter(Boolean)) {
      if (word.startsWith('#') && word.length > 1) {
        where.push(tagged);
        values.push(tagKey(word), tagKey(word));
      } else {
        where.push('instr(p.search_text,?)>0');
        values.push(word);
      }
    }
    if (q.source === 'both') {
      where.push(
        "EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.kind='bookmark') AND EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.kind='like')",
      );
    } else if (q.source === 'bookmark' || q.source === 'like') {
      where.push('EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.kind=?)');
      values.push(q.source);
    }
    if (q.account) {
      where.push('EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.account_id=?)');
      values.push(q.account);
    }
    if (q.media && q.media !== 'all') {
      if (q.media === 'text') {
        where.push('json_array_length(p.media)=0');
      } else if (q.media === 'video') {
        where.push("EXISTS(SELECT 1 FROM json_each(p.media) m WHERE json_extract(m.value,'$.type') IN ('video','gif'))");
      } else if (['photo', 'gif'].includes(q.media)) {
        where.push("EXISTS(SELECT 1 FROM json_each(p.media) m WHERE json_extract(m.value,'$.type')=?)");
        values.push(q.media);
      }
    }
    if (q.tag) {
      where.push(tagged);
      values.push(tagKey(q.tag), tagKey(q.tag));
    }
    if (q.folder) {
      where.push('p.folder=?');
      values.push(q.folder);
    }
    if (q.author) {
      where.push("instr(lower(p.author || ' ' || p.author_name),?)>0");
      values.push(q.author.toLowerCase());
    }
    if (q.authorId) {
      where.push('author_key(p.author,p.author_name)=?');
      values.push(clean(q.authorId, 1000));
    }
    if (q.read === 'true' || q.read === 'false') {
      where.push('p.is_read=?');
      values.push(q.read === 'true' ? 1 : 0);
    }
    if (q.pinned === 'true') where.push('p.pinned=1');

    const dateColumn = q.dateField === 'saved' ? 'p.first_seen_at' : 'p.published_at';
    if (q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) {
      where.push(`${dateColumn}>=?`);
      values.push(q.from + 'T00:00:00.000Z');
    }
    if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) {
      where.push(`${dateColumn}<?`);
      values.push(new Date(Date.parse(q.to + 'T00:00:00Z') + 86400000).toISOString());
    }

    const clause = where.join(' AND ');
    const total = Number(this.db.prepare(`SELECT COUNT(*) n FROM posts p WHERE ${clause}`).get(...values)!.n);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 48));
    const page = Math.max(1, Number(q.page) || 1);
    const order =
      (
        {
          saved: 'p.first_seen_at DESC',
          newest: 'p.published_at DESC',
          oldest: 'p.published_at ASC',
          author: 'p.author ASC',
          likes: "json_extract(p.metrics,'$.likes') DESC",
        } as Record<string, string>
      )[q.sort ?? 'saved'] ?? 'p.first_seen_at DESC';
    const ordering = q.sort === 'random' ? 'shuffle_key(p.id,?), p.id DESC' : `p.pinned DESC, ${order}, p.id DESC`;
    if (q.sort === 'random') values.push(clean(q.seed, 128) || 'shizang');

    const rows = this.db
      .prepare(`SELECT p.* FROM posts p WHERE ${clause} ORDER BY ${ordering} LIMIT ? OFFSET ?`)
      .all(...values, limit, (page - 1) * limit) as PostRow[];
    return { items: this.hydrateRows(rows), total, page, pages: Math.ceil(total / limit) };
  }

  private editRows(ids: string[], change: PostPatch) {
    let updated = 0;
    const selectTags = this.db.prepare('SELECT tags FROM posts WHERE id=?');
    const updateNote = this.db.prepare('UPDATE posts SET note=? WHERE id=?');
    const updateFolder = this.db.prepare('UPDATE posts SET folder=? WHERE id=?');
    const updateTags = this.db.prepare('UPDATE posts SET tags=? WHERE id=?');
    const updateRead = this.db.prepare('UPDATE posts SET is_read=? WHERE id=?');
    const updatePinned = this.db.prepare('UPDATE posts SET pinned=? WHERE id=?');
    const updateArchived = this.db.prepare('UPDATE posts SET archived=? WHERE id=?');

    for (const id of [...new Set(ids)].slice(0, 2000)) {
      const existing = selectTags.get(id) as { tags: string } | undefined;
      if (!existing) continue;
      if (typeof change.note === 'string') updateNote.run(clean(change.note, 30000), id);
      if (typeof change.folder === 'string') updateFolder.run(clean(change.folder.trim(), 100), id);
      let currentTags = parseJson<string[]>(existing.tags, []);
      if (Array.isArray(change.tags)) {
        currentTags = [...new Set(change.tags.map(x => clean(x, 80).trim()).filter(Boolean))].slice(0, 100);
        updateTags.run(JSON.stringify(currentTags), id);
      }
      if (typeof change.read === 'boolean') updateRead.run(change.read ? 1 : 0, id);
      if (typeof change.pinned === 'boolean') updatePinned.run(change.pinned ? 1 : 0, id);
      if (typeof change.archived === 'boolean') updateArchived.run(change.archived ? 1 : 0, id);
      if (Array.isArray(change.addTags)) {
        const merged = [
          ...new Set([...currentTags, ...change.addTags.map(x => clean(x, 80).trim()).filter(Boolean)]),
        ].slice(0, 100);
        updateTags.run(JSON.stringify(merged), id);
      }
      this.updateSearch(id);
      updated++;
    }
    return { updated };
  }

  edit(ids: string[], change: PostPatch) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.editRows(ids, change);
      this.db.exec('COMMIT');
      this.invalidateStats();
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  stats(): Stats {
    if (this.statsCache) return structuredClone(this.statsCache);

    let total = 0;
    let bookmarks = 0;
    let likes = 0;
    let unread = 0;
    let pinned = 0;
    let archived = 0;
    let photos = 0;
    let videos = 0;

    const tagCounts = new Map<string, { name: string; count: number }>();
    const authorCounts = new Map<string, Author>();
    const folderCounts = new Map<string, number>();

    const rows = this.db
      .prepare(
        `SELECT p.archived, p.is_read, p.pinned, p.author, p.author_name, p.avatar, p.media, p.tags, p.hashtags, p.folder,
          EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.kind='bookmark') AS bookmarked,
          EXISTS(SELECT 1 FROM sources s WHERE s.post_id=p.id AND s.active=1 AND s.kind='like') AS liked
        FROM posts p
        ORDER BY p.updated_at DESC, p.id DESC`,
      )
      .all() as {
      archived: number;
      is_read: number;
      pinned: number;
      author: string;
      author_name: string;
      avatar: string;
      media: string;
      tags: string;
      hashtags: string;
      folder: string;
      bookmarked: number;
      liked: number;
    }[];

    for (const row of rows) {
      if (row.archived) {
        archived++;
        continue;
      }
      total++;
      const isBookmarked = Number(row.bookmarked);
      const isLiked = Number(row.liked);
      bookmarks += isBookmarked;
      likes += isLiked;
      if (!row.is_read) unread++;
      if (row.pinned) pinned++;

      const media = parseJson<Media[]>(row.media, []);
      let hasPhoto = false;
      let hasVideo = false;
      for (const item of media) {
        if (item.type === 'photo') hasPhoto = true;
        if (item.type === 'video' || item.type === 'gif') hasVideo = true;
      }
      if (hasPhoto) photos++;
      if (hasVideo) videos++;

      for (const name of mergeTags(parseJson(row.tags, []), parseJson(row.hashtags, []))) {
        const key = tagKey(name);
        const previous = tagCounts.get(key);
        if (previous) previous.count++;
        else tagCounts.set(key, { name, count: 1 });
      }

      const id = authorId(row.author, row.author_name);
      let author = authorCounts.get(id);
      if (!author) {
        author = {
          id,
          handle: String(row.author),
          name: String(row.author_name || row.author || '未知作者'),
          avatar: String(row.avatar),
          count: 0,
          videos: 0,
          bookmarks: 0,
          likes: 0,
        };
        authorCounts.set(id, author);
      }
      author.count++;
      author.bookmarks += isBookmarked;
      author.likes += isLiked;
      if (hasVideo) author.videos++;

      if (row.folder) {
        folderCounts.set(row.folder, (folderCounts.get(row.folder) ?? 0) + 1);
      }
    }

    const tags = [...tagCounts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
    const authors = [...authorCounts.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'),
    );
    const folders = [...folderCounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, count]) => ({ name, count }));

    const result: Stats = {
      total,
      bookmarks,
      likes,
      unread,
      pinned,
      archived,
      photos,
      videos,
      tags,
      authors,
      folders,
      accounts: this.db.prepare('SELECT * FROM accounts').all() as Account[],
      lastSync: (this.db.prepare('SELECT * FROM jobs ORDER BY started_at DESC LIMIT 1').get() as SyncJob | undefined) ?? null,
    };

    this.statsCache = result;
    return structuredClone(result);
  }

  exportAll() {
    const rows = this.db.prepare('SELECT * FROM posts ORDER BY first_seen_at DESC').all() as PostRow[];
    return {
      format: 'shizang',
      version: 1,
      exportedAt: now(),
      posts: this.hydrateRows(rows),
      accounts: this.db.prepare('SELECT * FROM accounts').all(),
      sourceEdges: this.db.prepare('SELECT * FROM sources').all(),
    };
  }

  importBackup(backup: any) {
    if (backup.format !== 'shizang' || backup.version !== 1 || !Array.isArray(backup.posts)) {
      throw new Error('不支持这个备份格式');
    }
    const account: Account = { id: 'import', handle: '', name: '文件导入' };
    let added = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'INSERT INTO accounts VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET handle=excluded.handle, name=excluded.name, avatar=excluded.avatar',
        )
        .run(account.id, account.handle, account.name, '');

      const hasPostStmt = this.db.prepare('SELECT 1 FROM posts WHERE id=?');
      const deleteImportSource = this.db.prepare("DELETE FROM sources WHERE post_id=? AND account_id='import'");
      const updateFirstSeen = this.db.prepare('UPDATE posts SET first_seen_at=? WHERE id=?');

      for (const post of backup.posts) {
        const existing = !!hasPostStmt.get(post.id);
        const source: Source = post.sources?.includes('bookmark') ? 'bookmark' : 'like';
        added += this.ingestRows([post], 'import', source).added;
        if (post.sources?.includes('bookmark') && post.sources?.includes('like')) {
          this.ingestRows([post], 'import', 'like');
        }
        if (Array.isArray(post.sources) && post.sources.length === 0) {
          deleteImportSource.run(post.id);
        }
        if (!existing) {
          this.editRows([post.id], {
            note: post.note,
            tags: post.tags,
            folder: post.folder,
            read: post.read,
            pinned: post.pinned,
            archived: post.archived,
          });
          if (Number.isFinite(Date.parse(post.firstSeenAt))) {
            updateFirstSeen.run(post.firstSeenAt, post.id);
          }
        }
      }

      const upsertAccountStmt = this.db.prepare(
        'INSERT INTO accounts VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET handle=excluded.handle, name=excluded.name, avatar=excluded.avatar',
      );
      for (const a of backup.accounts ?? []) {
        if (a?.id) {
          upsertAccountStmt.run(clean(a.id, 100), clean(a.handle, 100), clean(a.name, 200), clean(a.avatar, 2000));
        }
      }

      const sourceEdges = (backup.sourceEdges ?? []).filter(
        (edge: any) => !!hasPostStmt.get(edge.post_id) && ['bookmark', 'like'].includes(edge.kind),
      );
      for (const id of new Set<string>(sourceEdges.map((edge: any) => String(edge.post_id)))) {
        deleteImportSource.run(id);
      }
      const upsertSourceEdge = this.db.prepare(
        'INSERT INTO sources VALUES (?,?,?,?,?,?) ON CONFLICT(post_id, account_id, kind) DO UPDATE SET active=excluded.active, updated_at=excluded.updated_at',
      );
      const timestamp = now();
      for (const edge of sourceEdges) {
        upsertSourceEdge.run(edge.post_id, clean(edge.account_id, 100), edge.kind, edge.active ? 1 : 0, '', timestamp);
      }

      this.db.exec('COMMIT');
      this.invalidateStats();
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { added, saved: backup.posts.length };
  }
}
