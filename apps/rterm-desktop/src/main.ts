import './styles/tokens.css';
import './styles/app.css';

import {
  closeSplitPty,
  connectSession,
  disconnectSession,
  getRuntimeEnv,
  getSettings,
  isTauriRuntime,
  listHosts,
  monitorGetHistory,
  openSplitPty,
  subscribeEvents,
  terminalResize,
  terminalWrite
} from './api/tauri';
import type { AppSettings, HostConfig, SessionEvent, SessionInfo } from './api/types';
import { HandshakeModal } from './components/HandshakeModal';
import { HostModal } from './components/HostModal';
import { MonitorPanel } from './components/MonitorPanel';
import { renderSettingsView } from './components/SettingsView';
import { SftpPanel } from './components/SftpPanel';
import { createManagedTerminal, type ManagedTerminal } from './components/TerminalView';
import { renderTunnelsView } from './components/TunnelsView';
import { UpdateManager, type UpdateState } from './components/UpdateManager';
import { renderVaultView } from './components/VaultView';
import { esc, showToast } from './utils';

interface ActiveSessionTab {
  info: SessionInfo;
  mainTerm: ManagedTerminal;
  splitTerm: ManagedTerminal | null;
}

const AUTH_SHORT: Record<string, string> = {
  password: '密码',
  publicKey: '公钥',
  sshAgent: 'Agent',
  keyboardInteractive: '2FA',
  openSshCertificate: '证书',
  hardwareKeyFido2: 'SK'
};

class RtermApp {
  private hosts: HostConfig[] = [];
  private settings: AppSettings = {
    theme: 'dark',
    terminalFontSize: 13,
    sftpConcurrency: 3,
    sftpSpeedLimitBps: 0,
    defaultX11Trusted: false,
    strictHostKey: true,
    agentForwardDefault: false,
    keepaliveSecs: 30,
    autoUpdate: true
  };
  private hostFilter = 'all';
  private hostQuery = '';
  private sessions = new Map<string, ActiveSessionTab>();
  private activeSessionId: string | null = null;
  private connectingHostId: string | null = null;
  private sftpOpen = true;
  private monitorOpen = true;
  private x11ActiveCount = 0;

  private monitor: MonitorPanel;
  private sftp: SftpPanel;
  private hostModal: HostModal;
  private handshakeModal: HandshakeModal;
  private updater: UpdateManager;
  private unlistenSettingsUpdate: (() => void) | null = null;

