import {
  sftpCancelTransfer,
  sftpChmod,
  sftpClearFinished,
  sftpDownload,
  sftpDownloadDir,
  sftpListLocal,
  sftpListLocalRoots,
  sftpListRemote,
  sftpListTransfers,
  sftpMkdir,
  sftpRemove,
  sftpTogglePauseTransfer,
  sftpUpload,
  sftpUploadDir,
  sftpUploadLocalPaths,
  type WindowDragDropPayload
} from '../api/tauri';
import type { LocalRootItem, SftpEntry, TransferProgress } from '../api/types';
import { esc, fmtBytes, fmtRate, fmtTime, showToast } from '../utils';

const FOLDER_ICO = `<svg class="ico ico-sm" style="color:var(--color-accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const FILE_ICO = `<svg class="ico ico-sm" style="color:var(--color-muted)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;
const FOLLOW_KEY = 'rterm.sftp.followTerminal';

interface InternalDragPayload {
  side: 'local' | 'remote';
  entry: SftpEntry;
}

export class SftpPanel {
  private root: HTMLElement;
  private sessionId: string | null = null;
  private localPath = '';
  private remotePath = '.';
  private localEntries: SftpEntry[] = [];
  private remoteEntries: SftpEntry[] = [];
  private selectedLocal: SftpEntry | null = null;
  private selectedRemote: SftpEntry | null = null;
  private transfers: TransferProgress[] = [];
  private maximized = false;
  private followTerminal = true;
  private followTimer: number | null = null;
  private lastFollowedCwd = '';
  private internalDrag: InternalDragPayload | null = null;
  private rootMenuEl: HTMLElement | null = null;
  private onDocPointerDown: ((e: PointerEvent) => void) | null = null;
  private onDocKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private onClose: () => void;
  private onSpeedText: (text: string) => void;

  constructor(root: HTMLElement, onClose: () => void, onSpeedText: (text: string) => void) {
    this.root = root;
    this.onClose = onClose;
    this.onSpeedText = onSpeedText;
    try {
      const saved = window.localStorage.getItem(FOLLOW_KEY);
      if (saved === '0' || saved === 'false') this.followTerminal = false;
    } catch {
      // 忽略存储不可用场景
    }
    this.initLayout();
    this.updateSessionState();
    this.renderLocalList(true);
    this.renderRemoteList(true);
    this.renderQueue();
    void this.refreshLocal();
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle('collapsed', !visible);
    if (!visible) this.closeRootMenu();
  }

