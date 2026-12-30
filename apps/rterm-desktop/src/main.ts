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
  localClose,
  localListShells,
  localOpen,
  localResize,
  localWrite,
  monitorGetHistory,
  openSplitPty,
  serialConnect,
  serialDisconnect,
  serialListPorts,
  serialListProfiles,
  serialSendBreak,
  serialSetBaudRate,
  serialSetSignals,
  serialWrite,
  subscribeEvents,
  subscribeWindowDragDrop,
  terminalResize,
  terminalWrite,
  tunnelsList,
  tunnelsStartAutoForSession,
  tunnelsToggle
} from './api/tauri';
import type {
  AppSettings,
  HostConfig,
  LocalSessionInfo,
  LocalShellInfo,
  SerialLineEnding,
  SerialProfile,
  SerialSessionInfo,
  SessionEvent,
  SessionInfo,
  TunnelRule
} from './api/types';
import { HandshakeModal } from './components/HandshakeModal';
import { HostModal } from './components/HostModal';
import { MonitorPanel } from './components/MonitorPanel';
import { BAUD_PRESETS, SerialModal } from './components/SerialModal';
import { renderSettingsView } from './components/SettingsView';
import { SftpPanel, type SftpSessionOption } from './components/SftpPanel';
import { createManagedTerminal, type ManagedTerminal } from './components/TerminalView';
import { TunnelModal } from './components/TunnelModal';
import { mountTunnelsView } from './components/TunnelsView';
import { UpdateManager, type UpdateState } from './components/UpdateManager';
import { renderVaultView } from './components/VaultView';
import { esc, fmtBytes, showToast } from './utils';

interface SshSessionTab {
  kind: 'ssh';
  info: SessionInfo;
  mainTerm: ManagedTerminal;
  splitTerm: ManagedTerminal | null;
  focusedPane: 'main' | 'split';
  cwd: string;
}

interface SerialSessionTab {
  kind: 'serial';
  info: SerialSessionInfo;
  mainTerm: ManagedTerminal;
  connected: boolean;
  rxBytes: number;
  txBytes: number;
  sendBarOpen: boolean;
  sendHexMode: boolean;
  sendAppendNewline: boolean;
  sendDraft: string;
}

interface LocalSessionTab {
  kind: 'local';
  info: LocalSessionInfo;
  mainTerm: ManagedTerminal;
  connected: boolean;
  cwd: string;
}

type ActiveSessionTab = SshSessionTab | SerialSessionTab | LocalSessionTab;

const AUTH_SHORT: Record<string, string> = {
  password: '密码',
  publicKey: '公钥',
  sshAgent: 'Agent',
  keyboardInteractive: '2FA',
  openSshCertificate: '证书',
  hardwareKeyFido2: 'SK'
};

const DATA_BITS_NUM: Record<string, string> = {
  five: '5',
  six: '6',
  seven: '7',
  eight: '8'
};

const PARITY_CHAR: Record<string, string> = {
  none: 'N',
  odd: 'O',
  even: 'E'
};

const STOP_BITS_NUM: Record<string, string> = {
  one: '1',
  two: '2'
};

const FLOW_LABEL: Record<string, string> = {
  none: '无流控',
  hardware: 'RTS/CTS',
  software: 'XON/XOFF'
};

const EOL_LABEL: Record<SerialLineEnding, string> = {
  cr: 'CR',
  lf: 'LF',
  crLf: 'CRLF'
};

const EOL_BYTES: Record<SerialLineEnding, Uint8Array> = {
  cr: new Uint8Array([0x0d]),
  lf: new Uint8Array([0x0a]),
  crLf: new Uint8Array([0x0d, 0x0a])
};

const EOL_ORDER: SerialLineEnding[] = ['cr', 'lf', 'crLf'];

const utf8Encoder = new TextEncoder();

function formatSerialFrame(info: Pick<SerialSessionInfo, 'dataBits' | 'parity' | 'stopBits'>): string {
  return `${DATA_BITS_NUM[info.dataBits] ?? '8'}${PARITY_CHAR[info.parity] ?? 'N'}${STOP_BITS_NUM[info.stopBits] ?? '1'}`;
}

/** 将串口发送输入中的回车映射为配置的行尾字节序列 */
function applySerialLineEnding(bytes: Uint8Array, eol: SerialLineEnding): Uint8Array {
  const target = EOL_BYTES[eol];
  if (eol === 'cr') return bytes;
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d) {
      for (const b of target) out.push(b);
    } else {
      out.push(bytes[i]);
    }
  }
  return new Uint8Array(out);
}

/** 将接收字节格式化为带毫秒时间戳的十六进制与 ASCII 对照行 */
function formatSerialHexDump(bytes: Uint8Array): string {
  const now = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.subarray(offset, Math.min(offset + 16, bytes.length));
    const hexParts: string[] = [];
    let ascii = '';
    for (let i = 0; i < 16; i++) {
      if (i < slice.length) {
        const b = slice[i];
        hexParts.push(b.toString(16).toUpperCase().padStart(2, '0'));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
      } else {
        hexParts.push('  ');
      }
    }
    const hex = `${hexParts.slice(0, 8).join(' ')}  ${hexParts.slice(8).join(' ')}`;
    lines.push(`\x1b[90m[${ts}]\x1b[0m \x1b[36m${hex}\x1b[0m  \x1b[37m${ascii}\x1b[0m`);
  }
  return lines.join('\r\n') + '\r\n';
}

