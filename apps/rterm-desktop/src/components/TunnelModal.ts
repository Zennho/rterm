import { tunnelsAdd, tunnelsRemove } from '../api/tauri';
import type { HostConfig, TunnelRule } from '../api/types';
import { esc, showToast } from '../utils';

interface TunnelPreset {
  label: string;
  name: string;
  tunnelType: TunnelRule['tunnelType'];
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

const TUNNEL_PRESETS: TunnelPreset[] = [
  {
    label: 'MySQL 3306',
    name: 'MySQL 数据库转发',
    tunnelType: 'local',
    bindHost: '127.0.0.1',
    bindPort: 13306,
    targetHost: '127.0.0.1',
    targetPort: 3306
  },
  {
    label: 'PostgreSQL 5432',
    name: 'PostgreSQL 转发',
    tunnelType: 'local',
    bindHost: '127.0.0.1',
    bindPort: 15432,
    targetHost: '127.0.0.1',
    targetPort: 5432
  },
  {
    label: 'Redis 6379',
    name: 'Redis 转发',
    tunnelType: 'local',
    bindHost: '127.0.0.1',
    bindPort: 16379,
    targetHost: '127.0.0.1',
    targetPort: 6379
  },
  {
    label: 'Web 8080→80',
    name: '内网 Web 后台',
    tunnelType: 'local',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    targetHost: '127.0.0.1',
    targetPort: 80
  },
  {
    label: '内网穿透 (-R)',
    name: '暴露本机开发服务',
    tunnelType: 'remote',
    bindHost: '127.0.0.1',
    bindPort: 9000,
    targetHost: '127.0.0.1',
    targetPort: 3000
  },
  {
    label: 'SOCKS5 代理 (-D)',
    name: 'SOCKS5 动态代理',
    tunnelType: 'dynamic',
    bindHost: '127.0.0.1',
    bindPort: 1080,
    targetHost: '*',
    targetPort: 0
  }
];

/** 生成与当前隧道规则等价的标准 OpenSSH 命令行 */
export function formatSshTunnelCommand(rule: TunnelRule, host?: HostConfig): string {
  const bindHost = rule.bindHost.trim() || '127.0.0.1';
  const bindPort = rule.active && rule.actualBindPort ? rule.actualBindPort : rule.bindPort;
  const targetHost = rule.targetHost.trim() || '127.0.0.1';
  const portFlag = host && host.port !== 22 ? ` -p ${host.port}` : '';
  const dest = host ? `${host.username}@${host.host}` : '<user@host>';
  if (rule.tunnelType === 'dynamic') {
    return `ssh -N -D ${bindHost}:${bindPort}${portFlag} ${dest}`;
  }
  const flag = rule.tunnelType === 'remote' ? '-R' : '-L';
  return `ssh -N ${flag} ${bindHost}:${bindPort}:${targetHost}:${rule.targetPort}${portFlag} ${dest}`;
}

function defaultTunnelRule(defaultHostId: string): TunnelRule {
  return {
    id: `tn-${Date.now()}`,
    name: '',
    tunnelType: 'local',
    hostId: defaultHostId,
    bindHost: '127.0.0.1',
    bindPort: 8080,
    targetHost: '127.0.0.1',
    targetPort: 80,
    autoStart: false,
    active: false,
    bytesForwarded: 0,
    activeConnections: 0,
    actualBindPort: null,
    sessionId: null
  };
}

export class TunnelModal {
  private backdrop: HTMLElement;
  private draft: TunnelRule | null = null;
  private hosts: HostConfig[] = [];
  private connectedHostIds = new Set<string>();
  private isEdit = false;
  private onSaved: (rule: TunnelRule, startAfter: boolean) => void;
  private onDeleted: (id: string) => void;

