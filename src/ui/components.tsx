import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { DecoratedPost } from '../shared/types';
import { mediaUrl } from './api';

export function formatDate(value: string | null): string {
  return value
    ? new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
    : '时间未知';
}

export function Button({
  children,
  onClick,
  primary = false,
  danger = false,
  disabled = false,
  className = '',
  title,
  type = 'button',
}: {
  children: ReactNode;
  onClick?: () => void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
  title?: string;
  type?: 'button' | 'submit' | 'reset';
}) {
  return (
    <button
      type={type}
      title={title}
      className={`button ${primary ? 'primary' : ''} ${danger ? 'danger' : ''} ${className}`.trim()}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export function IconButton({
  children,
  onClick,
  label,
  active = false,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${active ? 'active' : ''}`.trim()}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function Logo() {
  return (
    <div className="brand">
      <img className="brand-mark" src="./icon.svg" alt="" />
      <div>
        <strong>拾藏</strong>
        <span>我的内容资料库</span>
      </div>
    </div>
  );
}

export function Avatar({ post, large = false }: { post: DecoratedPost; large?: boolean }) {
  return (
    <div className={`avatar ${large ? 'large' : ''}`.trim()} aria-hidden="true">
      {Array.from(post.authorName || post.author || 'X')[0]}
      {post.avatarPath && (
        <img
          src={mediaUrl(post.avatarPath)}
          alt=""
          loading="lazy"
          onError={event => {
            event.currentTarget.style.display = 'none';
          }}
        />
      )}
    </div>
  );
}

export function useDialogFocus(ref: { current: HTMLElement | null }) {
  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    const controls = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
        ) ?? [],
      );
    controls()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const items = controls();
      const first = items[0];
      const last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    dialog?.addEventListener('keydown', trap);
    return () => {
      dialog?.removeEventListener('keydown', trap);
      previous?.focus();
    };
  }, [ref]);
}

export function Modal({
  title,
  subtitle,
  children,
  onClose,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const modalRef = useRef<HTMLElement>(null);
  useDialogFocus(modalRef);
  return (
    <div className="modal-scrim" onClick={onClose}>
      <section
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={event => event.stopPropagation()}
      >
        <header>
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <IconButton label="关闭窗口" onClick={onClose}>
            <X size={18} />
          </IconButton>
        </header>
        {children}
      </section>
    </div>
  );
}
