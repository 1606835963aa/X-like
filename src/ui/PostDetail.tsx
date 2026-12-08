import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowUpRight, Bookmark, BookOpen, Check, CheckCheck, Download, Heart, Loader2, Pin, X } from 'lucide-react';
import type { DecoratedPost, PostPatch, Stats } from '../shared/types';
import { mediaUrl, openExternal } from './api';
import { Avatar, Button, formatDate, IconButton, useDialogFocus } from './components';
import { ConfirmModal } from './Modals';
import { PostVideo } from './PostVideo';
import { TagChips } from './TagChips';

function normalizeTags(raw: string): string[] {
  return [...new Set(raw.split(/[,，\n]/).map(item => item.trim()).filter(Boolean))];
}

export function PostDetail({
  post,
  stats,
  storageName,
  onClose,
  onTag,
  edit,
  offline,
  refreshMedia,
}: {
  post: DecoratedPost;
  stats: Stats;
  storageName: string;
  onClose: () => void;
  onTag: (tag: string) => void;
  edit: (ids: string[], change: PostPatch) => Promise<boolean>;
  offline: boolean;
  refreshMedia: () => Promise<void>;
}) {
  const detailRef = useRef<HTMLElement>(null);
  useDialogFocus(detailRef);

  const [note, setNote] = useState(post.note);
  const [tags, setTags] = useState(post.tags.join('，'));
  const [folder, setFolder] = useState(post.folder);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaNotice, setMediaNotice] = useState('');
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);

  const videos = useMemo(() => post.media.filter(m => m.type === 'video' || m.type === 'gif'), [post.media]);
  const videosSaved = videos.length > 0 && videos.every(m => m.cachedOriginal);
  const cleanTags = useMemo(() => normalizeTags(tags), [tags]);
  const dirty = note !== post.note || JSON.stringify(cleanTags) !== JSON.stringify(post.tags) || folder !== post.folder;

  const requestLeave = useCallback(
    (action: () => void) => {
      if (!dirty) action();
      else setPendingLeave(() => action);
    },
    [dirty],
  );

  const close = useCallback(() => {
    requestLeave(onClose);
  }, [requestLeave, onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (pendingLeave) {
        event.stopPropagation();
        setPendingLeave(null);
      } else {
        close();
      }
    };
    const onBack = (event: Event) => {
      event.preventDefault();
      if (pendingLeave) setPendingLeave(null);
      else close();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('shizang:back', onBack);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('shizang:back', onBack);
    };
  }, [close, pendingLeave]);

  async function save() {
    setSaving(true);
    if (await edit([post.id], { note, tags: cleanTags, folder })) {
      setTags(cleanTags.join('，'));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    }
    setSaving(false);
  }

  return (
    <div className="detail-scrim" onClick={close}>
      <section
        ref={detailRef}
        className="detail"
        role="dialog"
        aria-modal="true"
        aria-label="资料详情"
        onClick={event => event.stopPropagation()}
      >
        <header className="detail-header">
          <IconButton label="关闭详情" onClick={close}>
            <X size={20} />
          </IconButton>
          <span>资料详情</span>
          <button type="button" className="text-button" onClick={() => void openExternal(post.url)}>
            查看原文
            <ArrowUpRight size={15} />
          </button>
        </header>

        <div className="detail-scroll">
          <div className="detail-author">
            <Avatar post={post} large />
            <div>
              <h2>{post.authorName || post.author}</h2>
              <span>
                @{post.author} · {formatDate(post.publishedAt)}
              </span>
            </div>
            <IconButton
              label={post.pinned ? '取消置顶' : '置顶'}
              active={post.pinned}
              onClick={() => void edit([post.id], { pinned: !post.pinned })}
            >
              <Pin size={18} />
            </IconButton>
          </div>

          <p className="detail-text">{post.text}</p>
          {post.quote && (
            <div className="detail-quote">
              <strong>
                {post.quote.authorName} @{post.quote.author}
              </strong>
              <p>{post.quote.text}</p>
            </div>
          )}

          {!!post.hashtags?.length && (
            <section className="post-topics" aria-label="帖子标签">
              <h3>帖子标签</h3>
              <TagChips tags={post.hashtags} onSelect={tag => requestLeave(() => onTag(tag))} />
            </section>
          )}

          {post.media.map((media, index) => (
            <div className="detail-media" key={index}>
              {media.type === 'photo' ? (
                <img src={mediaUrl(media.filePath)} alt={`配图 ${index + 1}`} loading="lazy" />
              ) : (
                <PostVideo media={media} index={index} />
              )}
            </div>
          ))}

          {videos.length > 0 && (
            <div className="media-save-row">
              {window.shizang ? (
                <Button
                  disabled={offline || mediaBusy || videosSaved}
                  onClick={() => {
                    setMediaBusy(true);
                    setMediaNotice('');
                    void window.shizang!
                      .saveVideos([post.id])
                      .then(async result => {
                        setMediaNotice(result.failed ? `${result.saved} 个已保存，${result.failed} 个可重试` : '');
                        await refreshMedia();
                      })
                      .catch(err => setMediaNotice(err instanceof Error ? err.message : '保存视频失败'))
                      .finally(() => setMediaBusy(false));
                  }}
                >
                  {mediaBusy ? (
                    <Loader2 size={16} className="spin" />
                  ) : videosSaved ? (
                    <Check size={16} />
                  ) : (
                    <Download size={16} />
                  )}
                  {videosSaved
                    ? `视频已保存到${storageName === 'NAS' ? ' NAS' : storageName}`
                    : `保存视频到${storageName === 'NAS' ? ' NAS' : storageName}`}
                </Button>
              ) : (
                !videosSaved && <span>可在电脑端将视频保存到{storageName}</span>
              )}
              {mediaNotice && <span role="status">{mediaNotice}</span>}
            </div>
          )}

          <div className="detail-meta">
            <span>
              {post.sources.includes('bookmark') && (
                <>
                  <Bookmark size={14} />
                  已收藏
                </>
              )}
              {post.sources.includes('like') && (
                <>
                  <Heart size={14} />
                  已点赞
                </>
              )}
            </span>
            <span>首次收录于 {formatDate(post.firstSeenAt)}</span>
          </div>

          <div className="detail-actions">
            <Button disabled={offline} onClick={() => void edit([post.id], { read: !post.read })}>
              {post.read ? <CheckCheck size={16} /> : <BookOpen size={16} />}
              {post.read ? '已读 · 标为未读' : '标为已读'}
            </Button>
            <Button
              disabled={offline}
              onClick={() => {
                void edit([post.id], { archived: !post.archived }).then(ok => {
                  if (ok) onClose();
                });
              }}
            >
              <Archive size={16} />
              {post.archived ? '移回资料库' : '归档'}
            </Button>
          </div>

          <section className="organize">
            <h3>我的整理</h3>
            <div className="form-stack">
              <label>
                标签
                <input
                  placeholder="多个标签用逗号分隔"
                  value={tags}
                  onChange={event => setTags(event.target.value)}
                />
              </label>
              <label>
                文件夹
                <input
                  list="folder-options"
                  placeholder="选择或输入文件夹名称"
                  value={folder}
                  onChange={event => setFolder(event.target.value)}
                />
                <datalist id="folder-options">
                  {stats.folders.map(item => (
                    <option value={item.name} key={item.name} />
                  ))}
                </datalist>
              </label>
              <label>
                备注
                <textarea
                  rows={5}
                  placeholder="记下为什么收藏，或之后要做的事…"
                  value={note}
                  onChange={event => setNote(event.target.value)}
                />
              </label>
            </div>
          </section>
        </div>

        <footer className="detail-bottom">
          <span>{saved ? '已保存' : dirty ? '有未保存的整理内容' : '保存在你的资料库中'}</span>
          <Button primary disabled={saving || offline} onClick={() => void save()}>
            {saving ? <Loader2 size={16} className="spin" /> : <Check size={17} />}
            保存整理
          </Button>
        </footer>
      </section>

      {pendingLeave && (
        <ConfirmModal
          title="放弃未保存的整理内容？"
          message="当前标签、文件夹或备注尚未保存，离开后修改会丢失。"
          confirmLabel="确定离开"
          danger
          onClose={() => setPendingLeave(null)}
          onConfirm={() => {
            const action = pendingLeave;
            setPendingLeave(null);
            action();
          }}
        />
      )}
    </div>
  );
}
