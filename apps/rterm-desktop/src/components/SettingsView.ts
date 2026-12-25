import { saveSettings } from '../api/tauri';
import type { AppSettings } from '../api/types';
import { esc, fmtBytes, showToast } from '../utils';
import type { UpdateManager, UpdateState } from './UpdateManager';

function formatUpdateBadge(state: UpdateState): { cls: string; text: string } {
  switch (state.status) {
    case 'checking':
      return { cls: 'auth', text: '正在检查…' };
    case 'up-to-date':
      return { cls: 'ok', text: '已是最新' };
    case 'available':
      return { cls: 'warn', text: `发现 v${state.latestVersion ?? ''}` };
    case 'downloading':
      return { cls: 'auth', text: `下载中 ${state.percent}%` };
    case 'ready':
      return { cls: 'ok', text: `v${state.latestVersion ?? ''} 已就绪` };
    case 'installing':
      return { cls: 'auth', text: '正在安装…' };
    case 'error':
      return { cls: 'danger', text: '检查异常' };
    default:
      return { cls: 'neutral', text: '未检查' };
  }
}

export function renderSettingsView(
  root: HTMLElement,
  settings: AppSettings,
  updater: UpdateManager,
  onChange: (next: AppSettings) => void,
  onRequestInstall: () => void
): () => void {
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">系统设置</h1>
        <p class="page-desc">实时调整主题、终端字号、SFTP 并发限速、默认 SSH 安全策略与自动更新。</p>
      </div>
    </div>

    <div class="panel-card">
      <div class="setting-row">
        <div><div class="setting-info-title">界面主题</div><div class="setting-info-desc">默认深色精密石墨，可随时切换浅色工程冷灰主题。</div></div>
        <select class="select" id="set-theme" style="width:150px">
          <option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>深色冷石墨</option>
          <option value="light" ${settings.theme === 'light' ? 'selected' : ''}>浅色工程灰</option>
        </select>
      </div>
      <div class="setting-row">
        <div><div class="setting-info-title">终端字号</div><div class="setting-info-desc">立即应用到所有活跃 xterm.js 终端实例。</div></div>
        <select class="select" id="set-font" style="width:150px">
          <option value="12" ${settings.terminalFontSize === 12 ? 'selected' : ''}>12 px (高密度)</option>
          <option value="13" ${settings.terminalFontSize === 13 ? 'selected' : ''}>13 px (默认)</option>
          <option value="14.5" ${settings.terminalFontSize === 14.5 ? 'selected' : ''}>14.5 px (舒适)</option>
        </select>
      </div>
      <div class="setting-row">
        <div><div class="setting-info-title">SFTP 最大并发任务</div><div class="setting-info-desc">控制 TransferManager 信号量并发数。</div></div>
        <select class="select" id="set-conc" style="width:150px">
          <option value="2" ${settings.sftpConcurrency === 2 ? 'selected' : ''}>2 并发</option>
          <option value="3" ${settings.sftpConcurrency === 3 ? 'selected' : ''}>3 并发 (推荐)</option>
          <option value="6" ${settings.sftpConcurrency === 6 ? 'selected' : ''}>6 并发</option>
        </select>
      </div>
      <div class="setting-row">
        <div><div class="setting-info-title">SFTP 限速 (MB/s，0 为不限速)</div><div class="setting-info-desc">避免大文件传输挤占 PTY 交互带宽。</div></div>
        <input class="input mono" id="set-limit" type="number" min="0" style="width:150px" value="${Math.round(settings.sftpSpeedLimitBps / (1024 * 1024))}" />
      </div>
      <div class="setting-row">
        <div><div class="setting-info-title">严格 HostKey 变更阻断</div><div class="setting-info-desc">检测到指纹变化时强提示警示，禁止静默覆盖。</div></div>
        <button class="switch ${settings.strictHostKey ? 'on' : ''}" id="set-strict"></button>
      </div>
      <div class="setting-row">
        <div><div class="setting-info-title">默认禁用 Agent Forwarding</div><div class="setting-info-desc">遵循最小权限原则，降低跳板机横向渗透风险。</div></div>
        <button class="switch ${!settings.agentForwardDefault ? 'on' : ''}" id="set-agent"></button>
      </div>
    </div>

    <div class="panel-card" style="margin-top:14px">
      <div class="setting-row">
        <div>
          <div class="setting-info-title">应用自动更新</div>
          <div class="setting-info-desc">更新源：<span class="mono">github.com/Zennho/rterm</span>（Minisign 签名校验）。</div>
        </div>
        <span id="update-status-badge" class="badge neutral">未检查</span>
      </div>
      <div class="setting-row">
        <div>
          <div class="setting-info-title">自动检查并在后台下载新版本</div>
          <div class="setting-info-desc">启动后静默检查并每 6 小时复查；下载完成后仅在您确认时重启，不会中断活跃 SSH 会话。</div>
        </div>
        <button class="switch ${settings.autoUpdate ? 'on' : ''}" id="set-auto-update"></button>
      </div>
      <div id="update-dynamic-area" style="padding:12px 0 4px"></div>
    </div>`;

  const apply = async (next: AppSettings) => {
    settings = next;
    onChange(next);
    try {
      await saveSettings(next);
      showToast('设置已保存');
    } catch {
      // 浏览器预览模式下仅本地生效
    }
  };

  root.querySelector('#set-theme')?.addEventListener('change', (e) => {
    void apply({ ...settings, theme: (e.target as HTMLSelectElement).value });
  });
  root.querySelector('#set-font')?.addEventListener('change', (e) => {
    void apply({ ...settings, terminalFontSize: Number((e.target as HTMLSelectElement).value) });
  });
  root.querySelector('#set-conc')?.addEventListener('change', (e) => {
    void apply({ ...settings, sftpConcurrency: Number((e.target as HTMLSelectElement).value) });
  });
  root.querySelector('#set-limit')?.addEventListener('change', (e) => {
    const mb = Math.max(0, Number((e.target as HTMLInputElement).value) || 0);
    void apply({ ...settings, sftpSpeedLimitBps: mb * 1024 * 1024 });
  });
  root.querySelector('#set-strict')?.addEventListener('click', (e) => {
    const next = { ...settings, strictHostKey: !settings.strictHostKey };
    (e.currentTarget as HTMLElement).classList.toggle('on', next.strictHostKey);
    void apply(next);
  });
  root.querySelector('#set-agent')?.addEventListener('click', (e) => {
    const next = { ...settings, agentForwardDefault: !settings.agentForwardDefault };
    (e.currentTarget as HTMLElement).classList.toggle('on', !next.agentForwardDefault);
    void apply(next);
  });
  root.querySelector('#set-auto-update')?.addEventListener('click', (e) => {
    const next = { ...settings, autoUpdate: !settings.autoUpdate };
    (e.currentTarget as HTMLElement).classList.toggle('on', next.autoUpdate);
    void apply(next);
  });

  const renderUpdateArea = (state: UpdateState) => {
    const badgeEl = root.querySelector('#update-status-badge');
    const areaEl = root.querySelector('#update-dynamic-area');
    if (!badgeEl || !areaEl) return;

    const badge = formatUpdateBadge(state);
    badgeEl.className = `badge ${badge.cls}`;
    badgeEl.textContent = badge.text;

    const lastText = state.lastCheckedAt
      ? new Date(state.lastCheckedAt).toLocaleString('zh-CN', { hour12: false })
      : '尚未检查';

    const progressHtml =
      state.status === 'downloading'
        ? `
        <div class="update-progress-wrap">
          <div class="update-progress-track">
            <div class="update-progress-fill" style="width:${state.percent}%"></div>
          </div>
          <div class="update-progress-meta mono">
            <span>正在后台下载 v${esc(state.latestVersion ?? '')}…</span>
            <span>${fmtBytes(state.downloadedBytes)}${state.totalBytes > 0 ? ` / ${fmtBytes(state.totalBytes)}` : ''} (${state.percent}%)</span>
          </div>
        </div>`
        : '';

    const notesHtml =
      state.latestVersion && state.notes
        ? `<div class="update-notes">${esc(state.notes)}</div>`
        : '';

    const errorHtml =
      state.status === 'error' && state.error
        ? `<div style="margin-top:6px;font-size:11.5px;color:var(--color-danger)">${esc(state.error)}</div>`
        : '';

    areaEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div style="font-size:12px;color:var(--color-text-secondary)">
          当前版本：<span class="mono" style="color:var(--color-text);font-weight:600">v${esc(state.currentVersion)}</span>
          <span style="margin:0 8px;color:var(--color-line-strong)">·</span>
          上次检查：<span class="mono">${esc(lastText)}</span>
        </div>
        <div class="update-actions">
          <button class="btn sm" id="btn-check-update" ${state.status === 'checking' || state.status === 'downloading' || state.status === 'installing' ? 'disabled' : ''}>
            ${state.status === 'checking' ? '正在检查…' : '立即检查更新'}
          </button>
          ${state.status === 'available' && state.latestVersion ? `<button class="btn sm primary" id="btn-download-update">下载 v${esc(state.latestVersion)}</button>` : ''}
          ${state.status === 'ready' && state.latestVersion ? `<button class="btn sm primary" id="btn-install-update">立即安装并重启</button>` : ''}
        </div>
      </div>
      ${progressHtml}
      ${errorHtml}
      ${notesHtml}`;

    areaEl.querySelector('#btn-check-update')?.addEventListener('click', () => {
      void updater.checkForUpdate({ silent: false, autoDownload: true });
    });
    areaEl.querySelector('#btn-download-update')?.addEventListener('click', () => {
      void updater.downloadPending({ silent: false });
    });
    areaEl.querySelector('#btn-install-update')?.addEventListener('click', () => {
      onRequestInstall();
    });
  };

  return updater.subscribe(renderUpdateArea);
}