  constructor() {
    this.monitor = new MonitorPanel(document.getElementById('monitor-panel')!);
    this.sftp = new SftpPanel(
      document.getElementById('sftp-drawer')!,
      () => {
        this.sftpOpen = false;
        this.sftp.setVisible(false);
        document.getElementById('btn-toggle-sftp')?.classList.remove('active');
      },
      (text) => {
        const el = document.getElementById('sb-sftp');
        if (el) el.textContent = text;
      }
    );
    this.hostModal = new HostModal(
      document.getElementById('modal-host')!,
      (saved, connectAfter) => {
        const idx = this.hosts.findIndex((h) => h.id === saved.id);
        if (idx >= 0) this.hosts[idx] = saved;
        else this.hosts.unshift(saved);
        this.renderHosts();
        if (connectAfter) void this.connectToHost(saved);
      },
      (deletedId) => {
        this.hosts = this.hosts.filter((h) => h.id !== deletedId);
        this.renderHosts();
        showToast('主机已删除');
      }
    );
    this.handshakeModal = new HandshakeModal(document.getElementById('modal-handshake')!);
    this.updater = new UpdateManager();
    this.updater.subscribe((state) => this.updateTopbarUpdatePill(state));

    this.bindEvents();
    // 首帧立即渲染工作台骨架，避免异步 IPC 未返回或异常导致白板
    this.applySettingsVisuals();
    this.renderHosts();
    this.renderTabs();
    this.renderTerminals();
    this.updateStatusbar();
    window.addEventListener('error', (e) => {
      showToast(`界面异常：${e.message || '未知错误'}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
      showToast(`异步异常：${String(e.reason ?? '未知错误')}`);
    });
    void this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    const [settings, hosts, env] = await Promise.all([
      getSettings().catch((e) => {
        showToast(`读取设置失败：${String(e)}`);
        return this.settings;
      }),
      listHosts().catch((e) => {
        showToast(`读取主机列表失败：${String(e)}`);
        return [] as HostConfig[];
      }),
      getRuntimeEnv().catch(() => ({
        os: 'unknown',
        arch: 'unknown',
        agentAvailable: false,
        agentSummary: '探测失败',
        x11Probes: []
      }))
    ]);
    this.settings = settings;
    this.hosts = hosts;
    this.applySettingsVisuals();

    const agentDot = document.getElementById('env-agent-dot');
    const agentVal = document.getElementById('env-agent-val');
    if (agentDot) agentDot.className = `status-dot ${env.agentAvailable ? 'online' : 'offline'}`;
    if (agentVal) agentVal.textContent = env.agentSummary;

    const x11Ok = env.x11Probes.find((p) => p.available);
    const x11Val = document.getElementById('env-x11-val');
    if (x11Val) {
      x11Val.textContent = x11Ok ? `${x11Ok.platform.toUpperCase()} · 就绪` : '未检测到';
      x11Val.className = `env-val ${x11Ok ? '' : 'warn'}`;
    }

    await subscribeEvents((evt) => this.handleBackendEvent(evt)).catch((e) => {
      showToast(`订阅事件流失败：${String(e)}`);
    });
    this.renderHosts();
    this.renderTabs();
    this.renderTerminals();
    this.updateStatusbar();

    await this.updater.init();
    this.updater.startAutoCheckSchedule(() => this.settings.autoUpdate);
  }

  private updateTopbarUpdatePill(state: UpdateState): void {
    const pill = document.getElementById('btn-app-update');
    const label = document.getElementById('update-pill-label');
    if (!pill || !label) return;

    pill.classList.remove('downloading', 'ready');
    if (state.status === 'downloading' && state.latestVersion) {
      pill.style.display = 'inline-flex';
      pill.classList.add('downloading');
      label.textContent = `↓ v${state.latestVersion} · ${state.percent}%`;
    } else if (state.status === 'ready' && state.latestVersion) {
      pill.style.display = 'inline-flex';
      pill.classList.add('ready');
      label.textContent = `↑ 更新 v${state.latestVersion}`;
    } else if (state.status === 'available' && state.latestVersion) {
      pill.style.display = 'inline-flex';
      label.textContent = `发现 v${state.latestVersion}`;
    } else if (state.status === 'installing') {
      pill.style.display = 'inline-flex';
      pill.classList.add('downloading');
      label.textContent = '正在重启升级…';
    } else {
      pill.style.display = 'none';
    }
  }

  private openUpdateModal(): void {
    const bd = document.getElementById('modal-update');
    if (!bd) return;
    const state = this.updater.getState();
    if (!state.latestVersion) return;

    const activeCount = this.sessions.size;
    bd.innerHTML = `
      <div class="modal-dialog" style="max-width:460px">
        <div class="modal-header">
          <div class="modal-title">安装新版本 v${esc(state.latestVersion)}</div>
          <button class="modal-close" id="btn-update-modal-close">×</button>
        </div>
        <div class="modal-body">
          <div style="font-size:12.5px;color:var(--color-text-secondary)">
            当前版本 <span class="mono">v${esc(state.currentVersion)}</span> → 新版本
            <span class="mono" style="color:var(--color-success);font-weight:600">v${esc(state.latestVersion)}</span>
            已完成后台下载与 Minisign 签名校验。
          </div>
          ${state.notes ? `<div class="update-notes">${esc(state.notes)}</div>` : ''}
          ${
            activeCount > 0
              ? `<div class="update-warn-box">当前有 ${activeCount} 个活跃 SSH 会话，重启升级将会断开这些连接。</div>`
              : ''
          }
        </div>
        <div class="modal-footer">
          <button class="btn" id="btn-update-later">稍后</button>
          <button class="btn primary" id="btn-update-confirm">立即安装并重启</button>
        </div>
      </div>`;
    bd.classList.add('open');

    const close = () => bd.classList.remove('open');
    bd.querySelector('#btn-update-modal-close')?.addEventListener('click', close);
    bd.querySelector('#btn-update-later')?.addEventListener('click', close);
    bd.querySelector('#btn-update-confirm')?.addEventListener('click', () => {
      close();
      void this.updater.installAndRelaunch();
    });
  }

  private applySettingsVisuals(): void {
    document.documentElement.dataset.theme = this.settings.theme;
    const themeIco = document.getElementById('theme-ico');
    if (themeIco) {
      themeIco.innerHTML =
        this.settings.theme === 'dark'
          ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'
          : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }
    this.sessions.forEach((tab) => {
      tab.mainTerm.term.options.fontSize = this.settings.terminalFontSize;
      tab.mainTerm.refit(true);
      if (tab.splitTerm) {
        tab.splitTerm.term.options.fontSize = this.settings.terminalFontSize;
        tab.splitTerm.refit(true);
      }
    });
    this.monitor.redrawCharts();
  }

  private handleBackendEvent(evt: SessionEvent): void {
    if (evt.event === 'handshakeStage') {
      this.handshakeModal.addStage(evt.stage, evt.detail);
    } else if (evt.event === 'challengeIssued') {
      this.handshakeModal.showChallenge(evt.challenge);
    } else if (evt.event === 'metricsUpdated') {
      this.monitor.pushSnapshot(evt.snapshot);
      if (evt.snapshot.sessionId === this.activeSessionId) {
        this.setStatusbarRtt(evt.snapshot.rttMs);
      }
    } else if (evt.event === 'monitorError') {
      this.monitor.setError(evt.sessionId, evt.message);
    } else if (evt.event === 'transferUpdated') {
      this.sftp.upsertTransfer(evt.progress);
    } else if (evt.event === 'x11ChannelOpened') {
      this.x11ActiveCount++;
      this.updateX11Badge();
      showToast(`X11 反向通道已建立：${evt.stats.hostName} (${evt.stats.display})`);
    } else if (evt.event === 'x11ChannelClosed') {
      this.x11ActiveCount = Math.max(0, this.x11ActiveCount - 1);
      this.updateX11Badge();
    } else if (evt.event === 'disconnected') {
      const tab = this.sessions.get(evt.sessionId);
      if (tab) {
        tab.mainTerm.term.writeln(`\r\n\x1b[33m[连接已断开] ${evt.reason}\x1b[0m`);
      }
    }
  }

  private setStatusbarRtt(rttMs: number | null): void {
    const rtt = document.getElementById('sb-rtt');
    if (rtt) rtt.textContent = rttMs === null ? '-- ms' : `${rttMs} ms`;
  }

  private async syncActiveSessionPanels(sessionId: string | null, mergeExisting = false): Promise<void> {
    if (!sessionId) {
      this.monitor.setSessionData(null, []);
      this.setStatusbarRtt(null);
      await this.sftp.setSession(null);
      return;
    }
    const tab = this.sessions.get(sessionId);
    const hist = await monitorGetHistory(sessionId).catch(() => []);
    this.monitor.setSessionData(sessionId, hist, mergeExisting);
    this.setStatusbarRtt(hist.length > 0 ? hist[hist.length - 1].rttMs : null);
    await this.sftp.setSession(sessionId, tab?.info.remoteRoot ?? '.');
  }

  private updateX11Badge(): void {
    const label = document.getElementById('x11-pill-label');
    const pill = document.getElementById('btn-x11-status');
    const badge = document.getElementById('rail-x11-badge');
    if (label) label.textContent = `X11 · ${this.x11ActiveCount}`;
    pill?.classList.toggle('pulsing', this.x11ActiveCount > 0);
    if (badge) badge.style.display = this.x11ActiveCount > 0 ? 'block' : 'none';
    this.updateStatusbar();
  }

  private setView(view: 'workspace' | 'vault' | 'tunnels' | 'settings'): void {
    document.querySelectorAll('.rail-btn').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.view === view));
    document.querySelectorAll('.view-pane').forEach((p) => p.classList.toggle('active', p.id === `view-${view}`));
    const sb = document.getElementById('host-sidebar');
    if (sb) sb.style.display = view === 'workspace' ? 'flex' : 'none';

    if (view !== 'settings' && this.unlistenSettingsUpdate) {
      this.unlistenSettingsUpdate();
      this.unlistenSettingsUpdate = null;
    }
    if (view === 'vault') void renderVaultView(document.getElementById('vault-content')!);
    if (view === 'tunnels') void renderTunnelsView(document.getElementById('tunnels-content')!, this.hosts, () => this.updateX11Badge());
    if (view === 'settings') {
      this.unlistenSettingsUpdate?.();
      this.unlistenSettingsUpdate = renderSettingsView(
        document.getElementById('settings-content')!,
        this.settings,
        this.updater,
        (next) => {
          this.settings = next;
          this.applySettingsVisuals();
        },
        () => this.openUpdateModal()
      );
    }
    if (view === 'workspace') {
      window.requestAnimationFrame(() => {
        this.monitor.redrawCharts();
        const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        tab?.mainTerm.refit();
        tab?.splitTerm?.refit();
      });
    }
  }

  private renderHosts(): void {
    const listEl = document.getElementById('host-list');
    const countEl = document.getElementById('host-count');
    if (!listEl || !countEl) return;
    countEl.textContent = String(this.hosts.length);

    const q = this.hostQuery.trim().toLowerCase();
    const filtered = this.hosts.filter((h) => {
      if (this.hostFilter === 'x11' && !h.x11.enabled) return false;
      if (
        ['sshAgent', 'hardwareKeyFido2', 'openSshCertificate'].includes(this.hostFilter) &&
        h.authChain.methods[0]?.type !== this.hostFilter
      ) {
        return false;
      }
      if (q) {
        const hay = `${h.name} ${h.host} ${h.group} ${h.username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div style="padding:24px 12px;text-align:center;color:var(--color-muted);font-size:12px;line-height:1.6">
          ${this.hosts.length === 0 ? '暂无主机<br/>点击「+ 新建」添加 SSH 连接' : '未匹配到主机'}
        </div>`;
      return;
    }

    const groups = new Map<string, HostConfig[]>();
    for (const h of filtered) {
      const g = groups.get(h.group) ?? [];
      g.push(h);
      groups.set(h.group, g);
    }

    listEl.innerHTML = Array.from(groups.entries())
      .map(([gName, items]) => {
        const rows = items
          .map((h) => {
            const online = Array.from(this.sessions.values()).some((s) => s.info.hostId === h.id);
            const authType = h.authChain.methods[0]?.type ?? 'password';
            return `
              <div class="host-item" data-host-id="${esc(h.id)}">
                <div class="host-row-top">
                  <span class="status-dot ${online ? 'online' : 'offline'}"></span>
                  <span class="host-name">${esc(h.name)}</span>
                </div>
                <div class="host-addr">${esc(h.username)}@${esc(h.host)}:${h.port}</div>
                <div class="host-tags">
                  <span class="badge auth">${esc(AUTH_SHORT[authType] ?? '密码')}</span>
                  ${h.x11.enabled ? `<span class="badge x11">X11${h.x11.trusted ? '·Y' : ''}</span>` : ''}
                  ${h.proxyJump ? `<span class="badge neutral">跳板</span>` : ''}
                </div>
                <div class="host-hover-actions">
                  <button class="host-act-btn connect" data-connect-id="${esc(h.id)}" title="建立 SSH 连接">▶</button>
                  <button class="host-act-btn" data-edit-id="${esc(h.id)}" title="编辑主机">✎</button>
                </div>
              </div>`;
          })
          .join('');
        return `<div class="host-group"><div class="host-group-header"><span>${esc(gName)}</span><span class="num">${items.length}</span></div>${rows}</div>`;
      })
      .join('');

    listEl.querySelectorAll<HTMLElement>('.host-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-edit-id]')) return;
        const h = this.hosts.find((x) => x.id === el.dataset.hostId);
        if (h) void this.connectToHost(h);
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('[data-connect-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const h = this.hosts.find((x) => x.id === btn.dataset.connectId);
        if (h) void this.connectToHost(h);
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('[data-edit-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const h = this.hosts.find((x) => x.id === btn.dataset.editId) ?? null;
        this.hostModal.open(h, this.hosts);
      });
    });
  }

  private async connectToHost(host: HostConfig): Promise<void> {
    if (!isTauriRuntime()) {
      showToast('当前为浏览器预览模式，请通过 Tauri 原生窗口连接真实 SSH 主机');
      return;
    }
    if (this.connectingHostId !== null) {
      return;
    }
    this.connectingHostId = host.id;

    let currentSessionId = '';
    // 缓冲 connectSession 返回前就到达的 MOTD 与首个 Shell 提示符字节
    const earlyChunks: Uint8Array[] = [];
    const onFrame = (paneId: string, bytes: Uint8Array) => {
      const tab = currentSessionId ? this.sessions.get(currentSessionId) : undefined;
      if (!tab) {
        earlyChunks.push(bytes.slice());
        return;
      }
      if (paneId === 'split' && tab.splitTerm) tab.splitTerm.term.write(bytes);
      else tab.mainTerm.term.write(bytes);
    };

    this.handshakeModal.open(`${host.name} (${host.username}@${host.host})`);
    try {
      const info = await connectSession(host.id, 100, 30, onFrame);
      currentSessionId = info.sessionId;
      this.handshakeModal.close();

      const mainTerm = createManagedTerminal({
        fontSize: this.settings.terminalFontSize,
        onData: (data) => void terminalWrite(info.sessionId, 'main', data),
        onResize: (cols, rows) => void terminalResize(info.sessionId, 'main', cols, rows)
      });

      this.sessions.set(info.sessionId, { info, mainTerm, splitTerm: null });
      this.activeSessionId = info.sessionId;
      this.monitor.setSessionData(info.sessionId, []);
      this.setStatusbarRtt(null);
      this.setView('workspace');
      this.renderHosts();
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();

      for (const chunk of earlyChunks) {
        mainTerm.term.write(chunk);
      }
      mainTerm.term.focus();

      await this.syncActiveSessionPanels(info.sessionId, true);
      showToast(`已连接 ${info.hostName}（${info.authUsed}）`);
    } catch (e) {
      this.handshakeModal.close();
      showToast(`连接失败：${String(e)}`);
    } finally {
      this.connectingHostId = null;
    }
  }

  private renderTabs(): void {
    const strip = document.getElementById('tabs-strip');
    if (!strip) return;
    if (this.sessions.size === 0) {
      strip.innerHTML = `<span style="font-size:12px;color:var(--color-muted);padding-left:6px">无活跃会话</span>`;
      return;
    }

    strip.innerHTML = Array.from(this.sessions.values())
      .map(
        (t) => `
      <div class="session-tab ${t.info.sessionId === this.activeSessionId ? 'active' : ''}" data-sid="${esc(t.info.sessionId)}">
        <span class="tab-dot ${t.info.x11Enabled ? 'x11-active' : ''}"></span>
        <span class="tab-title">${esc(t.info.hostName)}</span>
        <button class="tab-close" data-close-sid="${esc(t.info.sessionId)}" title="断开并关闭">×</button>
      </div>`
      )
      .join('');

    strip.querySelectorAll<HTMLElement>('.session-tab').forEach((el) => {
      el.addEventListener('click', async (e) => {
        if ((e.target as HTMLElement).closest('[data-close-sid]')) return;
        this.activeSessionId = el.dataset.sid ?? null;
        this.setView('workspace');
        this.renderTabs();
        this.renderTerminals();
        this.updateStatusbar();
        if (this.activeSessionId) {
          await this.syncActiveSessionPanels(this.activeSessionId);
        }
      });
    });

    strip.querySelectorAll<HTMLButtonElement>('[data-close-sid]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sid = btn.dataset.closeSid!;
        const tab = this.sessions.get(sid);
        if (tab) {
          tab.mainTerm.dispose();
          tab.splitTerm?.dispose();
          this.sessions.delete(sid);
          if (isTauriRuntime()) void disconnectSession(sid);
        }
        if (this.activeSessionId === sid) {
          this.activeSessionId = this.sessions.keys().next().value ?? null;
        }
        this.renderHosts();
        this.renderTabs();
        this.renderTerminals();
        this.updateStatusbar();
        await this.syncActiveSessionPanels(this.activeSessionId);
      });
    });
  }

  private renderTerminals(): void {
    const split = document.getElementById('terminal-split');
    if (!split) return;
    split.innerHTML = '';

    const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    if (!tab) {
      split.classList.remove('is-split');
      split.innerHTML = `
        <div class="empty-state">
          <div class="brand-glyph" style="width:42px;height:42px;font-size:18px;border-radius:10px">&gt;_</div>
          <div class="empty-state-title">欢迎使用 rterm</div>
          <div class="empty-state-desc">纯 Rust 异步内核（russh 0.67 + russh-sftp 4.0），原生整合 6 类 SSH 认证回退链、MIT-MAGIC-COOKIE-1 安全 X11 转发代理、BLAKE3 断点续传 SFTP 与零侵入实时性能监控。</div>
          <div style="display:flex;gap:8px;margin-top:4px">
            <button class="btn primary" id="empty-new-host">+ 新建 SSH 主机连接</button>
            <button class="btn" id="empty-open-vault">打开密钥库 (Vault)</button>
          </div>
          ${!isTauriRuntime() ? '<div class="badge warn" style="margin-top:6px">浏览器预览模式：请在 Tauri 桌面应用中执行真实 SSH 连接</div>' : ''}
        </div>`;
      split.querySelector('#empty-new-host')?.addEventListener('click', () => this.hostModal.open(null, this.hosts));
      split.querySelector('#empty-open-vault')?.addEventListener('click', () => this.setView('vault'));
      return;
    }

    split.classList.toggle('is-split', !!tab.splitTerm);
    const makePane = (label: string, closable: boolean) => {
      const pane = document.createElement('div');
      pane.className = 'term-pane';
      const head = document.createElement('div');
      head.className = 'term-header';
      head.innerHTML = `
        <div class="term-header-left">
          <span class="status-dot online"></span>
          <span class="term-host-pill">${esc(tab.info.username)}@${esc(tab.info.hostName)}</span>
          <span class="term-meta">${esc(label)} · ${esc(tab.info.authUsed)}${tab.info.x11Display ? ` · DISPLAY=${esc(tab.info.x11Display)}` : ''}</span>
        </div>
        <div class="term-header-right">
          ${closable ? `<button class="tab-close" id="btn-close-split-pane" style="color:#a9b6ca">×</button>` : ''}
        </div>`;
      const body = document.createElement('div');
      body.className = 'term-body';
      pane.appendChild(head);
      pane.appendChild(body);
      if (closable) {
        head.querySelector('#btn-close-split-pane')?.addEventListener('click', () => void this.toggleSplit());
      }
      return { pane, body };
    };

    const mainPane = makePane('PTY-1', false);
    split.appendChild(mainPane.pane);
    tab.mainTerm.mount(mainPane.body);
    if (tab.splitTerm) {
      const splitPane = makePane('PTY-2', true);
      split.appendChild(splitPane.pane);
      tab.splitTerm.mount(splitPane.body);
    }
  }

  private async toggleSplit(): Promise<void> {
    const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    if (!tab) {
      showToast('请先连接一个 SSH 会话后再分屏');
      return;
    }
    if (tab.splitTerm) {
      tab.splitTerm.dispose();
      tab.splitTerm = null;
      await closeSplitPty(tab.info.sessionId, 'split');
    } else {
      const splitTerm = createManagedTerminal({
        fontSize: this.settings.terminalFontSize,
        onData: (data) => void terminalWrite(tab.info.sessionId, 'split', data),
        onResize: (cols, rows) => void terminalResize(tab.info.sessionId, 'split', cols, rows)
      });
      await openSplitPty(tab.info.sessionId, 'split', 80, 24, (paneId, bytes) => {
        if (paneId === 'split') splitTerm.term.write(bytes);
      });
      tab.splitTerm = splitTerm;
    }
    document.getElementById('btn-toggle-split')?.classList.toggle('active', !!tab.splitTerm);
    this.renderTerminals();
  }

  private updateStatusbar(): void {
    const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    const algo = document.getElementById('sb-algo');
    const auth = document.getElementById('sb-auth');
    const x11 = document.getElementById('sb-x11');
    if (!tab) {
      if (algo) algo.textContent = 'russh 0.67 · 就绪';
      if (auth) auth.textContent = '未连接';
      if (x11) {
        x11.textContent = `X11 · ${this.x11ActiveCount} 通道`;
        x11.classList.remove('x11-on');
      }
      return;
    }
    if (algo) algo.textContent = `russh · ${tab.info.kexAlgorithm || 'kex'} · ${tab.info.cipherAlgorithm || 'cipher'}`;
    if (auth) auth.textContent = tab.info.authUsed;
    if (x11) {
      x11.textContent = tab.info.x11Enabled
        ? `X11 ${tab.info.x11Trusted ? 'Trusted' : 'Untrusted'} · ${this.x11ActiveCount} 通道`
        : 'X11 未启用';
      x11.classList.toggle('x11-on', tab.info.x11Enabled);
    }
  }

  private openCmdK(): void {
    const bd = document.getElementById('modal-cmdk')!;
    const inp = document.getElementById('cmdk-input') as HTMLInputElement;
    bd.classList.add('open');
    inp.value = '';
    this.renderCmdKList('');
    window.setTimeout(() => inp.focus(), 20);
  }

  private renderCmdKList(query: string): void {
    const list = document.getElementById('cmdk-list');
    if (!list) return;
    const q = query.trim().toLowerCase();
    const actions: { label: string; tag: string; run: () => void }[] = [
      ...this.hosts.map((h) => ({ label: `连接主机 · ${h.name}`, tag: h.host, run: () => void this.connectToHost(h) })),
      { label: '新建 SSH 主机连接', tag: '操作', run: () => this.hostModal.open(null, this.hosts) },
      { label: '打开密钥与凭据库 (Vault)', tag: '视图', run: () => this.setView('vault') },
      { label: '打开 X11 与端口转发', tag: '视图', run: () => this.setView('tunnels') },
      {
        label: '检查应用更新',
        tag: '系统',
        run: () => void this.updater.checkForUpdate({ silent: false, autoDownload: true })
      },
      {
        label: '切换深色 / 浅色主题',
        tag: '外观',
        run: () => {
          this.settings.theme = this.settings.theme === 'dark' ? 'light' : 'dark';
          this.applySettingsVisuals();
        }
      }
    ].filter((a) => !q || a.label.toLowerCase().includes(q) || a.tag.toLowerCase().includes(q));

    list.innerHTML = actions
      .map((a, i) => `<button class="cmdk-item" data-cmdk-i="${i}"><span class="cmdk-item-left">${esc(a.label)}</span><span class="badge neutral">${esc(a.tag)}</span></button>`)
      .join('');
    list.querySelectorAll<HTMLButtonElement>('[data-cmdk-i]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('modal-cmdk')?.classList.remove('open');
        actions[Number(btn.dataset.cmdkI)].run();
      });
    });
  }

  private bindEvents(): void {
    document.querySelectorAll<HTMLButtonElement>('.rail-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.setView(btn.dataset.view as 'workspace' | 'vault' | 'tunnels' | 'settings'));
    });
    document.getElementById('btn-new-host')?.addEventListener('click', () => this.hostModal.open(null, this.hosts));
    document.getElementById('btn-sidebar-add')?.addEventListener('click', () => this.hostModal.open(null, this.hosts));
    document.getElementById('btn-cmdk')?.addEventListener('click', () => this.openCmdK());
    document.getElementById('cmdk-input')?.addEventListener('input', (e) => this.renderCmdKList((e.target as HTMLInputElement).value));
    document.getElementById('btn-app-update')?.addEventListener('click', () => {
      const state = this.updater.getState();
      if (state.status === 'ready') {
        this.openUpdateModal();
      } else if (state.status === 'available') {
        void this.updater.downloadPending({ silent: false });
      } else if (state.status === 'downloading') {
        this.setView('settings');
      }
    });
    document.getElementById('btn-x11-status')?.addEventListener('click', () => this.setView('tunnels'));
    document.getElementById('sb-x11')?.addEventListener('click', () => this.setView('tunnels'));
    document.getElementById('btn-toggle-split')?.addEventListener('click', () => void this.toggleSplit());
    document.getElementById('btn-toggle-sftp')?.addEventListener('click', () => {
      this.sftpOpen = !this.sftpOpen;
      this.sftp.setVisible(this.sftpOpen);
      document.getElementById('btn-toggle-sftp')?.classList.toggle('active', this.sftpOpen);
      window.requestAnimationFrame(() => {
        const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        tab?.mainTerm.refit();
        tab?.splitTerm?.refit();
      });
    });
    document.getElementById('sftp-drawer')?.addEventListener('transitionend', (e) => {
      if ((e as TransitionEvent).propertyName !== 'height') return;
      const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
      tab?.mainTerm.refit();
      tab?.splitTerm?.refit();
    });
    document.getElementById('btn-toggle-monitor')?.addEventListener('click', () => {
      this.monitorOpen = !this.monitorOpen;
      this.monitor.setVisible(this.monitorOpen);
      document.getElementById('btn-toggle-monitor')?.classList.toggle('active', this.monitorOpen);
      window.requestAnimationFrame(() => {
        const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        tab?.mainTerm.refit();
        tab?.splitTerm?.refit();
      });
    });
    document.getElementById('btn-toggle-theme')?.addEventListener('click', () => {
      this.settings.theme = this.settings.theme === 'dark' ? 'light' : 'dark';
      this.applySettingsVisuals();
    });
    document.getElementById('host-search')?.addEventListener('input', (e) => {
      this.hostQuery = (e.target as HTMLInputElement).value;
      this.renderHosts();
    });
    document.querySelectorAll<HTMLButtonElement>('#host-filters .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.querySelectorAll('#host-filters .chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        this.hostFilter = chip.dataset.filter ?? 'all';
        this.renderHosts();
      });
    });
    document.getElementById('modal-update')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) (e.currentTarget as HTMLElement).classList.remove('open');
    });
    document.getElementById('modal-cmdk')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) (e.currentTarget as HTMLElement).classList.remove('open');
    });
    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        this.openCmdK();
      } else if (e.key === 'Escape') {
        document.getElementById('modal-cmdk')?.classList.remove('open');
        document.getElementById('modal-update')?.classList.remove('open');
      }
    });
    window.addEventListener('resize', () => this.monitor.redrawCharts());
  }
}

new RtermApp();
