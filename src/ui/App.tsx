/* 正文和媒体优先，作者与整理信息其次，时间与来源为辅助信息（§2.1、§2.4）。
 * 导航使用轻透材质，内容使用实色；蓝色只强调主要操作和选中状态。
 * 字号使用 12/14/16/20/24/30，间距使用 4/8/12/16/24/32；组件引用 design 中的语义变量。
 * 排序和重新打乱是辅助操作，复用文字按钮与图标按钮，不增加主要操作的视觉权重（§2.8）。
 * 资料库设置并列展示本机和远程，优先标明当前使用项，更换连接为辅助操作（§2.1、§2.8）。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  Bookmark,
  BookOpen,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Cloud,
  Download,
  Folder,
  Grid2X2,
  Heart,
  Image,
  Inbox,
  LayoutList,
  Loader2,
  Menu,
  Moon,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  SlidersHorizontal,
  Sun,
  Tag,
  Upload,
  UsersRound,
  Video,
  WifiOff,
  X,
} from 'lucide-react';
import type { Account, Connection, DecoratedPost, PostPatch, Query, Stats, SyncState } from '../shared/types';
import { mergeTags, tagKey } from '../shared/hashtags';
import {
  api,
  downloadFile,
  loadConnection,
  loadSavedRemote,
  saveConnection,
  savePreference,
  setConnection as setApiConnection,
  setNativeTheme,
} from './api';
import { Button, IconButton, Logo } from './components';
import { DirectoryPage } from './DirectoryPage';
import { BulkFolderModal, BulkTagModal, ConnectModal, ImportModal, SyncModal } from './Modals';
import { PostCard } from './PostCard';
import { PostDetail } from './PostDetail';
import { SearchSelect } from './SearchSelect';
import { SettingsPage } from './SettingsPage';

type View = 'all' | 'bookmark' | 'like' | 'unread' | 'pinned' | 'archive' | 'settings' | 'authors' | 'tags';
type ActiveModal = 'sync' | 'import' | 'connect' | 'bulk-tag' | 'bulk-folder' | null;

const headings: Record<View, string> = {
  all: '全部资料',
  bookmark: '我的收藏',
  like: '我的点赞',
  unread: '稍后阅读',
  pinned: '置顶资料',
  archive: '已归档',
  settings: '设置',
  authors: '作者',
  tags: '标签',
};

const emptyStats: Stats = {
  total: 0,
  bookmarks: 0,
  likes: 0,
  unread: 0,
  pinned: 0,
  archived: 0,
  photos: 0,
  videos: 0,
  tags: [],
  authors: [],
  folders: [],
  accounts: [],
  lastSync: null,
};

const makeShuffleSeed = () => crypto.getRandomValues(new Uint32Array(4)).join('-');

function applyPostPatch(post: DecoratedPost, change: PostPatch): DecoratedPost {
  let nextTags = post.tags;
  if (Array.isArray(change.tags)) {
    nextTags = [...new Set(change.tags.map(tag => tag.trim()).filter(Boolean))];
  }
  if (Array.isArray(change.addTags)) {
    nextTags = mergeTags(nextTags, change.addTags);
  }
  return {
    ...post,
    note: typeof change.note === 'string' ? change.note : post.note,
    folder: typeof change.folder === 'string' ? change.folder.trim() : post.folder,
    read: typeof change.read === 'boolean' ? change.read : post.read,
    pinned: typeof change.pinned === 'boolean' ? change.pinned : post.pinned,
    archived: typeof change.archived === 'boolean' ? change.archived : post.archived,
    tags: nextTags,
  };
}

export default function App() {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [ready, setReady] = useState(false);
  const [stats, setStats] = useState<Stats>(emptyStats);
  const [savedRemote, setSavedRemote] = useState<Connection | null>(null);
  const [switching, setSwitching] = useState(false);
  const [view, setView] = useState<View>('all');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [filters, setFilters] = useState<Query>({ sort: 'newest' });
  const [showFilters, setShowFilters] = useState(false);
  const [layout, setLayout] = useState(localStorage.getItem('layout') ?? 'grid');
  const [shuffleSeed, setShuffleSeed] = useState(makeShuffleSeed);
  const [posts, setPosts] = useState<DecoratedPost[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [loadingPosts, setLoadingPosts] = useState(false);
  const [loadingStats, setLoadingStats] = useState(false);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [detail, setDetail] = useState<DecoratedPost | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [modal, setModal] = useState<ActiveModal>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [revision, setRevision] = useState(0);
  const [xAccount, setXAccount] = useState<{ connected: boolean; account: Account | null }>({
    connected: false,
    account: null,
  });
  const [sync, setSync] = useState<SyncState>({ running: false, state: 'idle', count: 0, message: '' });
  const [theme, setTheme] = useState(localStorage.getItem('theme') ?? 'light');
  const [sidebarHidden, setSidebarHidden] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const autoSyncRef = useRef('');
  const refresh = useCallback(() => setRevision(x => x + 1), []);
  const toast = useCallback((message: string) => setNotice(message), []);

  const checkXStatus = useCallback(() => {
    if (!window.shizang) return;
    void window.shizang
      .xStatus()
      .then(setXAccount)
      .catch(() => {});
  }, []);

  useEffect(() => {
    void Promise.all([loadConnection(), loadSavedRemote()])
      .then(([currentConnection, remote]) => {
        setApiConnection(currentConnection);
        setConnection(currentConnection);
        setSavedRemote(remote);
        setReady(true);
        if (!currentConnection) setModal('connect');
      })
      .catch(err => {
        setError(err instanceof Error ? err.message : '无法加载连接配置');
        setReady(true);
      });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    savePreference('theme', theme);
    setNativeTheme(theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--color-canvas').trim());
  }, [theme]);

  useEffect(() => {
    savePreference('layout', layout);
  }, [layout]);

  useEffect(() => {
    const id = setTimeout(() => {
      setDebounced(query);
      setPage(1);
    }, 250);
    return () => clearTimeout(id);
  }, [query]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(id);
  }, [notice]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (event.key === 'Escape') {
        setMobileNav(false);
        setModal(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 按窗口聚焦/可见性和同步事件刷新 X 登录态，后台仅低频兜底，避免每 2.5 秒无意义轮询
  useEffect(() => {
    if (!window.shizang) return;
    const unsub = window.shizang.onSync(nextSync => {
      setSync(nextSync);
      if (!nextSync.running) {
        refresh();
        checkXStatus();
      }
    });
    checkXStatus();
    const onFocus = () => checkXStatus();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkXStatus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') checkXStatus();
    }, 15_000);
    return () => {
      unsub();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(interval);
    };
  }, [checkXStatus, refresh]);

  useEffect(() => {
    if (
      !window.shizang ||
      !ready ||
      !connection ||
      !xAccount.connected ||
      localStorage.getItem('autoSync') !== 'true' ||
      autoSyncRef.current === connection.url
    ) {
      return;
    }
    autoSyncRef.current = connection.url;
    void window.shizang
      .sync({ connection, sources: ['bookmark', 'like'], mode: 'recent', background: true, automatic: true })
      .catch(err => toast(err instanceof Error ? err.message : '自动同步启动失败'));
  }, [ready, connection, xAccount.connected, toast]);

  const effective: Query = {
    ...filters,
    seed: filters.sort === 'random' ? shuffleSeed : undefined,
    q: debounced,
    page: String(page),
    limit: '48',
    archived: view === 'archive' ? 'true' : 'false',
    source: ['bookmark', 'like'].includes(view) ? view : filters.source,
    read: view === 'unread' ? 'false' : filters.read,
    pinned: view === 'pinned' ? 'true' : undefined,
  };
  const queryString = new URLSearchParams(Object.entries(effective).filter(([, value]) => value)).toString();

  // 统计信息只在切换资料库或数据发生变更/手动刷新时拉取，搜索和翻页不再重复触发全表统计
  useEffect(() => {
    if (!connection) return;
    let cancelled = false;
    setLoadingStats(true);
    void api('/api/stats')
      .then(nextStats => {
        if (cancelled) return;
        setStats({ ...nextStats, authors: nextStats.authors ?? [] });
        setOffline(false);
        setError('');
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '读取统计失败');
        setOffline(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingStats(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connection, revision]);

  // 列表请求只随查询条件与视图变化触发
  useEffect(() => {
    if (!connection || view === 'settings' || view === 'authors' || view === 'tags') {
      setLoadingPosts(false);
      return;
    }
    let cancelled = false;
    setLoadingPosts(true);
    setError('');
    void api('/api/posts?' + queryString)
      .then(result => {
        if (cancelled) return;
        setPosts(result.items);
        setTotal(result.total);
        setPages(result.pages);
        setOffline(false);
      })
      .catch(err => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '读取资料失败');
        setOffline(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingPosts(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connection, queryString, revision, view]);

  const navigate = useCallback(
    (next: View) => {
      setView(next);
      setFilters(current => ({ sort: current.sort }));
      setQuery('');
      setPage(1);
      setSelected(new Set());
      setSelecting(false);
      setMobileNav(false);
    },
    [],
  );

  useEffect(() => {
    const back = (event: Event) => {
      if (detail) return;
      if (modal) {
        event.preventDefault();
        setModal(null);
      } else if (mobileNav) {
        event.preventDefault();
        setMobileNav(false);
      } else if (view !== 'all') {
        event.preventDefault();
        navigate('all');
      }
    };
    window.addEventListener('shizang:back', back);
    return () => window.removeEventListener('shizang:back', back);
  }, [detail, modal, mobileNav, view, navigate]);

  const filter = (key: keyof Query, value: string) => {
    if (key === 'source' && (view === 'bookmark' || view === 'like')) setView('all');
    if (key === 'sort' && value === 'random') setShuffleSeed(makeShuffleSeed());
    setFilters(current => ({ ...current, [key]: value || undefined }));
    setPage(1);
  };

  const reshuffle = () => {
    setShuffleSeed(makeShuffleSeed());
    setPage(1);
  };

  const chooseTag = (tag: string) => {
    if (['settings', 'authors', 'tags'].includes(view)) setView('all');
    filter('tag', tagKey(filters.tag) === tagKey(tag) ? '' : tag);
    setMobileNav(false);
    setDetail(null);
  };

  const chooseAuthor = (id: string, videos = false) => {
    setView('all');
    setFilters(current => ({ ...current, author: undefined, authorId: id, media: videos ? 'video' : current.media }));
    setPage(1);
    setMobileNav(false);
  };

  const selectedAuthor = stats.authors.find(author => author.id === filters.authorId);

  async function edit(ids: string[], change: PostPatch) {
    try {
      await api('/api/posts', { method: 'PATCH', body: { ids, change } });
      refresh();
      if (detail && ids.includes(detail.id)) {
        setDetail(current => (current ? applyPostPatch(current, change) : current));
      }
      return true;
    } catch (err) {
      toast(err instanceof Error ? err.message : '修改失败');
      return false;
    }
  }

  async function exportData(format: string) {
    try {
      const params = new URLSearchParams(queryString);
      params.set('format', format);
      const result = await api('/api/export?' + params, { text: format === 'csv' });
      await downloadFile(
        `拾藏-${new Date().toISOString().slice(0, 10)}.${format === 'csv' ? 'csv' : 'json'}`,
        format === 'csv' ? result : JSON.stringify(result, null, 2),
      );
      toast('已导出资料');
    } catch (err) {
      toast(err instanceof Error ? err.message : '导出失败');
    }
  }

  async function login() {
    try {
      await window.shizang?.loginX();
      checkXStatus();
    } catch (err) {
      toast(err instanceof Error ? err.message : '无法打开 X 登录窗口');
    }
  }

  async function connected(next: Connection | null) {
    const saved = await saveConnection(next);
    if (!saved) throw new Error('资料库连接无法保存');
    autoSyncRef.current = saved.url;
    setApiConnection(saved);
    setConnection(saved);
    if (!saved.local) setSavedRemote(saved);
    setModal(null);
    setStats(emptyStats);
    setPosts([]);
    setTotal(0);
    setPages(0);
    setPage(1);
    setQuery('');
    setFilters(current => ({ sort: current.sort }));
    setSelected(new Set());
    setSelecting(false);
    setDetail(null);
    setError('');
    setOffline(false);
    refresh();
    toast(saved.local ? '已切换到本机资料库' : '已切换到远程资料库');
  }

  async function switchLibrary(next: Connection | null) {
    setSwitching(true);
    try {
      await connected(next);
    } catch (err) {
      toast(err instanceof Error ? err.message : '切换资料库失败');
    } finally {
      setSwitching(false);
    }
  }

  const activeFilterCount = Object.entries(filters).filter(([key, value]) => key !== 'sort' && value).length;

  const sidebar = (
    <>
      <Logo />
      <span className="section-label">资料库</span>
      <nav className="primary-nav">
        {(
          [
            ['all', Inbox, '全部资料', stats.total],
            ['bookmark', Bookmark, '我的收藏', stats.bookmarks],
            ['like', Heart, '我的点赞', stats.likes],
            ['unread', BookOpen, '稍后阅读', stats.unread],
            ['pinned', Pin, '置顶资料', stats.pinned],
          ] as const
        ).map(([id, Icon, label, count]) => (
          <button key={id} type="button" onClick={() => navigate(id)} className={view === id ? 'selected' : ''}>
            <Icon size={18} />
            <span>{label}</span>
            <small>{count.toLocaleString()}</small>
          </button>
        ))}
      </nav>
      {(stats.photos > 0 || stats.videos > 0) && (
        <div className="nav-section">
          <span className="section-label">内容</span>
          <button
            type="button"
            className={filters.media === 'photo' ? 'selected' : ''}
            onClick={() => {
              setView('all');
              filter('media', filters.media === 'photo' ? '' : 'photo');
              setMobileNav(false);
            }}
          >
            <Image size={18} />
            <span>图片</span>
            <small>{stats.photos.toLocaleString()}</small>
          </button>
          <button
            type="button"
            className={filters.media === 'video' ? 'selected' : ''}
            onClick={() => {
              setView('all');
              filter('media', filters.media === 'video' ? '' : 'video');
              setMobileNav(false);
            }}
          >
            <Video size={18} />
            <span>视频</span>
            <small>{stats.videos.toLocaleString()}</small>
          </button>
        </div>
      )}
      {stats.folders.length > 0 && (
        <div className="nav-section">
          <span className="section-label">文件夹</span>
          {stats.folders.map(item => (
            <button
              key={item.name}
              type="button"
              className={filters.folder === item.name ? 'selected' : ''}
              onClick={() => {
                setView('all');
                filter('folder', filters.folder === item.name ? '' : item.name);
                setMobileNav(false);
              }}
            >
              <Folder size={17} />
              <span>{item.name}</span>
              <small>{item.count}</small>
            </button>
          ))}
        </div>
      )}
      <div className="nav-section">
        <span className="section-label">索引</span>
        <button type="button" className={view === 'authors' ? 'selected' : ''} onClick={() => navigate('authors')}>
          <UsersRound size={18} />
          <span>作者</span>
          <small>{stats.authors.length.toLocaleString()}</small>
        </button>
        <button type="button" className={view === 'tags' ? 'selected' : ''} onClick={() => navigate('tags')}>
          <Tag size={18} />
          <span>标签</span>
          <small>{stats.tags.length.toLocaleString()}</small>
        </button>
      </div>
      <div className="sidebar-bottom">
        <button type="button" onClick={() => navigate('archive')} className={view === 'archive' ? 'selected' : ''}>
          <Archive size={18} />
          <span>已归档</span>
          <small>{stats.archived || ''}</small>
        </button>
        <button type="button" onClick={() => navigate('settings')} className={view === 'settings' ? 'selected' : ''}>
          <Settings size={18} />
          <span>设置</span>
        </button>
        <div className="library-status">
          <span className={`status-dot ${offline ? 'offline' : ''}`} />
          <div>
            <strong>{connection?.name ?? '尚未连接'}</strong>
            <small>{offline ? '连接已断开' : connection?.local ? '保存在这台电脑' : '共享资料库'}</small>
          </div>
          <Cloud size={18} />
        </div>
      </div>
    </>
  );

  const loading = loadingPosts || loadingStats;

  return (
    <div className={`app-shell ${sidebarHidden ? 'sidebar-hidden' : ''}`}>
      <aside className="sidebar">{sidebar}</aside>
      {mobileNav && (
        <div className="mobile-scrim" onClick={() => setMobileNav(false)}>
          <aside className="sidebar mobile" onClick={event => event.stopPropagation()}>
            {sidebar}
          </aside>
        </div>
      )}
      <main className="main">
        <header className={`topbar ${detail || modal || mobileNav ? 'overlay-open' : ''}`}>
          <div className="topbar-title">
            <button
              type="button"
              className="icon-button"
              onClick={() => {
                if (innerWidth < 760) setMobileNav(true);
                else setSidebarHidden(!sidebarHidden);
              }}
              aria-label="显示或隐藏侧栏"
            >
              <Menu size={19} />
            </button>
            <span className="window-context">{connection?.name ?? '个人资料库'}</span>
          </div>
          <div className="topbar-actions">
            <IconButton label="刷新资料" onClick={refresh}>
              <RefreshCw size={17} />
            </IconButton>
            <IconButton
              label={theme === 'light' ? '切换深色' : '切换浅色'}
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            >
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </IconButton>
            {window.shizang && (
              <span className="account-status">
                <span className={`status-dot ${xAccount.connected ? '' : 'offline'}`} />
                {xAccount.connected ? 'X 已连接' : 'X 未连接'}
              </span>
            )}
          </div>
        </header>

        {sync.message && (
          <div className={`sync-strip ${sync.state === 'error' ? 'error-strip' : ''}`} role="status">
            {sync.running ? (
              <Loader2 size={17} className="spin" />
            ) : sync.state === 'error' ? (
              <WifiOff size={17} />
            ) : (
              <CircleCheck size={17} />
            )}
            <span>{sync.message}</span>
            {sync.running ? (
              <button type="button" onClick={() => void window.shizang?.stopSync()}>
                停止
              </button>
            ) : (
              <button
                type="button"
                aria-label="关闭同步状态"
                onClick={() => setSync(current => ({ ...current, message: '' }))}
              >
                <X size={15} />
              </button>
            )}
          </div>
        )}

        {view === 'settings' ? (
          <SettingsPage
            connection={connection}
            connectionError={error}
            savedRemote={savedRemote}
            switching={switching || sync.running}
            switchLibrary={switchLibrary}
            xAccount={xAccount}
            login={login}
            connect={() => setModal('connect')}
            theme={theme}
            setTheme={setTheme}
            toast={toast}
            backup={() => void exportData('backup')}
          />
        ) : view === 'authors' || view === 'tags' ? (
          <DirectoryPage
            key={view}
            kind={view}
            stats={stats}
            loading={loadingStats}
            error={error}
            onRetry={refresh}
            onAuthor={chooseAuthor}
            onTag={chooseTag}
          />
        ) : (
          <div className="content">
            <section className="page-heading">
              <div>
                <h1>{headings[view]}</h1>
                <p>
                  {stats.total
                    ? `${stats.bookmarks.toLocaleString()} 条收藏 · ${stats.likes.toLocaleString()} 条点赞`
                    : '收藏与点赞，都在这里'}
                </p>
              </div>
              {stats.total > 0 && (
                <div className="heading-actions">
                  <Button onClick={() => setModal('import')} title="导入文件">
                    <Upload size={16} />
                    <span>导入</span>
                  </Button>
                  {window.shizang && (
                    <Button primary onClick={() => setModal('sync')} disabled={sync.running}>
                      <RefreshCw size={16} className={sync.running ? 'spin' : ''} />
                      同步
                    </Button>
                  )}
                </div>
              )}
            </section>

            {!ready ? (
              <div className="loading">
                <Loader2 className="spin" />
                正在打开资料库
              </div>
            ) : stats.total === 0 && stats.archived === 0 && !loading && !offline ? (
              <section className="welcome">
                <div className="welcome-art">
                  <img src="./icon.svg" alt="" />
                </div>
                <h2>收藏过的，随时找得到</h2>
                <p>收藏和点赞集中保存，按关键词、作者和标签轻松找到。</p>
                <div className="welcome-actions">
                  {window.shizang ? (
                    <Button primary onClick={xAccount.connected ? () => setModal('sync') : login}>
                      <Plus size={18} />
                      {xAccount.connected ? '同步收藏与点赞' : '连接我的 X 账号'}
                    </Button>
                  ) : (
                    <Button primary onClick={() => setModal('connect')}>
                      <Cloud size={18} />
                      连接共享资料库
                    </Button>
                  )}
                  <Button onClick={() => setModal('import')}>
                    <Upload size={17} />
                    导入已有资料
                  </Button>
                </div>
                <div className="welcome-features">
                  <span>
                    <Search size={17} />
                    全文搜索
                  </span>
                  <span>
                    <Tag size={17} />
                    标签整理
                  </span>
                  <span>
                    <Cloud size={17} />
                    多端共用
                  </span>
                </div>
              </section>
            ) : (
              <>
                <div className="toolbar">
                  <label className="search">
                    <Search size={18} />
                    <input
                      ref={searchRef}
                      aria-label="搜索资料"
                      value={query}
                      onChange={event => setQuery(event.target.value)}
                      placeholder="搜索内容、作者或 #标签…"
                    />
                    {query ? (
                      <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}>
                        <X size={15} />
                      </button>
                    ) : (
                      <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} K</kbd>
                    )}
                  </label>
                  <Button
                    title="筛选资料"
                    className={showFilters || activeFilterCount ? 'filter-active' : ''}
                    onClick={() => setShowFilters(!showFilters)}
                  >
                    <SlidersHorizontal size={17} />
                    <span className="filter-label">筛选</span>
                    {activeFilterCount > 0 && <small>{activeFilterCount}</small>}
                  </Button>
                  <div className="view-toggle">
                    <IconButton active={layout === 'grid'} label="卡片视图" onClick={() => setLayout('grid')}>
                      <Grid2X2 size={17} />
                    </IconButton>
                    <IconButton active={layout === 'list'} label="列表视图" onClick={() => setLayout('list')}>
                      <LayoutList size={18} />
                    </IconButton>
                  </div>
                </div>

                {showFilters && (
                  <div className="filter-panel">
                    <label>
                      来源
                      <select
                        aria-label="来源筛选"
                        value={filters.source ?? ''}
                        onChange={event => filter('source', event.target.value)}
                      >
                        <option value="">全部来源</option>
                        <option value="bookmark">收藏</option>
                        <option value="like">点赞</option>
                        <option value="both">收藏且点赞</option>
                      </select>
                    </label>
                    <label>
                      内容类型
                      <select
                        aria-label="媒体筛选"
                        value={filters.media ?? ''}
                        onChange={event => filter('media', event.target.value)}
                      >
                        <option value="">全部类型</option>
                        <option value="photo">图片</option>
                        <option value="video">视频</option>
                        <option value="gif">动图</option>
                        <option value="text">纯文字</option>
                      </select>
                    </label>
                    <label>
                      阅读状态
                      <select value={filters.read ?? ''} onChange={event => filter('read', event.target.value)}>
                        <option value="">全部状态</option>
                        <option value="false">未读</option>
                        <option value="true">已读</option>
                      </select>
                    </label>
                    <div className="filter-field">
                      <span>标签</span>
                      <SearchSelect
                        label="标签筛选"
                        placeholder="输入标签名称…"
                        options={stats.tags.map(t => ({ value: t.name, label: '#' + t.name, count: t.count }))}
                        value={stats.tags.find(t => tagKey(t.name) === tagKey(filters.tag))?.name ?? filters.tag ?? ''}
                        onChange={value => filter('tag', value)}
                      />
                    </div>
                    <div className="filter-field">
                      <span>作者</span>
                      <SearchSelect
                        label="作者筛选"
                        placeholder="名字或 @用户名…"
                        options={stats.authors.map(a => ({
                          value: a.id,
                          label: a.name,
                          detail: a.handle ? '@' + a.handle : '',
                          count: a.count,
                        }))}
                        value={filters.authorId ?? ''}
                        onChange={value => {
                          setFilters(current => ({ ...current, author: undefined, authorId: value || undefined }));
                          setPage(1);
                        }}
                      />
                    </div>
                    <label>
                      时间依据
                      <select
                        value={filters.dateField ?? 'post'}
                        onChange={event => filter('dateField', event.target.value)}
                      >
                        <option value="post">推文发布时间</option>
                        <option value="saved">首次收录时间</option>
                      </select>
                    </label>
                    <label>
                      开始时间
                      <input
                        type="date"
                        value={filters.from ?? ''}
                        onChange={event => filter('from', event.target.value)}
                      />
                    </label>
                    <label>
                      结束时间
                      <input
                        type="date"
                        value={filters.to ?? ''}
                        onChange={event => filter('to', event.target.value)}
                      />
                    </label>
                    {!!stats.accounts.length && (
                      <label>
                        同步账号
                        <select value={filters.account ?? ''} onChange={event => filter('account', event.target.value)}>
                          <option value="">全部账号</option>
                          {stats.accounts.map(account => (
                            <option key={account.id} value={account.id}>
                              {account.name || account.handle}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                )}

                <div className="result-bar">
                  <div className="result-count">
                    {loadingPosts ? <Loader2 size={14} className="spin" /> : <span className="count-dot" />}
                    <span>{total.toLocaleString()} 条资料</span>
                    {filters.tag && (
                      <button type="button" className="chip" onClick={() => filter('tag', '')}>
                        #{filters.tag}
                        <X size={12} />
                      </button>
                    )}
                    {filters.authorId && (
                      <button type="button" className="chip" onClick={() => filter('authorId', '')}>
                        <UsersRound size={13} />
                        {selectedAuthor?.handle ? '@' + selectedAuthor.handle : (selectedAuthor?.name ?? '作者')}
                        <X size={12} />
                      </button>
                    )}
                    {filters.folder && (
                      <button type="button" className="chip" onClick={() => filter('folder', '')}>
                        <Folder size={13} />
                        {filters.folder}
                        <X size={12} />
                      </button>
                    )}
                    {(activeFilterCount > 0 || query) && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          setFilters({ sort: 'newest' });
                          setQuery('');
                          setPage(1);
                        }}
                      >
                        清除条件
                      </button>
                    )}
                  </div>
                  <div className="result-actions">
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setSelecting(!selecting);
                        setSelected(new Set());
                      }}
                    >
                      {selecting ? '完成选择' : '批量整理'}
                    </button>
                    <div className="export-dropdown">
                      <button type="button" className="text-button" onClick={() => void exportData('csv')}>
                        <Download size={14} />
                        导出
                      </button>
                    </div>
                    {filters.sort === 'random' && (
                      <button
                        type="button"
                        className="text-button shuffle-button"
                        aria-label="重新打乱"
                        title="重新打乱排序"
                        onClick={reshuffle}
                      >
                        <Shuffle size={16} />
                        <span>重新打乱</span>
                      </button>
                    )}
                    <select
                      aria-label="排序方式"
                      className="sort-select"
                      value={filters.sort ?? 'newest'}
                      onChange={event => filter('sort', event.target.value)}
                    >
                      <option value="saved">最近收录</option>
                      <option value="newest">最新发布</option>
                      <option value="oldest">最早发布</option>
                      <option value="author">按作者</option>
                      <option value="likes">按点赞数</option>
                      <option value="random">随机排序</option>
                    </select>
                  </div>
                </div>

                {error && (
                  <div className="inline-error">
                    <WifiOff size={17} />
                    <span>{error}</span>
                    <button type="button" onClick={refresh}>
                      重试
                    </button>
                    <button type="button" onClick={() => setModal('connect')}>
                      重新连接
                    </button>
                  </div>
                )}

                {selecting && (
                  <div className="bulk-bar">
                    <label>
                      <input
                        type="checkbox"
                        checked={posts.length > 0 && selected.size === posts.length}
                        onChange={event =>
                          setSelected(event.target.checked ? new Set(posts.map(p => p.id)) : new Set())
                        }
                      />
                      本页全选
                    </label>
                    <span>已选 {selected.size} 条</span>
                    <Button disabled={!selected.size || offline} onClick={() => void edit([...selected], { read: true })}>
                      <CheckCheck size={16} />
                      标为已读
                    </Button>
                    <Button disabled={!selected.size || offline} onClick={() => setModal('bulk-tag')}>
                      <Tag size={16} />
                      加标签
                    </Button>
                    <Button disabled={!selected.size || offline} onClick={() => setModal('bulk-folder')}>
                      <Folder size={16} />
                      移到文件夹
                    </Button>
                    <Button
                      disabled={!selected.size || offline}
                      onClick={() => void edit([...selected], { archived: view !== 'archive' })}
                    >
                      <Archive size={16} />
                      {view === 'archive' ? '移回资料库' : '归档'}
                    </Button>
                  </div>
                )}

                {posts.length ? (
                  <div className={`post-grid ${layout === 'list' ? 'list' : ''}`}>
                    {posts.map(post => (
                      <PostCard
                        key={post.id}
                        post={post}
                        selected={selected.has(post.id)}
                        selecting={selecting}
                        onSelect={() =>
                          setSelected(current => {
                            const next = new Set(current);
                            if (next.has(post.id)) next.delete(post.id);
                            else next.add(post.id);
                            return next;
                          })
                        }
                        onOpen={() => setDetail(post)}
                        onPin={() => void edit([post.id], { pinned: !post.pinned })}
                        onTag={chooseTag}
                      />
                    ))}
                  </div>
                ) : !loadingPosts && !offline ? (
                  <div className="no-results">
                    <Search size={30} />
                    <h2>没有找到符合条件的资料</h2>
                    <p>试试其他关键词，或放宽筛选条件。</p>
                    <Button
                      onClick={() => {
                        setQuery('');
                        setFilters({ sort: 'newest' });
                        setPage(1);
                      }}
                    >
                      清除筛选
                    </Button>
                  </div>
                ) : loadingPosts && !posts.length ? (
                  <div className="loading">
                    <Loader2 className="spin" />
                    正在读取资料
                  </div>
                ) : null}

                {pages > 1 && (
                  <div className="pagination">
                    <Button
                      disabled={page <= 1}
                      onClick={() => {
                        setPage(p => p - 1);
                        document.querySelector('.main')?.scrollTo({ top: 0 });
                      }}
                    >
                      <ChevronLeft size={17} />
                      上一页
                    </Button>
                    <span>
                      第 {page} / {pages} 页
                    </span>
                    <Button
                      disabled={page >= pages}
                      onClick={() => {
                        setPage(p => p + 1);
                        document.querySelector('.main')?.scrollTo({ top: 0 });
                      }}
                    >
                      下一页
                      <ChevronRight size={17} />
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <nav className="mobile-tabs">
          {(
            [
              ['all', Inbox, '资料库'],
              ['bookmark', Bookmark, '收藏'],
              ['like', Heart, '点赞'],
              ['settings', Settings, '设置'],
            ] as const
          ).map(([id, Icon, label]) => (
            <button key={id} type="button" className={view === id ? 'active' : ''} onClick={() => navigate(id)}>
              <Icon size={20} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
      </main>

      {notice && (
        <div className="toast" role="status">
          <CircleCheck size={18} />
          {notice}
        </div>
      )}

      {modal === 'connect' && (
        <ConnectModal
          initial={connection?.local ? savedRemote : connection}
          onClose={() => setModal(null)}
          onConnect={connected}
        />
      )}

      {modal === 'import' && (
        <ImportModal
          onClose={() => setModal(null)}
          onDone={result => {
            setModal(null);
            refresh();
            toast(`已收录 ${result.saved} 条资料，新增 ${result.added} 条`);
          }}
        />
      )}

      {modal === 'sync' && (
        <SyncModal
          connected={xAccount.connected}
          onLogin={login}
          onClose={() => setModal(null)}
          onStart={async sources => {
            if (!connection) return;
            await window.shizang?.sync({ connection, sources, mode: 'recent', background: xAccount.connected });
            setModal(null);
          }}
        />
      )}

      {modal === 'bulk-tag' && (
        <BulkTagModal
          count={selected.size}
          onClose={() => setModal(null)}
          onSubmit={tags => edit([...selected], { addTags: tags })}
        />
      )}

      {modal === 'bulk-folder' && (
        <BulkFolderModal
          count={selected.size}
          folders={stats.folders}
          onClose={() => setModal(null)}
          onSubmit={folder => edit([...selected], { folder })}
        />
      )}

      {detail && (
        <PostDetail
          key={detail.id}
          post={detail}
          stats={stats}
          storageName={
            connection?.local ? '本机资料库' : /nas/i.test(connection?.name ?? '') ? 'NAS' : '共享资料库'
          }
          onClose={() => setDetail(null)}
          onTag={chooseTag}
          edit={edit}
          offline={offline}
          refreshMedia={async () => {
            setDetail(await api('/api/posts/' + detail.id));
            refresh();
          }}
        />
      )}
    </div>
  );
}
