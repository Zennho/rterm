import {
  sftpCancelTransfer,
  sftpChmod,
  sftpClearFinished,
  sftpDownload,
  sftpListLocal,
  sftpListRemote,
  sftpListTransfers,
  sftpMkdir,
  sftpRemove,
  sftpTogglePauseTransfer,
  sftpUpload
} from '../api/tauri';
import type { SftpEntry, TransferProgress } from '../api/types';
import { esc, fmtBytes, fmtRate, fmtTime, showToast } from '../utils';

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
  private onClose: () => void;
  private onSpeedText: (text: string) => void;

  constructor(root: HTMLElement, onClose: () => void, onSpeedText: (text: string) => void) {
    this.root = root;
    this.onClose = onClose;
    this.onSpeedText = onSpeedText;
    this.render();
    void this.refreshLocal();
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle('collapsed', !visible);
  }

  public async setSession(sessionId: string | null, remoteRoot = '.'): Promise<void> {
    this.sessionId = sessionId;
    this.remotePath = remoteRoot || '.';
    this.selectedRemote = null;
    if (sessionId) {
      await Promise.all([this.refreshRemote(this.remotePath), this.refreshTransfers()]);
    } else {
      this.remoteEntries = [];
      this.render();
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

  private async refreshLocal(path?: string): Promise<void> {
    try {
      const res = await sftpListLocal(path);
      this.localPath = res.path;
      this.localEntries = res.entries;
      this.render();
    } catch (e) {
      showToast(`读取本地目录失败：${String(e)}`);
    }
  }

  private async refreshRemote(path: string): Promise<void> {
    if (!this.sessionId) return;
    try {
      const res = await sftpListRemote(this.sessionId, path);
      this.remotePath = res.path;
      this.remoteEntries = res.entries;
      this.render();
    } catch (e) {
      showToast(`读取远端目录失败：${String(e)}`);
    }
  }

  private async refreshTransfers(): Promise<void> {
    this.transfers = await sftpListTransfers();
    this.renderQueue();
  }

  private parentDir(p: string): string {
    const clean = p.replace(/[\\/]+$/, '');
    const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    if (idx <= 0) return '/';
    return clean.slice(0, idx);
  }

  private joinRemote(dir: string, name: string): string {
    return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
  }

  private joinLocal(dir: string, name: string): string {
    const sep = dir.includes('\\') ? '\\' : '/';
    return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
  }

  private render(): void {
    this.root.classList.toggle('maximized', this.maximized);
    const folderIco = `<svg class="ico ico-sm" style="color:var(--color-accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
    const fileIco = `<svg class="ico ico-sm" style="color:var(--color-muted)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;

    const localRows = this.localEntries
      .map(
        (e) => `
      <tr class="${this.selectedLocal?.fullPath === e.fullPath ? 'selected' : ''}" data-local-path="${esc(e.fullPath)}">
        <td><div class="sftp-name-cell">${e.isDir ? folderIco : fileIco}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="num">${fmtTime(e.mtimeSecs)}</td>
      </tr>`
      )
      .join('');

    const remoteRows = this.sessionId
      ? this.remoteEntries
          .map(
            (e) => `
      <tr class="${this.selectedRemote?.fullPath === e.fullPath ? 'selected' : ''}" data-remote-path="${esc(e.fullPath)}">
        <td><div class="sftp-name-cell">${e.isDir ? folderIco : fileIco}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${e.isDir ? '-' : fmtBytes(e.size)}</td>
        <td class="mono">${esc(e.permsText)}</td>
      </tr>`
          )
          .join('')
      : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:18px">请先连接 SSH 主机以启用 SFTP 子系统复用</td></tr>`;

    this.root.innerHTML = `
      <div class="sftp-topbar">
        <div class="sftp-title-group">
          <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
          <span>SFTP 双栏传输</span>
          <span class="badge ${this.sessionId ? 'ok' : 'neutral'}">${this.sessionId ? '通道复用 · BLAKE3 续传' : '等待会话'}</span>
        </div>
        <div class="sftp-actions">
          <button class="btn ghost sm" id="sftp-mkdir-btn" ${this.sessionId ? '' : 'disabled'}>新建目录</button>
          <button class="btn ghost sm" id="sftp-chmod-btn" ${this.sessionId ? '' : 'disabled'}>改权限</button>
          <button class="btn ghost sm" id="sftp-rm-btn" ${this.sessionId ? '' : 'disabled'}>删除</button>
          <button class="btn ghost sm" id="sftp-clear-btn">清空已完成</button>
          <button class="btn ghost sm" id="sftp-max-btn">${this.maximized ? '还原' : '展开'}</button>
          <button class="btn ghost icon" id="sftp-hide-btn" title="折叠">
            <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 9 6 6 6-6"/></svg>
          </button>
        </div>
      </div>

      <div class="sftp-dual">
        <div class="sftp-pane">
          <div class="sftp-pane-head">
            <span class="sftp-side-tag">本地</span>
            <button class="btn ghost icon" id="sftp-local-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <span class="sftp-path">${esc(this.localPath)}</span>
          </div>
          <div class="sftp-table-wrap">
            <table class="sftp-table">
              <thead><tr><th>名称</th><th style="width:68px">大小</th><th style="width:90px">修改时间</th></tr></thead>
              <tbody>${localRows}</tbody>
            </table>
          </div>
        </div>

        <div class="sftp-bridge">
          <button class="btn icon" id="sftp-up-btn" title="上传选中文件到远端" ${this.sessionId ? '' : 'disabled'}>→</button>
          <button class="btn icon" id="sftp-down-btn" title="下载选中文件到本地" ${this.sessionId ? '' : 'disabled'}>←</button>
        </div>

        <div class="sftp-pane">
          <div class="sftp-pane-head">
            <span class="sftp-side-tag remote">远端</span>
            <button class="btn ghost icon" id="sftp-remote-up" style="width:22px;height:22px" title="上级目录">↑</button>
            <span class="sftp-path">${esc(this.remotePath)}</span>
          </div>
          <div class="sftp-table-wrap">
            <table class="sftp-table">
              <thead><tr><th>名称</th><th style="width:68px">大小</th><th style="width:88px">权限</th></tr></thead>
              <tbody>${remoteRows}</tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="transfer-queue" id="sftp-queue"></div>`;

    this.bindEvents();
    this.renderQueue();
  }

  private renderQueue(): void {
    const q = this.root.querySelector('#sftp-queue');
    if (!q) return;
    if (this.transfers.length === 0) {
      q.innerHTML = `<div style="font-size:11px;color:var(--color-muted);padding:2px 0">传输队列空闲（选中文件点击中间 → / ← 发起上传或下载）</div>`;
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
      this.render();
    });
    this.root.querySelector('#sftp-local-up')?.addEventListener('click', () => void this.refreshLocal(this.parentDir(this.localPath)));
    this.root.querySelector('#sftp-remote-up')?.addEventListener('click', () => void this.refreshRemote(this.parentDir(this.remotePath)));

    this.root.querySelectorAll<HTMLTableRowElement>('[data-local-path]').forEach((tr) => {
      tr.addEventListener('click', () => {
        this.selectedLocal = this.localEntries.find((e) => e.fullPath === tr.dataset.localPath) ?? null;
        this.render();
      });
      tr.addEventListener('dblclick', () => {
        const entry = this.localEntries.find((e) => e.fullPath === tr.dataset.localPath);
        if (entry?.isDir) void this.refreshLocal(entry.fullPath);
      });
    });

    this.root.querySelectorAll<HTMLTableRowElement>('[data-remote-path]').forEach((tr) => {
      tr.addEventListener('click', () => {
        this.selectedRemote = this.remoteEntries.find((e) => e.fullPath === tr.dataset.remotePath) ?? null;
        this.render();
      });
      tr.addEventListener('dblclick', () => {
        const entry = this.remoteEntries.find((e) => e.fullPath === tr.dataset.remotePath);
        if (entry?.isDir) void this.refreshRemote(entry.fullPath);
      });
    });

    this.root.querySelector('#sftp-up-btn')?.addEventListener('click', async () => {
      if (!this.sessionId || !this.selectedLocal || this.selectedLocal.isDir) {
        showToast('请先在左侧选择要上传的本地文件');
        return;
      }
      try {
        const target = this.joinRemote(this.remotePath, this.selectedLocal.name);
        const tf = await sftpUpload(this.sessionId, this.selectedLocal.fullPath, target);
        this.upsertTransfer(tf);
      } catch (e) {
        showToast(`上传失败：${String(e)}`);
      }
    });

    this.root.querySelector('#sftp-down-btn')?.addEventListener('click', async () => {
      if (!this.sessionId || !this.selectedRemote || this.selectedRemote.isDir) {
        showToast('请先在右侧选择要下载的远端文件');
        return;
      }
      try {
        const target = this.joinLocal(this.localPath, this.selectedRemote.name);
        const tf = await sftpDownload(this.sessionId, this.selectedRemote.fullPath, target);
        this.upsertTransfer(tf);
      } catch (e) {
        showToast(`下载失败：${String(e)}`);
      }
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
