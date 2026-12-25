import { saveSettings } from '../api/tauri';
import type { AppSettings } from '../api/types';
import { showToast } from '../utils';

export function renderSettingsView(
  root: HTMLElement,
  settings: AppSettings,
  onChange: (next: AppSettings) => void
): void {
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">系统设置</h1>
        <p class="page-desc">实时调整主题、终端字号、SFTP 并发限速与默认 SSH 安全策略。</p>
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
    </div>`;

  const apply = async (next: AppSettings) => {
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
  root.querySelector('#set-strict')?.addEventListener('click', () => {
    const next = { ...settings, strictHostKey: !settings.strictHostKey };
    renderSettingsView(root, next, onChange);
    void apply(next);
  });
  root.querySelector('#set-agent')?.addEventListener('click', () => {
    const next = { ...settings, agentForwardDefault: !settings.agentForwardDefault };
    renderSettingsView(root, next, onChange);
    void apply(next);
  });
}
