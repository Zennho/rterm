import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime } from '../api/tauri';
import { showToast } from '../utils';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  notes: string;
  pubDate: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  error: string | null;
  lastCheckedAt: number | null;
}

type UpdateListener = (state: UpdateState) => void;

const CHECK_INITIAL_DELAY_MS = 3000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 跨平台应用自动更新管理器（基于 Tauri 2 updater + GitHub Releases latest.json） */
export class UpdateManager {
  private state: UpdateState = {
    status: 'idle',
    currentVersion: '0.1.2',
    latestVersion: null,
    notes: '',
    pubDate: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    error: null,
    lastCheckedAt: null
  };
  private listeners = new Set<UpdateListener>();
  private pendingUpdate: Update | null = null;
  private scheduleStarted = false;
  private initialTimer: number | null = null;
  private intervalTimer: number | null = null;

  public getState(): UpdateState {
    return { ...this.state };
  }

  public subscribe(listener: UpdateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    this.listeners.forEach((fn) => fn(snapshot));
  }

  /** 初始化当前应用真实版本号 */
  public async init(): Promise<void> {
    if (!isTauriRuntime()) {
      this.emit({ currentVersion: '0.1.2' });
      return;
    }
    try {
      const version = await getVersion();
      this.emit({ currentVersion: version });
    } catch {
      this.emit({ currentVersion: '0.1.2' });
    }
  }

  /** 启动自动更新定时检查计划（启动 3 秒后首检，之后每 6 小时静默复查） */
  public startAutoCheckSchedule(getEnabled: () => boolean): void {
    if (this.scheduleStarted || !isTauriRuntime()) return;
    this.scheduleStarted = true;

    this.initialTimer = window.setTimeout(() => {
      if (getEnabled()) {
        void this.checkForUpdate({ silent: true, autoDownload: true });
      }
    }, CHECK_INITIAL_DELAY_MS);

    this.intervalTimer = window.setInterval(() => {
      if (getEnabled()) {
        void this.checkForUpdate({ silent: true, autoDownload: true });
      }
    }, CHECK_INTERVAL_MS);
  }

  public dispose(): void {
    if (this.initialTimer !== null) {
      window.clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer !== null) {
      window.clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.listeners.clear();
  }

  /** 检查 GitHub Releases 是否发布新版本，可按需自动后台静默下载 */
  public async checkForUpdate(opts: { silent?: boolean; autoDownload?: boolean } = {}): Promise<void> {
    const silent = opts.silent ?? false;
    const autoDownload = opts.autoDownload ?? true;

    if (
      this.state.status === 'checking' ||
      this.state.status === 'downloading' ||
      this.state.status === 'installing'
    ) {
      return;
    }

    if (!isTauriRuntime()) {
      if (!silent) showToast('浏览器预览模式不支持在线更新，请在桌面客户端中检查');
      return;
    }

    this.emit({ status: 'checking', error: null });
    try {
      const update = await check();
      const now = Date.now();
      if (!update) {
        this.pendingUpdate = null;
        this.emit({
          status: 'up-to-date',
          latestVersion: null,
          notes: '',
          pubDate: null,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          error: null,
          lastCheckedAt: now
        });
        if (!silent) {
          showToast(`当前已是最新版本 v${this.state.currentVersion}`);
        }
        return;
      }

      if (this.pendingUpdate && this.pendingUpdate !== update) {
        void this.pendingUpdate.close().catch(() => {});
      }
      this.pendingUpdate = update;
      this.emit({
        status: 'available',
        currentVersion: update.currentVersion || this.state.currentVersion,
        latestVersion: update.version,
        notes: update.body ?? '',
        pubDate: update.date ?? null,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        error: null,
        lastCheckedAt: now
      });

      if (autoDownload) {
        await this.downloadPending({ silent });
      } else if (!silent) {
        showToast(`发现新版本 v${update.version}，点击即可下载`);
      }
    } catch (e) {
      const msg = String(e);
      this.emit({
        status: 'error',
        error: msg,
        lastCheckedAt: Date.now()
      });
      if (!silent) {
        showToast(`检查更新失败：${msg}`);
      }
    }
  }

  /** 在后台下载已发现的更新包（不中断当前活跃 SSH 会话） */
  public async downloadPending(opts: { silent?: boolean } = {}): Promise<void> {
    const silent = opts.silent ?? false;
    const update = this.pendingUpdate;
    if (!update || this.state.status === 'downloading' || this.state.status === 'installing') {
      return;
    }

    let downloaded = 0;
    let total = 0;
    this.emit({
      status: 'downloading',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      error: null
    });

    try {
      await update.download((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
          downloaded = 0;
          this.emit({ downloadedBytes: 0, totalBytes: total, percent: 0 });
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
          const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
          this.emit({ downloadedBytes: downloaded, totalBytes: total, percent });
        } else if (event.event === 'Finished') {
          this.emit({
            status: 'ready',
            downloadedBytes: total > 0 ? total : downloaded,
            totalBytes: total > 0 ? total : downloaded,
            percent: 100
          });
        }
      });

      if (this.state.status !== 'ready') {
        this.emit({ status: 'ready', percent: 100 });
      }
      showToast(`新版本 v${update.version} 已后台下载就绪，点击顶部更新按钮即可重启升级`);
    } catch (e) {
      const msg = String(e);
      this.emit({ status: 'error', error: msg });
      if (!silent) {
        showToast(`下载更新失败：${msg}`);
      }
    }
  }

  /** 安装已下载完成的更新包并重启应用 */
  public async installAndRelaunch(): Promise<void> {
    const update = this.pendingUpdate;
    if (!update || this.state.status === 'installing') return;

    this.emit({ status: 'installing', error: null });
    try {
      await update.install();
      await relaunch();
    } catch (e) {
      const msg = String(e);
      this.emit({ status: 'error', error: msg });
      showToast(`安装更新失败：${msg}`);
    }
  }
}