  public async setSession(sessionId: string | null, remoteRoot = '.'): Promise<void> {
    this.clearFollowTimer();
    this.sessionId = sessionId;
    this.remotePath = remoteRoot || '.';
    this.lastFollowedCwd = '';
    this.selectedRemote = null;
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

      if (zone === 'local') {
        void this.openDroppedLocalPath(paths[0]);
      } else if (zone === 'remote') {
        void this.uploadExternalPaths(paths);
      }
    }
  }

  public upsertTransfer(progress: TransferProgress): void {
    const idx = this.transfers.findIndex((t) => t.id === progress.id);
    if (idx >= 0) this.transfers[idx] = progress;
    else this.transfers.unshift(progress);
    this.renderQueue();
    if (progress.status === 'completed') {
      if (progress.direction === 'upload' && this.sessionId) void this.refreshRemote(this.remotePath);
      if (progress.direction === 'download') void this.refreshLocal(this.localPath);
    }
  }

  private clearFollowTimer(): void {
    if (this.followTimer !== null) {
      window.clearTimeout(this.followTimer);
      this.followTimer = null;
    }
  }

  private hitTestDropZone(rawX: number, rawY: number): 'local' | 'remote' | null {
    const localPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const remotePane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');
    if (!localPane || !remotePane) return null;

    // Tauri 2 在高分屏下上报的拖拽坐标通常为物理像素，按 devicePixelRatio 兼容换算
    const dpr = window.devicePixelRatio || 1;
    const test = (x: number, y: number): 'local' | 'remote' | null => {
      const rRect = remotePane.getBoundingClientRect();
      if (x >= rRect.left && x <= rRect.right && y >= rRect.top && y <= rRect.bottom) return 'remote';
      const lRect = localPane.getBoundingClientRect();
      if (x >= lRect.left && x <= lRect.right && y >= lRect.top && y <= lRect.bottom) return 'local';
      return null;
    };

    return test(rawX / dpr, rawY / dpr) ?? (dpr !== 1 ? test(rawX, rawY) : null);
  }

  private setDropHighlight(zone: 'local' | 'remote' | null): void {
    const localPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const remotePane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');
    localPane?.classList.toggle('drag-over', zone === 'local');
    remotePane?.classList.toggle('drag-over', zone === 'remote' && !!this.sessionId);
  }

  private clearDropHighlights(): void {
    this.setDropHighlight(null);
  }

  private async openDroppedLocalPath(droppedPath: string): Promise<void> {
    try {
      const res = await sftpListLocal(droppedPath);
      this.localPath = res.path;
      this.localEntries = res.entries;
      this.renderLocalList(true);
    } catch {
      const parent = this.parentDir(droppedPath);
      await this.refreshLocal(parent, true);
    }
  }

  private async uploadExternalPaths(paths: string[]): Promise<void> {
    if (!this.sessionId) {
      showToast('请先连接 SSH 主机后再拖入上传');
      return;
    }
    try {
      const summary = await sftpUploadLocalPaths(this.sessionId, paths, this.remotePath);
      await this.refreshRemote(this.remotePath);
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

  private async refreshLocal(path?: string, forceResetScroll = false): Promise<void> {
    const prevPath = this.localPath;
    try {
      const res = await sftpListLocal(path);
      const dirChanged = res.path !== prevPath;
      this.localPath = res.path;
      this.localEntries = res.entries;
      this.renderLocalList(forceResetScroll || dirChanged);
    } catch (e) {
      showToast(`读取本地目录失败：${String(e)}`);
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

  private closeRootMenu(): void {
    if (this.rootMenuEl) {
      this.rootMenuEl.remove();
      this.rootMenuEl = null;
    }
    if (this.onDocPointerDown) {
      document.removeEventListener('pointerdown', this.onDocPointerDown, true);
      this.onDocPointerDown = null;
    }
    if (this.onDocKeyDown) {
      document.removeEventListener('keydown', this.onDocKeyDown, true);
      this.onDocKeyDown = null;
    }
    this.root.querySelector('#sftp-local-root-btn')?.classList.remove('open');
  }

  private async toggleRootMenu(): Promise<void> {
    if (this.rootMenuEl) {
      this.closeRootMenu();
      return;
    }
    const btn = this.root.querySelector<HTMLButtonElement>('#sftp-local-root-btn');
    if (!btn) return;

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
            const active = isExact || (isActiveDrive && !favorites.some((f) => f.path.replace(/[\\/]+$/, '').toLowerCase() === currentNorm));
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

    document.body.appendChild(menu);
    this.rootMenuEl = menu;
    btn.classList.add('open');

    // 根据按钮屏幕坐标定位，空间不足时自动向上弹出，避免被容器 overflow 裁切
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

    menu.querySelectorAll<HTMLButtonElement>('[data-root-path]').forEach((itemBtn) => {
      itemBtn.addEventListener('click', () => {
        const target = itemBtn.dataset.rootPath;
        this.closeRootMenu();
        if (target) void this.refreshLocal(target, true);
      });
    });

    this.onDocPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menu.contains(target) || btn.contains(target))) return;
      this.closeRootMenu();
    };
    this.onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.closeRootMenu();
    };
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
    document.addEventListener('keydown', this.onDocKeyDown, true);
  }

  private joinRemote(dir: string, name: string): string {
    return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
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
          <button class="btn ghost sm sftp-follow-btn ${this.followTerminal ? 'active' : ''}" id="sftp-follow-btn" title="通过 OSC 7 自动跟随终端当前目录">跟随终端</button>
          <button class="btn ghost sm" id="sftp-mkdir-btn" disabled>新建目录</button>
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
            <span class="sftp-side-tag">本地</span>
            <button class="sftp-root-btn" id="sftp-local-root-btn" type="button" title="快速切换磁盘盘符或常用目录">
              <span id="sftp-local-root-label">位置</span>
              <span class="sftp-root-caret">▾</span>
            </button>
            <button class="btn ghost icon" id="sftp-local-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <input class="sftp-path-input" id="sftp-local-path" type="text" title="回车跳转路径" spellcheck="false" />
          </div>
          <div class="sftp-table-wrap" id="sftp-local-wrap">
            <table class="sftp-table">
              <thead><tr><th>名称</th><th style="width:68px">大小</th><th style="width:90px">修改时间</th></tr></thead>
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
            <span class="sftp-side-tag remote">远端</span>
            <button class="btn ghost icon" id="sftp-remote-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <input class="sftp-path-input" id="sftp-remote-path" type="text" title="回车跳转远端路径" spellcheck="false" />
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

  /** 局部同步会话状态徽标与操作按钮可用性。 */
  private updateSessionState(): void {
    const connected = !!this.sessionId;
    const badge = this.root.querySelector<HTMLElement>('#sftp-session-badge');
    if (badge) {
      badge.className = `badge ${connected ? 'ok' : 'neutral'}`;
      badge.textContent = connected ? '通道复用 · BLAKE3 续传' : '等待会话';
    }
    const ids = ['#sftp-mkdir-btn', '#sftp-chmod-btn', '#sftp-rm-btn', '#sftp-up-btn', '#sftp-down-btn'];
    for (const id of ids) {
      const btn = this.root.querySelector<HTMLButtonElement>(id);
      if (btn) btn.disabled = !connected;
    }
    const remoteInput = this.root.querySelector<HTMLInputElement>('#sftp-remote-path');
    if (remoteInput) remoteInput.disabled = !connected;
  }

  /** 原地切换选中行高亮样式，绝不重建 DOM 或修改滚动位置。 */
  private syncSelection(side: 'local' | 'remote'): void {
    const isLocal = side === 'local';
    const tbody = this.root.querySelector<HTMLElement>(isLocal ? '#sftp-local-tbody' : '#sftp-remote-tbody');
    if (!tbody) return;
    const targetPath = isLocal ? this.selectedLocal?.fullPath : this.selectedRemote?.fullPath;
    const selector = isLocal ? 'tr[data-local-path]' : 'tr[data-remote-path]';
    tbody.querySelectorAll<HTMLTableRowElement>(selector).forEach((tr) => {
      const rowPath = isLocal ? tr.dataset.localPath : tr.dataset.remotePath;
      tr.classList.toggle('selected', targetPath !== undefined && rowPath === targetPath);
    });
  }

  /** 仅局部刷新本地文件列表，并在同目录刷新时保持原有滚动位置。 */
  private renderLocalList(resetScroll: boolean): void {
    const pathEl = this.root.querySelector<HTMLInputElement>('#sftp-local-path');
    const wrap = this.root.querySelector<HTMLElement>('#sftp-local-wrap');
    const tbody = this.root.querySelector<HTMLElement>('#sftp-local-tbody');
    if (!tbody) return;

    const prevScrollTop = wrap ? wrap.scrollTop : 0;
    if (this.selectedLocal) {
      this.selectedLocal = this.localEntries.find((e) => e.fullPath === this.selectedLocal?.fullPath) ?? null;
    }
    if (pathEl && document.activeElement !== pathEl) {
      pathEl.value = this.localPath;
    }
    const rootLabelEl = this.root.querySelector<HTMLElement>('#sftp-local-root-label');
    if (rootLabelEl) {
      rootLabelEl.textContent = this.getLocalRootLabel(this.localPath);
    }

    tbody.innerHTML = this.localEntries
      .map(
        (e) => `
      <tr draggable="true" class="${this.selectedLocal?.fullPath === e.fullPath ? 'selected' : ''}" data-local-path="${esc(e.fullPath)}">
        <td><div class="sftp-name-cell">${e.isDir ? FOLDER_ICO : FILE_ICO}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="num">${fmtTime(e.mtimeSecs)}</td>
      </tr>`
      )
      .join('');

    if (wrap) wrap.scrollTop = resetScroll ? 0 : prevScrollTop;
  }

  /** 仅局部刷新远端文件列表，并在同目录刷新时保持原有滚动位置。 */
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

    tbody.innerHTML = this.sessionId
      ? this.remoteEntries
          .map(
            (e) => `
      <tr draggable="true" class="${this.selectedRemote?.fullPath === e.fullPath ? 'selected' : ''}" data-remote-path="${esc(e.fullPath)}">
        <td><div class="sftp-name-cell">${e.isDir ? FOLDER_ICO : FILE_ICO}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="mono">${esc(e.permsText)}</td>
      </tr>`
          )
          .join('')
      : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:18px">请先连接 SSH 主机以启用 SFTP 子系统复用</td></tr>`;

    if (wrap) wrap.scrollTop = resetScroll ? 0 : prevScrollTop;
  }

  private renderQueue(): void {
    const q = this.root.querySelector('#sftp-queue');
    if (!q) return;
    if (this.transfers.length === 0) {
      q.innerHTML = `<div style="font-size:11px;color:var(--color-muted);padding:2px 0">传输队列空闲（支持拖拽文件/目录互传，或选中后点击 → / ←）</div>`;
      this.onSpeedText('SFTP 空闲');
      return;
    }

    q.innerHTML = this.transfers
      .slice(0, 6)
      .map((t) => {
        const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.transferredBytes / t.totalBytes) * 100)) : 0;
        const isUp = t.direction === 'upload';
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
        const fillCls = t.status === 'completed' ? 'done' : isUp ? '' : 'download';
        const active = t.status === 'running' || t.status === 'paused';
        return `
          <div class="queue-row-desktop">
            <span class="mono" style="color:${isUp ? 'var(--color-primary)' : 'var(--color-accent)'};font-weight:700">${isUp ? '↑' : '↓'}</span>
            <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(t.error ?? t.fileName)}">${esc(t.fileName)}</span>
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

    this.root.querySelector('#sftp-local-root-btn')?.addEventListener('click', () => void this.toggleRootMenu());
    this.root.querySelector('#sftp-local-up')?.addEventListener('click', () => void this.refreshLocal(this.parentDir(this.localPath)));
    this.root.querySelector('#sftp-remote-up')?.addEventListener('click', () => void this.refreshRemote(this.parentDir(this.remotePath)));

    // 双栏路径输入框回车跳转
    const localInput = this.root.querySelector<HTMLInputElement>('#sftp-local-path');
    localInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.refreshLocal(localInput.value.trim(), true);
        localInput.blur();
      } else if (e.key === 'Escape') {
        localInput.value = this.localPath;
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

    const localTbody = this.root.querySelector<HTMLElement>('#sftp-local-tbody');
    localTbody?.addEventListener('click', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      this.selectedLocal = this.localEntries.find((item) => item.fullPath === tr.dataset.localPath) ?? null;
      this.syncSelection('local');
    });
    localTbody?.addEventListener('dblclick', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      const entry = this.localEntries.find((item) => item.fullPath === tr.dataset.localPath);
      if (entry?.isDir) void this.refreshLocal(entry.fullPath);
    });
    localTbody?.addEventListener('dragstart', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-local-path]');
      if (!tr) return;
      const entry = this.localEntries.find((item) => item.fullPath === tr.dataset.localPath);
      if (!entry) return;
      this.internalDrag = { side: 'local', entry };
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
      this.syncSelection('remote');
    });
    remoteTbody?.addEventListener('dblclick', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      if (!tr) return;
      const entry = this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath);
      if (entry?.isDir) void this.refreshRemote(entry.fullPath);
    });
    remoteTbody?.addEventListener('dragstart', (e) => {
      const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-remote-path]');
      if (!tr) return;
      const entry = this.remoteEntries.find((item) => item.fullPath === tr.dataset.remotePath);
      if (!entry) return;
      this.internalDrag = { side: 'remote', entry };
      e.dataTransfer?.setData('text/plain', entry.fullPath);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    });
    remoteTbody?.addEventListener('dragend', () => {
      this.internalDrag = null;
      this.clearDropHighlights();
    });

    // 面板内跨栏拖拽目标（本地 -> 远端上传；远端 -> 本地下载）
    const localPane = this.root.querySelector<HTMLElement>('#sftp-local-pane');
    const remotePane = this.root.querySelector<HTMLElement>('#sftp-remote-pane');

    remotePane?.addEventListener('dragover', (e) => {
      if (this.internalDrag?.side === 'local' && this.sessionId) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        remotePane.classList.add('drag-over');
      }
    });
    remotePane?.addEventListener('dragleave', (e) => {
      if (!remotePane.contains(e.relatedTarget as Node | null)) {
        remotePane.classList.remove('drag-over');
      }
    });
    remotePane?.addEventListener('drop', (e) => {
      if (this.internalDrag?.side === 'local' && this.sessionId) {
        e.preventDefault();
        const entry = this.internalDrag.entry;
        this.internalDrag = null;
        remotePane.classList.remove('drag-over');
        void this.uploadEntry(entry);
      }
    });

    localPane?.addEventListener('dragover', (e) => {
      if (this.internalDrag?.side === 'remote' && this.sessionId) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        localPane.classList.add('drag-over');
      }
    });
    localPane?.addEventListener('dragleave', (e) => {
      if (!localPane.contains(e.relatedTarget as Node | null)) {
        localPane.classList.remove('drag-over');
      }
    });
    localPane?.addEventListener('drop', (e) => {
      if (this.internalDrag?.side === 'remote' && this.sessionId) {
        e.preventDefault();
        const entry = this.internalDrag.entry;
        this.internalDrag = null;
        localPane.classList.remove('drag-over');
        void this.downloadEntry(entry);
      }
    });

    this.root.querySelector('#sftp-up-btn')?.addEventListener('click', () => {
      if (!this.sessionId || !this.selectedLocal) {
        showToast('请先在左侧选择要上传的本地文件或目录');
        return;
      }
      void this.uploadEntry(this.selectedLocal);
    });

    this.root.querySelector('#sftp-down-btn')?.addEventListener('click', () => {
      if (!this.sessionId || !this.selectedRemote) {
        showToast('请先在右侧选择要下载的远端文件或目录');
        return;
      }
      void this.downloadEntry(this.selectedRemote);
    });

    this.root.querySelector('#sftp-mkdir-btn')?.addEventListener('click', async () => {
      if (!this.sessionId) return;
      const name = window.prompt('输入新目录名称：');
      if (!name) return;
      try {
        await sftpMkdir(this.sessionId, this.joinRemote(this.remotePath, name.trim()));
        await this.refreshRemote(this.remotePath);
        showToast(`已创建远端目录：${name.trim()}`);
      } catch (e) {
        showToast(`创建目录失败：${String(e)}`);
      }
    });

    this.root.querySelector('#sftp-chmod-btn')?.addEventListener('click', async () => {
      if (!this.sessionId || !this.selectedRemote) {
        showToast('请先选择远端文件或目录');
        return;
      }
      const octal = window.prompt('输入八进制权限（如 755 或 644）：', this.selectedRemote.mode.toString(8));
      if (!octal) return;
      const mode = parseInt(octal, 8);
      if (Number.isNaN(mode)) return;
      try {
        await sftpChmod(this.sessionId, this.selectedRemote.fullPath, mode);
        await this.refreshRemote(this.remotePath);
        showToast(`已更新权限为 ${octal}`);
      } catch (e) {
        showToast(`修改权限失败：${String(e)}`);
      }
    });

    this.root.querySelector('#sftp-rm-btn')?.addEventListener('click', async () => {
      if (!this.sessionId || !this.selectedRemote) return;
      if (!window.confirm(`确认删除远端 ${this.selectedRemote.name}？`)) return;
      try {
        await sftpRemove(this.sessionId, this.selectedRemote.fullPath, this.selectedRemote.isDir);
        this.selectedRemote = null;
        await this.refreshRemote(this.remotePath);
        showToast('删除完成');
      } catch (e) {
        showToast(`删除失败：${String(e)}`);
      }
    });

    this.root.querySelector('#sftp-clear-btn')?.addEventListener('click', async () => {
      await sftpClearFinished();
      await this.refreshTransfers();
    });
  }
}
