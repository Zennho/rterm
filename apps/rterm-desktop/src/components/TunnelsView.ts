import {
  tunnelsAdd,
  tunnelsList,
  tunnelsRemove,
  tunnelsToggle,
  x11CloseChannel,
  x11ListChannels,
  x11ProbeLocal
} from '../api/tauri';
import type { HostConfig, TunnelRule } from '../api/types';
import { esc, fmtBytes, showToast } from '../utils';

export async function renderTunnelsView(
  root: HTMLElement,
  hosts: HostConfig[],
  onX11Changed: () => void
): Promise<void> {
  const [probes, channels, tunnels] = await Promise.all([
    x11ProbeLocal(),
    x11ListChannels(),
    tunnelsList()
  ]);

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
    : `<tr><td colspan="8" style="text-align:center;color:var(--color-muted);padding:18px">当前无活跃 X11 转发通道。</td></tr>`;

  const tnRows = tunnels.length
    ? tunnels
        .map((t) => {
          const modeLabel = t.tunnelType === 'local' ? 'Local (-L)' : t.tunnelType === 'remote' ? 'Remote (-R)' : 'Dynamic (-D)';
          return `
        <tr>
          <td style="color:var(--color-text);font-weight:500">${esc(t.name)}</td>
          <td><span class="badge neutral">${modeLabel}</span></td>
          <td class="mono">${esc(t.bindHost)}:${t.bindPort} → ${esc(t.targetHost)}:${t.targetPort}</td>
          <td class="num">${fmtBytes(t.bytesForwarded)}</td>
          <td style="text-align:right;display:flex;justify-content:flex-end;align-items:center;gap:8px">
            <button class="switch ${t.active ? 'on' : ''}" data-tn-toggle="${esc(t.id)}" data-tn-active="${t.active ? '1' : '0'}"></button>
            <button class="btn ghost sm" data-tn-del="${esc(t.id)}">删除</button>
          </td>
        </tr>`;
        })
        .join('')
    : `<tr><td colspan="5" style="text-align:center;color:var(--color-muted);padding:18px">暂无端口转发规则。</td></tr>`;

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">X11 转发与端口隧道</h1>
        <p class="page-desc">实时管理三平台 X Server 探测、MIT-MAGIC-COOKIE-1 隔离通道及 Local / Remote / Dynamic SOCKS5 转发规则。</p>
      </div>
      <button class="btn" id="tn-refresh-btn">刷新探测</button>
    </div>

    <div class="diag-grid">${diagCards}</div>

    <div class="panel-card">
      <div class="panel-card-head"><h3 class="panel-card-title">活跃 X11 转发通道 (${channels.length})</h3><span class="badge x11">默认 Untrusted 隔离模式</span></div>
      <table class="data-table">
        <thead><tr><th>通道</th><th>主机</th><th>来源端点</th><th>DISPLAY</th><th>模式</th><th>Cookie 代理</th><th>流量</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${chRows}</tbody>
      </table>
    </div>

    <div class="panel-card">
      <div class="panel-card-head">
        <h3 class="panel-card-title">端口转发规则</h3>
        <button class="btn primary sm" id="tn-add-btn">+ 新建规则</button>
      </div>
      <table class="data-table">
        <thead><tr><th>名称</th><th>模式</th><th>映射路径</th><th>累计流量</th><th style="text-align:right">启停 / 操作</th></tr></thead>
        <tbody>${tnRows}</tbody>
      </table>
    </div>`;

  root.querySelector('#tn-refresh-btn')?.addEventListener('click', () => void renderTunnelsView(root, hosts, onX11Changed));

  root.querySelectorAll<HTMLButtonElement>('[data-kill-cid]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await x11CloseChannel(btn.dataset.killSid!, Number(btn.dataset.killCid));
      onX11Changed();
      await renderTunnelsView(root, hosts, onX11Changed);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-tn-toggle]').forEach((sw) => {
    sw.addEventListener('click', async () => {
      const enable = sw.dataset.tnActive !== '1';
      try {
        await tunnelsToggle(sw.dataset.tnToggle!, enable);
        showToast(enable ? '隧道已启动' : '隧道已停止');
      } catch (e) {
        showToast(`切换隧道失败：${String(e)}`);
      }
      await renderTunnelsView(root, hosts, onX11Changed);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-tn-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await tunnelsRemove(btn.dataset.tnDel!);
      await renderTunnelsView(root, hosts, onX11Changed);
    });
  });

  root.querySelector('#tn-add-btn')?.addEventListener('click', async () => {
    if (hosts.length === 0) {
      showToast('请先添加至少一台 SSH 主机');
      return;
    }
    const name = window.prompt('隧道名称：', '本地端口转发');
    if (!name) return;
    const typeInput = (window.prompt('类型：local / remote / dynamic', 'local') ?? 'local').trim().toLowerCase();
    const tunnelType: TunnelRule['tunnelType'] =
      typeInput === 'remote' ? 'remote' : typeInput === 'dynamic' ? 'dynamic' : 'local';
    const bindPort = Number(window.prompt('绑定端口：', tunnelType === 'dynamic' ? '1080' : '8080')) || 8080;
    const targetPort = tunnelType === 'dynamic' ? 0 : Number(window.prompt('目标端口：', '80')) || 80;
    const rule: TunnelRule = {
      id: `tn-${Date.now()}`,
      name,
      tunnelType,
      hostId: hosts[0].id,
      bindHost: '127.0.0.1',
      bindPort,
      targetHost: tunnelType === 'dynamic' ? '*' : '127.0.0.1',
      targetPort,
      active: false,
      bytesForwarded: 0
    };
    await tunnelsAdd(rule);
    await renderTunnelsView(root, hosts, onX11Changed);
    showToast('已保存隧道规则（请先连接对应主机后再开启）');
  });
}
