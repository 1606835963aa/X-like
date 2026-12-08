import { useState, type FormEvent } from 'react';
import { ArrowUpRight, Bookmark, Check, Cloud, Folder, Heart, Loader2, RefreshCw, Tag, Upload } from 'lucide-react';
import type { Connection, Source } from '../shared/types';
import { api, requestAt } from './api';
import { Button, Modal } from './components';

export function ConnectModal({
  initial,
  onClose,
  onConnect,
}: {
  initial: Connection | null;
  onClose: () => void;
  onConnect: (c: Connection) => Promise<void>;
}) {
  const [url, setUrl] = useState(
    initial?.local
      ? ''
      : (initial?.url ??
          (location.protocol.startsWith('http') && !['localhost', '127.0.0.1'].includes(location.hostname)
            ? location.origin
            : '')),
  );
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const parsed = new URL(url.trim());
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error('请输入有效的资料库地址');
      }
      const target = { url: parsed.origin, token: '' };
      const deviceName = window.shizang
        ? '桌面软件'
        : /Android/.test(navigator.userAgent)
          ? '安卓手机'
          : /iPhone|iPad/.test(navigator.userAgent)
            ? 'iPhone / iPad'
            : '浏览器';
      const result = await requestAt(target, '/api/pair', { body: { key, name: deviceName } });
      await onConnect({ ...target, token: result.token, name: result.name });
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="连接资料库" subtitle="连接云服务器、普通电脑或 NAS 上的资料库。" onClose={onClose}>
      <form onSubmit={submit} className="form-stack">
        <label>
          资料库地址
          <input
            required
            value={url}
            onChange={event => setUrl(event.target.value)}
            placeholder="http://192.168.1.100:5368"
            autoCapitalize="off"
            spellCheck={false}
          />
        </label>
        <label>
          连接码
          <input
            required
            value={key}
            onChange={event => setKey(event.target.value)}
            placeholder="输入资料库的连接码"
            autoCapitalize="characters"
            spellCheck={false}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <Button type="submit" primary disabled={busy}>
          {busy ? <Loader2 className="spin" size={17} /> : <Cloud size={17} />}
          连接
        </Button>
      </form>
    </Modal>
  );
}

