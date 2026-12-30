import {
  sftpCancelTransfer,
  sftpChmod,
  sftpClearFinished,
  sftpCreateFile,
  sftpDownload,
  sftpDownloadDir,
  sftpListLocal,
  sftpListLocalRoots,
  sftpListRemote,
  sftpListTransfers,
  sftpMkdir,
  sftpRemove,
  sftpRename,
  sftpTogglePauseTransfer,
  sftpTransferRemoteToRemote,
  sftpTransferRemoteToRemoteDir,
  sftpUpload,
  sftpUploadDir,
  sftpUploadLocalPaths,
  type WindowDragDropPayload
} from '../api/tauri';
import type { HostConfig, LocalRootItem, SessionInfo, SftpEntry, TransferProgress } from '../api/types';
import { esc, fmtBytes, fmtRate, fmtTime, showToast } from '../utils';
import { FilePreviewModal } from './FilePreviewModal';

const FOLDER_ICO = `<svg class="ico ico-sm" style="color:var(--color-accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const FILE_ICO = `<svg class="ico ico-sm" style="color:var(--color-muted)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;
const FOLLOW_KEY = 'rterm.sftp.followTerminal';

export interface SftpSessionOption {
  sessionId: string;
  hostId: string;
  hostName: string;
  username: string;
  host: string;
  port: number;
  remoteRoot: string;
}

interface InternalDragPayload {
  side: 'left' | 'right';
  entry: SftpEntry;
}

interface RemotePaneContext {
  side: 'left' | 'right';
  sessionId: string;
  path: string;
  selected: SftpEntry | null;
}

export class SftpPanel {
  private root: HTMLElement;
  private leftMode: 'local' | 'remote' = 'local';
  private leftSessionId: string | null = null;
  private leftRemotePath = '.';
  private leftRemoteEntries: SftpEntry[] = [];

  private sessionId: string | null = null;
  private localPath = '';
  private remotePath = '.';
  private localEntries: SftpEntry[] = [];
  private remoteEntries: SftpEntry[] = [];
  private selectedLeft: SftpEntry | null = null;
  private selectedRemote: SftpEntry | null = null;
  private leftFilter = '';
  private remoteFilter = '';
  private activePane: 'left' | 'right' = 'right';

  private connectedSessions: SftpSessionOption[] = [];
  private savedHosts: HostConfig[] = [];
  private transfers: TransferProgress[] = [];
  private maximized = false;
  private followTerminal = true;
  private followTimer: number | null = null;
  private lastFollowedCwd = '';
  private internalDrag: InternalDragPayload | null = null;

  private activeMenuEl: HTMLElement | null = null;
  private activeMenuBtn: HTMLElement | null = null;
  private onDocPointerDown: ((e: PointerEvent) => void) | null = null;
  private onDocKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private crossModalEl: HTMLElement | null = null;
  private previewModal = new FilePreviewModal();

  private onClose: () => void;
  private onSpeedText: (text: string) => void;
  private onConnectHost?: (hostId: string) => Promise<SessionInfo | null>;

  constructor(
    root: HTMLElement,
    onClose: () => void,
    onSpeedText: (text: string) => void,
    onConnectHost?: (hostId: string) => Promise<SessionInfo | null>
  ) {
    this.root = root;
    this.onClose = onClose;
    this.onSpeedText = onSpeedText;
    this.onConnectHost = onConnectHost;
    try {
      const saved = window.localStorage.getItem(FOLLOW_KEY);
      if (saved === '0' || saved === 'false') this.followTerminal = false;
    } catch {
      // 忽略存储不可用场景
    }
    this.initLayout();
    this.updateSessionState();
    this.renderLeftList(true);
    this.renderRemoteList(true);
    this.renderQueue();
    void this.refreshLocal();
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle('collapsed', !visible);
    if (!visible) {
      this.closePopupMenu();
      this.closeCrossModal();
    }
  }

  /** 同步当前已连接的 SSH 会话列表与已保存主机清单，用于双栏跨服切换与跨服发送弹窗 */
  public setAvailableSessions(sessions: SftpSessionOption[], savedHosts: HostConfig[]): void {
    this.connectedSessions = sessions;
    this.savedHosts = savedHosts;

    if (
      this.leftMode === 'remote' &&
      this.leftSessionId &&
      !sessions.some((s) => s.sessionId === this.leftSessionId)
    ) {
      this.leftMode = 'local';
      this.leftSessionId = null;
      this.leftRemoteEntries = [];
      this.selectedLeft = null;
      this.activePane = 'right';
      showToast('左侧远端服务器已断开，已切回本地目录');
      void this.refreshLocal(this.localPath || undefined, true);
    }

    if (this.sessionId && !sessions.some((s) => s.sessionId === this.sessionId)) {
      this.sessionId = null;
      this.remoteEntries = [];
      this.selectedRemote = null;
      this.renderRemoteList(true);
    }

    this.updateSessionState();
  }

  public async setSession(sessionId: string | null, remoteRoot = '.'): Promise<void> {
    this.clearFollowTimer();
    this.sessionId = sessionId;
    this.remotePath = remoteRoot || '.';
    this.lastFollowedCwd = '';
    this.selectedRemote = null;
    if (this.leftMode === 'local') {
      this.activePane = 'right';
    }
    this.updateSessionState();
    if (sessionId) {
      await Promise.all([this.refreshRemote(this.remotePath, true), this.refreshTransfers()]);
    } else {
      this.remoteEntries = [];
      this.renderRemoteList(true);
    }
  }

  /** 当终端通过 OSC 7 上报新的工作目录时，按偏好自动跟随切换远端 SFTP 目录 */
  public followRemoteCwd(sessionId: string, cwd: string): void {
    if (!this.followTerminal || this.sessionId !== sessionId) return;
    const normalized = cwd.trim();
    if (!normalized || normalized === this.remotePath || normalized === this.lastFollowedCwd) return;
    this.lastFollowedCwd = normalized;
    this.clearFollowTimer();
    this.followTimer = window.setTimeout(() => {
      this.followTimer = null;
      if (this.followTerminal && this.sessionId === sessionId) {
        void this.refreshRemote(normalized, true, true);
      }
    }, 160);
  }

  /** 主动跳转远端 SFTP 目录（如点击终端头部路径标签） */
  public async navigateRemote(path: string): Promise<void> {
    if (!this.sessionId || !path.trim()) return;
    await this.refreshRemote(path.trim(), true, false);
  }

  /** 主动跳转本地 SFTP 目录 */
  public async navigateLocal(path: string): Promise<void> {
    if (!path.trim()) return;
    if (this.leftMode !== 'local') {
      this.leftMode = 'local';
      this.leftSessionId = null;
      this.selectedLeft = null;
      this.updateSessionState();
    }
    await this.refreshLocal(path.trim(), true);
  }

  /** 处理 Tauri 2 原生窗口文件/文件夹拖拽事件 */
  public handleWindowDragDrop(payload: WindowDragDropPayload): void {
    if (this.root.classList.contains('collapsed')) {
      this.clearDropHighlights();
      return;
    }

    if (payload.type === 'leave') {
      this.clearDropHighlights();
      return;
    }

    const pos = payload.position;
    const zone = this.hitTestDropZone(pos.x, pos.y);
    this.setDropHighlight(zone);

    if (payload.type === 'drop') {
      this.clearDropHighlights();
      const paths = payload.paths ?? [];
      if (paths.length === 0 || !zone) return;

      if (zone === 'left') {
        if (this.leftMode === 'remote' && this.leftSessionId) {
          void this.uploadExternalPathsTo(this.leftSessionId, this.leftRemotePath, paths, 'left');
        } else {
          void this.openDroppedLocalPath(paths[0]);
        }
      } else if (zone === 'right') {
        if (!this.sessionId) {
          showToast('请先连接 SSH 主机后再拖入上传');
          return;
        }
        void this.uploadExternalPathsTo(this.sessionId, this.remotePath, paths, 'right');
      }
    }
  }

  public upsertTransfer(progress: TransferProgress): void {
    const idx = this.transfers.findIndex((t) => t.id === progress.id);
    if (idx >= 0) this.transfers[idx] = progress;
    else this.transfers.unshift(progress);
    this.renderQueue();
    if (progress.status === 'completed') {
      if (progress.direction === 'remoteToRemote') {
        if (progress.targetSessionId && progress.targetSessionId === this.sessionId) {
          void this.refreshRemote(this.remotePath);
        }
        if (
          this.leftMode === 'remote' &&
          progress.targetSessionId &&
          progress.targetSessionId === this.leftSessionId
        ) {
          void this.refreshLeftRemote(this.leftRemotePath);
        }
      } else if (progress.direction === 'upload') {
        if (progress.sessionId === this.sessionId) void this.refreshRemote(this.remotePath);
        if (this.leftMode === 'remote' && progress.sessionId === this.leftSessionId) {
          void this.refreshLeftRemote(this.leftRemotePath);
        }
      } else if (progress.direction === 'download' && this.leftMode === 'local') {
        void this.refreshLocal(this.localPath);
      }
    }
  }

  private clearFollowTimer(): void {
    if (this.followTimer !== null) {
      window.clearTimeout(this.followTimer);
      this.followTimer = null;
    }
  }

  private getSessionMeta(sessionId: string | null): SftpSessionOption | null {
    if (!sessionId) return null;
    return this.connectedSessions.find((s) => s.sessionId === sessionId) ?? null;
  }

