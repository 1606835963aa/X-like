import { useCallback, useEffect, useState } from 'react';
import { Bookmark, CircleCheck, Cloud, Download, Monitor, RefreshCw, Smartphone, Trash2 } from 'lucide-react';
import type { Account, Connection, DeviceInfo } from '../shared/types';
import { APP_VERSION } from '../shared/version';
import { api, savePreference } from './api';
import { Button, formatDate } from './components';
import { ConfirmModal } from './Modals';

type ConfirmState = {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
};

export function SettingsPage({
  connection,
  connectionError,
  savedRemote,
  switching,
  switchLibrary,
  xAccount,
  login,
  connect,
  theme,
  setTheme,
  toast,
  backup,
}: {
  connection: Connection | null;
  connectionError: string;
  savedRemote: Connection | null;
  switching: boolean;
  switchLibrary: (c: Connection | null) => Promise<void>;
  xAccount: { connected: boolean; account: Account | null };
  login: () => void;
  connect: () => void;
  theme: string;
  setTheme: (s: string) => void;
  toast: (s: string) => void;
  backup: () => void;
}) {
  const [key, setKey] = useState('');
  const [currentDeviceId, setCurrentDeviceId] = useState('');
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [autoSync, setAutoSync] = useState(localStorage.getItem('autoSync') === 'true');
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const loadDevices = useCallback(async () => {
    const result = await api('/api/devices');
    setCurrentDeviceId(result.current ?? '');
    setDevices(result.devices ?? []);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setKey('');
    setCurrentDeviceId('');
    setDevices([]);
    void api('/api/devices')
      .then(result => {
        if (cancelled) return;
        setCurrentDeviceId(result.current ?? '');
        setDevices(result.devices ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [connection]);

  return (
    <div className="settings-page">
      <section className="page-heading">
        <div>
          <h1>设置</h1>
          <p>资料库、同步与外观</p>
        </div>
      </section>

      <section className="settings-card">
        <h2>
          <Cloud size={20} />
          资料库
        </h2>
        {window.shizang ? (
          <>
            <div className="setting-row library-switch-row">
              <div>
                <strong>本机资料库</strong>
                <p>收藏、整理和手动保存的视频保存在这台电脑。</p>
              </div>
              {connection?.local ? (
                <span className="device-check">
                  <CircleCheck size={16} />
                  正在使用
                </span>
              ) : (
                <Button disabled={switching} onClick={() => void switchLibrary(null)}>
                  切换到本机
                </Button>
              )}
            </div>
            <div className="setting-row library-switch-row">
              <div>
                <strong>远程资料库</strong>
                <p>
                  {savedRemote
                    ? [savedRemote.name, savedRemote.url].filter(Boolean).join(' · ')
                    : '连接云服务器、普通电脑或 NAS 上的资料库。'}
                </p>
              </div>
              {connection && !connection.local ? (
                <span className="device-check">
                  <CircleCheck size={16} />
                  正在使用
                </span>
              ) : savedRemote ? (
                <Button disabled={switching} onClick={() => void switchLibrary(savedRemote)}>
                  切换到远程
                </Button>
              ) : (
                <Button disabled={switching} onClick={connect}>
                  连接
                </Button>
              )}
            </div>
            {savedRemote && (
              <button type="button" className="text-button" disabled={switching} onClick={connect}>
                更换远程资料库
              </button>
            )}
          </>
        ) : (
          <div className="setting-row">
            <div>
              <strong>{connection?.name ?? '未连接'}</strong>
              <p>{connection?.url ?? '连接共享资料库后即可多端共用'}</p>
            </div>
            <Button onClick={connect}>更换资料库</Button>
          </div>
        )}

        {connection && !connection.local && (
          <div className="setting-row">
            <div>
              <strong>添加另一台设备</strong>
              <p>{key ? `连接码：${key}` : '在另一台设备填写同一个地址和连接码。'}</p>
            </div>
            <div className="setting-actions">
              <Button
                onClick={() => {
                  if (key) {
                    setKey('');
                    return;
                  }
                  void api('/api/connection')
                    .then(result => setKey(result.pairingKey))
                    .catch(err => toast(err instanceof Error ? err.message : '读取连接码失败'));
                }}
              >
                {key ? '隐藏连接码' : '显示连接码'}
              </Button>
              <Button
                onClick={() =>
                  setConfirmState({
                    title: '重置共享连接码？',
                    message: '旧连接码会立即失效，新设备需要使用新连接码加入；已连接的设备不受影响。',
                    confirmLabel: '重置连接码',
                    danger: true,
                    onConfirm: async () => {
                      const result = await api('/api/connection/rotate-key', { method: 'POST' });
                      setKey(result.pairingKey);
                      toast('已生成新的连接码');
                    },
                  })
                }
              >
                重置连接码
              </Button>
            </div>
          </div>
        )}
        {connectionError && (
          <p className="form-error" role="status">
            {connectionError}
          </p>
        )}
      </section>

      {window.shizang && (
        <section className="settings-card">
          <h2>
            <Bookmark size={20} />X 账号
          </h2>
          <div className="setting-row">
            <div>
              <strong>
                {xAccount.connected
                  ? xAccount.account?.handle
                    ? '@' + xAccount.account.handle
                    : '已连接 X'
                  : '尚未连接'}
              </strong>
              <p>在这台电脑登录，并将新增收藏和点赞同步到当前资料库。</p>
            </div>
            <Button onClick={login}>{xAccount.connected ? '打开 X 窗口' : '连接 X'}</Button>
          </div>
          {xAccount.connected && (
            <button
              type="button"
              className="text-button danger"
              onClick={() =>
                setConfirmState({
                  title: '退出 X 登录？',
                  message: '退出这台电脑的 X 登录？已同步到资料库的内容会保留。',
                  confirmLabel: '退出登录',
                  danger: true,
                  onConfirm: async () => {
                    try {
                      await window.shizang!.logoutX();
                      toast('已退出 X 登录');
                    } catch (err) {
                      toast(err instanceof Error ? err.message : '退出失败');
                    }
                  },
                })
              }
            >
              退出 X 登录
            </button>
          )}
        </section>
      )}

      {window.shizang && (
        <section className="settings-card">
          <h2>
            <RefreshCw size={20} />
            同步
          </h2>
          <div className="setting-row">
            <div>
              <strong>打开软件时同步</strong>
              <p>默认关闭。开启后，在启动时读取新增收藏和点赞。</p>
            </div>
            <input
              type="checkbox"
              aria-label="打开软件时同步"
              checked={autoSync}
              onChange={event => {
                setAutoSync(event.target.checked);
                savePreference('autoSync', String(event.target.checked));
              }}
            />
          </div>
        </section>
      )}

      <section className="settings-card">
        <h2>
          <Monitor size={20} />
          外观与备份
        </h2>
        <div className="setting-row">
          <div>
            <strong>界面主题</strong>
            <p>选择适合当前环境的显示方式。</p>
          </div>
          <select aria-label="界面主题" value={theme} onChange={event => setTheme(event.target.value)}>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        <div className="setting-row">
          <div>
            <strong>导出资料备份</strong>
            <p>包含正文、标签、备注和来源记录。</p>
          </div>
          <Button onClick={backup}>
            <Download size={16} />
            导出 JSON
          </Button>
        </div>
      </section>

      <section className="settings-card">
        <h2>
          <Smartphone size={20} />
          已连接的设备
        </h2>
        {devices.map(device => {
          const isCurrent = device.id === currentDeviceId;
          return (
            <div className="setting-row" key={device.id}>
              <div>
                <strong>{device.name}</strong>
                <p>最近访问 {formatDate(device.last_seen_at)}</p>
              </div>
              <div className="setting-actions">
                {isCurrent ? (
                  <span className="device-check">
                    <CircleCheck size={16} />
                    当前设备
                  </span>
                ) : (
                  <Button
                    danger
                    onClick={() =>
                      setConfirmState({
                        title: `移除「${device.name}」？`,
                        message: '移除后，这台设备将无法继续访问资料库，需要重新输入连接码才能加入。',
                        confirmLabel: '确认移除',
                        danger: true,
                        onConfirm: async () => {
                          try {
                            await api('/api/devices/' + encodeURIComponent(device.id), { method: 'DELETE' });
                            await loadDevices();
                            toast(`已移除设备「${device.name}」`);
                          } catch (err) {
                            toast(err instanceof Error ? err.message : '移除设备失败');
                          }
                        },
                      })
                    }
                  >
                    <Trash2 size={14} />
                    移除
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </section>

      <p className="app-version">拾藏 · {APP_VERSION}</p>

      {confirmState && (
        <ConfirmModal
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          danger={confirmState.danger}
          onClose={() => setConfirmState(null)}
          onConfirm={confirmState.onConfirm}
        />
      )}
    </div>
  );
}