export function ImportModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (result: { added: number; saved: number }) => void;
}) {
  const [source, setSource] = useState<Source>('bookmark');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function upload(file: File) {
    setBusy(true);
    setError('');
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error('文件超过 50 MB，请分批导入');
      const result = await api('/api/import', {
        body: { filename: file.name, content: await file.text(), source },
      });
      onDone(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入失败');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="导入已有资料"
      subtitle="支持拾藏备份、X 数据存档、推文 JSON 和 CSV。"
      onClose={busy ? () => {} : onClose}
    >
      <div className="form-stack">
        <label>
          导入到
          <select value={source} onChange={event => setSource(event.target.value as Source)}>
            <option value="bookmark">我的收藏</option>
            <option value="like">我的点赞</option>
          </select>
        </label>
        <label
          className={`dropzone ${busy ? 'busy' : ''}`}
          onDragOver={event => event.preventDefault()}
          onDrop={event => {
            event.preventDefault();
            if (!busy && event.dataTransfer.files[0]) void upload(event.dataTransfer.files[0]);
          }}
        >
          {busy ? <Loader2 size={28} className="spin" /> : <Upload size={28} />}
          <strong>{busy ? '正在收录资料…' : '选择文件，或拖到这里'}</strong>
          <span>JSON · CSV · like.js</span>
          <input
            aria-label="选择导入文件"
            type="file"
            accept=".json,.csv,.js"
            disabled={busy}
            onChange={event => {
              if (event.target.files?.[0]) void upload(event.target.files[0]);
            }}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
      </div>
    </Modal>
  );
}

export function SyncModal({
  connected,
  onLogin,
  onClose,
  onStart,
}: {
  connected: boolean;
  onLogin: () => void;
  onClose: () => void;
  onStart: (sources: Source[]) => Promise<void>;
}) {
  const [sources, setSources] = useState<Source[]>(['bookmark', 'like']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  return (
    <Modal title="同步新增资料" subtitle="从当前登录的 X 账号读取新增收藏和点赞。" onClose={onClose}>
      <div className="form-stack">
        {!connected && (
          <div className="connect-callout">
            <p>先在软件内完成 X 登录。</p>
            <Button onClick={onLogin}>
              打开 X 登录窗口
              <ArrowUpRight size={16} />
            </Button>
          </div>
        )}
        <div className="source-options">
          {(
            [
              ['bookmark', Bookmark, '我的收藏'],
              ['like', Heart, '我的点赞'],
            ] as const
          ).map(([source, Icon, label]) => (
            <label key={source} className={sources.includes(source) ? 'choice selected' : 'choice'}>
              <Icon size={20} />
              <span>{label}</span>
              <input
                type="checkbox"
                checked={sources.includes(source)}
                onChange={event =>
                  setSources(prev => (event.target.checked ? [...prev, source] : prev.filter(item => item !== source)))
                }
              />
            </label>
          ))}
        </div>
        <p className="help-text">
          遇到已收录的整页内容就结束读取；限流、登录失效或账号验证时停止，已收录资料保留。
        </p>
        {error && <p className="form-error">{error}</p>}
        <Button
          primary
          disabled={!connected || !sources.length || busy}
          onClick={() => {
            setBusy(true);
            void onStart(sources).catch(err => {
              setBusy(false);
              setError(err instanceof Error ? err.message : '同步启动失败');
            });
          }}
        >
          {busy ? <Loader2 size={17} className="spin" /> : <RefreshCw size={17} />}
          开始同步
        </Button>
      </div>
    </Modal>
  );
}

export function BulkTagModal({
  count,
  onClose,
  onSubmit,
}: {
  count: number;
  onClose: () => void;
  onSubmit: (tags: string[]) => Promise<boolean>;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const tags = value
      .split(/[,，\n]/)
      .map(item => item.trim())
      .filter(Boolean);
    if (!tags.length) return;
    setBusy(true);
    const ok = await onSubmit(tags);
    if (ok) onClose();
    else setBusy(false);
  }

  return (
    <Modal title="批量添加标签" subtitle={`为已选的 ${count} 条资料追加标签，保留原有标签。`} onClose={busy ? () => {} : onClose}>
      <form onSubmit={submit} className="form-stack">
        <label>
          标签名称
          <input
            required
            value={value}
            onChange={event => setValue(event.target.value)}
            placeholder="多个标签用逗号分隔，例如：工具，稍后研究"
          />
        </label>
        <div className="confirm-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" primary disabled={busy || !value.trim()}>
            {busy ? <Loader2 size={16} className="spin" /> : <Tag size={16} />}
            添加标签
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function BulkFolderModal({
  count,
  folders,
  onClose,
  onSubmit,
}: {
  count: number;
  folders: { name: string; count: number }[];
  onClose: () => void;
  onSubmit: (folder: string) => Promise<boolean>;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const ok = await onSubmit(value.trim());
    if (ok) onClose();
    else setBusy(false);
  }

  return (
    <Modal
      title="批量移到文件夹"
      subtitle={`将已选的 ${count} 条资料移入指定文件夹；留空则移出文件夹。`}
      onClose={busy ? () => {} : onClose}
    >
      <form onSubmit={submit} className="form-stack">
        <label>
          文件夹名称
          <input
            list="bulk-folder-options"
            value={value}
            onChange={event => setValue(event.target.value)}
            placeholder="选择或输入文件夹名称（留空表示移出）"
          />
          <datalist id="bulk-folder-options">
            {folders.map(folder => (
              <option value={folder.name} key={folder.name} />
            ))}
          </datalist>
        </label>
        <div className="confirm-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" primary disabled={busy}>
            {busy ? <Loader2 size={16} className="spin" /> : <Folder size={16} />}
            确认移动
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = '确认',
  danger = false,
  onClose,
  onConfirm,
}: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  async function handleConfirm() {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={title} subtitle={message} onClose={busy ? () => {} : onClose}>
      <div className="form-stack">
        <div className="confirm-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button primary={!danger} danger={danger} disabled={busy} onClick={() => void handleConfirm()}>
            {busy ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
