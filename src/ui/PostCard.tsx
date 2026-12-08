import { useEffect, useState } from 'react';
import { Bookmark, Check, Folder, Heart, Image, Pin, Video } from 'lucide-react';
import type { DecoratedPost } from '../shared/types';
import { mergeTags } from '../shared/hashtags';
import { mediaUrl } from './api';
import { Avatar } from './components';
import { TagChips } from './TagChips';

export function PostCard({
  post,
  onOpen,
  onPin,
  selecting,
  selected,
  onSelect,
  onTag,
}: {
  post: DecoratedPost;
  onOpen: () => void;
  onPin: () => void;
  selecting: boolean;
  selected: boolean;
  onSelect: () => void;
  onTag: (tag: string) => void;
}) {
  const media = post.media[0];
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [media?.thumbnailPath, media?.cachedPreview]);

  return (
    <article
      className={`post-card ${media ? 'has-media' : 'text-card'} ${selected ? 'is-selected' : ''}`}
      onClick={selecting ? onSelect : onOpen}
      tabIndex={0}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          (selecting ? onSelect : onOpen)();
        }
      }}
      aria-label={`查看 ${post.authorName} 的推文`}
    >
      {media && (
        <div className="card-media">
          {broken ? (
            <span className="broken-media">
              <Image size={24} />
              图片暂时不可用
            </span>
          ) : (
            <img
              src={mediaUrl(media.thumbnailPath)}
              alt="推文配图"
              loading="lazy"
              onError={() => setBroken(true)}
            />
          )}
          <span className="media-label">
            {media.type === 'photo' ? <Image size={13} /> : <Video size={13} />}
            <span>
              {media.type === 'photo'
                ? post.media.length > 1
                  ? `${post.media.length} 张图片`
                  : '图片'
                : media.type === 'gif'
                  ? '动图'
                  : '视频'}
            </span>
          </span>
        </div>
      )}
      <div className="card-body">
        <div className="card-author">
          <Avatar post={post} />
          <div>
            <strong>{post.authorName || post.author || '未知作者'}</strong>
            <span>@{post.author || 'unknown'}</span>
          </div>
          {selecting ? (
            <input
              aria-label={`选择 ${post.id}`}
              type="checkbox"
              checked={selected}
              onChange={onSelect}
              onClick={event => event.stopPropagation()}
            />
          ) : (
            <button
              type="button"
              className={`card-pin ${post.pinned ? 'pinned' : ''}`}
              aria-label={post.pinned ? '取消置顶' : '置顶'}
              onClick={event => {
                event.stopPropagation();
                onPin();
              }}
            >
              <Pin size={15} />
            </button>
          )}
        </div>
        <p className="card-text">{post.text || '打开查看这条推文'}</p>
        {post.quote && (
          <div className="card-quote">
            <strong>@{post.quote.author}</strong>
            <span>{post.quote.text}</span>
          </div>
        )}
        {(post.tags.length > 0 || post.hashtags?.length > 0 || post.folder) && (
          <div className="card-tags">
            {post.folder && (
              <span>
                <Folder size={12} />
                {post.folder}
              </span>
            )}
            <TagChips tags={mergeTags(post.tags, post.hashtags)} limit={3} onSelect={selecting ? undefined : onTag} />
          </div>
        )}
        {post.note && <div className="card-note">{post.note}</div>}
        <footer className="card-footer">
          <time>{post.publishedAt ? new Date(post.publishedAt).toLocaleDateString('zh-CN') : '时间未知'}</time>
          <div>
            {post.read && <Check size={13} aria-label="已读" />}
            {post.sources.includes('bookmark') && (
              <span>
                <Bookmark size={12} />
                收藏
              </span>
            )}
            {post.sources.includes('like') && (
              <span>
                <Heart size={12} />
                点赞
              </span>
            )}
          </div>
        </footer>
      </div>
    </article>
  );
}