  private getTargetRemotePane(requireSelection = false): RemotePaneContext | null {
    const leftCtx: RemotePaneContext | null =
      this.leftMode === 'remote' && this.leftSessionId
        ? {
            side: 'left',
            sessionId: this.leftSessionId,
            path: this.leftRemotePath,
            selected: this.selectedLeft
          }
        : null;
    const rightCtx: RemotePaneContext | null = this.sessionId
      ? {
          side: 'right',
          sessionId: this.sessionId,
          path: this.remotePath,
          selected: this.selectedRemote
        }
      : null;

    const primary = this.activePane === 'left' ? leftCtx : rightCtx;
    const secondary = this.activePane === 'left' ? rightCtx : leftCtx;

    if (requireSelection) {
      if (primary?.selected) return primary;
      if (secondary?.selected) return secondary;
    }
    return primary ?? secondary;
  }

  private hitTestDropZone(rawX: number, rawY: number): 'left' | 'right' | null {
    const leftPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const rightPane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');
    if (!leftPane || !rightPane) return null;

    // Tauri 2 在高分屏下上报的拖拽坐标通常为物理像素，按 devicePixelRatio 兼容换算
    const dpr = window.devicePixelRatio || 1;
    const test = (x: number, y: number): 'left' | 'right' | null => {
      const rRect = rightPane.getBoundingClientRect();
      if (x >= rRect.left && x <= rRect.right && y >= rRect.top && y <= rRect.bottom) return 'right';
      const lRect = leftPane.getBoundingClientRect();
      if (x >= lRect.left && x <= lRect.right && y >= lRect.top && y <= lRect.bottom) return 'left';
      return null;
    };

    return test(rawX / dpr, rawY / dpr) ?? (dpr !== 1 ? test(rawX, rawY) : null);
  }

  private setDropHighlight(zone: 'left' | 'right' | null): void {
    const leftPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const rightPane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');
    const leftCanAccept = this.leftMode === 'local' || !!this.leftSessionId;
    leftPane?.classList.toggle('drag-over', zone === 'left' && leftCanAccept);
    rightPane?.classList.toggle('drag-over', zone === 'right' && !!this.sessionId);
  }

  private clearDropHighlights(): void {
    this.setDropHighlight(null);
  }

  private async openDroppedLocalPath(droppedPath: string): Promise<void> {
    try {
      const res = await sftpListLocal(droppedPath);
      this.localPath = res.path;
      this.localEntries = res.entries;
      this.renderLeftList(true);
    } catch {
      const parent = this.parentDir(droppedPath);
      await this.refreshLocal(parent, true);
    }
  }

  private async uploadExternalPathsTo(
    sessionId: string,
    remoteDir: string,
    paths: string[],
    pane: 'left' | 'right'
  ): Promise<void> {
    try {
      const summary = await sftpUploadLocalPaths(sessionId, paths, remoteDir);
      if (pane === 'left') await this.refreshLeftRemote(this.leftRemotePath);
      else await this.refreshRemote(this.remotePath);
      const skipHint = summary.skipped > 0 ? `（跳过 ${summary.skipped} 项）` : '';
      if (summary.createdDirs > 0) {
        showToast(`已入队上传 ${summary.queuedFiles} 个文件、${summary.createdDirs} 个目录${skipHint}`);
      } else {
        showToast(`已入队上传 ${summary.queuedFiles} 个文件${skipHint}`);
      }
    } catch (e) {
      showToast(`拖拽上传失败：${String(e)}`);
    }
  }

  private async uploadEntry(entry: SftpEntry): Promise<void> {
    if (!this.sessionId) return;
    const target = this.joinRemote(this.remotePath, entry.name);
    try {
      if (entry.isDir) {
        const summary = await sftpUploadDir(this.sessionId, entry.fullPath, target);
        await this.refreshRemote(this.remotePath);
        const skipHint = summary.skipped > 0 ? `（跳过 ${summary.skipped} 项）` : '';
        showToast(`目录上传已入队：${summary.queuedFiles} 个文件、${summary.createdDirs} 个目录${skipHint}`);
      } else {
        const tf = await sftpUpload(this.sessionId, entry.fullPath, target);
        this.upsertTransfer(tf);
      }
    } catch (e) {
      showToast(`上传失败：${String(e)}`);
    }
  }

  private async downloadEntry(entry: SftpEntry): Promise<void> {
    if (!this.sessionId) return;
    const target = this.joinLocal(this.localPath, entry.name);
    try {
      if (entry.isDir) {
        const summary = await sftpDownloadDir(this.sessionId, entry.fullPath, target);
        await this.refreshLocal(this.localPath);
        const skipHint = summary.skipped > 0 ? `（跳过 ${summary.skipped} 项）` : '';
        showToast(`目录下载已入队：${summary.queuedFiles} 个文件、${summary.createdDirs} 个目录${skipHint}`);
      } else {
        const tf = await sftpDownload(this.sessionId, entry.fullPath, target);
        this.upsertTransfer(tf);
      }
    } catch (e) {
      showToast(`下载失败：${String(e)}`);
    }
  }

  /** 在两台已连接服务器之间直接流式传输文件或递归目录 */
  private async transferBetweenServers(
    sourceSessionId: string,
    targetSessionId: string,
    entry: SftpEntry,
    targetDir: string,
    targetName = entry.name
  ): Promise<boolean> {
    const cleanName = targetName.trim();
    if (!cleanName || cleanName.includes('/')) {
      showToast('目标名称不能为空且不能包含路径分隔符 /');
      return false;
    }
    const cleanDir = targetDir.trim() || '.';
    const targetPath = this.joinRemote(cleanDir, cleanName);
    const srcName = this.getSessionMeta(sourceSessionId)?.hostName ?? '源服务器';
    const dstName = this.getSessionMeta(targetSessionId)?.hostName ?? '目标服务器';

    try {
      if (entry.isDir) {
        const summary = await sftpTransferRemoteToRemoteDir(
          sourceSessionId,
          targetSessionId,
          entry.fullPath,
          targetPath
        );
        if (targetSessionId === this.sessionId) void this.refreshRemote(this.remotePath);
        if (this.leftMode === 'remote' && targetSessionId === this.leftSessionId) {
          void this.refreshLeftRemote(this.leftRemotePath);
        }
        const skipHint = summary.skipped > 0 ? `（跳过 ${summary.skipped} 项）` : '';
        showToast(
          `跨服目录直传已入队 (${srcName} → ${dstName})：${summary.queuedFiles} 个文件、${summary.createdDirs} 个目录${skipHint}`
        );
      } else {
        const tf = await sftpTransferRemoteToRemote(
          sourceSessionId,
          targetSessionId,
          entry.fullPath,
          targetPath
        );
        this.upsertTransfer(tf);
        showToast(`跨服直传已入队：${entry.name} (${srcName} → ${dstName})`);
      }
      return true;
    } catch (e) {
      showToast(`跨服传输失败：${String(e)}`);
      return false;
    }
  }

  private async switchLeftToLocal(): Promise<void> {
    this.leftMode = 'local';
    this.leftSessionId = null;
    this.leftRemoteEntries = [];
    this.selectedLeft = null;
    this.activePane = 'right';
    this.updateSessionState();
    await this.refreshLocal(this.localPath || undefined, true);
  }

  private async switchLeftToRemote(sessionId: string): Promise<void> {
    const meta = this.getSessionMeta(sessionId);
    if (!meta) return;
    this.leftMode = 'remote';
    this.leftSessionId = sessionId;
    this.leftRemotePath = meta.remoteRoot || '.';
    this.selectedLeft = null;
    this.activePane = 'left';
    this.updateSessionState();
    await this.refreshLeftRemote(this.leftRemotePath, true);
  }

  private async switchRightToRemote(sessionId: string): Promise<void> {
    const meta = this.getSessionMeta(sessionId);
    if (!meta) return;
    this.clearFollowTimer();
    this.sessionId = sessionId;
    this.remotePath = meta.remoteRoot || '.';
    this.lastFollowedCwd = '';
    this.selectedRemote = null;
    this.activePane = 'right';
    this.updateSessionState();
    await this.refreshRemote(this.remotePath, true);
  }

  private async refreshLocal(path?: string, forceResetScroll = false): Promise<void> {
    const prevPath = this.localPath;
    try {
      const res = await sftpListLocal(path);
      const dirChanged = res.path !== prevPath;
      this.localPath = res.path;
      this.localEntries = res.entries;
      if (this.leftMode === 'local') {
        this.renderLeftList(forceResetScroll || dirChanged);
      }
    } catch (e) {
      showToast(`读取本地目录失败：${String(e)}`);
    }
  }

  private async refreshLeftRemote(path: string, forceResetScroll = false, silent = false): Promise<void> {
    if (!this.leftSessionId) return;
    const prevPath = this.leftRemotePath;
    try {
      const res = await sftpListRemote(this.leftSessionId, path);
      const dirChanged = res.path !== prevPath;
      this.leftRemotePath = res.path;
      this.leftRemoteEntries = res.entries;
      if (this.leftMode === 'remote') {
        this.renderLeftList(forceResetScroll || dirChanged);
      }
    } catch (e) {
      if (!silent) showToast(`读取左侧远端目录失败：${String(e)}`);
    }
  }

  private async refreshRemote(path: string, forceResetScroll = false, silent = false): Promise<void> {
    if (!this.sessionId) return;
    const prevPath = this.remotePath;
    try {
      const res = await sftpListRemote(this.sessionId, path);
      const dirChanged = res.path !== prevPath;
      this.remotePath = res.path;
      this.remoteEntries = res.entries;
      this.renderRemoteList(forceResetScroll || dirChanged);
    } catch (e) {
      if (!silent) showToast(`读取远端目录失败：${String(e)}`);
    }
  }

  private async refreshTransfers(): Promise<void> {
    this.transfers = await sftpListTransfers();
    this.renderQueue();
  }