  constructor(
    backdrop: HTMLElement,
    onSaved: (rule: TunnelRule, startAfter: boolean) => void,
    onDeleted: (id: string) => void
  ) {
    this.backdrop = backdrop;
    this.onSaved = onSaved;
    this.onDeleted = onDeleted;
    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });
  }

  public open(
    rule: TunnelRule | null,
    hosts: HostConfig[],
    connectedHostIds: Set<string>,
    preferredHostId?: string
  ): void {
    if (hosts.length === 0) {
      showToast('请先添加至少一台 SSH 主机后再配置隧道');
      return;
    }
    this.hosts = hosts;
    this.connectedHostIds = connectedHostIds;
    this.isEdit = !!rule;

    const fallbackHostId =
      (preferredHostId && hosts.some((h) => h.id === preferredHostId) ? preferredHostId : null) ??
      hosts.find((h) => connectedHostIds.has(h.id))?.id ??
      hosts[0].id;

    this.draft = rule
      ? {
          ...JSON.parse(JSON.stringify(rule)),
          autoStart: Boolean(rule.autoStart)
        }
      : defaultTunnelRule(fallbackHostId);
    this.render();
    this.backdrop.classList.add('open');
  }

  public close(): void {
    this.backdrop.classList.remove('open');
    this.draft = null;
  }

  private syncInputs(): void {
    if (!this.draft) return;
    const val = (id: string) =>
      this.backdrop.querySelector<HTMLInputElement | HTMLSelectElement>(id)?.value ?? '';
    const checked = (id: string) =>
      this.backdrop.querySelector<HTMLInputElement>(id)?.checked ?? false;

    this.draft.name = val('#tm-name').trim();
    this.draft.hostId = val('#tm-host') || this.draft.hostId;
    this.draft.bindHost = val('#tm-bind-host').trim() || '127.0.0.1';
    const bp = Number(val('#tm-bind-port'));
    this.draft.bindPort = Number.isFinite(bp) && bp >= 0 && bp <= 65535 ? Math.floor(bp) : 0;

    if (this.draft.tunnelType === 'dynamic') {
      this.draft.targetHost = '*';
      this.draft.targetPort = 0;
    } else {
      this.draft.targetHost = val('#tm-target-host').trim() || '127.0.0.1';
      const tp = Number(val('#tm-target-port'));
      this.draft.targetPort = Number.isFinite(tp) && tp >= 0 && tp <= 65535 ? Math.floor(tp) : 0;
    }
    this.draft.autoStart = checked('#tm-autostart');
  }

  private updateLivePreview(): void {
    if (!this.draft) return;
    const d = this.draft;
    const host = this.hosts.find((h) => h.id === d.hostId);
    const hostLabel = host ? host.name : 'SSH 主机';
    const bindPortText = d.bindPort === 0 ? '自动' : String(d.bindPort);

    const topoEl = this.backdrop.querySelector<HTMLElement>('#tm-topology');
    if (topoEl) {
      if (d.tunnelType === 'local') {
        topoEl.innerHTML = `
          <span class="tunnel-topo-node">本机 ${esc(d.bindHost)}:${esc(bindPortText)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node ssh">SSH · ${esc(hostLabel)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node">远端可达 ${esc(d.targetHost)}:${d.targetPort || '?'}</span>`;
      } else if (d.tunnelType === 'remote') {
        topoEl.innerHTML = `
          <span class="tunnel-topo-node">远端 ${esc(d.bindHost)}:${esc(bindPortText)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node ssh">SSH · ${esc(hostLabel)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node">本机可达 ${esc(d.targetHost)}:${d.targetPort || '?'}</span>`;
      } else {
        topoEl.innerHTML = `
          <span class="tunnel-topo-node">SOCKS5 ${esc(d.bindHost)}:${esc(bindPortText)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node ssh">SSH · ${esc(hostLabel)}</span>
          <span class="tunnel-topo-arrow">──▶</span>
          <span class="tunnel-topo-node">远端出口任意目标 *:*</span>`;
      }
    }

    const cliEl = this.backdrop.querySelector<HTMLElement>('#tm-cli-text');
    if (cliEl) {
      cliEl.textContent = formatSshTunnelCommand(d, host);
    }
  }

  private render(): void {
    const d = this.draft;
    if (!d) return;
    const isDynamic = d.tunnelType === 'dynamic';
    const isRemote = d.tunnelType === 'remote';
    const selectedHost = this.hosts.find((h) => h.id === d.hostId);
    const hostOnline = this.connectedHostIds.has(d.hostId);

    this.backdrop.innerHTML = `
      <div class="modal-dialog tunnel-modal-card">
        <div class="modal-head">
          <h2 class="modal-title">${this.isEdit ? `编辑 SSH 隧道 · ${esc(d.name)}` : '新建 SSH 端口转发隧道'}</h2>
          <button type="button" class="btn ghost icon" id="tm-close">×</button>
        </div>
        <div class="modal-body">
          <div class="form-section-title">隧道转发模式</div>
          <div class="tunnel-type-cards">
            <button type="button" class="tunnel-type-card ${d.tunnelType === 'local' ? 'active' : ''}" data-tm-type="local">
              <div class="tunnel-type-card-head">
                <span>本地转发</span>
                <span class="tunnel-mode-badge local">-L</span>
              </div>
              <div class="tunnel-type-card-desc">将远端或内网服务映射到本地端口</div>
            </button>
            <button type="button" class="tunnel-type-card ${d.tunnelType === 'remote' ? 'active' : ''}" data-tm-type="remote">
              <div class="tunnel-type-card-head">
                <span>远程转发</span>
                <span class="tunnel-mode-badge remote">-R</span>
              </div>
              <div class="tunnel-type-card-desc">将本地服务反向暴露到远端服务器端口</div>
            </button>
            <button type="button" class="tunnel-type-card ${d.tunnelType === 'dynamic' ? 'active' : ''}" data-tm-type="dynamic">
              <div class="tunnel-type-card-head">
                <span>动态代理</span>
                <span class="tunnel-mode-badge dynamic">-D</span>
              </div>
              <div class="tunnel-type-card-desc">开启本地 RFC 1928 SOCKS5 全局代理</div>
            </button>
          </div>

          ${
            !this.isEdit
              ? `<div class="tunnel-presets">
                  <span style="font-size:11px;color:var(--color-muted)">常用模板：</span>
                  ${TUNNEL_PRESETS.map(
                    (p, idx) =>
                      `<button type="button" class="chip" data-tm-preset="${idx}">${esc(p.label)}</button>`
                  ).join('')}
                </div>`
              : ''
          }

          <div class="tunnel-topology" id="tm-topology"></div>

          <div class="form-grid-2">
            <div class="field">
              <label>隧道名称</label>
              <input class="input" id="tm-name" value="${esc(d.name)}" placeholder="${
                isDynamic ? '例如：生产内网 SOCKS5 代理' : isRemote ? '例如：本地开发服内网穿透' : '例如：访问生产 MySQL'
              }" />
            </div>
            <div class="field">
              <label>承载 SSH 服务器</label>
              <select class="select" id="tm-host">
                ${this.hosts
                  .map((h) => {
                    const online = this.connectedHostIds.has(h.id);
                    return `<option value="${esc(h.id)}" ${h.id === d.hostId ? 'selected' : ''}>${online ? '● ' : '○ '}${esc(h.name)} (${esc(h.username)}@${esc(h.host)}:${h.port})</option>`;
                  })
                  .join('')}
              </select>
            </div>
          </div>

          <div class="form-section-title">${isRemote ? '远端服务器监听端点' : '本机监听端点'}</div>
          <div class="form-grid-2">
            <div class="field">
              <label>${isRemote ? '远端绑定地址' : '本地绑定地址'}</label>
              <input class="input mono" id="tm-bind-host" value="${esc(d.bindHost)}" placeholder="127.0.0.1" spellcheck="false" />
              <div class="tunnel-inline-quick">
                <button type="button" class="chip" data-tm-bind-host="127.0.0.1">仅本机 127.0.0.1</button>
                <button type="button" class="chip" data-tm-bind-host="0.0.0.0">所有网卡 0.0.0.0</button>
              </div>
            </div>
            <div class="field">
              <label>${isRemote ? '远端监听端口（0 = 自动分配）' : '本地监听端口（0 = 自动分配）'}</label>
              <input class="input mono" id="tm-bind-port" type="number" min="0" max="65535" value="${d.bindPort}" />
            </div>
          </div>

          ${
            isDynamic
              ? `<div class="callout info" style="margin-bottom:12px">
                  SOCKS5 动态代理模式无需指定固定目标。启动后可将浏览器、curl 或系统代理指向 <span class="mono">socks5h://${esc(d.bindHost)}:${d.bindPort || '<自动端口>'}</span>，DNS 与流量均经由该 SSH 隧道安全转发。
                </div>`
              : `<div class="form-section-title">${isRemote ? '本地转发目标服务' : '远端转发目标服务'}</div>
                <div class="form-grid-2">
                  <div class="field">
                    <label>${isRemote ? '本地目标主机（可为局域网 IP）' : '远端目标主机（可为 VPC/内网 IP）'}</label>
                    <input class="input mono" id="tm-target-host" value="${esc(d.targetHost)}" placeholder="127.0.0.1 或 10.0.1.50" spellcheck="false" />
                  </div>
                  <div class="field">
                    <label>目标端口</label>
                    <input class="input mono" id="tm-target-port" type="number" min="1" max="65535" value="${d.targetPort}" />
                  </div>
                </div>`
          }

          <div class="field" style="margin-top:4px;margin-bottom:12px">
            <label class="serial-check">
              <input type="checkbox" id="tm-autostart" ${d.autoStart ? 'checked' : ''} />
              <span>连接该 SSH 主机时自动开启此隧道</span>
            </label>
          </div>

          <div class="tunnel-cli-box">
            <span class="tunnel-cli-text" id="tm-cli-text">${esc(formatSshTunnelCommand(d, selectedHost))}</span>
            <button type="button" class="btn ghost sm" id="tm-copy-cli" style="flex-shrink:0">复制命令</button>
          </div>
        </div>
        <div class="modal-foot">
          <div>
            ${
              this.isEdit
                ? `<button type="button" class="btn danger sm" id="tm-delete">删除规则</button>`
                : `<span class="mon-sub">${hostOnline ? '所选主机已在线，可直接开启隧道' : '若主机未连接，「保存并开启」将自动建立 SSH 连接'}</span>`
            }
          </div>
          <div style="display:flex;gap:8px;flex-shrink:0">
            <button type="button" class="btn" id="tm-cancel">取消</button>
            <button type="button" class="btn" id="tm-save">保存</button>
            <button type="button" class="btn primary" id="tm-save-start">保存并开启</button>
          </div>
        </div>
      </div>`;

    this.updateLivePreview();
    this.bindEvents();
  }

  private bindEvents(): void {
    this.backdrop.querySelector('#tm-close')?.addEventListener('click', () => this.close());
    this.backdrop.querySelector('#tm-cancel')?.addEventListener('click', () => this.close());

    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-tm-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.draft) return;
        this.syncInputs();
        const nextType = btn.dataset.tmType as TunnelRule['tunnelType'];
        this.draft.tunnelType = nextType;
        if (nextType === 'dynamic') {
          if (this.draft.bindPort === 8080 || this.draft.bindPort === 9000) this.draft.bindPort = 1080;
          this.draft.targetHost = '*';
          this.draft.targetPort = 0;
        } else {
          if (this.draft.targetHost === '*' || !this.draft.targetHost) this.draft.targetHost = '127.0.0.1';
          if (this.draft.targetPort === 0) this.draft.targetPort = nextType === 'remote' ? 3000 : 80;
          if (this.draft.bindPort === 1080) this.draft.bindPort = nextType === 'remote' ? 9000 : 8080;
        }
        this.render();
      });
    });

    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-tm-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.draft) return;
        this.syncInputs();
        const preset = TUNNEL_PRESETS[Number(btn.dataset.tmPreset)];
        if (!preset) return;
        this.draft.name = preset.name;
        this.draft.tunnelType = preset.tunnelType;
        this.draft.bindHost = preset.bindHost;
        this.draft.bindPort = preset.bindPort;
        this.draft.targetHost = preset.targetHost;
        this.draft.targetPort = preset.targetPort;
        this.render();
      });
    });

    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-tm-bind-host]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = this.backdrop.querySelector<HTMLInputElement>('#tm-bind-host');
        if (input) {
          input.value = btn.dataset.tmBindHost!;
          this.syncInputs();
          this.updateLivePreview();
        }
      });
    });

    for (const sel of ['#tm-name', '#tm-host', '#tm-bind-host', '#tm-bind-port', '#tm-target-host', '#tm-target-port', '#tm-autostart']) {
      this.backdrop.querySelector(sel)?.addEventListener('input', () => {
        this.syncInputs();
        this.updateLivePreview();
      });
      this.backdrop.querySelector(sel)?.addEventListener('change', () => {
        this.syncInputs();
        this.updateLivePreview();
      });
    }

    this.backdrop.querySelector('#tm-copy-cli')?.addEventListener('click', async () => {
      this.syncInputs();
      if (!this.draft) return;
      const host = this.hosts.find((h) => h.id === this.draft!.hostId);
      const cmd = formatSshTunnelCommand(this.draft, host);
      try {
        await navigator.clipboard.writeText(cmd);
        showToast('已复制等效 SSH 隧道命令');
      } catch {
        showToast(cmd);
      }
    });

    this.backdrop.querySelector('#tm-delete')?.addEventListener('click', async () => {
      if (!this.draft) return;
      if (!window.confirm(`确认删除隧道规则「${this.draft.name}」？`)) return;
      try {
        await tunnelsRemove(this.draft.id);
        const id = this.draft.id;
        this.close();
        this.onDeleted(id);
      } catch (e) {
        showToast(`删除隧道失败：${String(e)}`);
      }
    });

    const save = async (startAfter: boolean) => {
      this.syncInputs();
      if (!this.draft) return;
      if (!this.draft.name) {
        const host = this.hosts.find((h) => h.id === this.draft!.hostId);
        const suffix =
          this.draft.tunnelType === 'dynamic'
            ? `SOCKS5:${this.draft.bindPort}`
            : `${this.draft.bindPort}→${this.draft.targetPort}`;
        this.draft.name = `${host?.name ?? 'SSH'} ${suffix}`;
      }
      if (this.draft.tunnelType !== 'dynamic' && (!this.draft.targetHost || this.draft.targetPort <= 0)) {
        showToast('请填写有效的目标主机与目标端口（1–65535）');
        return;
      }
      try {
        const saved = await tunnelsAdd(this.draft);
        this.close();
        this.onSaved(saved, startAfter);
      } catch (e) {
        showToast(`保存隧道规则失败：${String(e)}`);
      }
    };

    this.backdrop.querySelector('#tm-save')?.addEventListener('click', () => void save(false));
    this.backdrop.querySelector('#tm-save-start')?.addEventListener('click', () => void save(true));
  }
}
