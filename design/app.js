/* rterm 桌面原型主交互控制器
   纯原生 DOM + Canvas 2D，兼容 file:// 直接打开，所有外部文本均做 HTML 转义 */

(function () {
  const M = window.RTERM_MOCK;

  /* ===== 全局应用状态 ===== */
  const state = {
    view: 'workspace',
    theme: 'dark',
    platform: 'macos',
    hosts: M.HOSTS.map((h) => ({ ...h, x11: { ...h.x11 }, monitor: { ...h.monitor }, authChain: [...h.authChain], disks: h.disks.map((d) => ({ ...d })), processes: h.processes.map((p) => ({ ...p })) })),
    hostFilter: 'all',
    hostQuery: '',
    collapsedGroups: {},
    openTabs: ['gpu-a100-node-04', 'prod-k8s-master-01'],
    activeTabId: 'gpu-a100-node-04',
    splitOpen: false,
    splitHostId: 'prod-k8s-master-01',
    sftpOpen: true,
    sftpMaximized: false,
    monitorOpen: true,
    monitorPaused: false,
    monitorIntervalSec: 1,
    procSort: 'cpu',
    localCwd: '/Users/dev/projects/rterm',
    remoteCwds: {},
    selectedLocal: 'dataset_shard_09.tar.zst',
    selectedRemote: 'model_fp16.safetensors',
    localFs: JSON.parse(JSON.stringify(M.LOCAL_FS)),
    remoteFs: JSON.parse(JSON.stringify(M.REMOTE_FS)),
    transfers: M.INITIAL_TRANSFERS.map((t) => ({ ...t })),
    terminals: {},
    telemetry: {},
    vaultKeys: M.VAULT_KEYS.map((k) => ({ ...k })),
    tunnels: M.INITIAL_TUNNELS.map((t) => ({ ...t })),
    x11Channels: [],
    x11FloatApp: null,
    x11DiagPlatform: 'macos',
    settingsTab: 'appearance',
    settings: {
      fontSize: 12.5,
      sftpConcurrency: 3,
      defaultX11Trusted: false,
      strictHostKey: true,
      agentForwardDefault: false,
      keepaliveSec: 30
    },
    editingHostId: null,
    hostDraft: null,
    hsTimer: null,
    hsCancelled: false
  };

  /* 初始化各主机终端日志、远端路径和遥测数据 */
  state.hosts.forEach((h) => {
    state.remoteCwds[h.id] = h.remoteRoot;
    state.telemetry[h.id] = M.createTelemetry(h);
    state.terminals[h.id] = {
      cwd: h.remoteRoot,
      lines: [
        ...h.banner.map((text) => ({ cls: 'banner', text })),
        ...(h.id === 'gpu-a100-node-04'
          ? [
              { cls: 'dim', text: `${h.user}@${h.name}:${h.remoteRoot}$ ls` },
              { cls: 'blue', text: 'checkpoints/   scripts/   logs/   train_v2.py   model_fp16.safetensors   eval_metrics.json   run_x11_plot.sh' },
              { cls: 'dim', text: '提示：可直接输入 help、nvidia-smi、env 或点击上方「xclock」体验 X11 图形转发通道。' }
            ]
          : [
              { cls: 'dim', text: `${h.user}@${h.name}:${h.remoteRoot}$ uptime` },
              { cls: '', text: ` 17:28:14 up ${h.uptime},  2 users,  load average: ${h.load}` }
            ])
      ]
    };
  });

  /* ===== 工具函数 ===== */
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function activeHost() {
    return state.hosts.find((h) => h.id === state.activeTabId) || state.hosts[0];
  }

  function getHost(id) {
    return state.hosts.find((h) => h.id === id);
  }

  function toast(msg) {
    const stack = $('#toast-stack');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  function applyThemeAndPlatform() {
    document.documentElement.dataset.theme = state.theme;
    document.documentElement.dataset.platform = state.platform;
    document.documentElement.style.setProperty('--term-font-size', `${state.settings.fontSize}px`);
    const themeIco = $('#theme-ico');
    if (state.theme === 'dark') {
      themeIco.innerHTML = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>';
    } else {
      themeIco.innerHTML = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }
    const envX11 = $('#env-x11-val');
    const envAgent = $('#env-agent-val');
    if (state.platform === 'windows') {
      envX11.textContent = 'VcXsrv 127.0.0.1:0';
      envAgent.textContent = 'Named Pipe · 就绪';
    } else {
      envX11.textContent = 'XQuartz :0';
      envAgent.textContent = `${state.vaultKeys.filter((k) => k.loadedInAgent).length} keys · 已就绪`;
    }
    if (state.activeTabId) drawAllCharts();
  }

  /* ===== 视图切换 ===== */
  function setView(viewName) {
    state.view = viewName;
    $$('.rail-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === viewName));
    $$('.view-pane').forEach((pane) => pane.classList.toggle('active', pane.id === `view-${viewName}`));
    $('#host-sidebar').style.display = viewName === 'workspace' ? 'flex' : 'none';
    if (viewName === 'vault') renderVault();
    if (viewName === 'tunnels') renderTunnels();
    if (viewName === 'settings') renderSettings();
    if (viewName === 'workspace') {
      requestAnimationFrame(() => drawAllCharts());
    }
  }

  /* ===== 顶部会话标签渲染 ===== */
  function renderTabs() {
    const strip = $('#tabs-strip');
    strip.innerHTML = state.openTabs
      .map((id) => {
        const h = getHost(id);
        if (!h) return '';
        const isActive = id === state.activeTabId;
        const hasX11 = state.x11Channels.some((c) => c.hostId === id);
        return `
          <div class="session-tab ${isActive ? 'active' : ''}" role="tab" data-tab-id="${esc(id)}">
            <span class="tab-dot ${hasX11 ? 'x11-active' : ''}"></span>
            <span class="tab-title">${esc(h.name)}</span>
            <button class="tab-close" data-close-tab="${esc(id)}" title="关闭标签">×</button>
          </div>`;
      })
      .join('');

    strip.querySelectorAll('.session-tab').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-close-tab]')) return;
        state.activeTabId = el.dataset.tabId;
        setView('workspace');
        renderAllWorkspace();
      });
    });
    strip.querySelectorAll('[data-close-tab]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.closeTab;
        if (state.openTabs.length <= 1) {
          toast('至少保留一个活跃会话标签');
          return;
        }
        state.openTabs = state.openTabs.filter((t) => t !== id);
        if (state.activeTabId === id) state.activeTabId = state.openTabs[0];
        renderAllWorkspace();
      });
    });
  }

  /* ===== 左侧主机列表渲染 ===== */
  function renderHostList() {
    const list = $('#host-list');
    const q = state.hostQuery.trim().toLowerCase();
    const filtered = state.hosts.filter((h) => {
      if (state.hostFilter === 'x11' && !h.x11.enabled) return false;
      if (['agent', 'fido2', 'certificate'].includes(state.hostFilter) && h.authType !== state.hostFilter) return false;
      if (q) {
        const hay = `${h.name} ${h.host} ${h.group} ${h.user} ${M.AUTH_META[h.authType].label}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    $('#host-count').textContent = String(state.hosts.length);

    const groups = {};
    filtered.forEach((h) => {
      if (!groups[h.group]) groups[h.group] = [];
      groups[h.group].push(h);
    });

    const groupNames = Object.keys(groups);
    if (groupNames.length === 0) {
      list.innerHTML = `<div style="padding:24px 12px;text-align:center;color:var(--color-muted);font-size:12px">未匹配到主机</div>`;
      return;
    }

    list.innerHTML = groupNames
      .map((gName) => {
        const collapsed = !!state.collapsedGroups[gName];
        const itemsHtml = collapsed
          ? ''
          : groups[gName]
              .map((h) => {
                const isAct = h.id === state.activeTabId;
                const auth = M.AUTH_META[h.authType] || M.AUTH_META.password;
                return `
                  <div class="host-item ${isAct ? 'active' : ''}" data-host-id="${esc(h.id)}">
                    <div class="host-row-top">
                      <span class="status-dot ${h.status === 'online' ? 'online' : 'offline'}"></span>
                      <span class="host-name">${esc(h.name)}</span>
                    </div>
                    <div class="host-addr">${esc(h.user)}@${esc(h.host)}:${h.port}</div>
                    <div class="host-tags">
                      <span class="badge auth">${esc(auth.short)}</span>
                      ${h.x11.enabled ? `<span class="badge x11">X11${h.x11.trusted ? '·Y' : ''}</span>` : ''}
                      ${h.proxyJump ? `<span class="badge neutral">跳板</span>` : ''}
                    </div>
                    <div class="host-hover-actions">
                      <button class="host-act-btn connect" data-connect-host="${esc(h.id)}" title="连接 / 演示握手">
                        <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                      </button>
                      <button class="host-act-btn" data-edit-host="${esc(h.id)}" title="编辑主机与认证">
                        <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
                      </button>
                    </div>
                  </div>`;
              })
              .join('');

        return `
          <div class="host-group">
            <button class="host-group-header" data-toggle-group="${esc(gName)}">
              <span class="host-group-left">
                <svg class="ico ico-sm" style="width:11px;height:11px;transform:${collapsed ? 'rotate(-90deg)' : 'none'}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
                <span>${esc(gName)}</span>
              </span>
              <span class="num">${groups[gName].length}</span>
            </button>
            ${itemsHtml}
          </div>`;
      })
      .join('');

    list.querySelectorAll('[data-toggle-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const g = btn.dataset.toggleGroup;
        state.collapsedGroups[g] = !state.collapsedGroups[g];
        renderHostList();
      });
    });

    list.querySelectorAll('.host-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-edit-host]') || e.target.closest('[data-connect-host]')) return;
        const id = el.dataset.hostId;
        const h = getHost(id);
        if (!h) return;
        if (h.status === 'offline' || !state.openTabs.includes(id)) {
          startConnectHandshake(id);
        } else {
          state.activeTabId = id;
          setView('workspace');
          renderAllWorkspace();
        }
      });
    });

    list.querySelectorAll('[data-connect-host]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        startConnectHandshake(btn.dataset.connectHost);
      });
    });

    list.querySelectorAll('[data-edit-host]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openHostModal(btn.dataset.editHost);
      });
    });
  }

  /* ===== 终端画布渲染与模拟命令输入 ===== */
  function buildTerminalPaneHtml(host, isPrimary) {
    const term = state.terminals[host.id];
    const auth = M.AUTH_META[host.authType] || M.AUTH_META.password;
    const linesHtml = term.lines
      .map((l) => {
        if (l.cls === 'banner') return `<div class="term-banner">${esc(l.text)}</div>`;
        return `<div class="term-line ${esc(l.cls || '')}">${esc(l.text)}</div>`;
      })
      .join('');

    return `
      <div class="term-pane" data-term-host="${esc(host.id)}">
        <div class="term-header">
          <div class="term-header-left">
            <span class="status-dot ${host.status === 'online' ? 'online' : 'offline'}"></span>
            <span class="term-host-pill">${esc(host.user)}@${esc(host.name)}</span>
            <span class="term-meta">${esc(auth.label)}${host.x11.enabled ? ` · X11=${esc(host.x11.display)}` : ''}</span>
          </div>
          <div class="term-header-right">
            <button class="term-cmd-chip x11" data-quick-cmd="xclock" data-target="${esc(host.id)}">xclock</button>
            <button class="term-cmd-chip" data-quick-cmd="nvidia-smi" data-target="${esc(host.id)}">nvidia-smi</button>
            <button class="term-cmd-chip" data-quick-cmd="env" data-target="${esc(host.id)}">env</button>
            ${!isPrimary ? `<button class="tab-close" data-close-split title="关闭分屏" style="color:#a9b6ca">×</button>` : ''}
          </div>
        </div>
        <div class="term-output" id="term-out-${esc(host.id)}">${linesHtml}</div>
        <div class="term-prompt-row">
          <span class="term-prompt-prefix">${esc(host.user)}@${esc(host.name)}:<span class="term-prompt-path">${esc(term.cwd)}</span>$</span>
          <input class="term-input" data-term-input="${esc(host.id)}" type="text" autocomplete="off" spellcheck="false" placeholder="${isPrimary ? '输入 help / ls / xclock / env …' : '输入命令…'}" />
        </div>
      </div>`;
  }

  function renderTerminals() {
    const split = $('#terminal-split');
    const primary = activeHost();
    if (!primary) return;
    const secondary = state.splitOpen ? getHost(state.splitHostId) || state.hosts.find((h) => h.id !== primary.id) || primary : null;

    split.classList.toggle('is-split', !!secondary);
    split.innerHTML = buildTerminalPaneHtml(primary, true) + (secondary ? buildTerminalPaneHtml(secondary, false) : '');

    split.querySelectorAll('.term-output').forEach((out) => {
      out.scrollTop = out.scrollHeight;
    });

    split.querySelectorAll('[data-term-input]').forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          runTerminalCommand(inp.dataset.termInput, inp.value);
          inp.value = '';
        }
      });
    });

    split.querySelectorAll('[data-quick-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => runTerminalCommand(btn.dataset.target, btn.dataset.quickCmd));
    });

    const closeSplit = split.querySelector('[data-close-split]');
    if (closeSplit) {
      closeSplit.addEventListener('click', () => {
        state.splitOpen = false;
        $('#btn-toggle-split').classList.remove('active');
        renderTerminals();
      });
    }
  }

  function runTerminalCommand(hostId, rawCmd) {
    const host = getHost(hostId);
    const term = state.terminals[hostId];
    if (!host || !term) return;

    term.lines.push({ cls: 'dim', text: `${host.user}@${host.name}:${term.cwd}$ ${rawCmd}` });
    const res = M.execCommand(rawCmd, host, term.cwd);
    if (res.clear) {
      term.lines = [];
    } else {
      if (res.cwd) {
        term.cwd = res.cwd;
        state.remoteCwds[hostId] = res.cwd;
      }
      res.lines.forEach((l) => term.lines.push(l));
    }
    if (term.lines.length > 160) term.lines.splice(0, term.lines.length - 160);

    if (res.openX11App) {
      openX11Window(host, res.openX11App);
    }

    renderTerminals();
    renderSftp();
  }

  /* ===== X11 远端图形转发联动 ===== */
  function openX11Window(host, appName) {
    const existing = state.x11Channels.find((c) => c.hostId === host.id && c.app === appName);
    if (!existing) {
      state.x11Channels.push({
        id: `ch-${Math.floor(10 + Math.random() * 89)}`,
        hostId: host.id,
        hostName: host.name,
        app: appName,
        display: host.x11.display || 'localhost:10.0',
        trusted: host.x11.trusted,
        cookieReplaced: host.x11.cookieProxy,
        rttMs: host.rttMs,
        bytesLabel: '28 KB/s'
      });
    }
    state.x11FloatApp = { hostId: host.id, app: appName };
    renderX11Float();
    updateX11Indicators();
    renderTabs();
    if (state.view === 'tunnels') renderTunnels();
    toast(`X11 通道已开启：${appName} (${host.x11.trusted ? 'Trusted' : 'Untrusted'})`);
  }

  function closeX11Float() {
    if (state.x11FloatApp) {
      state.x11Channels = state.x11Channels.filter((c) => !(c.hostId === state.x11FloatApp.hostId && c.app === state.x11FloatApp.app));
      state.x11FloatApp = null;
    }
    $('#x11-float').classList.remove('open');
    updateX11Indicators();
    renderTabs();
    if (state.view === 'tunnels') renderTunnels();
  }

  function renderX11Float() {
    const win = $('#x11-float');
    if (!state.x11FloatApp) {
      win.classList.remove('open');
      return;
    }
    const host = getHost(state.x11FloatApp.hostId) || activeHost();
    const app = state.x11FloatApp.app;
    $('#x11-win-title').textContent = `${app} — ${host.name} (${host.x11.display || 'localhost:10.0'})`;
    $('#x11-foot-mode').textContent = `${host.x11.trusted ? 'Trusted -Y' : 'Untrusted -X'} · Cookie Replaced`;
    $('#x11-foot-rtt').textContent = `${host.rttMs} ms · ${app === 'glxgears' ? '61 FPS' : '28 KB/s'}`;

    const body = $('#x11-float-body');
    if (app === 'xclock') {
      body.innerHTML = `
        <svg id="x11-clock-svg" width="152" height="152" viewBox="0 0 160 160" aria-label="X11 实时时钟">
          <circle cx="80" cy="80" r="70" fill="#18202c" stroke="#f0b45b" stroke-width="2.5"/>
          <circle cx="80" cy="80" r="62" fill="none" stroke="rgba(255,255,255,0.1)" stroke-width="1"/>
          ${Array.from({ length: 12 }, (_, i) => {
            const ang = (i * 30 * Math.PI) / 180;
            const x1 = 80 + Math.sin(ang) * 53;
            const y1 = 80 - Math.cos(ang) * 53;
            const x2 = 80 + Math.sin(ang) * 61;
            const y2 = 80 - Math.cos(ang) * 61;
            return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#dce5f2" stroke-width="${i % 3 === 0 ? 2.5 : 1.2}"/>`;
          }).join('')}
          <line id="clk-hour" x1="80" y1="80" x2="80" y2="44" stroke="#e6edf7" stroke-width="4" stroke-linecap="round"/>
          <line id="clk-min" x1="80" y1="80" x2="80" y2="32" stroke="#5ed7d3" stroke-width="2.5" stroke-linecap="round"/>
          <line id="clk-sec" x1="80" y1="86" x2="80" y2="25" stroke="#f0b45b" stroke-width="1.5" stroke-linecap="round"/>
          <circle cx="80" cy="80" r="4" fill="#f0b45b"/>
        </svg>
        <div class="mono" style="font-size:11px;color:#9fb0c9">经由 SSH x11 通道反向转发至本机 X Server</div>`;
      tickX11Clock();
    } else if (app === 'glxgears') {
      body.innerHTML = `
        <svg width="160" height="128" viewBox="0 0 160 128" aria-label="GLX 齿轮预览">
          <g transform="translate(56,66)"><circle r="34" fill="none" stroke="#f17c7c" stroke-width="10" stroke-dasharray="10 7.8"/><circle r="16" fill="#11151d" stroke="#f17c7c" stroke-width="2"/></g>
          <g transform="translate(108,42)"><circle r="21" fill="none" stroke="#6ad38f" stroke-width="8" stroke-dasharray="8 5.2"/><circle r="9" fill="#11151d" stroke="#6ad38f" stroke-width="2"/></g>
          <g transform="translate(104,92)"><circle r="18" fill="none" stroke="#7aa8ff" stroke-width="7" stroke-dasharray="7 4.3"/><circle r="7" fill="#11151d" stroke="#7aa8ff" stroke-width="2"/></g>
        </svg>
        <div class="mono" style="font-size:11px;color:#6ad38f">GLX 帧率: 304 frames in 5.0 seconds = 60.8 FPS</div>`;
    } else {
      body.innerHTML = `
        <svg width="160" height="96" viewBox="0 0 160 96" aria-label="X11 图形应用预览">
          <ellipse cx="54" cy="48" rx="28" ry="34" fill="#e6edf7" stroke="#5ed7d3" stroke-width="3"/>
          <circle cx="62" cy="46" r="10" fill="#11151d"/>
          <ellipse cx="110" cy="48" rx="28" ry="34" fill="#e6edf7" stroke="#5ed7d3" stroke-width="3"/>
          <circle cx="118" cy="46" r="10" fill="#11151d"/>
        </svg>
        <div class="mono" style="font-size:11px;color:#9fb0c9">远端 ${esc(app)} 窗口画面（模拟预览）</div>`;
    }

    win.classList.add('open');
  }

  function tickX11Clock() {
    const hLine = $('#clk-hour');
    if (!hLine) return;
    const now = new Date();
    const sec = now.getSeconds();
    const min = now.getMinutes() + sec / 60;
    const hr = (now.getHours() % 12) + min / 60;
    const setHand = (el, deg, len) => {
      const r = (deg * Math.PI) / 180;
      el.setAttribute('x2', (80 + Math.sin(r) * len).toFixed(1));
      el.setAttribute('y2', (80 - Math.cos(r) * len).toFixed(1));
    };
    setHand($('#clk-hour'), hr * 30, 32);
    setHand($('#clk-min'), min * 6, 46);
    setHand($('#clk-sec'), sec * 6, 54);
  }

  function updateX11Indicators() {
    const count = state.x11Channels.length;
    const pill = $('#btn-x11-demo');
    const pillLabel = $('#x11-pill-label');
    const badge = $('#rail-x11-badge');
    const sbX11 = $('#sb-x11');
    const host = activeHost();

    pill.classList.toggle('pulsing', count > 0);
    pillLabel.textContent = count > 0 ? `X11 · ${count} 活跃` : 'X11 试运行';
    badge.style.display = count > 0 ? 'block' : 'none';

    if (host.x11.enabled) {
      sbX11.classList.add('x11-on');
      sbX11.textContent = `X11 ${host.x11.trusted ? 'Trusted' : 'Untrusted'} · ${count} 通道`;
    } else {
      sbX11.classList.remove('x11-on');
      sbX11.textContent = 'X11 未启用';
    }
  }

  /* ===== 双栏 SFTP 文件管理器渲染 ===== */
  function renderSftp() {
    const drawer = $('#sftp-drawer');
    drawer.classList.toggle('collapsed', !state.sftpOpen);
    drawer.classList.toggle('maximized', state.sftpMaximized);
    $('#sftp-maximize').textContent = state.sftpMaximized ? '还原' : '展开';
    $('#sftp-channel-badge').textContent = `通道复用 · 并发 ${state.settings.sftpConcurrency}`;

    const host = activeHost();
    const rCwd = state.remoteCwds[host.id] || host.remoteRoot;
    $('#local-path').textContent = state.localCwd;
    $('#remote-path').textContent = `${host.name}:${rCwd}`;

    const lItems = state.localFs[state.localCwd] || [];
    const rItems = (state.remoteFs[host.id] && state.remoteFs[host.id][rCwd]) || [];

    const folderIco = `<svg class="ico ico-sm" style="color:var(--color-accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
    const fileIco = `<svg class="ico ico-sm" style="color:var(--color-muted)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;

    $('#local-tbody').innerHTML = lItems
      .map(
        (e) => `
      <tr class="${state.selectedLocal === e.name ? 'selected' : ''}" data-local-item="${esc(e.name)}" data-type="${e.type}">
        <td><div class="sftp-name-cell">${e.type === 'dir' ? folderIco : fileIco}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${esc(e.size)}</td>
        <td class="num">${esc(e.mtime)}</td>
      </tr>`
      )
      .join('');

    $('#remote-tbody').innerHTML = rItems
      .map(
        (e) => `
      <tr class="${state.selectedRemote === e.name ? 'selected' : ''}" data-remote-item="${esc(e.name)}" data-type="${e.type}">
        <td><div class="sftp-name-cell">${e.type === 'dir' ? folderIco : fileIco}<span class="sftp-name-text">${esc(e.name)}</span></div></td>
        <td class="num">${esc(e.size)}</td>
        <td class="mono">${esc(e.perms)}</td>
      </tr>`
      )
      .join('');

    $('#local-tbody').querySelectorAll('tr').forEach((tr) => {
      tr.addEventListener('click', () => {
        state.selectedLocal = tr.dataset.localItem;
        renderSftp();
      });
      tr.addEventListener('dblclick', () => {
        if (tr.dataset.type === 'dir') {
          const next = `${state.localCwd}/${tr.dataset.localItem}`;
          if (state.localFs[next]) {
            state.localCwd = next;
            state.selectedLocal = null;
            renderSftp();
          }
        }
      });
    });

    $('#remote-tbody').querySelectorAll('tr').forEach((tr) => {
      tr.addEventListener('click', () => {
        state.selectedRemote = tr.dataset.remoteItem;
        renderSftp();
      });
      tr.addEventListener('dblclick', () => {
        if (tr.dataset.type === 'dir') {
          const next = `${rCwd}/${tr.dataset.remoteItem}`;
          if (state.remoteFs[host.id] && state.remoteFs[host.id][next]) {
            state.remoteCwds[host.id] = next;
            state.selectedRemote = null;
            renderSftp();
          }
        }
      });
    });

    renderTransferQueue();
  }

  function renderTransferQueue() {
    const q = $('#transfer-queue');
    q.innerHTML = state.transfers
      .map((t) => {
        const isUp = t.direction === 'upload';
        const arrow = isUp ? '↑' : '↓';
        const cls = t.status === 'done' ? 'done' : isUp ? '' : 'download';
        const speedText = t.status === 'done' ? '已完成' : `${t.speedMB.toFixed(1)} MB/s`;
        return `
          <div class="queue-row">
            <span class="mono" style="color:${isUp ? 'var(--color-primary)' : 'var(--color-accent)'};font-weight:700">${arrow}</span>
            <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.name)}</span>
            <span class="num">${esc(t.sizeLabel)}</span>
            <div class="queue-bar"><div class="queue-fill ${cls}" style="width:${t.progress}%"></div></div>
            <span class="num" style="text-align:right;color:${t.status === 'done' ? 'var(--color-success)' : 'var(--color-text-secondary)'}">${esc(speedText)}</span>
            <span class="num" style="text-align:right">${t.progress}%</span>
          </div>`;
      })
      .join('');

    const running = state.transfers.filter((t) => t.status === 'running');
    const sumSpeed = running.reduce((acc, t) => acc + t.speedMB, 0);
    $('#sb-sftp').textContent = running.length > 0 ? `SFTP ${running[0].direction === 'upload' ? '↑' : '↓'} ${sumSpeed.toFixed(1)} MB/s` : 'SFTP 空闲';
  }

  function enqueueTransfer(direction) {
    const host = activeHost();
    const rCwd = state.remoteCwds[host.id] || host.remoteRoot;
    if (direction === 'upload') {
      const item = (state.localFs[state.localCwd] || []).find((e) => e.name === state.selectedLocal);
      if (!item || item.type === 'dir') {
        toast('请先在左侧选择要上传的本地文件');
        return;
      }
      state.transfers.unshift({
        id: `tf-${Date.now()}`,
        name: item.name,
        direction: 'upload',
        sizeLabel: item.size,
        progress: 6,
        speedMB: 34.2 + Math.random() * 18,
        status: 'running'
      });
      if (state.remoteFs[host.id] && state.remoteFs[host.id][rCwd]) {
        if (!state.remoteFs[host.id][rCwd].some((e) => e.name === item.name)) {
          state.remoteFs[host.id][rCwd].push({ ...item, mtime: '刚刚' });
        }
      }
      toast(`已加入上传队列：${item.name}`);
    } else {
      const item = ((state.remoteFs[host.id] && state.remoteFs[host.id][rCwd]) || []).find((e) => e.name === state.selectedRemote);
      if (!item || item.type === 'dir') {
        toast('请先在右侧选择要下载的远端文件');
        return;
      }
      state.transfers.unshift({
        id: `tf-${Date.now()}`,
        name: item.name,
        direction: 'download',
        sizeLabel: item.size,
        progress: 8,
        speedMB: 41.5 + Math.random() * 20,
        status: 'running'
      });
      if (state.localFs[state.localCwd] && !state.localFs[state.localCwd].some((e) => e.name === item.name)) {
        state.localFs[state.localCwd].push({ ...item, mtime: '刚刚' });
      }
      toast(`已加入下载队列：${item.name}`);
    }
    if (state.transfers.length > 5) state.transfers.pop();
    renderSftp();
  }

  /* ===== 实时性能监控渲染与 Canvas 高清图表 ===== */
  function renderMonitorText() {
    const panel = $('#monitor-panel');
    panel.classList.toggle('collapsed', !state.monitorOpen);
    if (!state.monitorOpen) return;

    const host = activeHost();
    const t = state.telemetry[host.id];
    const u = t.cpuUser[t.cpuUser.length - 1];
    const s = t.cpuSys[t.cpuSys.length - 1];
    const total = Math.min(100, u + s);

    $('#mon-host-os').textContent = host.os;
    $('#mon-uptime').textContent = host.uptime;
    $('#mon-load').textContent = host.load.split(' / ')[0] + ' / ' + host.load.split(' / ')[1];
    $('#mon-rtt').textContent = `${t.rttMs} ms`;
    $('#mon-cpu-total').textContent = `${total.toFixed(1)}%`;
    $('#mon-cpu-split').textContent = `U ${u.toFixed(0)}% · S ${s.toFixed(0)}%`;

    $('#core-grid').innerHTML = t.cores
      .map((val, idx) => {
        const col = val > 80 ? 'var(--color-danger)' : val > 60 ? 'var(--color-warning)' : 'var(--color-primary)';
        return `
          <div class="core-cell">
            <div class="core-cell-col">
              <div class="core-cell-top"><span>C${idx}</span><span style="color:${col}">${val}%</span></div>
              <div class="core-bar-bg"><div style="width:${val}%;height:100%;background:${col}"></div></div>
            </div>
          </div>`;
      })
      .join('');

    const memPct = (v) => ((v / t.memTotalGiB) * 100).toFixed(1);
    const usedTot = (t.memUsedGiB + t.memCacheGiB + t.memBufGiB).toFixed(0);
    $('#mon-mem-summary').textContent = `${usedTot} / ${t.memTotalGiB} GiB`;
    $('#mem-seg-used').style.width = `${memPct(t.memUsedGiB)}%`;
    $('#mem-seg-cache').style.width = `${memPct(t.memCacheGiB)}%`;
    $('#mem-seg-buf').style.width = `${memPct(t.memBufGiB)}%`;
    $('#mem-legend').innerHTML = `
      <span><i class="legend-dot" style="background:var(--color-primary)"></i>Used ${t.memUsedGiB.toFixed(0)}G</span>
      <span><i class="legend-dot" style="background:var(--color-accent)"></i>Cache ${t.memCacheGiB.toFixed(0)}G</span>
      <span><i class="legend-dot" style="background:var(--color-x11)"></i>Buf ${t.memBufGiB.toFixed(0)}G</span>
      <span>Swap ${t.swapUsedGiB.toFixed(0)}/${t.swapTotalGiB}G</span>`;

    const rx = t.netRx[t.netRx.length - 1];
    const tx = t.netTx[t.netTx.length - 1];
    $('#mon-net-summary').textContent = `↓ ${rx.toFixed(1)} · ↑ ${tx.toFixed(1)} MB/s`;

    $('#mon-disks').innerHTML = host.disks
      .map(
        (d) => `
      <div class="disk-row">
        <div class="disk-row-top">
          <span>${esc(d.mount)}</span>
          <span>${esc(d.used)} / ${esc(d.total)} (${d.pct}%) · ${esc(d.iops)} IOPS</span>
        </div>
        <div class="disk-bar"><div class="disk-fill ${d.pct >= 75 ? 'high' : ''}" style="width:${d.pct}%"></div></div>
      </div>`
      )
      .join('');

    const sortedProcs = [...host.processes].sort((a, b) => b[state.procSort] - a[state.procSort]);
    $('#mon-procs').innerHTML = sortedProcs
      .map(
        (p) => `
      <tr>
        <td style="color:var(--color-muted)">${p.pid}</td>
        <td>${esc(p.cmd)}</td>
        <td class="right" style="color:${p.cpu > 40 ? 'var(--color-warning)' : 'var(--color-text)'}">${p.cpu.toFixed(1)}</td>
        <td class="right">${p.mem.toFixed(1)}</td>
      </tr>`
      )
      .join('');

    $('#sb-algo').textContent = `russh 0.49 · ${host.kex.split('-')[0]} · ${host.cipher.split('@')[0]}`;
    $('#sb-auth').textContent = M.AUTH_META[host.authType].label;
    $('#sb-rtt').textContent = `${t.rttMs} ms`;
    updateX11Indicators();
  }

  function setupCanvas(canvas) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return null;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: rect.width, h: rect.height };
  }

  function drawAllCharts() {
    if (!state.monitorOpen || state.view !== 'workspace') return;
    const host = activeHost();
    const t = state.telemetry[host.id];
    const styles = getComputedStyle(document.documentElement);
    const primary = styles.getPropertyValue('--color-primary').trim() || '#38c7c4';
    const accent = styles.getPropertyValue('--color-accent').trim() || '#6c9eff';
    const x11Col = styles.getPropertyValue('--color-x11').trim() || '#f0b45b';
    const gridCol = state.theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(20,30,50,0.07)';

    /* CPU 面积折线图（User + Sys） */
    const cpuC = setupCanvas($('#canvas-cpu'));
    if (cpuC) {
      const { ctx, w, h } = cpuC;
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = gridCol;
      ctx.lineWidth = 1;
      for (let i = 1; i <= 3; i++) {
        const y = (h / 4) * i;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      const n = t.cpuUser.length;
      const tot = t.cpuUser.map((u, i) => Math.min(100, u + t.cpuSys[i]));
      drawSeries(ctx, w, h, tot, 100, primary, true);
      drawSeries(ctx, w, h, t.cpuSys, 100, x11Col, true);
      void n;
    }

    /* 网络双向波形图 */
    const netC = setupCanvas($('#canvas-net'));
    if (netC) {
      const { ctx, w, h } = netC;
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = gridCol;
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        const y = (h / 3) * i;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      const maxVal = Math.max(20, ...t.netRx, ...t.netTx) * 1.15;
      drawSeries(ctx, w, h, t.netRx, maxVal, accent, true);
      drawSeries(ctx, w, h, t.netTx, maxVal, primary, false);
    }
  }

  function drawSeries(ctx, w, h, data, maxVal, color, fill) {
    if (data.length < 2) return;
    ctx.beginPath();
    data.forEach((v, i) => {
      const x = (i / (data.length - 1)) * w;
      const y = h - (Math.min(maxVal, v) / maxVal) * (h - 6) - 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    if (fill) {
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
    }
  }

  /* ===== 独立功能视图：Vault / Tunnels / Settings ===== */
  function renderVault() {
    const keysRows = state.vaultKeys
      .map(
        (k) => `
      <tr>
        <td class="mono" style="color:var(--color-text);font-weight:600">${esc(k.name)}</td>
        <td><span class="badge auth">${esc(k.type)}</span></td>
        <td class="mono" style="font-size:11px">${esc(k.fingerprint)}</td>
        <td>${k.loadedInAgent ? '<span class="badge ok">Agent 已加载</span>' : '<span class="badge neutral">硬件 / 按需</span>'}</td>
        <td class="num">${esc(k.created)}</td>
        <td style="text-align:right">
          <button class="btn ghost sm" data-copy-fp="${esc(k.fingerprint)}">复制指纹</button>
        </td>
      </tr>`
      )
      .join('');

    const khRows = state.hosts
      .map(
        (h) => `
      <tr>
        <td class="mono" style="color:var(--color-text)">${esc(h.host)}:${h.port}</td>
        <td>${esc(h.name)}</td>
        <td class="mono" style="font-size:11px">${esc(h.fingerprint)}</td>
        <td>${h.trustedHost ? '<span class="badge ok">已信任</span>' : '<span class="badge warn">待首次确认</span>'}</td>
        <td style="text-align:right">
          <button class="btn ghost sm" data-toggle-trust="${esc(h.id)}">${h.trustedHost ? '撤销信任' : '标记信任'}</button>
        </td>
      </tr>`
      )
      .join('');

    $('#vault-content').innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">密钥与凭据库 (Vault)</h1>
          <p class="page-desc">私钥口令与密码均由系统密钥链托管，支持 Ed25519 / OpenSSH Certificate / FIDO2 SK。</p>
        </div>
        <button class="btn primary" id="btn-gen-key">+ 生成 Ed25519 密钥对</button>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <h3 class="panel-card-title">本地密钥与证书 (${state.vaultKeys.length})</h3>
          <span class="badge ok">零明文落盘</span>
        </div>
        <table class="data-table">
          <thead><tr><th>名称</th><th>算法类型</th><th>SHA256 指纹</th><th>加载状态</th><th>创建日期</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${keysRows}</tbody>
        </table>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <h3 class="panel-card-title">known_hosts 指纹信任策略</h3>
          <span class="mon-sub">变更默认强阻断</span>
        </div>
        <table class="data-table">
          <thead><tr><th>主机端点</th><th>别名</th><th>服务器公钥指纹</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${khRows}</tbody>
        </table>
      </div>`;

    $('#btn-gen-key').addEventListener('click', () => {
      const idx = state.vaultKeys.length + 1;
      state.vaultKeys.unshift({
        id: `k-${Date.now()}`,
        name: `id_ed25519_dev_${idx}`,
        type: 'ED25519',
        fingerprint: `SHA256:${Math.random().toString(36).slice(2, 14).toUpperCase()}x9K2mR7pQ4wN8vL`,
        loadedInAgent: true,
        source: 'Encrypted Vault',
        created: '2026-12-25'
      });
      toast('已生成新的 Ed25519 密钥对并加载至 SSH Agent');
      renderVault();
      applyThemeAndPlatform();
    });

    $('#vault-content').querySelectorAll('[data-copy-fp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (navigator.clipboard) navigator.clipboard.writeText(btn.dataset.copyFp).catch(() => {});
        toast('已复制 SHA256 指纹');
      });
    });

    $('#vault-content').querySelectorAll('[data-toggle-trust]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const h = getHost(btn.dataset.toggleTrust);
        if (h) {
          h.trustedHost = !h.trustedHost;
          renderVault();
          toast(h.trustedHost ? `已信任 ${h.name}` : `已撤销 ${h.name} 的信任记录`);
        }
      });
    });
  }

  function renderTunnels() {
    const diagCards = M.X11_PLATFORMS.map(
      (p) => `
      <div class="diag-card ${state.x11DiagPlatform === p.id ? 'active' : ''}" data-diag-p="${p.id}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong style="font-size:13px">${esc(p.name)}</strong>
          <span class="badge ${p.ok ? 'ok' : 'warn'}">${esc(p.status)}</span>
        </div>
        <div class="diag-endpoint">${esc(p.endpoint)}</div>
        <div style="font-size:11px;color:var(--color-muted);line-height:1.45">${esc(p.detail)}</div>
      </div>`
    ).join('');

    const chRows = state.x11Channels.length
      ? state.x11Channels
          .map(
            (c) => `
          <tr>
            <td class="mono">${esc(c.id)}</td>
            <td class="mono" style="color:var(--color-text)">${esc(c.app)}</td>
            <td>${esc(c.hostName)}</td>
            <td class="mono">${esc(c.display)}</td>
            <td><span class="badge ${c.trusted ? 'warn' : 'x11'}">${c.trusted ? 'Trusted -Y' : 'Untrusted -X'}</span></td>
            <td><span class="badge ok">${c.cookieReplaced ? 'Cookie 已替换' : '未替换'}</span></td>
            <td class="num">${c.rttMs} ms</td>
            <td style="text-align:right"><button class="btn danger sm" data-kill-x11="${esc(c.id)}">断开</button></td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="8" style="text-align:center;color:var(--color-muted);padding:20px">当前无活跃 X11 通道，可点击右上角「启动 X11 演示 (xclock)」体验反向代理链路。</td></tr>`;

    const tnRows = state.tunnels
      .map(
        (t) => `
      <tr>
        <td style="color:var(--color-text);font-weight:500">${esc(t.name)}</td>
        <td><span class="badge neutral">${esc(t.type)}</span></td>
        <td class="mono">${esc(t.hostId)}</td>
        <td class="mono">${esc(t.bind)} → ${esc(t.target)}</td>
        <td class="num">${esc(t.traffic)}</td>
        <td style="text-align:right">
          <button class="switch ${t.active ? 'on' : ''}" data-toggle-tunnel="${esc(t.id)}" aria-label="启停隧道"></button>
        </td>
      </tr>`
      )
      .join('');

    $('#tunnels-content').innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">X11 转发与端口隧道</h1>
          <p class="page-desc">实时监控 MIT-MAGIC-COOKIE-1 隔离代理状态、跨平台 X Server 诊断以及 L/R/D 端口转发规则。</p>
        </div>
        <button class="btn primary" id="btn-launch-x11-from-page">启动 X11 演示 (xclock)</button>
      </div>

      <div class="diag-grid">${diagCards}</div>

      <div class="panel-card">
        <div class="panel-card-head">
          <h3 class="panel-card-title">活跃 X11 转发通道 (${state.x11Channels.length})</h3>
          <span class="badge x11">默认 Untrusted 隔离模式</span>
        </div>
        <table class="data-table">
          <thead><tr><th>通道 ID</th><th>远端程序</th><th>所属主机</th><th>DISPLAY</th><th>安全模式</th><th>Cookie 代理</th><th>延迟</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${chRows}</tbody>
        </table>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <h3 class="panel-card-title">端口转发规则 (Local / Remote / Dynamic SOCKS5)</h3>
          <button class="btn sm" id="btn-add-tunnel">+ 添加规则</button>
        </div>
        <table class="data-table">
          <thead><tr><th>名称</th><th>模式</th><th>跳板主机</th><th>映射路径</th><th>累计流量</th><th style="text-align:right">状态</th></tr></thead>
          <tbody>${tnRows}</tbody>
        </table>
      </div>`;

    $('#tunnels-content').querySelectorAll('[data-diag-p]').forEach((card) => {
      card.addEventListener('click', () => {
        state.x11DiagPlatform = card.dataset.diagP;
        renderTunnels();
      });
    });

    $('#btn-launch-x11-from-page').addEventListener('click', () => {
      const host = getHost('gpu-a100-node-04');
      openX11Window(host, 'xclock');
    });

    $('#tunnels-content').querySelectorAll('[data-kill-x11]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.x11Channels = state.x11Channels.filter((c) => c.id !== btn.dataset.killX11);
        if (state.x11Channels.length === 0) {
          state.x11FloatApp = null;
          $('#x11-float').classList.remove('open');
        }
        updateX11Indicators();
        renderTabs();
        renderTunnels();
        toast('已断开 X11 转发通道');
      });
    });

    $('#tunnels-content').querySelectorAll('[data-toggle-tunnel]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const tn = state.tunnels.find((t) => t.id === sw.dataset.toggleTunnel);
        if (tn) {
          tn.active = !tn.active;
          tn.traffic = tn.active ? '1.2 MB' : '0 B';
          renderTunnels();
          toast(`${tn.name} 已${tn.active ? '启动' : '停止'}`);
        }
      });
    });

    $('#btn-add-tunnel').addEventListener('click', () => {
      state.tunnels.push({
        id: `tn-${Date.now()}`,
        name: 'PostgreSQL 临时隧道',
        type: 'Local (-L)',
        hostId: 'staging-db-pg16',
        bind: '127.0.0.1:15432',
        target: '127.0.0.1:5432',
        active: true,
        traffic: '128 KB'
      });
      renderTunnels();
      toast('已添加并启动新的端口转发规则');
    });
  }

  function renderSettings() {
    const navItems = [
      { id: 'appearance', label: '外观与窗框' },
      { id: 'security', label: '安全与认证' },
      { id: 'x11', label: 'X11 与 SFTP' }
    ];
    let bodyHtml = '';
    if (state.settingsTab === 'appearance') {
      bodyHtml = `
        <div class="setting-row">
          <div><div class="setting-info-title">界面主题</div><div class="setting-info-desc">默认深色精密石墨，可随时切换专业浅灰主题。</div></div>
          <select class="select" id="set-theme" style="width:150px">
            <option value="dark" ${state.theme === 'dark' ? 'selected' : ''}>深色冷石墨</option>
            <option value="light" ${state.theme === 'light' ? 'selected' : ''}>浅色工程灰</option>
          </select>
        </div>
        <div class="setting-row">
          <div><div class="setting-info-title">窗口外观风格</div><div class="setting-info-desc">预览 macOS 交通灯与 Windows 11 标题栏按钮布局。</div></div>
          <select class="select" id="set-platform" style="width:150px">
            <option value="macos" ${state.platform === 'macos' ? 'selected' : ''}>macOS</option>
            <option value="windows" ${state.platform === 'windows' ? 'selected' : ''}>Windows 11</option>
          </select>
        </div>
        <div class="setting-row">
          <div><div class="setting-info-title">终端字号</div><div class="setting-info-desc">实时生效于所有已打开会话终端面板。</div></div>
          <select class="select" id="set-fontsize" style="width:150px">
            <option value="11.5" ${state.settings.fontSize === 11.5 ? 'selected' : ''}>11.5 px (高密度)</option>
            <option value="12.5" ${state.settings.fontSize === 12.5 ? 'selected' : ''}>12.5 px (默认)</option>
            <option value="14" ${state.settings.fontSize === 14 ? 'selected' : ''}>14 px (舒适)</option>
          </select>
        </div>`;
    } else if (state.settingsTab === 'security') {
      bodyHtml = `
        <div class="setting-row">
          <div><div class="setting-info-title">严格 HostKey 变更阻断</div><div class="setting-info-desc">当服务器指纹与 known_hosts 不一致时强制中止并告警。</div></div>
          <button class="switch ${state.settings.strictHostKey ? 'on' : ''}" id="set-strict"></button>
        </div>
        <div class="setting-row">
          <div><div class="setting-info-title">默认禁用 Agent Forwarding</div><div class="setting-info-desc">防止不受信任跳板机滥用本机 SSH Agent 身份。</div></div>
          <button class="switch ${!state.settings.agentForwardDefault ? 'on' : ''}" id="set-agent-fwd"></button>
        </div>`;
    } else {
      bodyHtml = `
        <div class="setting-row">
          <div><div class="setting-info-title">默认启用 X11 Trusted (-Y)</div><div class="setting-info-desc">推荐保持关闭，默认使用带 SECURITY 扩展的 Untrusted 隔离模式。</div></div>
          <button class="switch x11 ${state.settings.defaultX11Trusted ? 'on' : ''}" id="set-x11-trust"></button>
        </div>
        <div class="setting-row">
          <div><div class="setting-info-title">SFTP 并发传输上限</div><div class="setting-info-desc">控制 TransferManager 信号量并发任务数量。</div></div>
          <select class="select" id="set-sftp-conc" style="width:150px">
            <option value="2" ${state.settings.sftpConcurrency === 2 ? 'selected' : ''}>2 并发</option>
            <option value="3" ${state.settings.sftpConcurrency === 3 ? 'selected' : ''}>3 并发 (推荐)</option>
            <option value="6" ${state.settings.sftpConcurrency === 6 ? 'selected' : ''}>6 并发</option>
          </select>
        </div>`;
    }

    $('#settings-content').innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">系统设置</h1>
          <p class="page-desc">调整外观、跨平台窗框预览、SSH 安全默认项与 SFTP 性能参数。</p>
        </div>
      </div>
      <div class="settings-layout">
        <div class="settings-nav">
          ${navItems.map((n) => `<button class="settings-nav-btn ${state.settingsTab === n.id ? 'active' : ''}" data-set-tab="${n.id}">${esc(n.label)}</button>`).join('')}
        </div>
        <div class="panel-card">${bodyHtml}</div>
      </div>`;

    $('#settings-content').querySelectorAll('[data-set-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settingsTab = btn.dataset.setTab;
        renderSettings();
      });
    });

    const st = $('#set-theme');
    if (st) st.addEventListener('change', (e) => { state.theme = e.target.value; applyThemeAndPlatform(); });
    const sp = $('#set-platform');
    if (sp) sp.addEventListener('change', (e) => { state.platform = e.target.value; applyThemeAndPlatform(); });
    const sf = $('#set-fontsize');
    if (sf) sf.addEventListener('change', (e) => { state.settings.fontSize = Number(e.target.value); applyThemeAndPlatform(); });
    const sc = $('#set-sftp-conc');
    if (sc) sc.addEventListener('change', (e) => { state.settings.sftpConcurrency = Number(e.target.value); renderSftp(); });
    const swStrict = $('#set-strict');
    if (swStrict) swStrict.addEventListener('click', () => { state.settings.strictHostKey = !state.settings.strictHostKey; renderSettings(); });
    const swAgent = $('#set-agent-fwd');
    if (swAgent) swAgent.addEventListener('click', () => { state.settings.agentForwardDefault = !state.settings.agentForwardDefault; renderSettings(); });
    const swX11 = $('#set-x11-trust');
    if (swX11) swX11.addEventListener('click', () => { state.settings.defaultX11Trusted = !state.settings.defaultX11Trusted; renderSettings(); });
  }

  /* ===== 新建 / 编辑主机与 6 类认证方式抽屉 ===== */
  function openHostModal(hostId) {
    const existing = hostId ? getHost(hostId) : null;
    state.editingHostId = hostId || null;
    state.hostDraft = existing
      ? JSON.parse(JSON.stringify(existing))
      : {
          id: `host-${Date.now()}`,
          name: 'new-edge-node',
          group: '边缘实验室',
          host: '10.88.1.24',
          port: 22,
          user: 'ubuntu',
          authType: 'publickey',
          authChain: ['publickey', 'agent', 'password'],
          proxyJump: '',
          status: 'offline',
          os: 'Ubuntu 24.04 LTS',
          kernel: '6.8.0-49-generic',
          arch: 'x86_64',
          vcpu: 8,
          memTotalGiB: 16,
          uptime: '0d 00h 01m',
          load: '0.18 / 0.14 / 0.10',
          rttMs: 18,
          cipher: 'chacha20-poly1305',
          kex: 'curve25519-sha256',
          x11: { enabled: true, trusted: false, cookieProxy: true, display: 'localhost:10.0', screen: 0 },
          monitor: { enabled: true, intervalSec: 1 },
          remoteRoot: '/home/ubuntu',
          fingerprint: 'SHA256:5kM9nP2rT4vW6xY8zA1bC3dE5fG7hJ9kL2mN4pQ6rS8',
          trustedHost: false,
          banner: ['Connected via rterm · russh 0.49.2', 'X11: Untrusted forwarding ready -> DISPLAY=localhost:10.0'],
          disks: [{ mount: '/', total: '120G', used: '22G', pct: 18, iops: '380' }],
          processes: [
            { pid: 901, user: 'ubuntu', cpu: 2.4, mem: 3.1, cmd: 'sshd' },
            { pid: 1024, user: 'ubuntu', cpu: 1.1, mem: 1.4, cmd: 'systemd' }
          ]
        };

    $('#host-modal-title').textContent = existing ? `编辑主机 · ${existing.name}` : '新建主机连接与认证策略';
    renderHostModalBody();
    $('#modal-host').classList.add('open');
  }

  function renderHostModalBody() {
    const d = state.hostDraft;
    const authEntries = Object.entries(M.AUTH_META);

    let authDetailHtml = '';
    if (d.authType === 'password') {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>SSH 登录密码</label><input class="input" type="password" value="••••••••••••" /></div>
          <div class="field"><label>凭据托管方式</label><select class="select"><option>存入系统密钥链 (推荐)</option><option>仅本次会话内存保留</option></select></div>
        </div>`;
    } else if (d.authType === 'publickey') {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>选择私钥 / Vault 密钥</label><select class="select"><option>ops_ed25519_prod (Encrypted Vault)</option><option>~/.ssh/id_ed25519</option><option>id_ed25519_work</option></select></div>
          <div class="field"><label>私钥口令 (Passphrase)</label><input class="input" type="password" placeholder="已托管于系统密钥链" /></div>
        </div>`;
    } else if (d.authType === 'agent') {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>Agent 探测路径</label><input class="input mono" value="${state.platform === 'windows' ? '\\\\.\\pipe\\openssh-ssh-agent' : '自动 ($SSH_AUTH_SOCK)'}" /></div>
          <div class="field"><label>Agent 转发 (ForwardAgent)</label><select class="select"><option>强制关闭 (推荐最小权限)</option><option>仅此主机临时允许</option></select></div>
        </div>
        <div class="callout warn">安全提示：默认禁用 Agent Forwarding，避免跳板机被入侵后横向借用本机身份。</div>`;
    } else if (d.authType === 'keyboard') {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>质询策略</label><select class="select"><option>连接时弹窗输入 6 位 TOTP</option><option>PAM 多轮交互提示</option></select></div>
          <div class="field"><label>提示语标签</label><input class="input" value="Google Authenticator / Duo" /></div>
        </div>
        <div class="callout info">连接至主机时将通过 russh 异步状态机挂起，弹窗接收一次性动态码并使用 ZeroizeOnDrop 自动擦除内存。</div>`;
    } else if (d.authType === 'certificate') {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>私钥路径</label><input class="input mono" value="~/.ssh/dba_ca_ephemeral" /></div>
          <div class="field"><label>证书路径 (-cert.pub)</label><input class="input mono" value="~/.ssh/dba_ca_ephemeral-cert.pub" /></div>
        </div>
        <div class="callout info">已识别短期 OpenSSH CA 证书，有效期剩余 14h 32m，Principals: dba, readonly。</div>`;
    } else {
      authDetailHtml = `
        <div class="form-grid">
          <div class="field"><label>硬件密钥句柄</label><input class="input mono" value="~/.ssh/id_ed25519_sk" /></div>
          <div class="field"><label>安全要求</label><select class="select"><option>需轻触确认 (User Presence)</option><option>需 PIN + 轻触确认</option></select></div>
        </div>
        <div class="callout info">支持 YubiKey / SoloKey 等 FIDO2 设备（sk-ssh-ed25519@openssh.com），连接时等待硬件轻触信号。</div>`;
    }

    const fallbackChain = [d.authType, ...['agent', 'publickey', 'keyboard', 'password'].filter((t) => t !== d.authType).slice(0, 2)];

    $('#host-modal-body').innerHTML = `
      <div class="form-section-title">基础连接与跳板</div>
      <div class="form-grid-3">
        <div class="field"><label>主机别名</label><input class="input" id="hm-name" value="${esc(d.name)}" /></div>
        <div class="field"><label>端口</label><input class="input mono" id="hm-port" type="number" value="${d.port}" /></div>
        <div class="field"><label>分组</label><input class="input" id="hm-group" value="${esc(d.group)}" /></div>
      </div>
      <div class="form-grid">
        <div class="field"><label>主机地址 / 域名</label><input class="input mono" id="hm-host" value="${esc(d.host)}" /></div>
        <div class="field"><label>用户名</label><input class="input mono" id="hm-user" value="${esc(d.user)}" /></div>
      </div>
      <div class="field">
        <label>ProxyJump 跳板机（可选）</label>
        <select class="select" id="hm-jump">
          <option value="">直连目标主机</option>
          ${state.hosts
            .filter((h) => h.id !== d.id)
            .map((h) => `<option value="${esc(h.id)}" ${d.proxyJump === h.id ? 'selected' : ''}>${esc(h.name)} (${esc(h.host)})</option>`)
            .join('')}
        </select>
      </div>

      <div class="form-section-title" style="margin-top:4px">认证方式（6 类全覆盖 + 回退链）</div>
      <div class="auth-tabs">
        ${authEntries
          .map(
            ([key, meta]) => `
          <button type="button" class="auth-tab-btn ${d.authType === key ? 'active' : ''}" data-auth-pick="${key}">${esc(meta.label)}</button>`
          )
          .join('')}
      </div>
      <div class="auth-detail-box">
        ${authDetailHtml}
        <div class="chain-strip">
          <span>认证回退链：</span>
          ${fallbackChain.map((k, i) => `<span class="badge ${i === 0 ? 'auth' : 'neutral'}">${esc(M.AUTH_META[k].label)}</span>${i < fallbackChain.length - 1 ? '<span>→</span>' : ''}`).join('')}
        </div>
      </div>

      <div class="form-section-title" style="margin-top:4px">X11 图形转发与性能监控</div>
      <div class="auth-detail-box">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <div>
            <div style="font-size:12.5px;font-weight:600">启用 X11 转发</div>
            <div style="font-size:11px;color:var(--color-muted)">使用随机欺骗 Cookie 注册 x11-req，并在本地拦截替换为真实 Xauthority</div>
          </div>
          <button type="button" class="switch x11 ${d.x11.enabled ? 'on' : ''}" id="hm-x11-on"></button>
        </div>
        ${
          d.x11.enabled
            ? `
          <div class="form-grid">
            <div class="field"><label>安全模式</label>
              <select class="select" id="hm-x11-mode">
                <option value="untrusted" ${!d.x11.trusted ? 'selected' : ''}>Untrusted (-X 隔离推荐)</option>
                <option value="trusted" ${d.x11.trusted ? 'selected' : ''}>Trusted (-Y 兼容 GLX)</option>
              </select>
            </div>
            <div class="field"><label>本地 X Server 端点</label>
              <div style="display:flex;gap:6px">
                <input class="input mono" value="${state.platform === 'windows' ? '127.0.0.1:6000' : 'XQuartz :0'}" />
                <button type="button" class="btn" id="hm-probe-x11">探测</button>
              </div>
            </div>
          </div>`
            : ''
        }
      </div>`;

    $('#host-modal-body').querySelectorAll('[data-auth-pick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncDraftInputs();
        d.authType = btn.dataset.authPick;
        renderHostModalBody();
      });
    });

    const sw = $('#hm-x11-on');
    if (sw) {
      sw.addEventListener('click', () => {
        syncDraftInputs();
        d.x11.enabled = !d.x11.enabled;
        renderHostModalBody();
      });
    }
    const modeSel = $('#hm-x11-mode');
    if (modeSel) {
      modeSel.addEventListener('change', (e) => {
        d.x11.trusted = e.target.value === 'trusted';
      });
    }
    const probeBtn = $('#hm-probe-x11');
    if (probeBtn) {
      probeBtn.addEventListener('click', () => {
        toast('已探测到本地 X Server 就绪，Cookie 代理校验通过');
      });
    }
  }

  function syncDraftInputs() {
    const d = state.hostDraft;
    if (!d) return;
    const nameEl = $('#hm-name');
    if (nameEl) d.name = nameEl.value.trim() || d.name;
    const hostEl = $('#hm-host');
    if (hostEl) d.host = hostEl.value.trim() || d.host;
    const portEl = $('#hm-port');
    if (portEl) d.port = Number(portEl.value) || 22;
    const groupEl = $('#hm-group');
    if (groupEl) d.group = groupEl.value.trim() || '默认分组';
    const userEl = $('#hm-user');
    if (userEl) d.user = userEl.value.trim() || 'root';
    const jumpEl = $('#hm-jump');
    if (jumpEl) d.proxyJump = jumpEl.value;
  }

  function saveHostDraft(andConnect) {
    syncDraftInputs();
    const d = state.hostDraft;
    if (!d) return;
    if (state.editingHostId) {
      const idx = state.hosts.findIndex((h) => h.id === state.editingHostId);
      if (idx >= 0) state.hosts[idx] = d;
    } else {
      state.hosts.unshift(d);
      state.remoteCwds[d.id] = d.remoteRoot;
      state.remoteFs[d.id] = { [d.remoteRoot]: [{ name: 'README.md', type: 'file', size: '1.2 KB', bytes: 1228, perms: '-rw-r--r--', mtime: '刚刚' }] };
      state.telemetry[d.id] = M.createTelemetry(d);
      state.terminals[d.id] = {
        cwd: d.remoteRoot,
        lines: d.banner.map((text) => ({ cls: 'banner', text }))
      };
    }
    $('#modal-host').classList.remove('open');
    renderHostList();
    renderTabs();
    toast(`已保存主机配置：${d.name}`);
    if (andConnect) startConnectHandshake(d.id);
  }

  /* ===== 实时 SSH 握手状态机弹窗 ===== */
  function startConnectHandshake(hostId) {
    const host = getHost(hostId);
    if (!host) return;
    clearTimeout(state.hsTimer);
    state.hsCancelled = false;

    const steps = [
      { key: 'tcp', title: host.proxyJump ? `建立 ProxyJump 隧道 (${host.proxyJump} → ${host.host})` : `建立 TCP 连接 (${host.host}:${host.port})`, detail: 'Tokio TcpStream · NoDelay enabled', status: 'pending' },
      { key: 'kex', title: 'SSH-2.0 协议协商与 KEX 密钥交换', detail: `${host.kex} / ${host.cipher}`, status: 'pending' },
      { key: 'hk', title: '验证 HostKey 服务器指纹', detail: host.fingerprint, status: 'pending' },
      { key: 'auth', title: `执行认证 (${M.AUTH_META[host.authType].label})`, detail: `回退链: ${host.authChain.map((k) => M.AUTH_META[k].short).join(' → ')}`, status: 'pending' },
      { key: 'x11', title: host.x11.enabled ? '注册 X11 转发通道 (x11-req)' : '初始化复用子系统通道 (PTY / SFTP / Monitor)', detail: host.x11.enabled ? `注入随机欺骗 MIT-MAGIC-COOKIE-1 (${host.x11.trusted ? 'Trusted' : 'Untrusted'})` : 'russh channel multiplex ready', status: 'pending' }
    ];

    let challengeHtml = '';
    $('#connect-modal-title').textContent = `连接 ${host.name} (${host.user}@${host.host})`;
    $('#modal-connect').classList.add('open');

    const draw = () => {
      $('#connect-modal-body').innerHTML = `
        <div class="hs-list">
          ${steps
            .map(
              (s, i) => `
            <div class="hs-step ${s.status}">
              <span class="hs-icon">${s.status === 'done' ? '✓' : s.status === 'waiting' ? '!' : i + 1}</span>
              <div class="hs-content">
                <div class="hs-title">${esc(s.title)}</div>
                <div class="hs-detail">${esc(s.detail)}</div>
              </div>
            </div>`
            )
            .join('')}
        </div>
        ${challengeHtml}`;
    };

    const finishSuccess = () => {
      if (state.hsCancelled) return;
      steps[4].status = 'done';
      host.status = 'online';
      host.trustedHost = true;
      challengeHtml = '';
      draw();
      state.hsTimer = setTimeout(() => {
        if (state.hsCancelled) return;
        $('#modal-connect').classList.remove('open');
        if (!state.openTabs.includes(host.id)) state.openTabs.push(host.id);
        state.activeTabId = host.id;
        setView('workspace');
        renderAllWorkspace();
        toast(`已成功连接至 ${host.name}`);
      }, 360);
    };

    const runStep = (idx) => {
      if (state.hsCancelled) return;
      if (idx > 0 && steps[idx - 1].status === 'active') steps[idx - 1].status = 'done';
      steps[idx].status = 'active';
      draw();

      if (idx === 2 && !host.trustedHost) {
        steps[idx].status = 'waiting';
        challengeHtml = `
          <div class="challenge-box">
            <strong style="font-size:12.5px;color:var(--color-x11)">首次连接：确认服务器 HostKey 指纹</strong>
            <div class="mono" style="font-size:11px;word-break:break-all">${esc(host.fingerprint)}</div>
            <div style="display:flex;justify-content:flex-end;gap:8px">
              <button class="btn primary sm" id="hs-trust-btn">信任并写入 known_hosts</button>
            </div>
          </div>`;
        draw();
        $('#hs-trust-btn').addEventListener('click', () => {
          host.trustedHost = true;
          challengeHtml = '';
          steps[2].status = 'done';
          runStep(3);
        });
        return;
      }

      if (idx === 3 && (host.authType === 'keyboard' || host.authType === 'password')) {
        steps[idx].status = 'waiting';
        challengeHtml = `
          <div class="challenge-box">
            <strong style="font-size:12.5px;color:var(--color-x11)">Keyboard-Interactive 2FA 动态码质询</strong>
            <div style="display:flex;gap:8px">
              <input class="input mono" id="hs-otp-input" maxlength="6" placeholder="输入 6 位动态码" value="482916" />
              <button class="btn primary" id="hs-otp-submit">验证并继续</button>
            </div>
          </div>`;
        draw();
        $('#hs-otp-submit').addEventListener('click', () => {
          challengeHtml = '';
          steps[3].status = 'done';
          runStep(4);
        });
        return;
      }

      if (idx === 3 && host.authType === 'fido2') {
        steps[idx].status = 'waiting';
        challengeHtml = `
          <div class="challenge-box">
            <strong style="font-size:12.5px;color:var(--color-x11)">等待轻触硬件安全密钥 (YubiKey 5C NFC)</strong>
            <div class="mon-sub">验证 sk-ssh-ed25519@openssh.com User Presence…</div>
            <div style="display:flex;justify-content:flex-end">
              <button class="btn primary sm" id="hs-fido-btn">模拟轻触硬件密钥</button>
            </div>
          </div>`;
        draw();
        $('#hs-fido-btn').addEventListener('click', () => {
          challengeHtml = '';
          steps[3].status = 'done';
          runStep(4);
        });
        return;
      }

      if (idx === 4) {
        state.hsTimer = setTimeout(finishSuccess, 420);
        return;
      }

      state.hsTimer = setTimeout(() => runStep(idx + 1), 360);
    };

    runStep(0);
  }

  /* ===== ⌘K 命令面板 ===== */
  function openCmdK() {
    $('#modal-cmdk').classList.add('open');
    $('#cmdk-input').value = '';
    renderCmdKList('');
    setTimeout(() => $('#cmdk-input').focus(), 20);
  }

  function renderCmdKList(query) {
    const q = query.trim().toLowerCase();
    const actions = [
      ...state.hosts.map((h) => ({ label: `连接主机 · ${h.name}`, tag: M.AUTH_META[h.authType].short, fn: () => startConnectHandshake(h.id) })),
      { label: '启动 X11 图形转发演示 (xclock)', tag: 'X11', fn: () => openX11Window(activeHost(), 'xclock') },
      { label: '切换左右分屏终端', tag: '布局', fn: () => { state.splitOpen = !state.splitOpen; $('#btn-toggle-split').classList.toggle('active', state.splitOpen); renderTerminals(); } },
      { label: '打开密钥与凭据库 (Vault)', tag: '视图', fn: () => setView('vault') },
      { label: '打开 X11 与端口转发', tag: '视图', fn: () => setView('tunnels') },
      { label: '切换深色 / 浅色主题', tag: '外观', fn: () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; applyThemeAndPlatform(); } }
    ].filter((a) => !q || a.label.toLowerCase().includes(q) || a.tag.toLowerCase().includes(q));

    $('#cmdk-list').innerHTML = actions
      .map((a, i) => `<button class="cmdk-item" data-cmdk-idx="${i}"><span class="cmdk-item-left">${esc(a.label)}</span><span class="badge neutral">${esc(a.tag)}</span></button>`)
      .join('');

    $('#cmdk-list').querySelectorAll('[data-cmdk-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('#modal-cmdk').classList.remove('open');
        actions[Number(btn.dataset.cmdkIdx)].fn();
      });
    });
  }

  /* ===== X11 浮窗拖拽 ===== */
  function bindX11Drag() {
    const win = $('#x11-float');
    const handle = $('#x11-float-handle');
    let dragging = false;
    let ox = 0;
    let oy = 0;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const rect = win.getBoundingClientRect();
      ox = e.clientX - rect.left;
      oy = e.clientY - rect.top;
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      win.style.left = `${Math.max(8, Math.min(window.innerWidth - 330, e.clientX - ox))}px`;
      win.style.top = `${Math.max(44, Math.min(window.innerHeight - 120, e.clientY - oy))}px`;
      win.style.right = 'auto';
    });
    window.addEventListener('mouseup', () => { dragging = false; });
  }

  /* ===== 总刷新与事件绑定 ===== */
  function renderAllWorkspace() {
    renderTabs();
    renderHostList();
    renderTerminals();
    renderSftp();
    renderMonitorText();
    drawAllCharts();
  }

  function bindEvents() {
    $$('.rail-btn').forEach((btn) => btn.addEventListener('click', () => setView(btn.dataset.view)));

    $('#btn-new-host').addEventListener('click', () => openHostModal(null));
    $('#btn-sidebar-add').addEventListener('click', () => openHostModal(null));
    $('#btn-cmdk').addEventListener('click', openCmdK);
    $('#cmdk-input').addEventListener('input', (e) => renderCmdKList(e.target.value));

    $('#btn-x11-demo').addEventListener('click', () => {
      const host = activeHost().x11.enabled ? activeHost() : getHost('gpu-a100-node-04');
      openX11Window(host, 'xclock');
    });
    $('#sb-x11').addEventListener('click', () => setView('tunnels'));
    $('#x11-float-close').addEventListener('click', closeX11Float);

    $('#btn-toggle-split').addEventListener('click', () => {
      state.splitOpen = !state.splitOpen;
      $('#btn-toggle-split').classList.toggle('active', state.splitOpen);
      renderTerminals();
    });
    $('#btn-toggle-sftp').addEventListener('click', () => {
      state.sftpOpen = !state.sftpOpen;
      $('#btn-toggle-sftp').classList.toggle('active', state.sftpOpen);
      renderSftp();
    });
    $('#sftp-close').addEventListener('click', () => {
      state.sftpOpen = false;
      $('#btn-toggle-sftp').classList.remove('active');
      renderSftp();
    });
    $('#sftp-maximize').addEventListener('click', () => {
      state.sftpMaximized = !state.sftpMaximized;
      renderSftp();
    });
    $('#btn-toggle-monitor').addEventListener('click', () => {
      state.monitorOpen = !state.monitorOpen;
      $('#btn-toggle-monitor').classList.toggle('active', state.monitorOpen);
      renderMonitorText();
      requestAnimationFrame(drawAllCharts);
    });
    $('#btn-toggle-theme').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      applyThemeAndPlatform();
      if (state.view === 'settings') renderSettings();
    });
    $('#btn-toggle-platform').addEventListener('click', () => {
      state.platform = state.platform === 'macos' ? 'windows' : 'macos';
      applyThemeAndPlatform();
      if (state.view === 'settings') renderSettings();
      toast(`已切换至 ${state.platform === 'macos' ? 'macOS' : 'Windows 11'} 窗框风格`);
    });

    $('#host-search').addEventListener('input', (e) => {
      state.hostQuery = e.target.value;
      renderHostList();
    });
    $$('#host-filters .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        $$('#host-filters .chip').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        state.hostFilter = chip.dataset.filter;
        renderHostList();
      });
    });

    /* SFTP 操作 */
    $('#local-up').addEventListener('click', () => {
      const segs = state.localCwd.split('/').filter(Boolean);
      if (segs.length > 4) {
        segs.pop();
        const next = '/' + segs.join('/');
        if (state.localFs[next]) state.localCwd = next;
        renderSftp();
      }
    });
    $('#remote-up').addEventListener('click', () => {
      const host = activeHost();
      const cur = state.remoteCwds[host.id] || host.remoteRoot;
      const segs = cur.split('/').filter(Boolean);
      if (segs.length > 1) {
        segs.pop();
        const next = '/' + segs.join('/');
        if (state.remoteFs[host.id] && state.remoteFs[host.id][next]) {
          state.remoteCwds[host.id] = next;
          renderSftp();
        }
      }
    });
    $('#sftp-upload').addEventListener('click', () => enqueueTransfer('upload'));
    $('#sftp-download').addEventListener('click', () => enqueueTransfer('download'));
    $('#sftp-new-dir').addEventListener('click', () => {
      const host = activeHost();
      const rCwd = state.remoteCwds[host.id] || host.remoteRoot;
      const name = `exp_${Math.floor(10 + Math.random() * 89)}`;
      state.remoteFs[host.id][rCwd].unshift({ name, type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '刚刚' });
      state.remoteFs[host.id][`${rCwd}/${name}`] = [];
      renderSftp();
      toast(`已在远端新建目录：${name}`);
    });
    $('#sftp-chmod').addEventListener('click', () => {
      const host = activeHost();
      const rCwd = state.remoteCwds[host.id] || host.remoteRoot;
      const target = (state.remoteFs[host.id][rCwd] || []).find((e) => e.name === state.selectedRemote);
      if (!target) return toast('请先选择远端文件');
      target.perms = target.perms === '-rwxr-xr-x' ? '-rw-r--r--' : '-rwxr-xr-x';
      renderSftp();
      toast(`已更新 ${target.name} 权限为 ${target.perms}`);
    });

    /* 监控控制 */
    $$('#mon-interval-seg .interval-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('#mon-interval-seg .interval-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.monitorIntervalSec = Number(btn.dataset.sec);
      });
    });
    $('#mon-pause-btn').addEventListener('click', () => {
      state.monitorPaused = !state.monitorPaused;
      $('#mon-live-dot').className = state.monitorPaused ? 'status-dot busy' : 'status-dot online';
      $('#mon-pause-ico').innerHTML = state.monitorPaused
        ? '<polygon points="7 5 19 12 7 19 7 5"/>'
        : '<path d="M9 5v14M15 5v14"/>';
    });
    $$('.sort-link').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('.sort-link').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.procSort = btn.dataset.sort;
        renderMonitorText();
      });
    });

    /* 弹窗关闭与保存 */
    $$('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => $(`#${btn.dataset.closeModal}`).classList.remove('open'));
    });
    $$('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.remove('open');
      });
    });
    $('#btn-save-host').addEventListener('click', () => saveHostDraft(false));
    $('#btn-save-connect').addEventListener('click', () => saveHostDraft(true));
    $('#connect-cancel-btn').addEventListener('click', () => {
      state.hsCancelled = true;
      clearTimeout(state.hsTimer);
      $('#modal-connect').classList.remove('open');
    });

    /* 快捷键 */
    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openCmdK();
      } else if (e.key === 'Escape') {
        $$('.modal-backdrop.open').forEach((m) => m.classList.remove('open'));
      }
    });
    window.addEventListener('resize', () => drawAllCharts());
    bindX11Drag();
  }

  /* ===== 定时采样、传输推进与时钟步进 ===== */
  let tickCount = 0;
  function startLoops() {
    setInterval(() => {
      tickCount++;
      tickX11Clock();

      /* 推进 SFTP 队列 */
      let queueDirty = false;
      state.transfers.forEach((t) => {
        if (t.status === 'running') {
          t.progress = Math.min(100, t.progress + Math.round(4 + Math.random() * 6));
          t.speedMB = Math.max(12, t.speedMB + (Math.random() - 0.5) * 6.5);
          if (t.progress >= 100) {
            t.status = 'done';
            t.speedMB = 0;
          }
          queueDirty = true;
        }
      });
      if (queueDirty && state.sftpOpen) renderTransferQueue();

      /* 推进性能监控 */
      if (!state.monitorPaused && tickCount % state.monitorIntervalSec === 0) {
        const host = activeHost();
        M.stepTelemetry(state.telemetry[host.id], host);
        if (state.view === 'workspace') {
          renderMonitorText();
          drawAllCharts();
        }
      }
    }, 1000);
  }

  /* ===== 支持 URL 查询参数直接打开指定视图/主题/弹层（方便验收与分享） ===== */
  function applyUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'light' || theme === 'dark') state.theme = theme;
    const platform = params.get('platform');
    if (platform === 'macos' || platform === 'windows') state.platform = platform;
    const view = params.get('view');
    if (['workspace', 'vault', 'tunnels', 'settings'].includes(view)) state.view = view;
    state.pendingModal = params.get('modal') || null;
  }

  /* ===== 启动 ===== */
  applyUrlParams();
  bindEvents();
  applyThemeAndPlatform();
  renderAllWorkspace();
  if (state.view !== 'workspace') setView(state.view);
  if (state.pendingModal === 'host') openHostModal('gpu-a100-node-04');
  if (state.pendingModal === 'connect') startConnectHandshake('arm-jetson-lab');
  if (state.pendingModal === 'x11') openX11Window(getHost('gpu-a100-node-04'), 'xclock');
  if (state.pendingModal === 'cmdk') openCmdK();
  startLoops();
})();