  private parentDir(p: string): string {
    const trimmed = p.trim();
    // Windows 盘符根路径处理（如 C:\Users -> C:\，C:\ -> C:\）
    const winMatch = /^([A-Za-z]:)(?:[\\/]+(.*))?$/.exec(trimmed);
    if (winMatch) {
      const drive = winMatch[1];
      const rest = (winMatch[2] ?? '').replace(/[\\/]+$/, '');
      if (!rest) return `${drive}\\`;
      const idx = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'));
      if (idx < 0) return `${drive}\\`;
      return `${drive}\\${rest.slice(0, idx)}`;
    }
    const clean = trimmed.replace(/[\\/]+$/, '');
    if (!clean) return '/';
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    if (idx <= 0) return '/';
    return clean.slice(0, idx);
  }

  private getLocalRootLabel(path: string): string {
    const winDrive = /^([A-Za-z]:)/.exec(path.trim());
    if (winDrive) return winDrive[1].toUpperCase();
    return path.startsWith('/') ? '/' : '位置';
  }

  private closePopupMenu(): void {
    if (this.activeMenuEl) {
      this.activeMenuEl.remove();
      this.activeMenuEl = null;
    }
    if (this.activeMenuBtn) {
      this.activeMenuBtn.classList.remove('open');
      this.activeMenuBtn = null;
    }
    if (this.onDocPointerDown) {
      document.removeEventListener('pointerdown', this.onDocPointerDown, true);
      this.onDocPointerDown = null;
    }
    if (this.onDocKeyDown) {
      document.removeEventListener('keydown', this.onDocKeyDown, true);
      this.onDocKeyDown = null;
    }
  }

