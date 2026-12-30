import {
  tunnelsList,
  tunnelsRemove,
  tunnelsToggle,
  x11CloseChannel,
  x11ListChannels,
  x11ProbeLocal
} from '../api/tauri';
import type { HostConfig, SessionInfo, TunnelRule, X11ChannelStats, X11ProbeResult } from '../api/types';
import { esc, fmtBytes, showToast } from '../utils';
import { formatSshTunnelCommand } from './TunnelModal';

export interface TunnelsViewOptions {
  getHosts: () => HostConfig[];
  getConnectedHostMap: () => Map<string, SessionInfo>;
  onOpenTunnelModal: (rule: TunnelRule | null) => void;
  onConnectHost: (hostId: string) => Promise<SessionInfo | null>;
  onStatsChanged: (activeTunnels: number) => void;
  onX11Changed: () => void;
}

type TunnelFilter = 'all' | 'active' | 'local' | 'remote' | 'dynamic';

export function mountTunnelsView(root: HTMLElement, opts: TunnelsViewOptions): () => void {
  let disposed = false;
  let filter: TunnelFilter = 'all';
  let probes: X11ProbeResult[] = [];
  let channels: X11ChannelStats[] = [];
  let tunnels: TunnelRule[] = [];
  let togglingIds = new Set<string>();
  let pollTimer: number | null = null;

  const loadData = async (includeProbes: boolean) => {
    const [nextProbes, nextChannels, nextTunnels] = await Promise.all([
      includeProbes ? x11ProbeLocal() : Promise.resolve(probes),
      x11ListChannels(),
      tunnelsList()
    ]);
    if (disposed) return;
    probes = nextProbes;
    channels = nextChannels;
    tunnels = nextTunnels;
    opts.onStatsChanged(tunnels.filter((t) => t.active).length);
    render();
  };

  const toggleRule = async (rule: TunnelRule, enable: boolean) => {
    if (togglingIds.has(rule.id)) return;
    togglingIds.add(rule.id);
    render();

    try {
      let preferredSessionId: string | null = null;
      if (enable) {
        const connectedMap = opts.getConnectedHostMap();
        let session = connectedMap.get(rule.hostId) ?? null;
        if (!session) {
          const host = opts.getHosts().find((h) => h.id === rule.hostId);
          showToast(`正在连接 ${host?.name ?? '目标 SSH 主机'} 以开启隧道…`);
          session = await opts.onConnectHost(rule.hostId);
          if (!session) {
            return;
          }
        }
        preferredSessionId = session.sessionId;
      }

      const updated = await tunnelsToggle(rule.id, enable, preferredSessionId);
      if (enable) {
        const port = updated.actualBindPort ?? updated.bindPort;
        showToast(
          updated.tunnelType === 'dynamic'
            ? `SOCKS5 隧道已开启：${updated.bindHost}:${port}`
            : `SSH 隧道已开启：${updated.bindHost}:${port}`
        );
      } else {
        showToast(`隧道「${rule.name}」已停止`);
      }
    } catch (e) {
      showToast(`切换隧道失败：${String(e)}`);
    } finally {
      togglingIds.delete(rule.id);
      if (!disposed) {
        await loadData(false);
      }
    }
  };

  const copyText = async (text: string, hint: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(hint);
    } catch {
      showToast(text);
    }
  };

  const render = () => {
    if (disposed) return;
    const hosts = opts.getHosts();
    const hostById = new Map(hosts.map((h) => [h.id, h]));
    const connectedMap = opts.getConnectedHostMap();

    const activeCount = tunnels.filter((t) => t.active).length;
    const totalConns = tunnels.reduce((sum, t) => sum + (t.active ? (t.activeConnections ?? 0) : 0), 0);
    const totalBytes = tunnels.reduce((sum, t) => sum + (t.active ? t.bytesForwarded : 0), 0);

    const filteredTunnels = tunnels.filter((t) => {
      if (filter === 'active') return t.active;
      if (filter === 'local' || filter === 'remote' || filter === 'dynamic') return t.tunnelType === filter;
      return true;
    });

    const diagCards = probes
      .map(
        (p) => `
      <div class="diag-card ${p.available ? 'active' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong style="font-size:13px">${esc(p.name)}</strong>
          <span class="badge ${p.available ? 'ok' : 'neutral'}">${esc(p.status)}</span>
        </div>
        <div class="diag-endpoint">${esc(p.endpoint)}</div>
        <div style="font-size:11px;color:var(--color-muted);line-height:1.45">${esc(p.detail)}</div>
      </div>`
      )
      .join('');

    const chRows = channels.length
      ? channels
          .map(
            (c) => `
        <tr>
          <td class="mono">#${c.channelId}</td>
          <td>${esc(c.hostName)}</td>
          <td class="mono">${esc(c.peerAddr)}</td>
          <td class="mono">${esc(c.display)}</td>
          <td><span class="badge ${c.trusted ? 'warn' : 'x11'}">${c.trusted ? 'Trusted -Y' : 'Untrusted -X'}</span></td>
          <td><span class="badge ok">${c.cookieReplaced ? '已替换' : '直通'}</span></td>
          <td class="num">${fmtBytes(c.bytesTx + c.bytesRx)}</td>
          <td style="text-align:right"><button class="btn danger sm" data-kill-sid="${esc(c.sessionId)}" data-kill-cid="${c.channelId}">断开</button></td>
        </tr>`
          )
          .join('')
      : `<tr><td colspan="8" style="text-align:center;color:var(--color-muted);padding:16px">当前无活跃 X11 转发通道。</td></tr>`;

    const tnRows = filteredTunnels.length
      ? filteredTunnels
          .map((t) => {
            const host = hostById.get(t.hostId);
            const online = connectedMap.has(t.hostId);
            const busy = togglingIds.has(t.id);
            const modeLabel =
              t.tunnelType === 'local'
                ? 'Local -L'
                : t.tunnelType === 'remote'
                ? 'Remote -R'
                : 'SOCKS5 -D';
            const displayPort = t.active && t.actualBindPort ? t.actualBindPort : t.bindPort;
            const bindText = `${t.bindHost}:${displayPort === 0 ? '自动' : displayPort}`;
            const endpointCopy =
              t.tunnelType === 'dynamic'
                ? `socks5h://${t.bindHost}:${displayPort}`
                : `${t.bindHost}:${displayPort}`;
            const routeText =
              t.tunnelType === 'dynamic'
                ? `socks5://${bindText} → *`
                : `${bindText} → ${t.targetHost}:${t.targetPort}`;
            const connText = t.active
              ? `${t.activeConnections ?? 0} 连接 · ${fmtBytes(t.bytesForwarded)}`
              : '已停止';

            return `
          <tr>
            <td>
              <div style="display:flex;align-items:center;gap:6px">
                <span style="color:var(--color-text);font-weight:500">${esc(t.name)}</span>
                ${t.autoStart ? `<span class="badge neutral" title="连接该 SSH 主机时自动开启">自启</span>` : ''}
              </div>
            </td>
            <td><span class="tunnel-mode-badge ${t.tunnelType}">${modeLabel}</span></td>
            <td>
              <span class="tunnel-host-cell" title="${host ? esc(`${host.username}@${host.host}:${host.port}`) : ''}">
                <span class="status-dot ${online ? 'online' : 'offline'}"></span>
                <span>${esc(host?.name ?? '已删除主机')}</span>
              </span>
            </td>
            <td>
              <button type="button" class="tunnel-endpoint-btn" data-copy-ep="${esc(endpointCopy)}" title="点击复制入口地址：${esc(endpointCopy)}">
                <span>${esc(routeText)}</span>
              </button>
            </td>
            <td class="num">
              <span class="badge ${t.active ? 'ok' : 'neutral'}">${esc(connText)}</span>
            </td>
            <td style="text-align:right">
              <div class="tunnel-row-actions">
                <button
                  type="button"
                  class="switch ${t.active ? 'on' : ''}"
                  data-tn-toggle="${esc(t.id)}"
                  ${busy ? 'disabled' : ''}
                  title="${t.active ? '停止隧道' : online ? '立即开启隧道' : '自动连接 SSH 主机并开启隧道'}"
                ></button>
                <button type="button" class="btn ghost sm" data-tn-edit="${esc(t.id)}">编辑</button>
                <button type="button" class="btn ghost sm" data-tn-cli="${esc(t.id)}" title="复制等效 OpenSSH 命令">命令</button>
                <button type="button" class="btn ghost sm" data-tn-del="${esc(t.id)}">删除</button>
              </div>
            </td>
          </tr>`;
          })
          .join('')
      : `<tr><td colspan="6" style="text-align:center;color:var(--color-muted);padding:20px">${
          tunnels.length === 0
            ? '暂无 SSH 端口转发隧道。点击右上角「+ 新建隧道」配置 Local (-L)、Remote (-R) 或 Dynamic SOCKS5 (-D) 转发。'
            : '当前筛选条件下无匹配隧道规则。'
        }</td></tr>`;

    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">SSH 端口隧道与 X11 转发</h1>
          <p class="page-desc">基于已复用 SSH 通道开启 Local (-L)、Remote (-R) 与 Dynamic SOCKS5 (-D) 加密隧道，支持自动拉起连接、实时流量与活跃连接监控。</p>
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn" id="tn-refresh-btn">刷新状态</button>
          <button type="button" class="btn primary" id="tn-add-btn">+ 新建隧道</button>
        </div>
      </div>

      <div class="tunnel-kpi-grid">
        <div class="tunnel-kpi-card">
          <span class="tunnel-kpi-label">运行中 SSH 隧道</span>
          <span class="tunnel-kpi-val">${activeCount} <span style="font-size:13px;font-weight:500;color:var(--color-muted)">/ ${tunnels.length}</span></span>
          <span class="tunnel-kpi-sub">${connectedMap.size} 台 SSH 主机在线可用</span>
        </div>
        <div class="tunnel-kpi-card">
          <span class="tunnel-kpi-label">实时活跃转发连接</span>
          <span class="tunnel-kpi-val">${totalConns}</span>
          <span class="tunnel-kpi-sub">会话断开时自动回收全部监听与连接</span>
        </div>
        <div class="tunnel-kpi-card">
          <span class="tunnel-kpi-label">运行中累计转发流量</span>
          <span class="tunnel-kpi-val">${fmtBytes(totalBytes)}</span>
          <span class="tunnel-kpi-sub">每 1.5 秒实时刷新吞吐统计</span>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-card-head tunnel-toolbar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <h3 class="panel-card-title">SSH 端口转发隧道 (${filteredTunnels.length})</h3>
            <div class="tunnel-filter-chips">
              ${(
                [
                  ['all', '全部'],
                  ['active', `运行中 (${activeCount})`],
                  ['local', 'Local -L'],
                  ['remote', 'Remote -R'],
                  ['dynamic', 'SOCKS5 -D']
                ] as [TunnelFilter, string][]
              )
                .map(
                  ([key, label]) =>
                    `<button type="button" class="chip ${filter === key ? 'active' : ''}" data-tn-filter="${key}">${label}</button>`
                )
                .join('')}
            </div>
          </div>
          <button type="button" class="btn primary sm" id="tn-add-btn-inline">+ 新建隧道</button>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>模式</th>
              <th>承载主机</th>
              <th>转发路径（点击复制入口）</th>
              <th style="text-align:right">实时状态 / 流量</th>
              <th style="text-align:right">启停 / 操作</th>
            </tr>
          </thead>
          <tbody>${tnRows}</tbody>
        </table>
      </div>

      <div class="panel-card">
        <div class="panel-card-head"><h3 class="panel-card-title">活跃 X11 转发通道 (${channels.length})</h3><span class="badge x11">默认 Untrusted 隔离模式</span></div>
        <table class="data-table">
          <thead><tr><th>通道</th><th>主机</th><th>来源端点</th><th>DISPLAY</th><th>模式</th><th>Cookie 代理</th><th>流量</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${chRows}</tbody>
        </table>
      </div>

      <div class="diag-grid">${diagCards}</div>`;

    root.querySelector('#tn-refresh-btn')?.addEventListener('click', () => void loadData(true));
    root.querySelector('#tn-add-btn')?.addEventListener('click', () => opts.onOpenTunnelModal(null));
    root.querySelector('#tn-add-btn-inline')?.addEventListener('click', () => opts.onOpenTunnelModal(null));

    root.querySelectorAll<HTMLButtonElement>('[data-tn-filter]').forEach((chip) => {
      chip.addEventListener('click', () => {
        filter = chip.dataset.tnFilter as TunnelFilter;
        render();
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-copy-ep]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ep = btn.dataset.copyEp!;
        void copyText(ep, `已复制隧道入口地址：${ep}`);
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-tn-toggle]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const rule = tunnels.find((t) => t.id === sw.dataset.tnToggle);
        if (!rule) return;
        void toggleRule(rule, !rule.active);
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-tn-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rule = tunnels.find((t) => t.id === btn.dataset.tnEdit);
        if (rule) opts.onOpenTunnelModal(rule);
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-tn-cli]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rule = tunnels.find((t) => t.id === btn.dataset.tnCli);
        if (!rule) return;
        const host = hostById.get(rule.hostId);
        const cmd = formatSshTunnelCommand(rule, host);
        void copyText(cmd, '已复制等效 SSH 隧道命令');
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-tn-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const rule = tunnels.find((t) => t.id === btn.dataset.tnDel);
        if (!rule) return;
        if (!window.confirm(`确认删除隧道规则「${rule.name}」？`)) return;
        await tunnelsRemove(rule.id);
        showToast('隧道规则已删除');
        await loadData(false);
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-kill-cid]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await x11CloseChannel(btn.dataset.killSid!, Number(btn.dataset.killCid));
        opts.onX11Changed();
        await loadData(false);
      });
    });
  };

  void loadData(true);
  pollTimer = window.setInterval(() => {
    if (!disposed) void loadData(false);
  }, 1500);

  return () => {
    disposed = true;
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}