/** 严格解析十六进制字节串（允许空格、换行与可选 0x 前缀） */
function parseHexBytes(raw: string): Uint8Array | null {
  const cleaned = raw.replace(/0x/gi, '').replace(/[\s,]+/g, '');
  if (!cleaned) return new Uint8Array();
  if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    return null;
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function serialInfoToProfile(info: SerialSessionInfo): SerialProfile {
  return {
    id: info.profileId ?? `serial-${Date.now()}`,
    name: info.name,
    group: '串口设备',
    portName: info.portName,
    baudRate: info.baudRate,
    dataBits: info.dataBits,
    parity: info.parity,
    stopBits: info.stopBits,
    flowControl: info.flowControl,
    dtr: info.dtr,
    rts: info.rts,
    localEcho: info.localEcho,
    lineEnding: info.lineEnding,
    hexDisplay: info.hexDisplay
  };
}

class RtermApp {
  private hosts: HostConfig[] = [];
  private serialProfiles: SerialProfile[] = [];
  private localShells: LocalShellInfo[] = [];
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
  private connectingTargetId: string | null = null;
  private sftpOpen = true;
  private monitorOpen = true;
  private x11ActiveCount = 0;
  private activeTunnelCount = 0;
  private currentView: 'workspace' | 'vault' | 'tunnels' | 'settings' = 'workspace';
  private statusbarTimer: number | null = null;

  private monitor: MonitorPanel;
  private sftp: SftpPanel;
  private hostModal: HostModal;
  private serialModal: SerialModal;
  private tunnelModal: TunnelModal;
  private handshakeModal: HandshakeModal;
  private updater: UpdateManager;
  private unlistenSettingsUpdate: (() => void) | null = null;
  private unmountTunnelsView: (() => void) | null = null;
  private tabOverflowMenuEl: HTMLElement | null = null;
  private onTabMenuPointerDown: ((e: PointerEvent) => void) | null = null;
  private onTabMenuKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private tabsResizeObserver: ResizeObserver | null = null;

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
        const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        if (active?.kind === 'serial') return;
        const el = document.getElementById('sb-sftp');
        if (el) el.textContent = text;
      },
      async (hostId) => {
        const host = this.hosts.find((h) => h.id === hostId);
        if (!host) return null;
        return this.connectToHost(host);
      }
    );
    this.hostModal = new HostModal(
      document.getElementById('modal-host')!,
      (saved, connectAfter) => {
        const idx = this.hosts.findIndex((h) => h.id === saved.id);
        if (idx >= 0) this.hosts[idx] = saved;
        else this.hosts.unshift(saved);
        this.renderHosts();
        this.syncSftpSessions();
        if (connectAfter) void this.connectToHost(saved);
      },
      (deletedId) => {
        this.hosts = this.hosts.filter((h) => h.id !== deletedId);
        this.renderHosts();
        this.syncSftpSessions();
        showToast('主机已删除');
      }
    );
    this.serialModal = new SerialModal(
      document.getElementById('modal-serial')!,
      (saved, connectAfter) => {
        const idx = this.serialProfiles.findIndex((p) => p.id === saved.id);
        if (idx >= 0) this.serialProfiles[idx] = saved;
        else this.serialProfiles.unshift(saved);
        this.renderHosts();
        if (connectAfter) void this.connectToSerial(saved);
      },
      (deletedId) => {
        this.serialProfiles = this.serialProfiles.filter((p) => p.id !== deletedId);
        this.renderHosts();
        showToast('串口配置已删除');
      }
    );
    this.tunnelModal = new TunnelModal(
      document.getElementById('modal-tunnel')!,
      (saved, startAfter) => {
        void this.handleTunnelSaved(saved, startAfter);
      },
      () => {
        showToast('隧道规则已删除');
        void this.refreshTunnelBadge();
        if (this.currentView === 'tunnels') this.remountTunnelsView();
      }
    );
    this.handshakeModal = new HandshakeModal(document.getElementById('modal-handshake')!);
    this.updater = new UpdateManager();
    this.updater.subscribe((state) => this.updateTopbarUpdatePill(state));

    this.bindEvents();
    // 首帧立即渲染工作台骨架，避免异步 IPC 未返回或异常导致白板
    this.applySettingsVisuals();
    this.renderHosts();
    this.syncSftpSessions();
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
    const [settings, hosts, serialProfiles, localShells, env] = await Promise.all([
      getSettings().catch((e) => {
        showToast(`读取设置失败：${String(e)}`);
        return this.settings;
      }),
      listHosts().catch((e) => {
        showToast(`读取主机列表失败：${String(e)}`);
        return [] as HostConfig[];
      }),
      serialListProfiles().catch((e) => {
        showToast(`读取串口配置失败：${String(e)}`);
        return [] as SerialProfile[];
      }),
      localListShells().catch(() => [] as LocalShellInfo[]),
      getRuntimeEnv().catch(() => ({
        os: 'unknown',
        arch: 'unknown',
        agentAvailable: false,
        agentSummary: '探测失败',
        x11Probes: [],
        serialPortCount: 0,
        defaultShell: null
      }))
    ]);
    this.settings = settings;
    this.hosts = hosts;
    this.serialProfiles = serialProfiles;
    this.localShells = localShells;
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

    const localVal = document.getElementById('env-local-val');
    if (localVal) {
      const defName = env.defaultShell ?? this.localShells[0]?.name;
      localVal.textContent = defName ? `${defName} · 启动` : '点击启动';
    }

    this.updateSerialEnvBadge(env.serialPortCount);

    await subscribeEvents((evt) => this.handleBackendEvent(evt)).catch((e) => {
      showToast(`订阅事件流失败：${String(e)}`);
    });
    await subscribeWindowDragDrop((payload) => this.sftp.handleWindowDragDrop(payload)).catch(() => {
      // 浏览器预览或权限受限时忽略原生拖拽监听
    });
    this.renderHosts();
    this.syncSftpSessions();
    this.renderTabs();
    this.renderTerminals();
    this.updateStatusbar();
    void this.refreshTunnelBadge();

    await this.updater.init();
    this.updater.startAutoCheckSchedule(() => this.settings.autoUpdate);
  }

  private updateSerialEnvBadge(count: number): void {
    const dot = document.getElementById('env-serial-dot');
    const val = document.getElementById('env-serial-val');
    if (dot) dot.className = `status-dot ${count > 0 ? 'online' : 'offline'}`;
    if (val) {
      val.textContent = count > 0 ? `${count} 个可用` : '未检测到';
      val.className = `env-val ${count > 0 ? '' : 'warn'}`;
    }
  }

  private async refreshSerialEnvCount(): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      const list = await serialListPorts();
      this.updateSerialEnvBadge(list.length);
    } catch {
      // 刷新失败保留原显示
    }
  }

  private scheduleStatusbarRefresh(): void {
    if (this.statusbarTimer !== null) return;
    this.statusbarTimer = window.setTimeout(() => {
      this.statusbarTimer = null;
      this.updateStatusbar();
    }, 120);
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
              ? `<div class="update-warn-box">当前有 ${activeCount} 个活跃会话（SSH/串口），重启升级将会断开这些连接。</div>`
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
      if (tab.kind === 'ssh' && tab.splitTerm) {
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
      if (!tab) return;
      if (tab.kind === 'serial') {
        tab.connected = false;
        tab.mainTerm.term.writeln(`\r\n\x1b[33m[串口已断开] ${evt.reason}\x1b[0m`);
        this.renderHosts();
        this.renderTabs();
        if (this.activeSessionId === evt.sessionId) {
          this.renderTerminals();
          this.updateStatusbar();
        }
      } else if (tab.kind === 'local') {
        tab.connected = false;
        tab.mainTerm.term.writeln(`\r\n\x1b[33m[${evt.reason}]\x1b[0m`);
        this.renderTabs();
        if (this.activeSessionId === evt.sessionId) {
          this.renderTerminals();
          this.updateStatusbar();
        }
      } else {
        tab.mainTerm.term.writeln(`\r\n\x1b[33m[连接已断开] ${evt.reason}\x1b[0m`);
        void this.refreshTunnelBadge();
      }
    }
  }

  private setStatusbarRtt(rttMs: number | null): void {
    const rtt = document.getElementById('sb-rtt');
    if (rtt) rtt.textContent = rttMs === null ? '-- ms' : `${rttMs} ms`;
  }

  /** 根据当前激活会话类型切换 SFTP 与性能监控面板可见性 */
  private syncWorkspaceChromeForTab(tab: ActiveSessionTab | null): void {
    const hideAuxPanels = tab?.kind === 'serial' || tab?.kind === 'local';
    this.sftp.setVisible(!hideAuxPanels && this.sftpOpen);
    this.monitor.setVisible(!hideAuxPanels && this.monitorOpen);
    document.getElementById('btn-toggle-sftp')?.classList.toggle('active', !hideAuxPanels && this.sftpOpen);
    document.getElementById('btn-toggle-monitor')?.classList.toggle('active', !hideAuxPanels && this.monitorOpen);
    document.getElementById('btn-toggle-split')?.classList.toggle('active', tab?.kind === 'ssh' && !!tab.splitTerm);
  }

  /** 将当前活跃 SSH 会话与主机列表同步到 SFTP 面板（支持双栏跨服直传） */
  private syncSftpSessions(): void {
    const sshSessions: SftpSessionOption[] = [];
    for (const tab of this.sessions.values()) {
      if (tab.kind !== 'ssh') continue;
      sshSessions.push({
        sessionId: tab.info.sessionId,
        hostId: tab.info.hostId,
        hostName: tab.info.hostName,
        username: tab.info.username,
        host: tab.info.host,
        port: tab.info.port,
        remoteRoot: tab.cwd || tab.info.remoteRoot || '.'
      });
    }
    this.sftp.setAvailableSessions(sshSessions, this.hosts);
  }

  private async syncActiveSessionPanels(sessionId: string | null, mergeExisting = false): Promise<void> {
    this.syncSftpSessions();
    const tab = sessionId ? (this.sessions.get(sessionId) ?? null) : null;
    this.syncWorkspaceChromeForTab(tab);

    if (!tab || tab.kind === 'serial' || tab.kind === 'local') {
      this.monitor.setSessionData(null, []);
      if (!tab) this.setStatusbarRtt(null);
      await this.sftp.setSession(null);
      if (tab && (tab.kind === 'serial' || tab.kind === 'local')) {
        window.requestAnimationFrame(() => tab.mainTerm.refit());
      }
      return;
    }

    const hist = await monitorGetHistory(tab.info.sessionId).catch(() => []);
    this.monitor.setSessionData(tab.info.sessionId, hist, mergeExisting);
    this.setStatusbarRtt(hist.length > 0 ? hist[hist.length - 1].rttMs : null);
    await this.sftp.setSession(tab.info.sessionId, tab.cwd || tab.info.remoteRoot || '.');
    window.requestAnimationFrame(() => {
      tab.mainTerm.refit();
      tab.splitTerm?.refit();
    });
  }

  private getConnectedHostMap(): Map<string, SessionInfo> {
    const map = new Map<string, SessionInfo>();
    for (const tab of this.sessions.values()) {
      if (tab.kind === 'ssh') {
        map.set(tab.info.hostId, tab.info);
      }
    }
    return map;
  }

  private openTunnelModal(rule: TunnelRule | null): void {
    const connectedMap = this.getConnectedHostMap();
    const activeTab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
    const preferredHostId = activeTab?.kind === 'ssh' ? activeTab.info.hostId : undefined;
    this.tunnelModal.open(rule, this.hosts, new Set(connectedMap.keys()), preferredHostId);
  }

  private async handleTunnelSaved(saved: TunnelRule, startAfter: boolean): Promise<void> {
    if (startAfter) {
      let session = this.getConnectedHostMap().get(saved.hostId) ?? null;
      if (!session) {
        const host = this.hosts.find((h) => h.id === saved.hostId);
        if (host) {
          showToast(`正在连接 ${host.name} 以开启隧道…`);
          session = await this.connectToHost(host, { switchToWorkspace: false });
        }
      }
      if (session) {
        try {
          const started = await tunnelsToggle(saved.id, true, session.sessionId);
          const port = started.actualBindPort ?? started.bindPort;
          showToast(`隧道「${started.name}」已开启 (${started.bindHost}:${port})`);
        } catch (e) {
          showToast(`隧道已保存，但启动失败：${String(e)}`);
        }
      }
    } else {
      showToast(`隧道规则「${saved.name}」已保存`);
    }
    await this.refreshTunnelBadge();
    if (this.currentView === 'tunnels') this.remountTunnelsView();
  }

  private updateTunnelBadge(count: number): void {
    this.activeTunnelCount = count;
    const label = document.getElementById('tunnel-pill-label');
    const pill = document.getElementById('btn-tunnel-status');
    const badge = document.getElementById('rail-x11-badge');
    if (label) label.textContent = `隧道 · ${count}`;
    pill?.classList.toggle('pulsing', count > 0);
    if (badge) badge.style.display = this.x11ActiveCount > 0 || this.activeTunnelCount > 0 ? 'block' : 'none';
  }

  private async refreshTunnelBadge(): Promise<void> {
    try {
      const list = await tunnelsList();
      this.updateTunnelBadge(list.filter((t) => t.active).length);
    } catch {
      // 忽略刷新异常
    }
  }

  private remountTunnelsView(): void {
    this.unmountTunnelsView?.();
    this.unmountTunnelsView = mountTunnelsView(document.getElementById('tunnels-content')!, {
      getHosts: () => this.hosts,
      getConnectedHostMap: () => this.getConnectedHostMap(),
      onOpenTunnelModal: (rule) => this.openTunnelModal(rule),
      onConnectHost: async (hostId) => {
        const host = this.hosts.find((h) => h.id === hostId);
        if (!host) return null;
        return this.connectToHost(host, { switchToWorkspace: false });
      },
      onStatsChanged: (activeTunnels) => this.updateTunnelBadge(activeTunnels),
      onX11Changed: () => this.updateX11Badge()
    });
  }

  private updateX11Badge(): void {
    const label = document.getElementById('x11-pill-label');
    const pill = document.getElementById('btn-x11-status');
    const badge = document.getElementById('rail-x11-badge');
    if (label) label.textContent = `X11 · ${this.x11ActiveCount}`;
    pill?.classList.toggle('pulsing', this.x11ActiveCount > 0);
    if (badge) badge.style.display = this.x11ActiveCount > 0 || this.activeTunnelCount > 0 ? 'block' : 'none';
    this.updateStatusbar();
  }

  private setView(view: 'workspace' | 'vault' | 'tunnels' | 'settings'): void {
    this.currentView = view;
    document.querySelectorAll('.rail-btn').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.view === view));
    document.querySelectorAll('.view-pane').forEach((p) => p.classList.toggle('active', p.id === `view-${view}`));
    const sb = document.getElementById('host-sidebar');
    if (sb) sb.style.display = view === 'workspace' ? 'flex' : 'none';

    if (view !== 'settings' && this.unlistenSettingsUpdate) {
      this.unlistenSettingsUpdate();
      this.unlistenSettingsUpdate = null;
    }
    if (view !== 'tunnels' && this.unmountTunnelsView) {
      this.unmountTunnelsView();
      this.unmountTunnelsView = null;
    }
    if (view === 'vault') void renderVaultView(document.getElementById('vault-content')!);
    if (view === 'tunnels') this.remountTunnelsView();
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
        if (tab?.kind === 'ssh') tab.splitTerm?.refit();
      });
    }
  }

  private renderHosts(): void {
    const listEl = document.getElementById('host-list');
    const countEl = document.getElementById('host-count');
    if (!listEl || !countEl) return;

    const totalAssets = this.hosts.length + this.serialProfiles.length;
    countEl.textContent = String(totalAssets);

    const q = this.hostQuery.trim().toLowerCase();
    const showSsh = this.hostFilter !== 'serial';
    const showSerial = this.hostFilter === 'all' || this.hostFilter === 'serial';

    const filteredHosts = showSsh
      ? this.hosts.filter((h) => {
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
        })
      : [];

    const filteredSerials = showSerial
      ? this.serialProfiles.filter((p) => {
          if (!q) return true;
          const hay = `${p.name} ${p.portName} ${p.group} ${p.baudRate}`.toLowerCase();
          return hay.includes(q);
        })
      : [];

    if (filteredHosts.length === 0 && filteredSerials.length === 0) {
      listEl.innerHTML = `
        <div style="padding:24px 12px;text-align:center;color:var(--color-muted);font-size:12px;line-height:1.6">
          ${totalAssets === 0 ? '暂无连接<br/>点击「+ 主机」或「+ 串口」添加会话' : '未匹配到连接配置'}
        </div>`;
      return;
    }

    type AssetEntry = { kind: 'ssh'; data: HostConfig } | { kind: 'serial'; data: SerialProfile };
    const groups = new Map<string, AssetEntry[]>();
    for (const h of filteredHosts) {
      const g = groups.get(h.group) ?? [];
      g.push({ kind: 'ssh', data: h });
      groups.set(h.group, g);
    }
    for (const p of filteredSerials) {
      const g = groups.get(p.group) ?? [];
      g.push({ kind: 'serial', data: p });
      groups.set(p.group, g);
    }

    listEl.innerHTML = Array.from(groups.entries())
      .map(([gName, items]) => {
        const rows = items
          .map((item) => {
            if (item.kind === 'ssh') {
              const h = item.data;
              const online = Array.from(this.sessions.values()).some((s) => s.kind === 'ssh' && s.info.hostId === h.id);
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
            }

            const p = item.data;
            const online = Array.from(this.sessions.values()).some(
              (s) => s.kind === 'serial' && s.connected && s.info.profileId === p.id
            );
            return `
              <div class="host-item" data-serial-id="${esc(p.id)}">
                <div class="host-row-top">
                  <span class="status-dot ${online ? 'online' : 'offline'}"></span>
                  <span class="host-name">${esc(p.name)}</span>
                </div>
                <div class="host-addr">${esc(p.portName)}</div>
                <div class="host-tags">
                  <span class="badge serial">串口</span>
                  <span class="badge neutral mono">${p.baudRate} ${formatSerialFrame(p)}</span>
                </div>
                <div class="host-hover-actions">
                  <button class="host-act-btn connect" data-connect-serial="${esc(p.id)}" title="打开串口终端">▶</button>
                  <button class="host-act-btn" data-edit-serial="${esc(p.id)}" title="编辑串口配置">✎</button>
                </div>
              </div>`;
          })
          .join('');
        return `<div class="host-group"><div class="host-group-header"><span>${esc(gName)}</span><span class="num">${items.length}</span></div>${rows}</div>`;
      })
      .join('');

    listEl.querySelectorAll<HTMLElement>('.host-item[data-host-id]').forEach((el) => {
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

    listEl.querySelectorAll<HTMLElement>('.host-item[data-serial-id]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-edit-serial]')) return;
        const p = this.serialProfiles.find((x) => x.id === el.dataset.serialId);
        if (p) void this.connectToSerial(p);
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('[data-connect-serial]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = this.serialProfiles.find((x) => x.id === btn.dataset.connectSerial);
        if (p) void this.connectToSerial(p);
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('[data-edit-serial]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = this.serialProfiles.find((x) => x.id === btn.dataset.editSerial) ?? null;
        this.serialModal.open(p);
      });
    });
  }

  private async connectToHost(
    host: HostConfig,
    opts?: { switchToWorkspace?: boolean }
  ): Promise<SessionInfo | null> {
    if (!isTauriRuntime()) {
      showToast('当前为浏览器预览模式，请通过 Tauri 原生窗口连接真实 SSH 主机');
      return null;
    }
    if (this.connectingTargetId !== null) {
      return null;
    }
    const switchToWorkspace = opts?.switchToWorkspace ?? true;
    this.connectingTargetId = host.id;

    let currentSessionId = '';
    // 缓冲 connectSession 返回前就到达的 MOTD 与首个 Shell 提示符字节
    const earlyChunks: Uint8Array[] = [];
    const onFrame = (paneId: string, bytes: Uint8Array) => {
      const tab = currentSessionId ? this.sessions.get(currentSessionId) : undefined;
      if (!tab || tab.kind !== 'ssh') {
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
        onResize: (cols, rows) => void terminalResize(info.sessionId, 'main', cols, rows),
        onFocus: () => {
          const t = this.sessions.get(info.sessionId);
          if (t?.kind === 'ssh') t.focusedPane = 'main';
        },
        onCwdChange: (cwd) => {
          const t = this.sessions.get(info.sessionId);
          if (t?.kind !== 'ssh' || t.cwd === cwd) return;
          t.cwd = cwd;
          if (this.activeSessionId === info.sessionId) {
            this.updateSshCwdPill(cwd);
            this.sftp.followRemoteCwd(info.sessionId, cwd);
          }
        }
      });

      this.sessions.set(info.sessionId, {
        kind: 'ssh',
        info,
        mainTerm,
        splitTerm: null,
        focusedPane: 'main',
        cwd: info.remoteRoot || ''
      });
      this.activeSessionId = info.sessionId;
      this.monitor.setSessionData(info.sessionId, []);
      this.setStatusbarRtt(null);
      if (switchToWorkspace) {
        this.setView('workspace');
      }
      this.renderHosts();
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();

      for (const chunk of earlyChunks) {
        mainTerm.term.write(chunk);
      }
      if (switchToWorkspace) {
        mainTerm.term.focus();
      }

      await this.syncActiveSessionPanels(info.sessionId, true);
      showToast(`已连接 ${info.hostName}（${info.authUsed}）`);

      // 自动开启该主机配置的「连接时自启」SSH 端口隧道
      void tunnelsStartAutoForSession(info.sessionId, info.hostId)
        .then((res) => {
          if (res.started.length > 0) {
            showToast(`已自动开启 ${res.started.length} 条 SSH 隧道`);
          }
          if (res.failed.length > 0) {
            showToast(`部分自启隧道失败：${res.failed[0]}`);
          }
          void this.refreshTunnelBadge();
        })
        .catch(() => {});

      return info;
    } catch (e) {
      this.handshakeModal.close();
      showToast(`连接失败：${String(e)}`);
      return null;
    } finally {
      this.connectingTargetId = null;
    }
  }

  private writeSerialOutput(tab: SerialSessionTab, bytes: Uint8Array): void {
    tab.rxBytes += bytes.byteLength;
    if (tab.info.hexDisplay) {
      tab.mainTerm.term.write(formatSerialHexDump(bytes));
    } else {
      tab.mainTerm.term.write(bytes);
    }
    if (this.activeSessionId === tab.info.sessionId) {
      this.scheduleStatusbarRefresh();
    }
  }

  private sendSerialBytes(tab: SerialSessionTab, raw: Uint8Array, echoInput: boolean): void {
    if (!tab.connected) {
      showToast('串口当前未连接，请先点击「重连」');
      return;
    }
    if (raw.byteLength === 0) return;

    if (echoInput && tab.info.localEcho) {
      // 在终端本地回显输入内容（将回车规范化为 CRLF，退格擦除前一位）
      let echo = '';
      for (const b of raw) {
        if (b === 0x0d || b === 0x0a) echo += '\r\n';
        else if (b === 0x7f || b === 0x08) echo += '\b \b';
        else echo += String.fromCharCode(b);
      }
      if (echo) tab.mainTerm.term.write(echo);
    }

    tab.txBytes += raw.byteLength;
    if (this.activeSessionId === tab.info.sessionId) {
      this.scheduleStatusbarRefresh();
    }
    void serialWrite(tab.info.sessionId, raw).catch((e) => {
      showToast(`串口发送失败：${String(e)}`);
    });
  }

  private async connectToSerial(profile: SerialProfile): Promise<void> {
    if (!isTauriRuntime()) {
      showToast('当前为浏览器预览模式，请通过 Tauri 原生窗口打开真实串口');
      return;
    }
    if (this.connectingTargetId !== null) {
      return;
    }
    this.connectingTargetId = profile.id;

    let tabRef: SerialSessionTab | null = null;
    const earlyChunks: Uint8Array[] = [];
    const onFrame = (_paneId: string, bytes: Uint8Array) => {
      if (!tabRef) {
        earlyChunks.push(bytes.slice());
        return;
      }
      this.writeSerialOutput(tabRef, bytes);
    };

    try {
      const info = await serialConnect(profile, onFrame);
      const mainTerm = createManagedTerminal({
        fontSize: this.settings.terminalFontSize,
        onData: (bytes) => {
          if (!tabRef) return;
          if (!tabRef.connected) return;
          const mapped = applySerialLineEnding(bytes, tabRef.info.lineEnding);
          this.sendSerialBytes(tabRef, mapped, true);
        },
        onResize: () => {
          // 串口终端无远端 PTY 窗口尺寸协议
        }
      });

      const tab: SerialSessionTab = {
        kind: 'serial',
        info,
        mainTerm,
        connected: true,
        rxBytes: 0,
        txBytes: 0,
        sendBarOpen: false,
        sendHexMode: false,
        sendAppendNewline: true,
        sendDraft: ''
      };
      tabRef = tab;

      this.sessions.set(info.sessionId, tab);
      this.activeSessionId = info.sessionId;
      this.setView('workspace');
      this.renderHosts();
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();

      mainTerm.term.writeln(
        `\x1b[36m[串口已打开] ${info.portName} · ${info.baudRate} ${formatSerialFrame(info)} · ${FLOW_LABEL[info.flowControl] ?? info.flowControl}\x1b[0m`
      );
      for (const chunk of earlyChunks) {
        this.writeSerialOutput(tab, chunk);
      }
      mainTerm.term.focus();

      await this.syncActiveSessionPanels(info.sessionId);
      showToast(`已打开串口 ${info.name}（${info.baudRate} ${formatSerialFrame(info)}）`);
    } catch (e) {
      showToast(`打开串口失败：${String(e)}`);
    } finally {
      this.connectingTargetId = null;
    }
  }

  private async reconnectSerial(tab: SerialSessionTab): Promise<void> {
    if (!isTauriRuntime() || this.connectingTargetId !== null) return;
    const oldSid = tab.info.sessionId;
    this.connectingTargetId = oldSid;

    try {
      const info = await serialConnect(serialInfoToProfile(tab.info), (_paneId, bytes) => {
        this.writeSerialOutput(tab, bytes);
      });
      this.sessions.delete(oldSid);
      tab.info = info;
      tab.connected = true;
      this.sessions.set(info.sessionId, tab);
      if (this.activeSessionId === oldSid) {
        this.activeSessionId = info.sessionId;
      }
      tab.mainTerm.term.writeln(
        `\r\n\x1b[32m[串口已重连] ${info.portName} · ${info.baudRate} ${formatSerialFrame(info)}\x1b[0m`
      );
      this.renderHosts();
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();
      tab.mainTerm.term.focus();
      showToast(`已重新连接 ${info.name}`);
    } catch (e) {
      showToast(`串口重连失败：${String(e)}`);
    } finally {
      this.connectingTargetId = null;
    }
  }

  private updateSshCwdPill(cwd: string): void {
    const pill = document.getElementById('ssh-cwd-pill');
    if (pill) {
      pill.textContent = cwd;
      pill.title = `当前目录：${cwd}（点击同步 SFTP 远端面板）`;
      pill.style.display = cwd ? 'inline-flex' : 'none';
    }
  }

  private async openLocalTerminal(shellPath?: string | null, cwd?: string | null): Promise<void> {
    if (!isTauriRuntime()) {
      showToast('当前为浏览器预览模式，请通过 Tauri 原生窗口打开本地终端');
      return;
    }

    let tabRef: LocalSessionTab | null = null;
    const earlyChunks: Uint8Array[] = [];
    const onFrame = (_paneId: string, bytes: Uint8Array) => {
      if (!tabRef) {
        earlyChunks.push(bytes.slice());
        return;
      }
      tabRef.mainTerm.term.write(bytes);
    };

    try {
      const info = await localOpen(shellPath ?? null, cwd ?? null, 100, 30, onFrame);
      const mainTerm = createManagedTerminal({
        fontSize: this.settings.terminalFontSize,
        onData: (bytes) => {
          if (!tabRef || !tabRef.connected) return;
          void localWrite(tabRef.info.sessionId, bytes).catch((e) => {
            showToast(`本地终端写入失败：${String(e)}`);
          });
        },
        onResize: (cols, rows) => {
          if (!tabRef || !tabRef.connected) return;
          void localResize(tabRef.info.sessionId, cols, rows);
        },
        onCwdChange: (nextCwd) => {
          if (!tabRef || tabRef.cwd === nextCwd) return;
          tabRef.cwd = nextCwd;
          if (this.activeSessionId === tabRef.info.sessionId) {
            const cwdEl = document.getElementById('local-cwd-pill');
            if (cwdEl) {
              cwdEl.textContent = nextCwd;
              cwdEl.title = `当前目录：${nextCwd}（点击同步 SFTP 本地目录）`;
            }
            this.updateStatusbar();
          }
        }
      });

      const tab: LocalSessionTab = {
        kind: 'local',
        info,
        mainTerm,
        connected: true,
        cwd: info.cwd
      };
      tabRef = tab;

      this.sessions.set(info.sessionId, tab);
      this.activeSessionId = info.sessionId;
      this.setView('workspace');
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();

      for (const chunk of earlyChunks) {
        mainTerm.term.write(chunk);
      }
      mainTerm.term.focus();

      await this.syncActiveSessionPanels(info.sessionId);
    } catch (e) {
      showToast(`打开本地终端失败：${String(e)}`);
    }
  }

  private async restartLocalTerminal(tab: LocalSessionTab): Promise<void> {
    if (!isTauriRuntime()) return;
    const oldSid = tab.info.sessionId;
    try {
      const info = await localOpen(
        tab.info.shellPath,
        tab.cwd || tab.info.cwd,
        tab.mainTerm.term.cols || 100,
        tab.mainTerm.term.rows || 30,
        (_paneId, bytes) => {
          tab.mainTerm.term.write(bytes);
        }
      );
      this.sessions.delete(oldSid);
      tab.info = info;
      tab.connected = true;
      tab.cwd = info.cwd;
      this.sessions.set(info.sessionId, tab);
      if (this.activeSessionId === oldSid) {
        this.activeSessionId = info.sessionId;
      }
      tab.mainTerm.term.writeln(`\r\n\x1b[32m[已重新启动 ${info.shellName}]\x1b[0m`);
      this.renderTabs();
      this.renderTerminals();
      this.updateStatusbar();
      tab.mainTerm.term.focus();
    } catch (e) {
      showToast(`重启本地终端失败：${String(e)}`);
    }
  }

  private getTabMeta(t: ActiveSessionTab): { title: string; subtitle: string; dotCls: string; disconnected: boolean } {
    const title =
      t.kind === 'ssh'
        ? t.info.hostName
        : t.kind === 'serial'
        ? `${t.info.name} (${t.info.baudRate})`
        : `本地 · ${t.info.shellName}`;
    const subtitle =
      t.kind === 'ssh'
        ? `${t.info.username}@${t.info.host}:${t.info.port}`
        : t.kind === 'serial'
        ? `${t.info.portName} · ${formatSerialFrame(t.info)}`
        : t.cwd || t.info.shellPath;
    const dotCls =
      t.kind === 'serial'
        ? t.connected
          ? 'serial-active'
          : ''
        : t.kind === 'local'
        ? t.connected
          ? 'local-active'
          : ''
        : t.info.x11Enabled
        ? 'x11-active'
        : '';
    const disconnected = (t.kind === 'serial' || t.kind === 'local') && !t.connected;
    return { title, subtitle, dotCls, disconnected };
  }

  private async activateSession(sid: string): Promise<void> {
    if (!this.sessions.has(sid)) return;
    this.activeSessionId = sid;
    this.setView('workspace');
    this.renderTabs();
    this.renderTerminals();
    this.updateStatusbar();
    await this.syncActiveSessionPanels(this.activeSessionId);
  }

  private async closeSession(sid: string): Promise<void> {
    const tab = this.sessions.get(sid);
    if (tab) {
      tab.mainTerm.dispose();
      if (tab.kind === 'ssh') tab.splitTerm?.dispose();
      this.sessions.delete(sid);
      if (isTauriRuntime()) {
        if (tab.kind === 'serial') {
          if (tab.connected) void serialDisconnect(sid);
        } else if (tab.kind === 'local') {
          if (tab.connected) void localClose(sid);
        } else {
          void disconnectSession(sid).then(() => this.refreshTunnelBadge());
        }
      }
    }
    if (this.activeSessionId === sid) {
      this.activeSessionId = this.sessions.keys().next().value ?? null;
    }
    this.renderHosts();
    this.renderTabs();
    this.renderTerminals();
    this.updateStatusbar();
    await this.syncActiveSessionPanels(this.activeSessionId);
  }

  private updateTabsOverflowUI(): void {
    const strip = document.getElementById('tabs-strip');
    const leftBtn = document.getElementById('tabs-scroll-left') as HTMLButtonElement | null;
    const rightBtn = document.getElementById('tabs-scroll-right') as HTMLButtonElement | null;
    const overflowBtn = document.getElementById('tabs-overflow-btn') as HTMLButtonElement | null;
    const overflowCount = document.getElementById('tabs-overflow-count');
    if (!strip) return;

    const count = this.sessions.size;
    const avgWidth = count > 0 ? strip.clientWidth / count : 999;
    const overflowing = count > 0 && strip.scrollWidth > strip.clientWidth + 2;
    strip.classList.toggle('is-compact', count > 2 && (overflowing || avgWidth < 118));

    if (leftBtn) {
      leftBtn.hidden = !overflowing;
      leftBtn.disabled = strip.scrollLeft <= 1;
    }
    if (rightBtn) {
      rightBtn.hidden = !overflowing;
      rightBtn.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 2;
    }
    if (overflowBtn) {
      overflowBtn.hidden = !overflowing;
      if (overflowCount) overflowCount.textContent = String(count);
      if (!overflowing) this.closeTabOverflowMenu();
    }
  }

  private closeTabOverflowMenu(): void {
    if (this.tabOverflowMenuEl) {
      this.tabOverflowMenuEl.remove();
      this.tabOverflowMenuEl = null;
    }
    const btn = document.getElementById('tabs-overflow-btn');
    if (btn) {
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
    }
    if (this.onTabMenuPointerDown) {
      document.removeEventListener('pointerdown', this.onTabMenuPointerDown, true);
      this.onTabMenuPointerDown = null;
    }
    if (this.onTabMenuKeyDown) {
      document.removeEventListener('keydown', this.onTabMenuKeyDown, true);
      this.onTabMenuKeyDown = null;
    }
  }

  private toggleTabOverflowMenu(): void {
    if (this.tabOverflowMenuEl) {
      this.closeTabOverflowMenu();
      return;
    }
    const btn = document.getElementById('tabs-overflow-btn');
    if (!btn || this.sessions.size === 0) return;

    const menu = document.createElement('div');
    menu.className = 'tabs-overflow-menu';
    menu.setAttribute('role', 'menu');
    const itemsHtml = Array.from(this.sessions.values())
      .map((t) => {
        const sid = t.info.sessionId;
        const { title, subtitle, dotCls, disconnected } = this.getTabMeta(t);
        const active = sid === this.activeSessionId;
        return `
          <div class="tabs-overflow-item ${active ? 'active' : ''}" role="menuitem" data-menu-sid="${esc(sid)}">
            <span class="tab-dot ${dotCls}" ${disconnected ? 'style="background:var(--color-muted)"' : ''}></span>
            <div class="tabs-overflow-text">
              <span class="tabs-overflow-title">${esc(title)}</span>
              <span class="tabs-overflow-sub">${esc(subtitle)}</span>
            </div>
            <button type="button" class="tabs-overflow-close" data-menu-close-sid="${esc(sid)}" title="断开并关闭">×</button>
          </div>`;
      })
      .join('');
    menu.innerHTML = `<div class="tabs-overflow-head">全部会话 (${this.sessions.size})</div>${itemsHtml}`;

    document.body.appendChild(menu);
    this.tabOverflowMenuEl = menu;
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');

    const rect = btn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    let left = rect.right - menuRect.width;
    if (left < 8) left = 8;
    if (left + menuRect.width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - menuRect.width - 8);
    }
    const top = Math.min(window.innerHeight - menuRect.height - 8, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(8, top)}px`;

    menu.querySelectorAll<HTMLElement>('[data-menu-sid]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-menu-close-sid]')) return;
        const sid = row.dataset.menuSid!;
        this.closeTabOverflowMenu();
        void this.activateSession(sid);
      });
    });

    menu.querySelectorAll<HTMLButtonElement>('[data-menu-close-sid]').forEach((closeBtn) => {
      closeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sid = closeBtn.dataset.menuCloseSid!;
        await this.closeSession(sid);
        this.closeTabOverflowMenu();
        this.updateTabsOverflowUI();
        if (this.sessions.size > 0) {
          const overflowBtn = document.getElementById('tabs-overflow-btn');
          if (overflowBtn && !overflowBtn.hidden) this.toggleTabOverflowMenu();
        }
      });
    });

    this.onTabMenuPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menu.contains(target) || btn.contains(target))) return;
      this.closeTabOverflowMenu();
    };
    this.onTabMenuKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.closeTabOverflowMenu();
    };
    document.addEventListener('pointerdown', this.onTabMenuPointerDown, true);
    document.addEventListener('keydown', this.onTabMenuKeyDown, true);
  }

  private renderTabs(): void {
    const strip = document.getElementById('tabs-strip');
    if (!strip) return;
    if (this.sessions.size === 0) {
      strip.innerHTML = `<span style="font-size:12px;color:var(--color-muted);padding-left:6px">无活跃会话</span>`;
      this.closeTabOverflowMenu();
      this.updateTabsOverflowUI();
      return;
    }

    strip.innerHTML = Array.from(this.sessions.values())
      .map((t) => {
        const sid = t.info.sessionId;
        const { title, subtitle, dotCls, disconnected } = this.getTabMeta(t);
        const active = sid === this.activeSessionId;
        return `
          <div class="session-tab ${active ? 'active' : ''}" role="tab" aria-selected="${active ? 'true' : 'false'}" data-sid="${esc(sid)}" title="${esc(`${title} · ${subtitle}`)}">
            <span class="tab-dot ${dotCls}" ${disconnected ? 'style="background:var(--color-muted)"' : ''}></span>
            <span class="tab-title">${esc(title)}</span>
            <button class="tab-close" data-close-sid="${esc(sid)}" title="断开并关闭">×</button>
          </div>`;
      })
      .join('');

    strip.querySelectorAll<HTMLElement>('.session-tab').forEach((el) => {
      el.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-close-sid]')) return;
        void this.activateSession(el.dataset.sid ?? '');
      });
      // 支持鼠标中键快速关闭标签
      el.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void this.closeSession(el.dataset.sid ?? '');
        }
      });
    });

    strip.querySelectorAll<HTMLButtonElement>('[data-close-sid]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.closeSession(btn.dataset.closeSid!);
      });
    });

    window.requestAnimationFrame(() => {
      this.updateTabsOverflowUI();
      const activeEl = strip.querySelector<HTMLElement>('.session-tab.active');
      activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      window.requestAnimationFrame(() => this.updateTabsOverflowUI());
    });
  }

  private renderSerialPane(split: HTMLElement, tab: SerialSessionTab): void {
    split.classList.remove('is-split');
    const pane = document.createElement('div');
    pane.className = 'term-pane';

    const baudOptions = BAUD_PRESETS.includes(tab.info.baudRate)
      ? BAUD_PRESETS
      : [...BAUD_PRESETS, tab.info.baudRate].sort((a, b) => a - b);

    const head = document.createElement('div');
    head.className = 'term-header';
    head.innerHTML = `
      <div class="term-header-left">
        <span class="status-dot ${tab.connected ? 'online' : 'offline'}"></span>
        <span class="term-host-pill">${esc(tab.info.name)}</span>
        <span class="term-meta">${esc(tab.info.portName)}</span>
        <select class="term-baud-select" id="serial-baud-sel" title="热切换波特率" ${tab.connected ? '' : 'disabled'}>
          ${baudOptions.map((b) => `<option value="${b}" ${b === tab.info.baudRate ? 'selected' : ''}>${b}</option>`).join('')}
        </select>
        <span class="term-meta">${formatSerialFrame(tab.info)}</span>
      </div>
      <div class="term-header-right">
        <button class="term-cmd-chip ${tab.info.dtr ? 'active' : ''}" id="ser-btn-dtr" title="切换 DTR 信号" ${tab.connected ? '' : 'disabled'}>DTR</button>
        <button class="term-cmd-chip ${tab.info.rts ? 'active' : ''}" id="ser-btn-rts" title="切换 RTS 信号" ${tab.connected ? '' : 'disabled'}>RTS</button>
        <button class="term-cmd-chip" id="ser-btn-break" title="发送 250ms Break 中断信号" ${tab.connected ? '' : 'disabled'}>Break</button>
        <button class="term-cmd-chip ${tab.info.localEcho ? 'active' : ''}" id="ser-btn-echo" title="切换本地回显">回显</button>
        <button class="term-cmd-chip" id="ser-btn-eol" title="循环切换发送行尾 (CR/LF/CRLF)">${EOL_LABEL[tab.info.lineEnding]}</button>
        <button class="term-cmd-chip ${tab.info.hexDisplay ? 'active' : ''}" id="ser-btn-hex" title="切换十六进制接收显示">HEX</button>
        <button class="term-cmd-chip ${tab.sendBarOpen ? 'active' : ''}" id="ser-btn-sendbar" title="展开/收起底部快捷发送栏">发送栏</button>
        <button class="term-cmd-chip" id="ser-btn-search" title="搜索输出 (⌘F)">搜索</button>
        <button class="term-cmd-chip" id="ser-btn-clear" title="清空终端显示">清屏</button>
        <button class="term-cmd-chip" id="ser-btn-conn" title="${tab.connected ? '断开串口' : '重新连接串口'}">${tab.connected ? '断开' : '重连'}</button>
      </div>`;

    const body = document.createElement('div');
    body.className = 'term-body';
    pane.appendChild(head);
    pane.appendChild(body);

    if (tab.sendBarOpen) {
      const bar = document.createElement('div');
      bar.className = 'serial-send-bar';
      bar.innerHTML = `
        <input class="serial-send-input" id="ser-send-input" type="text" value="${esc(tab.sendDraft)}" placeholder="${tab.sendHexMode ? '输入十六进制字节，例如：AA 55 01 0D 0A' : '输入要发送的文本指令，回车发送…'}" ${tab.connected ? '' : 'disabled'} />
        <button class="term-cmd-chip ${tab.sendHexMode ? 'active' : ''}" id="ser-send-hex" title="以十六进制字节解析发送">HEX</button>
        <button class="term-cmd-chip ${tab.sendAppendNewline ? 'active' : ''}" id="ser-send-eol" title="文本发送时自动附加行尾 ${EOL_LABEL[tab.info.lineEnding]}">附加换行</button>
        <button class="btn primary sm" id="ser-send-btn" ${tab.connected ? '' : 'disabled'}>发送</button>`;
      pane.appendChild(bar);

      const input = bar.querySelector<HTMLInputElement>('#ser-send-input')!;
      const doSend = () => {
        if (!tab.connected) {
          showToast('串口当前未连接，请先点击「重连」');
          return;
        }
        const text = input.value;
        tab.sendDraft = text;
        let payload: Uint8Array;
        if (tab.sendHexMode) {
          const parsed = parseHexBytes(text);
          if (!parsed) {
            showToast('HEX 格式无效：请输入偶数位 0-9/A-F 字符（支持空格分隔）');
            return;
          }
          payload = parsed;
        } else {
          const raw = utf8Encoder.encode(text);
          if (tab.sendAppendNewline) {
            const eol = EOL_BYTES[tab.info.lineEnding];
            payload = new Uint8Array(raw.length + eol.length);
            payload.set(raw, 0);
            payload.set(eol, raw.length);
          } else {
            payload = raw;
          }
        }
        if (payload.byteLength === 0) return;
        this.sendSerialBytes(tab, payload, !tab.sendHexMode);
      };

      input.addEventListener('input', () => {
        tab.sendDraft = input.value;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          doSend();
        }
      });
      bar.querySelector('#ser-send-btn')?.addEventListener('click', doSend);
      bar.querySelector('#ser-send-hex')?.addEventListener('click', () => {
        tab.sendHexMode = !tab.sendHexMode;
        this.renderTerminals();
      });
      bar.querySelector('#ser-send-eol')?.addEventListener('click', () => {
        tab.sendAppendNewline = !tab.sendAppendNewline;
        this.renderTerminals();
      });
    }

    split.appendChild(pane);
    tab.mainTerm.mount(body);
    window.requestAnimationFrame(() => tab.mainTerm.refit());

    head.querySelector<HTMLSelectElement>('#serial-baud-sel')?.addEventListener('change', async (e) => {
      const sel = e.target as HTMLSelectElement;
      const nextBaud = Number(sel.value);
      try {
        await serialSetBaudRate(tab.info.sessionId, nextBaud);
        tab.info.baudRate = nextBaud;
        this.renderTabs();
        this.updateStatusbar();
        showToast(`波特率已切换为 ${nextBaud}`);
      } catch (err) {
        sel.value = String(tab.info.baudRate);
        showToast(`切换波特率失败：${String(err)}`);
      }
    });

    head.querySelector('#ser-btn-dtr')?.addEventListener('click', async () => {
      try {
        const [dtr, rts] = await serialSetSignals(tab.info.sessionId, !tab.info.dtr, undefined);
        tab.info.dtr = dtr;
        tab.info.rts = rts;
        head.querySelector('#ser-btn-dtr')?.classList.toggle('active', dtr);
        this.updateStatusbar();
      } catch (err) {
        showToast(`切换 DTR 失败：${String(err)}`);
      }
    });

    head.querySelector('#ser-btn-rts')?.addEventListener('click', async () => {
      try {
        const [dtr, rts] = await serialSetSignals(tab.info.sessionId, undefined, !tab.info.rts);
        tab.info.dtr = dtr;
        tab.info.rts = rts;
        head.querySelector('#ser-btn-rts')?.classList.toggle('active', rts);
        this.updateStatusbar();
      } catch (err) {
        showToast(`切换 RTS 失败：${String(err)}`);
      }
    });

    head.querySelector('#ser-btn-break')?.addEventListener('click', async () => {
      try {
        await serialSendBreak(tab.info.sessionId, 250);
        showToast('已发送 250ms Break 信号');
      } catch (err) {
        showToast(`发送 Break 失败：${String(err)}`);
      }
    });

    head.querySelector('#ser-btn-echo')?.addEventListener('click', () => {
      tab.info.localEcho = !tab.info.localEcho;
      head.querySelector('#ser-btn-echo')?.classList.toggle('active', tab.info.localEcho);
      showToast(tab.info.localEcho ? '已开启本地回显' : '已关闭本地回显');
    });

    head.querySelector('#ser-btn-eol')?.addEventListener('click', () => {
      const idx = EOL_ORDER.indexOf(tab.info.lineEnding);
      tab.info.lineEnding = EOL_ORDER[(idx + 1) % EOL_ORDER.length];
      const btn = head.querySelector('#ser-btn-eol');
      if (btn) btn.textContent = EOL_LABEL[tab.info.lineEnding];
      this.updateStatusbar();
    });

    head.querySelector('#ser-btn-hex')?.addEventListener('click', () => {
      tab.info.hexDisplay = !tab.info.hexDisplay;
      head.querySelector('#ser-btn-hex')?.classList.toggle('active', tab.info.hexDisplay);
      showToast(tab.info.hexDisplay ? '已切换为 HEX 十六进制显示' : '已切换为文本显示');
    });

    head.querySelector('#ser-btn-sendbar')?.addEventListener('click', () => {
      tab.sendBarOpen = !tab.sendBarOpen;
      this.renderTerminals();
    });

    head.querySelector('#ser-btn-search')?.addEventListener('click', () => {
      tab.mainTerm.openSearch();
    });

    head.querySelector('#ser-btn-clear')?.addEventListener('click', () => {
      tab.mainTerm.term.clear();
    });

    head.querySelector('#ser-btn-conn')?.addEventListener('click', async () => {
      if (tab.connected) {
        try {
          await serialDisconnect(tab.info.sessionId);
          tab.connected = false;
          tab.mainTerm.term.writeln('\r\n\x1b[33m[串口已手动断开]\x1b[0m');
          this.renderHosts();
          this.renderTabs();
          this.renderTerminals();
          this.updateStatusbar();
        } catch (err) {
          showToast(`断开串口失败：${String(err)}`);
        }
      } else {
        await this.reconnectSerial(tab);
      }
    });
  }

  private renderLocalPane(split: HTMLElement, tab: LocalSessionTab): void {
    split.classList.remove('is-split');
    const pane = document.createElement('div');
    pane.className = 'term-pane';

    const shellOptions =
      this.localShells.length > 0
        ? this.localShells
        : [{ id: tab.info.shellPath, name: tab.info.shellName, path: tab.info.shellPath, isDefault: true }];

    const head = document.createElement('div');
    head.className = 'term-header';
    head.innerHTML = `
      <div class="term-header-left">
        <span class="status-dot ${tab.connected ? 'local' : 'offline'}"></span>
        <span class="term-host-pill">本地 · ${esc(tab.info.shellName)}</span>
        <span class="term-meta">${esc(tab.info.shellPath)}</span>
        <button class="term-cwd-pill" id="local-cwd-pill" title="当前目录：${esc(tab.cwd)}（点击同步 SFTP 本地目录）">${esc(tab.cwd)}</button>
      </div>
      <div class="term-header-right">
        <select class="term-baud-select" id="local-shell-new-sel" title="使用指定 Shell 新建标签">
          <option value="">新建 Shell…</option>
          ${shellOptions.map((s) => `<option value="${esc(s.path)}">${esc(s.name)}</option>`).join('')}
        </select>
        <button class="term-cmd-chip" id="local-btn-search" title="搜索输出 (⌘F)">搜索</button>
        <button class="term-cmd-chip" id="local-btn-clear" title="清空终端显示">清屏</button>
        ${tab.connected ? '' : `<button class="term-cmd-chip" id="local-btn-restart" title="重新启动 Shell">重启</button>`}
      </div>`;

    const body = document.createElement('div');
    body.className = 'term-body';
    pane.appendChild(head);
    pane.appendChild(body);
    split.appendChild(pane);
    tab.mainTerm.mount(body);
    window.requestAnimationFrame(() => tab.mainTerm.refit());

    head.querySelector('#local-cwd-pill')?.addEventListener('click', () => {
      void this.sftp.navigateLocal(tab.cwd);
      showToast(`已同步 SFTP 本地目录：${tab.cwd}`);
    });
    head.querySelector<HTMLSelectElement>('#local-shell-new-sel')?.addEventListener('change', (e) => {
      const sel = e.target as HTMLSelectElement;
      const chosen = sel.value;
      sel.value = '';
      if (chosen) void this.openLocalTerminal(chosen, tab.cwd);
    });
    head.querySelector('#local-btn-search')?.addEventListener('click', () => {
      tab.mainTerm.openSearch();
    });
    head.querySelector('#local-btn-clear')?.addEventListener('click', () => {
      tab.mainTerm.term.clear();
    });
    head.querySelector('#local-btn-restart')?.addEventListener('click', () => {
      void this.restartLocalTerminal(tab);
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
          <div class="empty-state-desc">纯 Rust 异步内核（russh 0.67 + russh-sftp 4.0 + serialport + portable-pty），原生整合 6 类 SSH 认证回退链、安全 X11 转发代理、BLAKE3 断点续传 SFTP、实时性能监控、跨平台串口与本地终端。</div>
          <div style="display:flex;gap:8px;margin-top:4px;flex-wrap:wrap;justify-content:center">
            <button class="btn primary" id="empty-new-host">+ 新建 SSH 主机连接</button>
            <button class="btn" id="empty-new-local">+ 打开本地终端</button>
            <button class="btn" id="empty-new-serial">+ 打开串口终端</button>
            <button class="btn" id="empty-open-vault">打开密钥库 (Vault)</button>
          </div>
          ${!isTauriRuntime() ? '<div class="badge warn" style="margin-top:6px">浏览器预览模式：请在 Tauri 桌面应用中执行真实 SSH / 本地 / 串口连接</div>' : ''}
        </div>`;
      split.querySelector('#empty-new-host')?.addEventListener('click', () => this.hostModal.open(null, this.hosts));
      split.querySelector('#empty-new-local')?.addEventListener('click', () => void this.openLocalTerminal());
      split.querySelector('#empty-new-serial')?.addEventListener('click', () => this.serialModal.open(null));
      split.querySelector('#empty-open-vault')?.addEventListener('click', () => this.setView('vault'));
      return;
    }

    if (tab.kind === 'serial') {
      this.renderSerialPane(split, tab);
      return;
    }

    if (tab.kind === 'local') {
      this.renderLocalPane(split, tab);
      return;
    }

    split.classList.toggle('is-split', !!tab.splitTerm);
    const makePane = (label: string, closable: boolean, isSplit: boolean) => {
      const pane = document.createElement('div');
      pane.className = 'term-pane';
      const head = document.createElement('div');
      head.className = 'term-header';
      head.innerHTML = `
        <div class="term-header-left">
          <span class="status-dot online"></span>
          <span class="term-host-pill">${esc(tab.info.username)}@${esc(tab.info.hostName)}</span>
          <span class="term-meta">${esc(label)} · ${esc(tab.info.authUsed)}${tab.info.x11Display ? ` · DISPLAY=${esc(tab.info.x11Display)}` : ''}</span>
          ${!isSplit ? `<button class="term-cwd-pill" id="ssh-cwd-pill" style="${tab.cwd ? 'display:inline-flex' : 'display:none'}" title="当前目录：${esc(tab.cwd)}（点击同步 SFTP 远端面板）">${esc(tab.cwd)}</button>` : ''}
        </div>
        <div class="term-header-right">
          <button class="term-cmd-chip" data-pane-search="${isSplit ? 'split' : 'main'}" title="搜索输出 (⌘F)">搜索</button>
          ${closable ? `<button class="tab-close" id="btn-close-split-pane" style="color:#a9b6ca">×</button>` : ''}
        </div>`;
      const body = document.createElement('div');
      body.className = 'term-body';
      pane.appendChild(head);
      pane.appendChild(body);
      head.querySelector('[data-pane-search]')?.addEventListener('click', () => {
        if (isSplit) tab.splitTerm?.openSearch();
        else tab.mainTerm.openSearch();
      });
      if (!isSplit) {
        head.querySelector('#ssh-cwd-pill')?.addEventListener('click', () => {
          if (tab.cwd) void this.sftp.navigateRemote(tab.cwd);
        });
      }
      if (closable) {
        head.querySelector('#btn-close-split-pane')?.addEventListener('click', () => void this.toggleSplit());
      }
      return { pane, body };
    };

    const mainPane = makePane('PTY-1', false, false);
    split.appendChild(mainPane.pane);
    tab.mainTerm.mount(mainPane.body);
    if (tab.splitTerm) {
      const splitPane = makePane('PTY-2', true, true);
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
    if (tab.kind !== 'ssh') {
      showToast('当前会话不支持多通道分屏，仅 SSH 会话支持');
      return;
    }
    if (tab.splitTerm) {
      tab.splitTerm.dispose();
      tab.splitTerm = null;
      tab.focusedPane = 'main';
      await closeSplitPty(tab.info.sessionId, 'split');
    } else {
      const splitTerm = createManagedTerminal({
        fontSize: this.settings.terminalFontSize,
        onData: (data) => void terminalWrite(tab.info.sessionId, 'split', data),
        onResize: (cols, rows) => void terminalResize(tab.info.sessionId, 'split', cols, rows),
        onFocus: () => {
          tab.focusedPane = 'split';
        },
        onCwdChange: (cwd) => {
          if (this.activeSessionId === tab.info.sessionId) {
            this.sftp.followRemoteCwd(tab.info.sessionId, cwd);
          }
        }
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
    const sftp = document.getElementById('sb-sftp');
    const rtt = document.getElementById('sb-rtt');
    const eol = document.getElementById('sb-eol');

    if (!tab) {
      if (algo) algo.textContent = 'russh 0.67 · 就绪';
      if (auth) auth.textContent = '未连接';
      if (x11) {
        x11.textContent = `X11 · ${this.x11ActiveCount} 通道`;
        x11.classList.remove('x11-on');
      }
      if (sftp) sftp.textContent = 'SFTP 空闲';
      if (rtt) rtt.textContent = '-- ms';
      if (eol) eol.textContent = 'UTF-8 · LF';
      return;
    }

    if (tab.kind === 'serial') {
      if (algo) algo.textContent = `serial · ${tab.info.baudRate} ${formatSerialFrame(tab.info)} · ${FLOW_LABEL[tab.info.flowControl] ?? tab.info.flowControl}`;
      if (auth) auth.textContent = tab.connected ? '串口已连接' : '串口已断开';
      if (x11) {
        x11.textContent = `DTR:${tab.info.dtr ? 'H' : 'L'} · RTS:${tab.info.rts ? 'H' : 'L'}`;
        x11.classList.remove('x11-on');
      }
      if (sftp) sftp.textContent = `RX ${fmtBytes(tab.rxBytes)} / TX ${fmtBytes(tab.txBytes)}`;
      if (rtt) rtt.textContent = 'SERIAL';
      if (eol) eol.textContent = `UTF-8 · ${EOL_LABEL[tab.info.lineEnding]}`;
      return;
    }

    if (tab.kind === 'local') {
      if (algo) algo.textContent = `local · ${tab.info.shellName}`;
      if (auth) auth.textContent = tab.connected ? '本地 PTY 运行中' : 'Shell 已退出';
      if (x11) {
        x11.textContent = tab.cwd || '~';
        x11.classList.remove('x11-on');
      }
      if (sftp) sftp.textContent = '⌘F 搜索';
      if (rtt) rtt.textContent = 'LOCAL';
      if (eol) eol.textContent = 'UTF-8 · LF';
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
    if (eol) eol.textContent = 'UTF-8 · LF';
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
      { label: '打开本地终端（默认 Shell）', tag: '本地', run: () => void this.openLocalTerminal() },
      ...this.localShells.map((s) => ({
        label: `本地终端 · ${s.name}`,
        tag: s.path,
        run: () => void this.openLocalTerminal(s.path)
      })),
      ...this.hosts.map((h) => ({ label: `连接主机 · ${h.name}`, tag: h.host, run: () => void this.connectToHost(h) })),
      ...this.serialProfiles.map((p) => ({
        label: `打开串口 · ${p.name}`,
        tag: `${p.portName} · ${p.baudRate}`,
        run: () => void this.connectToSerial(p)
      })),
      { label: '新建 SSH 主机连接', tag: '操作', run: () => this.hostModal.open(null, this.hosts) },
      { label: '新建 SSH 端口转发隧道', tag: '隧道', run: () => this.openTunnelModal(null) },
      { label: '新建串口终端连接', tag: '串口', run: () => this.serialModal.open(null) },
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
    document.getElementById('btn-new-local')?.addEventListener('click', () => void this.openLocalTerminal());
    document.getElementById('btn-new-serial')?.addEventListener('click', () => this.serialModal.open(null));
    document.getElementById('btn-sidebar-add')?.addEventListener('click', () => this.hostModal.open(null, this.hosts));
    document.getElementById('btn-sidebar-add-serial')?.addEventListener('click', () => this.serialModal.open(null));
    document.getElementById('env-local-row')?.addEventListener('click', () => void this.openLocalTerminal());
    document.getElementById('env-serial-row')?.addEventListener('click', () => {
      void this.refreshSerialEnvCount();
      this.serialModal.open(null);
    });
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
    document.getElementById('btn-tunnel-status')?.addEventListener('click', () => this.setView('tunnels'));
    document.getElementById('btn-x11-status')?.addEventListener('click', () => this.setView('tunnels'));
    document.getElementById('sb-x11')?.addEventListener('click', () => this.setView('tunnels'));
    document.getElementById('btn-toggle-split')?.addEventListener('click', () => void this.toggleSplit());
    document.getElementById('btn-toggle-sftp')?.addEventListener('click', () => {
      const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
      if (active?.kind === 'serial' || active?.kind === 'local') {
        showToast('当前会话不提供 SFTP 面板，仅 SSH 会话支持');
        return;
      }
      this.sftpOpen = !this.sftpOpen;
      this.sftp.setVisible(this.sftpOpen);
      document.getElementById('btn-toggle-sftp')?.classList.toggle('active', this.sftpOpen);
      window.requestAnimationFrame(() => {
        const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        tab?.mainTerm.refit();
        if (tab?.kind === 'ssh') tab.splitTerm?.refit();
      });
    });
    document.getElementById('sftp-drawer')?.addEventListener('transitionend', (e) => {
      if ((e as TransitionEvent).propertyName !== 'height') return;
      const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
      tab?.mainTerm.refit();
      if (tab?.kind === 'ssh') tab.splitTerm?.refit();
    });
    document.getElementById('btn-toggle-monitor')?.addEventListener('click', () => {
      const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
      if (active?.kind === 'serial' || active?.kind === 'local') {
        showToast('当前会话不提供性能监控面板，仅 SSH 会话支持');
        return;
      }
      this.monitorOpen = !this.monitorOpen;
      this.monitor.setVisible(this.monitorOpen);
      document.getElementById('btn-toggle-monitor')?.classList.toggle('active', this.monitorOpen);
      window.requestAnimationFrame(() => {
        const tab = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        tab?.mainTerm.refit();
        if (tab?.kind === 'ssh') tab.splitTerm?.refit();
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

    const tabsStrip = document.getElementById('tabs-strip');
    const tabsShell = document.getElementById('tabs-shell');
    tabsStrip?.addEventListener('scroll', () => this.updateTabsOverflowUI(), { passive: true });
    tabsStrip?.addEventListener(
      'wheel',
      (e) => {
        if (!tabsStrip || tabsStrip.scrollWidth <= tabsStrip.clientWidth + 1) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          tabsStrip.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
    document.getElementById('tabs-scroll-left')?.addEventListener('click', () => {
      if (!tabsStrip) return;
      tabsStrip.scrollBy({ left: -Math.max(140, Math.floor(tabsStrip.clientWidth * 0.6)), behavior: 'smooth' });
    });
    document.getElementById('tabs-scroll-right')?.addEventListener('click', () => {
      if (!tabsStrip) return;
      tabsStrip.scrollBy({ left: Math.max(140, Math.floor(tabsStrip.clientWidth * 0.6)), behavior: 'smooth' });
    });
    document.getElementById('tabs-overflow-btn')?.addEventListener('click', () => this.toggleTabOverflowMenu());
    window.addEventListener('resize', () => this.updateTabsOverflowUI());
    if (typeof ResizeObserver !== 'undefined' && tabsShell) {
      this.tabsResizeObserver = new ResizeObserver(() => this.updateTabsOverflowUI());
      this.tabsResizeObserver.observe(tabsShell);
    }
    document.getElementById('modal-cmdk')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) (e.currentTarget as HTMLElement).classList.remove('open');
    });
    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        this.openCmdK();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        const active = this.activeSessionId ? this.sessions.get(this.activeSessionId) : null;
        if (active && document.getElementById('view-workspace')?.classList.contains('active')) {
          e.preventDefault();
          const targetTerm =
            active.kind === 'ssh' && active.focusedPane === 'split' && active.splitTerm
              ? active.splitTerm
              : active.mainTerm;
          targetTerm.openSearch();
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 't' && !e.shiftKey) {
        e.preventDefault();
        void this.openLocalTerminal();
      } else if (e.key === 'Escape') {
        document.getElementById('modal-cmdk')?.classList.remove('open');
        document.getElementById('modal-update')?.classList.remove('open');
      }
    });
    window.addEventListener('resize', () => this.monitor.redrawCharts());
  }
}

new RtermApp();