  private openAnchoredMenu(btn: HTMLElement, menu: HTMLElement): void {
    this.closePopupMenu();
    document.body.appendChild(menu);
    this.activeMenuEl = menu;
    this.activeMenuBtn = btn;
    btn.classList.add('open');

    const rect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left;
    if (left + menuRect.width > vw - 8) left = Math.max(8, vw - menuRect.width - 8);
    let top = rect.bottom + 4;
    if (top + menuRect.height > vh - 8 && rect.top - menuRect.height - 4 >= 8) {
      top = rect.top - menuRect.height - 4;
    }
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    this.onDocPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menu.contains(target) || btn.contains(target))) return;
      this.closePopupMenu();
    };
    this.onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.closePopupMenu();
    };
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
    document.addEventListener('keydown', this.onDocKeyDown, true);
  }

  private async toggleRootMenu(): Promise<void> {
    if (this.leftMode !== 'local') return;
    const btn = this.root.querySelector<HTMLButtonElement>('#sftp-local-root-btn');
    if (!btn) return;
    if (this.activeMenuBtn === btn) {
      this.closePopupMenu();
      return;
    }

    let roots: LocalRootItem[] = [];
    try {
      roots = await sftpListLocalRoots();
    } catch (e) {
      showToast(`读取本地磁盘列表失败：${String(e)}`);
      return;
    }
    if (roots.length === 0) return;

    const favorites = roots.filter((r) => r.kind === 'home' || r.kind === 'folder');
    const drives = roots.filter((r) => r.kind === 'drive' || r.kind === 'root');
    const currentNorm = this.localPath.replace(/[\\/]+$/, '').toLowerCase();
    const currentDrive = /^([a-z]:)/i.exec(this.localPath)?.[1].toLowerCase() ?? '';

    const renderGroup = (title: string, items: LocalRootItem[]): string => {
      if (items.length === 0) return '';
      return `
        <div class="sftp-root-group-title">${esc(title)}</div>
        ${items
          .map((item) => {
            const itemNorm = item.path.replace(/[\\/]+$/, '').toLowerCase();
            const isExact = itemNorm === currentNorm;
            const isActiveDrive =
              item.kind === 'drive' && currentDrive !== '' && item.path.slice(0, 2).toLowerCase() === currentDrive;
            const active =
              isExact ||
              (isActiveDrive &&
                !favorites.some((f) => f.path.replace(/[\\/]+$/, '').toLowerCase() === currentNorm));
            return `
              <button type="button" class="sftp-root-item ${active ? 'active' : ''}" data-root-path="${esc(item.path)}" title="${esc(item.path)}">
                <span class="sftp-root-item-label">${esc(item.label)}</span>
                <span class="sftp-root-item-path">${esc(item.path)}</span>
              </button>`;
          })
          .join('')}`;
    };

    const menu = document.createElement('div');
    menu.className = 'sftp-root-menu';
    menu.innerHTML = [
      renderGroup('常用位置', favorites),
      favorites.length > 0 && drives.length > 0 ? '<div class="sftp-root-sep"></div>' : '',
      renderGroup('磁盘与挂载点', drives)
    ].join('');

    this.openAnchoredMenu(btn, menu);
    menu.querySelectorAll<HTMLButtonElement>('[data-root-path]').forEach((itemBtn) => {
      itemBtn.addEventListener('click', () => {
        const target = itemBtn.dataset.rootPath;
        this.closePopupMenu();
        if (target) void this.refreshLocal(target, true);
      });
    });
  }

  /** 切换左栏数据源（本地目录 / 任意已连接 SSH 服务器 / 连接其他已保存主机） */
  private toggleSourceMenu(side: 'left' | 'right'): void {
    const btn = this.root.querySelector<HTMLButtonElement>(
      side === 'left' ? '#sftp-left-source-btn' : '#sftp-right-source-btn'
    );
    if (!btn) return;
    if (this.activeMenuBtn === btn) {
      this.closePopupMenu();
      return;
    }

    const connectedHostIds = new Set(this.connectedSessions.map((s) => s.hostId));
    const offlineHosts = this.savedHosts.filter((h) => !connectedHostIds.has(h.id));
    const sections: string[] = [];

    if (side === 'left') {
      sections.push(`
        <div class="sftp-root-group-title">本地文件系统</div>
        <button type="button" class="sftp-root-item ${this.leftMode === 'local' ? 'active' : ''}" data-pick-local="1">
          <span class="sftp-root-item-label">本地目录</span>
          <span class="sftp-root-item-path">${esc(this.localPath || '本机')}</span>
        </button>`);
    }

    if (this.connectedSessions.length > 0) {
      const activeSid = side === 'left' ? (this.leftMode === 'remote' ? this.leftSessionId : null) : this.sessionId;
      sections.push(`
        ${sections.length > 0 ? '<div class="sftp-root-sep"></div>' : ''}
        <div class="sftp-root-group-title">已连接服务器（跨服直传）</div>
        ${this.connectedSessions
          .map(
            (s) => `
          <button type="button" class="sftp-root-item ${activeSid === s.sessionId ? 'active' : ''}" data-pick-session="${esc(s.sessionId)}" title="${esc(`${s.username}@${s.host}:${s.port}`)}">
            <span class="sftp-root-dot online"></span>
            <span class="sftp-root-item-label">${esc(s.hostName)}</span>
            <span class="sftp-root-item-path">${esc(`${s.username}@${s.host}`)}</span>
          </button>`
          )
          .join('')}`);
    } else if (side === 'left') {
      sections.push(`
        <div class="sftp-root-sep"></div>
        <div class="sftp-root-group-title">已连接服务器</div>
        <div style="padding:6px 8px;font-size:11px;color:var(--color-muted)">连接多台 SSH 主机后，可在此切换双栏跨服直传</div>`);
    }

    if (offlineHosts.length > 0 && this.onConnectHost) {
      sections.push(`
        <div class="sftp-root-sep"></div>
        <div class="sftp-root-group-title">其他主机（点击连接）</div>
        ${offlineHosts
          .slice(0, 8)
          .map(
            (h) => `
          <button type="button" class="sftp-root-item" data-connect-host="${esc(h.id)}" title="连接 ${esc(h.name)} (${esc(h.host)})">
            <span class="sftp-root-dot"></span>
            <span class="sftp-root-item-label">${esc(h.name)}</span>
            <span class="sftp-root-item-path">${esc(`${h.username}@${h.host}`)}</span>
          </button>`
          )
          .join('')}`);
    }

    const menu = document.createElement('div');
    menu.className = 'sftp-root-menu';
    menu.innerHTML = sections.join('');
    this.openAnchoredMenu(btn, menu);

    menu.querySelector<HTMLButtonElement>('[data-pick-local]')?.addEventListener('click', () => {
      this.closePopupMenu();
      void this.switchLeftToLocal();
    });

    menu.querySelectorAll<HTMLButtonElement>('[data-pick-session]').forEach((itemBtn) => {
      itemBtn.addEventListener('click', () => {
        const sid = itemBtn.dataset.pickSession!;
        this.closePopupMenu();
        if (side === 'left') void this.switchLeftToRemote(sid);
        else void this.switchRightToRemote(sid);
      });
    });

    menu.querySelectorAll<HTMLButtonElement>('[data-connect-host]').forEach((itemBtn) => {
      itemBtn.addEventListener('click', async () => {
        const hostId = itemBtn.dataset.connectHost!;
        this.closePopupMenu();
        if (!this.onConnectHost) return;
        const prevRightSid = this.sessionId;
        const info = await this.onConnectHost(hostId);
        if (!info) return;
        if (side === 'left') {
          // 保持右侧原有服务器（若存在），左侧挂载刚连接的新服务器，便于直接双栏跨服互传
          if (prevRightSid && prevRightSid !== info.sessionId) {
            await this.switchRightToRemote(prevRightSid);
          }
          await this.switchLeftToRemote(info.sessionId);
        } else {
          await this.switchRightToRemote(info.sessionId);
        }
      });
    });
  }

  private closeCrossModal(): void {
    if (this.crossModalEl) {
      this.crossModalEl.remove();
      this.crossModalEl = null;
    }
  }

  /** 打开快捷「跨服发送」弹窗，支持向任意已连接服务器指定目录直传文件或目录 */
  private openCrossSendModal(ctx: RemotePaneContext): void {
    const entry = ctx.selected;
    if (!entry) return;
    this.closeCrossModal();

    const sourceMeta = this.getSessionMeta(ctx.sessionId);
    const sourceLabel = sourceMeta ? `${sourceMeta.hostName} (${sourceMeta.username}@${sourceMeta.host})` : ctx.sessionId;

    // 默认优先选择另一侧已打开的远端服务器，其次选择其他任意已连接服务器
    const oppositeSid =
      ctx.side === 'right'
        ? this.leftMode === 'remote'
          ? this.leftSessionId
          : null
        : this.sessionId;

    const preferredTarget =
      (oppositeSid && oppositeSid !== ctx.sessionId ? this.getSessionMeta(oppositeSid) : null) ??
      this.connectedSessions.find((s) => s.sessionId !== ctx.sessionId) ??
      this.connectedSessions[0] ??
      null;

    const defaultDirForSession = (sid: string): string => {
      if (sid === this.sessionId && this.remotePath) return this.remotePath;
      if (this.leftMode === 'remote' && sid === this.leftSessionId && this.leftRemotePath) {
        return this.leftRemotePath;
      }
      return this.getSessionMeta(sid)?.remoteRoot || '.';
    };

    let selectedTargetSid = preferredTarget?.sessionId ?? '';
    let targetDir = selectedTargetSid ? defaultDirForSession(selectedTargetSid) : '.';
    let targetName = entry.name;

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    document.body.appendChild(backdrop);
    this.crossModalEl = backdrop;

    const renderModal = () => {
      const connectedHostIds = new Set(this.connectedSessions.map((s) => s.hostId));
      const offlineHosts = this.savedHosts.filter((h) => !connectedHostIds.has(h.id));
      const otherConnectedCount = this.connectedSessions.filter((s) => s.sessionId !== ctx.sessionId).length;
      const previewFull = this.joinRemote(targetDir.trim() || '.', targetName.trim() || entry.name);

      backdrop.innerHTML = `
        <div class="modal-dialog sftp-cross-modal-card">
          <div class="modal-head">
            <h2 class="modal-title">跨服务器发送${entry.isDir ? '目录' : '文件'}</h2>
            <button type="button" class="btn ghost icon" id="cross-close">×</button>
          </div>
          <div class="modal-body">
            <div class="sftp-cross-source-box">
              <div class="sftp-cross-source-top">
                <span>源服务器：${esc(sourceLabel)}</span>
                <span class="badge neutral">${entry.isDir ? '目录（递归）' : fmtBytes(entry.size)}</span>
              </div>
              <div class="sftp-cross-source-path">${esc(entry.fullPath)}</div>
            </div>

            <div class="field">
              <label>目标服务器</label>
              <select class="select" id="cross-target-session">
                ${this.connectedSessions
                  .map((s) => {
                    const sameHint = s.sessionId === ctx.sessionId ? '（当前服务器）' : '';
                    return `<option value="${esc(s.sessionId)}" ${s.sessionId === selectedTargetSid ? 'selected' : ''}>${esc(s.hostName)} · ${esc(`${s.username}@${s.host}:${s.port}`)}${sameHint}</option>`;
                  })
                  .join('')}
              </select>
            </div>

            ${
              otherConnectedCount === 0
                ? `<div class="callout info" style="margin-bottom:10px">
                    当前仅连接了 1 台服务器。可先连接另一台已保存主机后再直传，也可发送到当前服务器的其他路径。
                    ${
                      offlineHosts.length > 0 && this.onConnectHost
                        ? `<div class="sftp-cross-offline-list">
                            ${offlineHosts
                              .slice(0, 6)
                              .map(
                                (h) =>
                                  `<button type="button" class="btn sm" data-cross-connect="${esc(h.id)}">连接 ${esc(h.name)}</button>`
                              )
                              .join('')}
                          </div>`
                        : ''
                    }
                  </div>`
                : ''
            }

            <div class="field">
              <label>目标服务器目录</label>
              <input class="input mono" id="cross-target-dir" value="${esc(targetDir)}" placeholder="/tmp 或远端目标目录" spellcheck="false" />
            </div>

            <div class="field">
              <label>目标${entry.isDir ? '目录' : '文件'}名称</label>
              <input class="input mono" id="cross-target-name" value="${esc(targetName)}" spellcheck="false" />
            </div>

            <div class="callout info" id="cross-preview-path">
              直传目标路径：<span class="mono">${esc(previewFull)}</span>（内存流式直传，不落本地临时文件，支持 BLAKE3 断点续传）
            </div>
          </div>
          <div class="modal-foot">
            <span class="mon-sub">支持后台队列与暂停/取消</span>
            <div style="display:flex;gap:8px">
              <button type="button" class="btn" id="cross-cancel">取消</button>
              <button type="button" class="btn primary" id="cross-submit" ${!selectedTargetSid ? 'disabled' : ''}>立即发送</button>
            </div>
          </div>
        </div>`;

      const updatePreview = () => {
        const previewEl = backdrop.querySelector<HTMLElement>('#cross-preview-path');
        if (!previewEl) return;
        const nextFull = this.joinRemote(targetDir.trim() || '.', targetName.trim() || entry.name);
        previewEl.innerHTML = `直传目标路径：<span class="mono">${esc(nextFull)}</span>（内存流式直传，不落本地临时文件，支持 BLAKE3 断点续传）`;
      };

      backdrop.querySelector('#cross-close')?.addEventListener('click', () => this.closeCrossModal());
      backdrop.querySelector('#cross-cancel')?.addEventListener('click', () => this.closeCrossModal());

      const selEl = backdrop.querySelector<HTMLSelectElement>('#cross-target-session');
      selEl?.addEventListener('change', () => {
        selectedTargetSid = selEl.value;
        targetDir = defaultDirForSession(selectedTargetSid);
        const dirEl = backdrop.querySelector<HTMLInputElement>('#cross-target-dir');
        if (dirEl) dirEl.value = targetDir;
        updatePreview();
      });

      const dirInput = backdrop.querySelector<HTMLInputElement>('#cross-target-dir');
      dirInput?.addEventListener('input', () => {
        targetDir = dirInput.value;
        updatePreview();
      });

      const nameInput = backdrop.querySelector<HTMLInputElement>('#cross-target-name');
      nameInput?.addEventListener('input', () => {
        targetName = nameInput.value;
        updatePreview();
      });

      backdrop.querySelectorAll<HTMLButtonElement>('[data-cross-connect]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!this.onConnectHost) return;
          const hostId = btn.dataset.crossConnect!;
          btn.disabled = true;
          btn.textContent = '连接中…';
          const info = await this.onConnectHost(hostId);
          if (info && this.crossModalEl === backdrop) {
            selectedTargetSid = info.sessionId;
            targetDir = info.remoteRoot || '.';
            renderModal();
          } else if (this.crossModalEl === backdrop) {
            renderModal();
          }
        });
      });

      backdrop.querySelector('#cross-submit')?.addEventListener('click', async () => {
        if (!selectedTargetSid) return;
        const submitBtn = backdrop.querySelector<HTMLButtonElement>('#cross-submit');
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = '入队中…';
        }
        const ok = await this.transferBetweenServers(
          ctx.sessionId,
          selectedTargetSid,
          entry,
          targetDir,
          targetName
        );
        if (ok) {
          this.closeCrossModal();
        } else if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = '立即发送';
        }
      });
    };

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeCrossModal();
    });
    renderModal();
  }

  private joinRemote(dir: string, name: string): string {
    const d = dir.trim();
    const n = name.trim().replace(/^\/+/, '');
    if (!d || d === '.') return n;
    return d.endsWith('/') ? `${d}${n}` : `${d}/${n}`;
  }

  private joinLocal(dir: string, name: string): string {
    const sep = dir.includes('\\') ? '\\' : '/';
    return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
  }

  /** 仅初始化一次面板骨架与事件绑定，避免点击文件时重建 DOM 导致滚动条跳回顶部。 */
  private initLayout(): void {
    this.root.classList.toggle('maximized', this.maximized);
    this.root.innerHTML = `
      <div class="sftp-topbar">
        <div class="sftp-title-group">
          <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
          <span>SFTP 双栏传输</span>
          <span class="badge neutral" id="sftp-session-badge">等待会话</span>
        </div>
        <div class="sftp-actions">
          <button class="btn ghost sm" id="sftp-preview-btn" title="预览或编辑选中的远端文件（亦可双击远端文件）" disabled>预览</button>
          <button class="btn ghost sm sftp-cross-btn" id="sftp-cross-btn" title="将选中的远端文件或目录直接发送到另一台服务器" disabled>跨服发送</button>
          <button class="btn ghost sm sftp-follow-btn ${this.followTerminal ? 'active' : ''}" id="sftp-follow-btn" title="通过 OSC 7 自动跟随终端当前目录">跟随终端</button>
          <button class="btn ghost sm" id="sftp-touch-btn" disabled>新建文件</button>
          <button class="btn ghost sm" id="sftp-mkdir-btn" disabled>新建目录</button>
          <button class="btn ghost sm" id="sftp-rename-btn" disabled>重命名</button>
          <button class="btn ghost sm" id="sftp-chmod-btn" disabled>改权限</button>
          <button class="btn ghost sm" id="sftp-rm-btn" disabled>删除</button>
          <button class="btn ghost sm" id="sftp-clear-btn">清空已完成</button>
          <button class="btn ghost sm" id="sftp-max-btn">展开</button>
          <button class="btn ghost icon" id="sftp-hide-btn" title="折叠">
            <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 9 6 6 6-6"/></svg>
          </button>
        </div>
      </div>

      <div class="sftp-dual">
        <div class="sftp-pane" id="sftp-local-pane" data-drop-label="释放以下载到当前本地目录">
          <div class="sftp-pane-head">
            <button class="sftp-source-btn" id="sftp-left-source-btn" type="button" title="切换左侧数据源：本地目录或其他已连接服务器">
              <span class="sftp-source-btn-text" id="sftp-left-source-label">本地</span>
              <span class="sftp-root-caret">▾</span>
            </button>
            <button class="sftp-root-btn" id="sftp-local-root-btn" type="button" title="快速切换磁盘盘符或常用目录">
              <span id="sftp-local-root-label">位置</span>
              <span class="sftp-root-caret">▾</span>
            </button>
            <button class="btn ghost icon" id="sftp-local-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <button class="btn ghost icon" id="sftp-local-refresh" style="width:22px;height:22px" title="刷新当前目录">↻</button>
            <input class="sftp-path-input" id="sftp-local-path" type="text" title="回车跳转路径" spellcheck="false" />
            <input class="sftp-filter-input" id="sftp-left-filter" type="text" placeholder="筛选…" title="按名称过滤当前目录" spellcheck="false" />
          </div>
          <div class="sftp-table-wrap" id="sftp-local-wrap">
            <table class="sftp-table">
              <thead><tr><th>名称</th><th style="width:68px">大小</th><th style="width:90px" id="sftp-left-col3">修改时间</th></tr></thead>
              <tbody id="sftp-local-tbody"></tbody>
            </table>
          </div>
        </div>

        <div class="sftp-bridge">
          <button class="btn icon" id="sftp-up-btn" title="上传选中文件或目录到远端" disabled>→</button>
          <button class="btn icon" id="sftp-down-btn" title="下载选中文件或目录到本地" disabled>←</button>
        </div>

        <div class="sftp-pane" id="sftp-remote-pane" data-drop-label="释放以上传到当前远端目录">
          <div class="sftp-pane-head">
            <button class="sftp-source-btn remote" id="sftp-right-source-btn" type="button" title="切换右侧远端服务器">
              <span class="sftp-source-btn-text" id="sftp-right-source-label">远端</span>
              <span class="sftp-root-caret">▾</span>
            </button>
            <button class="btn ghost icon" id="sftp-remote-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <button class="btn ghost icon" id="sftp-remote-refresh" style="width:22px;height:22px" title="刷新当前远端目录">↻</button>
            <input class="sftp-path-input" id="sftp-remote-path" type="text" title="回车跳转远端路径" spellcheck="false" />
            <input class="sftp-filter-input" id="sftp-remote-filter" type="text" placeholder="筛选…" title="按名称过滤当前目录" spellcheck="false" />
          </div>
          <div class="sftp-table-wrap" id="sftp-remote-wrap">
            <table class="sftp-table">
              <thead><tr><th>名称</th><th style="width:68px">大小</th><th style="width:88px">权限</th></tr></thead>
              <tbody id="sftp-remote-tbody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="transfer-queue" id="sftp-queue"></div>`;

    this.bindEvents();
  }

  /** 局部同步会话状态徽标、左右栏标签与操作按钮可用性。 */
  private updateSessionState(): void {
    const leftRemote = this.leftMode === 'remote' && !!this.leftSessionId;
    const rightRemote = !!this.sessionId;
    const anyRemote = leftRemote || rightRemote;
    const crossDual = leftRemote && rightRemote;

    const leftMeta = this.getSessionMeta(this.leftSessionId);
    const rightMeta = this.getSessionMeta(this.sessionId);

    const badge = this.root.querySelector<HTMLElement>('#sftp-session-badge');
    if (badge) {
      badge.className = `badge ${anyRemote ? 'ok' : 'neutral'}`;
      badge.textContent = crossDual
        ? '跨服直传 · BLAKE3 续传'
        : anyRemote
        ? '通道复用 · BLAKE3 续传'
        : '等待会话';
    }

    const leftSourceBtn = this.root.querySelector<HTMLButtonElement>('#sftp-left-source-btn');
    const leftSourceLabel = this.root.querySelector<HTMLElement>('#sftp-left-source-label');
    if (leftSourceBtn && leftSourceLabel) {
      leftSourceBtn.classList.toggle('remote-alt', leftRemote);
      leftSourceLabel.textContent = leftRemote ? `远端 · ${leftMeta?.hostName ?? '服务器'}` : '本地';
    }

    const localRootBtn = this.root.querySelector<HTMLButtonElement>('#sftp-local-root-btn');
    if (localRootBtn) {
      localRootBtn.style.display = this.leftMode === 'local' ? '' : 'none';
    }

    const leftCol3 = this.root.querySelector<HTMLElement>('#sftp-left-col3');
    if (leftCol3) {
      leftCol3.textContent = leftRemote ? '权限' : '修改时间';
    }

    const rightSourceBtn = this.root.querySelector<HTMLButtonElement>('#sftp-right-source-btn');
    const rightSourceLabel = this.root.querySelector<HTMLElement>('#sftp-right-source-label');
    if (rightSourceBtn && rightSourceLabel) {
      rightSourceBtn.disabled = this.connectedSessions.length === 0;
      rightSourceLabel.textContent = rightRemote && rightMeta ? `远端 · ${rightMeta.hostName}` : '远端';
    }

    const leftPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const rightPane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');
    if (leftPane) {
      leftPane.classList.toggle('active-remote', crossDual && this.activePane === 'left');
      leftPane.dataset.dropLabel = leftRemote
        ? `释放以直传到 ${leftMeta?.hostName ?? '左侧服务器'} 当前目录`
        : '释放以下载到当前本地目录';
    }
    if (rightPane) {
      rightPane.classList.toggle('active-remote', crossDual && this.activePane === 'right');
      rightPane.dataset.dropLabel = crossDual
        ? `释放以直传到 ${rightMeta?.hostName ?? '右侧服务器'} 当前目录`
        : '释放以上传到当前远端目录';
    }

    const canBridge = this.leftMode === 'local' ? rightRemote : crossDual;
    const upBtn = this.root.querySelector<HTMLButtonElement>('#sftp-up-btn');
    const downBtn = this.root.querySelector<HTMLButtonElement>('#sftp-down-btn');
    if (upBtn) {
      upBtn.disabled = !canBridge;
      upBtn.title = crossDual
        ? `直传选中项到 ${rightMeta?.hostName ?? '右侧服务器'}`
        : '上传选中文件或目录到远端';
    }
    if (downBtn) {
      downBtn.disabled = !canBridge;
      downBtn.title = crossDual
        ? `直传选中项到 ${leftMeta?.hostName ?? '左侧服务器'}`
        : '下载选中文件或目录到本地';
    }

    const crossBtn = this.root.querySelector<HTMLButtonElement>('#sftp-cross-btn');
    if (crossBtn) {
      crossBtn.disabled = !anyRemote;
      crossBtn.classList.toggle('ready', this.connectedSessions.length >= 2 && anyRemote);
    }

    for (const id of [
      '#sftp-preview-btn',
      '#sftp-touch-btn',
      '#sftp-mkdir-btn',
      '#sftp-rename-btn',
      '#sftp-chmod-btn',
      '#sftp-rm-btn'
    ]) {
      const btn = this.root.querySelector<HTMLButtonElement>(id);
      if (btn) btn.disabled = !anyRemote;
    }

    const remoteInput = this.root.querySelector<HTMLInputElement>('#sftp-remote-path');
    if (remoteInput) remoteInput.disabled = !rightRemote;
  }

  /** 原地切换选中行高亮样式，绝不重建 DOM 或修改滚动位置。 */
  private syncSelection(side: 'left' | 'right'): void {
    const isLeft = side === 'left';
    const tbody = this.root.querySelector<HTMLElement>(isLeft ? '#sftp-local-tbody' : '#sftp-remote-tbody');
    if (!tbody) return;
    const targetPath = isLeft ? this.selectedLeft?.fullPath : this.selectedRemote?.fullPath;
    const selector = isLeft ? 'tr[data-local-path]' : 'tr[data-remote-path]';
    tbody.querySelectorAll<HTMLTableRowElement>(selector).forEach((tr) => {
      const rowPath = isLeft ? tr.dataset.localPath : tr.dataset.remotePath;
      tr.classList.toggle('selected', targetPath !== undefined && rowPath === targetPath);
    });
  }

  /** 仅局部刷新左侧文件列表（支持本地与远端两种模式），同目录刷新保持滚动位置。 */
  private renderLeftList(resetScroll: boolean): void {
    const pathEl = this.root.querySelector<HTMLInputElement>('#sftp-local-path');
    const wrap = this.root.querySelector<HTMLElement>('#sftp-local-wrap');
    const tbody = this.root.querySelector<HTMLElement>('#sftp-local-tbody');
    if (!tbody) return;

    const prevScrollTop = wrap ? wrap.scrollTop : 0;
    const isRemote = this.leftMode === 'remote';
    const rawEntries = isRemote ? this.leftRemoteEntries : this.localEntries;
    const filterQ = this.leftFilter.trim().toLowerCase();
    const entries = filterQ
      ? rawEntries.filter((e) => e.name.toLowerCase().includes(filterQ))
      : rawEntries;
    const currentPath = isRemote ? this.leftRemotePath : this.localPath;

    if (this.selectedLeft) {
      this.selectedLeft = rawEntries.find((e) => e.fullPath === this.selectedLeft?.fullPath) ?? null;
    }
    if (pathEl && document.activeElement !== pathEl) {
      pathEl.value = currentPath;
    }
    if (!isRemote) {
      const rootLabelEl = this.root.querySelector<HTMLElement>('#sftp-local-root-label');
      if (rootLabelEl) {
        rootLabelEl.textContent = this.getLocalRootLabel(this.localPath);
      }
    }

    tbody.innerHTML = entries.length
      ? entries
          .map(
            (e) => `
      <tr draggable="true" class="${this.selectedLeft?.fullPath === e.fullPath ? 'selected' : ''}" data-local-path="${esc(e.fullPath)}" title="${esc(e.fullPath)}">
        <td><div class="sftp-name-cell">${e.isDir ? FOLDER_ICO : FILE_ICO}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="${isRemote ? 'mono' : 'num'}">${isRemote ? esc(e.permsText) : fmtTime(e.mtimeSecs)}</td>
      </tr>`
          )
          .join('')
      : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:16px">${filterQ ? '无匹配条目' : '空目录'}</td></tr>`;

    if (wrap) wrap.scrollTop = resetScroll ? 0 : prevScrollTop;
  }

  /** 仅局部刷新右侧远端文件列表，并在同目录刷新时保持原有滚动位置。 */
  private renderRemoteList(resetScroll: boolean): void {
    const pathEl = this.root.querySelector<HTMLInputElement>('#sftp-remote-path');
    const wrap = this.root.querySelector<HTMLElement>('#sftp-remote-wrap');
    const tbody = this.root.querySelector<HTMLElement>('#sftp-remote-tbody');
    if (!tbody) return;

    const prevScrollTop = wrap ? wrap.scrollTop : 0;
    if (this.selectedRemote) {
      this.selectedRemote = this.remoteEntries.find((e) => e.fullPath === this.selectedRemote?.fullPath) ?? null;
    }
    if (pathEl && document.activeElement !== pathEl) {
      pathEl.value = this.sessionId ? this.remotePath : '';
    }

    const filterQ = this.remoteFilter.trim().toLowerCase();
    const visibleEntries = filterQ
      ? this.remoteEntries.filter((e) => e.name.toLowerCase().includes(filterQ))
      : this.remoteEntries;

    tbody.innerHTML = this.sessionId
      ? visibleEntries.length
        ? visibleEntries
            .map(
              (e) => `
      <tr draggable="true" class="${this.selectedRemote?.fullPath === e.fullPath ? 'selected' : ''}" data-remote-path="${esc(e.fullPath)}" title="${esc(e.isDir ? e.fullPath : `${e.fullPath}（双击预览）`)}">
        <td><div class="sftp-name-cell">${e.isDir ? FOLDER_ICO : FILE_ICO}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="mono">${esc(e.permsText)}</td>
      </tr>`
            )
            .join('')
        : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:16px">${filterQ ? '无匹配条目' : '空目录'}</td></tr>`
      : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:18px">请先连接 SSH 主机以启用 SFTP 子系统复用</td></tr>`;

    if (wrap) wrap.scrollTop = resetScroll ? 0 : prevScrollTop;
  }

  private renderQueue(): void {
    const q = this.root.querySelector('#sftp-queue');
    if (!q) return;
    if (this.transfers.length === 0) {
      q.innerHTML = `<div style="font-size:11px;color:var(--color-muted);padding:2px 0">传输队列空闲（支持本地↔远端互传、点击左上角切换服务器双栏直传，或点击「跨服发送」）</div>`;
      this.onSpeedText('SFTP 空闲');
      return;
    }

    q.innerHTML = this.transfers
      .slice(0, 6)
      .map((t) => {
        const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.transferredBytes / t.totalBytes) * 100)) : 0;
        const isUp = t.direction === 'upload';
        const isCross = t.direction === 'remoteToRemote';
        const arrow = isCross ? '⇄' : isUp ? '↑' : '↓';
        const arrowColor = isCross
          ? 'var(--color-x11, #a855f7)'
          : isUp
          ? 'var(--color-primary)'
          : 'var(--color-accent)';
        const statusText =
          t.status === 'completed'
            ? '已完成'
            : t.status === 'paused'
            ? '已暂停'
            : t.status === 'cancelled'
            ? '已取消'
            : t.status === 'failed'
            ? '失败'
            : fmtRate(t.speedBps);
        const fillCls = t.status === 'completed' ? 'done' : isCross ? 'cross' : isUp ? '' : 'download';
        const active = t.status === 'running' || t.status === 'paused';
        const routeText =
          isCross && (t.sourceLabel || t.targetLabel)
            ? `${t.sourceLabel ?? '源'} → ${t.targetLabel ?? '目标'}`
            : '';
        const tooltip =
          t.error ??
          (isCross
            ? `${t.sourceLabel ?? '源'}:${t.localPath} → ${t.targetLabel ?? '目标'}:${t.remotePath}`
            : t.fileName);

        return `
          <div class="queue-row-desktop">
            <span class="mono" style="color:${arrowColor};font-weight:700">${arrow}</span>
            <span class="sftp-queue-name mono" title="${esc(tooltip)}">
              <span class="sftp-queue-filename">${esc(t.fileName)}</span>
              ${routeText ? `<span class="sftp-queue-route">${esc(routeText)}</span>` : ''}
            </span>
            <span class="num">${fmtBytes(t.totalBytes)}</span>
            <div class="queue-bar"><div class="queue-fill ${fillCls}" style="width:${pct}%"></div></div>
            <span class="num" style="text-align:right">${esc(statusText)}</span>
            <span class="num" style="text-align:right">${pct}%</span>
            <span class="queue-actions">
              ${active ? `<button class="btn ghost icon" style="width:20px;height:20px" data-q-pause="${esc(t.id)}" title="暂停/恢复">${t.status === 'paused' ? '▶' : '❚❚'}</button>` : ''}
              ${active ? `<button class="btn ghost icon" style="width:20px;height:20px" data-q-cancel="${esc(t.id)}" title="取消">×</button>` : ''}
            </span>
          </div>`;
      })
      .join('');

    const running = this.transfers.filter((t) => t.status === 'running');
    if (running.length > 0) {
      const total = running.reduce((a, b) => a + b.speedBps, 0);
      this.onSpeedText(`SFTP ${fmtRate(total)}`);
    } else {
      this.onSpeedText('SFTP 空闲');
    }

    q.querySelectorAll<HTMLButtonElement>('[data-q-pause]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void sftpTogglePauseTransfer(btn.dataset.qPause!).then(() => this.refreshTransfers());
      });
    });
    q.querySelectorAll<HTMLButtonElement>('[data-q-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void sftpCancelTransfer(btn.dataset.qCancel!).then(() => this.refreshTransfers());
      });
    });
  }

  private bindEvents(): void {
    this.root.querySelector('#sftp-hide-btn')?.addEventListener('click', () => this.onClose());
    this.root.querySelector('#sftp-max-btn')?.addEventListener('click', () => {
      this.maximized = !this.maximized;
      this.root.classList.toggle('maximized', this.maximized);
      const maxBtn = this.root.querySelector<HTMLButtonElement>('#sftp-max-btn');
      if (maxBtn) maxBtn.textContent = this.maximized ? '还原' : '展开';
    });

    const followBtn = this.root.querySelector<HTMLButtonElement>('#sftp-follow-btn');
    followBtn?.addEventListener('click', () => {
      this.followTerminal = !this.followTerminal;
      followBtn.classList.toggle('active', this.followTerminal);
      try {
        window.localStorage.setItem(FOLLOW_KEY, this.followTerminal ? '1' : '0');
      } catch {
        // 忽略
      }
      showToast(this.followTerminal ? '已开启 SFTP 跟随终端目录（需 Shell 上报 OSC 7）' : '已关闭 SFTP 跟随终端目录');
    });

    this.root.querySelector('#sftp-left-source-btn')?.addEventListener('click', () => this.toggleSourceMenu('left'));
    this.root.querySelector('#sftp-right-source-btn')?.addEventListener('click', () => this.toggleSourceMenu('right'));
    this.root.querySelector('#sftp-local-root-btn')?.addEventListener('click', () => void this.toggleRootMenu());
    this.root.querySelector('#sftp-local-up')?.addEventListener('click', () => {
      if (this.leftMode === 'remote') {
        void this.refreshLeftRemote(this.parentDir(this.leftRemotePath));
      } else {
        void this.refreshLocal(this.parentDir(this.localPath));
      }
    });
    this.root.querySelector('#sftp-remote-up')?.addEventListener('click', () => {
      void this.refreshRemote(this.parentDir(this.remotePath));
    });

    this.root.querySelector('#sftp-local-refresh')?.addEventListener('click', () => {
      if (this.leftMode === 'remote') {
        void this.refreshLeftRemote(this.leftRemotePath);
      } else {
        void this.refreshLocal(this.localPath || undefined);
      }
    });
    this.root.querySelector('#sftp-remote-refresh')?.addEventListener('click', () => {
      void this.refreshRemote(this.remotePath);
    });
    this.root.querySelector<HTMLInputElement>('#sftp-left-filter')?.addEventListener('input', (e) => {
      this.leftFilter = (e.target as HTMLInputElement).value;
      this.renderLeftList(true);
    });
    this.root.querySelector<HTMLInputElement>('#sftp-remote-filter')?.addEventListener('input', (e) => {
      this.remoteFilter = (e.target as HTMLInputElement).value;
      this.renderRemoteList(true);
    });

    // 双栏路径输入框回车跳转
    const localInput = this.root.querySelector<HTMLInputElement>('#sftp-local-path');
    localInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (this.leftMode === 'remote') {
          void this.refreshLeftRemote(localInput.value.trim() || '.', true);
        } else {
          void this.refreshLocal(localInput.value.trim(), true);
        }
        localInput.blur();
      } else if (e.key === 'Escape') {
        localInput.value = this.leftMode === 'remote' ? this.leftRemotePath : this.localPath;
        localInput.blur();
      }
    });
    const remoteInput = this.root.querySelector<HTMLInputElement>('#sftp-remote-path');
    remoteInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.refreshRemote(remoteInput.value.trim() || '.', true);
        remoteInput.blur();
      } else if (e.key === 'Escape') {
        remoteInput.value = this.remotePath;
        remoteInput.blur();
      }
    });

    const leftPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const rightPane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');

    leftPane?.addEventListener('pointerdown', () => {
      if (this.leftMode === 'remote' && this.activePane !== 'left') {
        this.activePane = 'left';
        this.updateSessionState();
      }
    });
    rightPane?.addEventListener('pointerdown', () => {
      if (this.activePane !== 'right') {
        this.activePane = 'right';
        this.updateSessionState();
      }
    });

    const localTbody = this.root.querySelector<HTMLElement>('#sftp-local-tbody');
    localTbody?.addEventListener('click', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      const list = this.leftMode === 'remote' ? this.leftRemoteEntries : this.localEntries;
      this.selectedLeft = list.find((item) => item.fullPath === tr.dataset.localPath) ?? null;
      this.syncSelection('left');
    });
    localTbody?.addEventListener('dblclick', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      const list = this.leftMode === 'remote' ? this.leftRemoteEntries : this.localEntries;
      const entry = list.find((item) => item.fullPath === tr.dataset.localPath);
      if (!entry) return;
      if (entry.isDir) {
        if (this.leftMode === 'remote') void this.refreshLeftRemote(entry.fullPath);
        else void this.refreshLocal(entry.fullPath);
      } else if (this.leftMode === 'remote' && this.leftSessionId) {
        this.openRemotePreview('left', this.leftSessionId, entry, false);
      }
    });
    localTbody?.addEventListener('contextmenu', (e) => {
      if (this.leftMode !== 'remote' || !this.leftSessionId) return;
      e.preventDefault();
      this.activePane = 'left';
      this.updateSessionState();
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      const entry = tr
        ? this.leftRemoteEntries.find((item) => item.fullPath === tr.dataset.localPath) ?? null
        : null;
      if (entry) {
        this.selectedLeft = entry;
        this.syncSelection('left');
      }
      this.openRemoteContextMenu(e.clientX, e.clientY, {
        side: 'left',
        sessionId: this.leftSessionId,
        path: this.leftRemotePath,
        selected: entry
      });
    });
    localTbody?.addEventListener('dragstart', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      const list = this.leftMode === 'remote' ? this.leftRemoteEntries : this.localEntries;
      const entry = list.find((item) => item.fullPath === tr.dataset.localPath);
      if (!entry) return;
      this.internalDrag = { side: 'left', entry };
      e.dataTransfer?.setData('text/plain', entry.fullPath);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    });
    localTbody?.addEventListener('dragend', () => {
      this.internalDrag = null;
      this.clearDropHighlights();
    });

    const remoteTbody = this.root.querySelector<HTMLElement>('#sftp-remote-tbody');
    remoteTbody?.addEventListener('click', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      if (!tr) return;
      this.selectedRemote = this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath) ?? null;
      this.syncSelection('right');
    });
    remoteTbody?.addEventListener('dblclick', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      if (!tr) return;
      const entry = this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath);
      if (!entry) return;
      if (entry.isDir) {
        void this.refreshRemote(entry.fullPath);
      } else if (this.sessionId) {
        this.openRemotePreview('right', this.sessionId, entry, false);
      }
    });
    remoteTbody?.addEventListener('contextmenu', (e) => {
      if (!this.sessionId) return;
      e.preventDefault();
      this.activePane = 'right';
      this.updateSessionState();
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      const entry = tr
        ? this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath) ?? null
        : null;
      if (entry) {
        this.selectedRemote = entry;
        this.syncSelection('right');
      }
      this.openRemoteContextMenu(e.clientX, e.clientY, {
        side: 'right',
        sessionId: this.sessionId,
        path: this.remotePath,
        selected: entry
      });
    });
    remoteTbody?.addEventListener('dragstart', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      if (!tr) return;
      const entry = this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath);
      if (!entry) return;
      this.internalDrag = { side: 'right', entry };
      e.dataTransfer?.setData('text/plain', entry.fullPath);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    });
    remoteTbody?.addEventListener('dragend', () => {
      this.internalDrag = null;
      this.clearDropHighlights();
    });

    // 面板内跨栏拖拽目标（本地 ↔ 远端，或 服务器 A ↔ 服务器 B）
    rightPane?.addEventListener('dragover', (e) => {
      if (this.internalDrag?.side === 'left' && this.sessionId) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        rightPane.classList.add('drag-over');
      }
    });
    rightPane?.addEventListener('dragleave', (e) => {
      if (!rightPane.contains(e.relatedTarget as Node | null)) {
        rightPane.classList.remove('drag-over');
      }
    });
    rightPane?.addEventListener('drop', (e) => {
      if (this.internalDrag?.side === 'left' && this.sessionId) {
        e.preventDefault();
        const entry = this.internalDrag.entry;
        this.internalDrag = null;
        rightPane.classList.remove('drag-over');
        if (this.leftMode === 'remote' && this.leftSessionId) {
          void this.transferBetweenServers(this.leftSessionId, this.sessionId, entry, this.remotePath);
        } else {
          void this.uploadEntry(entry);
        }
      }
    });

    leftPane?.addEventListener('dragover', (e) => {
      const canDrop =
        this.internalDrag?.side === 'right' &&
        !!this.sessionId &&
        (this.leftMode === 'local' || !!this.leftSessionId);
      if (canDrop) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        leftPane.classList.add('drag-over');
      }
    });
    leftPane?.addEventListener('dragleave', (e) => {
      if (!leftPane.contains(e.relatedTarget as Node | null)) {
        leftPane.classList.remove('drag-over');
      }
    });
    leftPane?.addEventListener('drop', (e) => {
      if (this.internalDrag?.side === 'right' && this.sessionId) {
        e.preventDefault();
        const entry = this.internalDrag.entry;
        this.internalDrag = null;
        leftPane.classList.remove('drag-over');
        if (this.leftMode === 'remote' && this.leftSessionId) {
          void this.transferBetweenServers(this.sessionId, this.leftSessionId, entry, this.leftRemotePath);
        } else {
          void this.downloadEntry(entry);
        }
      }
    });

    this.root.querySelector('#sftp-up-btn')?.addEventListener('click', () => {
      if (!this.sessionId || !this.selectedLeft) {
        showToast(
          this.leftMode === 'remote'
            ? '请先在左侧服务器选择要发送的文件或目录'
            : '请先在左侧选择要上传的本地文件或目录'
        );
        return;
      }
      if (this.leftMode === 'remote' && this.leftSessionId) {
        void this.transferBetweenServers(this.leftSessionId, this.sessionId, this.selectedLeft, this.remotePath);
      } else {
        void this.uploadEntry(this.selectedLeft);
      }
    });

    this.root.querySelector('#sftp-down-btn')?.addEventListener('click', () => {
      if (!this.sessionId || !this.selectedRemote) {
        showToast('请先在右侧选择要传输的远端文件或目录');
        return;
      }
      if (this.leftMode === 'remote' && this.leftSessionId) {
        void this.transferBetweenServers(this.sessionId, this.leftSessionId, this.selectedRemote, this.leftRemotePath);
      } else {
        void this.downloadEntry(this.selectedRemote);
      }
    });

    this.root.querySelector('#sftp-preview-btn')?.addEventListener('click', () => {
      const ctx = this.getTargetRemotePane(true);
      if (!ctx || !ctx.selected || ctx.selected.isDir) {
        showToast('请先在远端面板选择要预览的文件');
        return;
      }
      this.openRemotePreview(ctx.side, ctx.sessionId, ctx.selected, false);
    });

    this.root.querySelector('#sftp-cross-btn')?.addEventListener('click', () => {
      const ctx = this.getTargetRemotePane(true);
      if (!ctx || !ctx.selected) {
        showToast('请先在远端面板选择要发送的文件或目录');
        return;
      }
      this.openCrossSendModal(ctx);
    });

    this.root.querySelector('#sftp-touch-btn')?.addEventListener('click', async () => {
      const ctx = this.getTargetRemotePane(false);
      if (!ctx) return;
      await this.promptCreateRemoteFile(ctx);
    });

    this.root.querySelector('#sftp-mkdir-btn')?.addEventListener('click', async () => {
      const ctx = this.getTargetRemotePane(false);
      if (!ctx) return;
      await this.promptCreateRemoteDir(ctx);
    });

    this.root.querySelector('#sftp-rename-btn')?.addEventListener('click', async () => {
      const ctx = this.getTargetRemotePane(true);
      if (!ctx || !ctx.selected) {
        showToast('请先选择要重命名的远端文件或目录');
        return;
      }
      await this.promptRenameRemote(ctx);
    });

    this.root.querySelector('#sftp-chmod-btn')?.addEventListener('click', async () => {
      const ctx = this.getTargetRemotePane(true);
      if (!ctx || !ctx.selected) {
        showToast('请先选择远端文件或目录');
        return;
      }
      await this.promptChmodRemote(ctx);
    });

    this.root.querySelector('#sftp-rm-btn')?.addEventListener('click', async () => {
      const ctx = this.getTargetRemotePane(true);
      if (!ctx || !ctx.selected) {
        showToast('请先选择远端文件或目录');
        return;
      }
      await this.promptDeleteRemote(ctx);
    });

    this.root.querySelector('#sftp-clear-btn')?.addEventListener('click', async () => {
      await sftpClearFinished();
      await this.refreshTransfers();
    });
  }

  private openRemotePreview(
    side: 'left' | 'right',
    sessionId: string,
    entry: SftpEntry,
    startInEdit: boolean
  ): void {
    const siblings = side === 'left' ? this.leftRemoteEntries : this.remoteEntries;
    this.previewModal.open({
      sessionId,
      entry,
      siblings,
      startInEdit,
      onDownload: (targetEntry) => {
        if (side === 'right' && this.leftMode === 'local') {
          void this.downloadEntry(targetEntry);
        } else {
          // 跨服双栏模式下仍允许从当前远端下载到本地目录
          const localTarget = this.joinLocal(this.localPath || '.', targetEntry.name);
          void sftpDownload(sessionId, targetEntry.fullPath, localTarget)
            .then((tf) => {
              this.upsertTransfer(tf);
              showToast(`已入队下载到本地：${localTarget}`);
            })
            .catch((e) => showToast(`下载失败：${String(e)}`));
        }
      },
      onSaved: () => {
        if (side === 'left') void this.refreshLeftRemote(this.leftRemotePath);
        else void this.refreshRemote(this.remotePath);
      }
    });
  }

  private async promptCreateRemoteFile(ctx: RemotePaneContext): Promise<void> {
    const name = window.prompt('输入新文件名称（如 config.yaml 或 notes.md）：');
    if (!name || !name.trim()) return;
    const clean = name.trim();
    const targetPath = this.joinRemote(ctx.path, clean);
    try {
      await sftpCreateFile(ctx.sessionId, targetPath);
      if (ctx.side === 'left') await this.refreshLeftRemote(ctx.path);
      else await this.refreshRemote(ctx.path);
      const list = ctx.side === 'left' ? this.leftRemoteEntries : this.remoteEntries;
      const created = list.find((e) => e.fullPath === targetPath);
      showToast(`已创建远端文件：${clean}`);
      if (created) {
        this.openRemotePreview(ctx.side, ctx.sessionId, created, true);
      }
    } catch (e) {
      showToast(`创建文件失败：${String(e)}`);
    }
  }

  private async promptCreateRemoteDir(ctx: RemotePaneContext): Promise<void> {
    const name = window.prompt('输入新目录名称：');
    if (!name || !name.trim()) return;
    try {
      await sftpMkdir(ctx.sessionId, this.joinRemote(ctx.path, name.trim()));
      if (ctx.side === 'left') await this.refreshLeftRemote(ctx.path);
      else await this.refreshRemote(ctx.path);
      showToast(`已创建远端目录：${name.trim()}`);
    } catch (e) {
      showToast(`创建目录失败：${String(e)}`);
    }
  }

  private async promptRenameRemote(ctx: RemotePaneContext): Promise<void> {
    const entry = ctx.selected;
    if (!entry) return;
    const nextName = window.prompt(`重命名「${entry.name}」为：`, entry.name);
    if (!nextName || !nextName.trim() || nextName.trim() === entry.name) return;
    const targetPath = this.joinRemote(this.parentDir(entry.fullPath), nextName.trim());
    try {
      await sftpRename(ctx.sessionId, entry.fullPath, targetPath);
      if (ctx.side === 'left') await this.refreshLeftRemote(ctx.path);
      else await this.refreshRemote(ctx.path);
      showToast(`已重命名为：${nextName.trim()}`);
    } catch (e) {
      showToast(`重命名失败：${String(e)}`);
    }
  }

  private async promptChmodRemote(ctx: RemotePaneContext): Promise<void> {
    const entry = ctx.selected;
    if (!entry) return;
    const octal = window.prompt('输入八进制权限（如 755 或 644）：', entry.mode.toString(8));
    if (!octal) return;
    const mode = parseInt(octal, 8);
    if (Number.isNaN(mode)) return;
    try {
      await sftpChmod(ctx.sessionId, entry.fullPath, mode);
      if (ctx.side === 'left') await this.refreshLeftRemote(ctx.path);
      else await this.refreshRemote(ctx.path);
      showToast(`已更新权限为 ${octal}`);
    } catch (e) {
      showToast(`修改权限失败：${String(e)}`);
    }
  }

  private async promptDeleteRemote(ctx: RemotePaneContext): Promise<void> {
    const entry = ctx.selected;
    if (!entry) return;
    const msg = entry.isDir
      ? `确认递归删除远端目录「${entry.name}」及其中的全部内容？（此操作不可撤销）`
      : `确认删除远端文件「${entry.name}」？`;
    if (!window.confirm(msg)) return;
    try {
      await sftpRemove(ctx.sessionId, entry.fullPath, entry.isDir, entry.isDir);
      if (ctx.side === 'left') {
        this.selectedLeft = null;
        await this.refreshLeftRemote(ctx.path);
      } else {
        this.selectedRemote = null;
        await this.refreshRemote(ctx.path);
      }
      showToast('删除完成');
    } catch (e) {
      showToast(`删除失败：${String(e)}`);
    }
  }

  /** 在光标位置弹出远端文件管理右键菜单（自动避开窗口边缘裁切） */
  private openRemoteContextMenu(x: number, y: number, ctx: RemotePaneContext): void {
    this.closePopupMenu();
    const entry = ctx.selected;
    const menu = document.createElement('div');
    menu.className = 'sftp-root-menu sftp-ctx-menu';

    const items: string[] = [];
    if (entry) {
      if (entry.isDir) {
        items.push(`<button type="button" class="sftp-root-item" data-ctx="open"><span class="sftp-root-item-label">打开目录</span></button>`);
      } else {
        items.push(`<button type="button" class="sftp-root-item" data-ctx="preview"><span class="sftp-root-item-label">预览文件</span><span class="sftp-root-item-path">双击</span></button>`);
        items.push(`<button type="button" class="sftp-root-item" data-ctx="edit"><span class="sftp-root-item-label">编辑文本</span></button>`);
      }
      items.push('<div class="sftp-root-sep"></div>');
      items.push(`<button type="button" class="sftp-root-item" data-ctx="download"><span class="sftp-root-item-label">${entry.isDir ? '下载目录到本地' : '下载到本地'}</span></button>`);
      items.push(`<button type="button" class="sftp-root-item" data-ctx="cross"><span class="sftp-root-item-label">跨服务器发送…</span></button>`);
      items.push(`<button type="button" class="sftp-root-item" data-ctx="copy-path"><span class="sftp-root-item-label">复制完整路径</span></button>`);
      items.push('<div class="sftp-root-sep"></div>');
      items.push(`<button type="button" class="sftp-root-item" data-ctx="rename"><span class="sftp-root-item-label">重命名…</span></button>`);
      items.push(`<button type="button" class="sftp-root-item" data-ctx="chmod"><span class="sftp-root-item-label">修改权限…</span><span class="sftp-root-item-path">${esc(entry.mode.toString(8))}</span></button>`);
      items.push(`<button type="button" class="sftp-root-item danger" data-ctx="delete"><span class="sftp-root-item-label">${entry.isDir ? '递归删除目录…' : '删除文件…'}</span></button>`);
      items.push('<div class="sftp-root-sep"></div>');
    }
    items.push(`<button type="button" class="sftp-root-item" data-ctx="touch"><span class="sftp-root-item-label">新建文件…</span></button>`);
    items.push(`<button type="button" class="sftp-root-item" data-ctx="mkdir"><span class="sftp-root-item-label">新建目录…</span></button>`);
    items.push(`<button type="button" class="sftp-root-item" data-ctx="refresh"><span class="sftp-root-item-label">刷新目录</span></button>`);

    menu.innerHTML = items.join('');
    document.body.appendChild(menu);
    this.activeMenuEl = menu;

    const mr = menu.getBoundingClientRect();
    const left = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - mr.width - 8));
    const top = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - mr.height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    menu.querySelectorAll<HTMLButtonElement>('[data-ctx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.ctx!;
        this.closePopupMenu();
        if (action === 'open' && entry?.isDir) {
          if (ctx.side === 'left') await this.refreshLeftRemote(entry.fullPath);
          else await this.refreshRemote(entry.fullPath);
        } else if (action === 'preview' && entry && !entry.isDir) {
          this.openRemotePreview(ctx.side, ctx.sessionId, entry, false);
        } else if (action === 'edit' && entry && !entry.isDir) {
          this.openRemotePreview(ctx.side, ctx.sessionId, entry, true);
        } else if (action === 'download' && entry) {
          if (ctx.side === 'right' && this.leftMode === 'local') {
            await this.downloadEntry(entry);
          } else {
            const target = this.joinLocal(this.localPath || '.', entry.name);
            if (entry.isDir) {
              await sftpDownloadDir(ctx.sessionId, entry.fullPath, target)
                .then((s) => showToast(`目录下载已入队：${s.queuedFiles} 个文件`))
                .catch((err) => showToast(`下载失败：${String(err)}`));
            } else {
              await sftpDownload(ctx.sessionId, entry.fullPath, target)
                .then((tf) => {
                  this.upsertTransfer(tf);
                  showToast(`已入队下载到本地：${target}`);
                })
                .catch((err) => showToast(`下载失败：${String(err)}`));
            }
          }
        } else if (action === 'cross' && entry) {
          this.openCrossSendModal(ctx);
        } else if (action === 'copy-path' && entry) {
          try {
            await navigator.clipboard.writeText(entry.fullPath);
            showToast('已复制完整路径');
          } catch {
            showToast(entry.fullPath);
          }
        } else if (action === 'rename' && entry) {
          await this.promptRenameRemote(ctx);
        } else if (action === 'chmod' && entry) {
          await this.promptChmodRemote(ctx);
        } else if (action === 'delete' && entry) {
          await this.promptDeleteRemote(ctx);
        } else if (action === 'touch') {
          await this.promptCreateRemoteFile(ctx);
        } else if (action === 'mkdir') {
          await this.promptCreateRemoteDir(ctx);
        } else if (action === 'refresh') {
          if (ctx.side === 'left') await this.refreshLeftRemote(ctx.path);
          else await this.refreshRemote(ctx.path);
        }
      });
    });

    this.onDocPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && menu.contains(target)) return;
      this.closePopupMenu();
    };
    this.onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') this.closePopupMenu();
    };
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
    document.addEventListener('keydown', this.onDocKeyDown, true);
  }
}
