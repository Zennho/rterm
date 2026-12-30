import {
  deleteHost,
  hostClearPassword,
  hostHasSavedPassword,
  hostSetPassword,
  saveHost,
  x11ProbeLocal
} from '../api/tauri';
import type { AuthMethod, HostConfig } from '../api/types';
import { esc, showToast } from '../utils';

const AUTH_OPTIONS: { type: AuthMethod['type']; label: string }[] = [
  { type: 'password', label: 'Password' },
  { type: 'publicKey', label: 'PublicKey' },
  { type: 'sshAgent', label: 'SSH Agent' },
  { type: 'keyboardInteractive', label: '2FA / PAM' },
  { type: 'openSshCertificate', label: 'OpenSSH Cert' },
  { type: 'hardwareKeyFido2', label: 'FIDO2 / SK' }
];

function defaultAuthMethod(type: AuthMethod['type']): AuthMethod {
  switch (type) {
    case 'password':
      return { type: 'password', credentialRef: null, saveToKeyring: true };
    case 'publicKey':
      return { type: 'publicKey', keyId: null, keyPath: '~/.ssh/id_ed25519', hasPassphrase: false };
    case 'sshAgent':
      return { type: 'sshAgent', socketOverride: null, allowAgentForwarding: false };
    case 'keyboardInteractive':
      return { type: 'keyboardInteractive', label: '2FA / PAM', autoOtpRef: null };
    case 'openSshCertificate':
      return {
        type: 'openSshCertificate',
        privateKeyPath: '~/.ssh/id_ed25519',
        certificatePath: '~/.ssh/id_ed25519-cert.pub',
        expectedPrincipals: []
      };
    case 'hardwareKeyFido2':
      return { type: 'hardwareKeyFido2', handlePath: '~/.ssh/id_ed25519_sk', requirePin: false, residentKey: false };
  }
}

export function createDefaultHostConfig(): HostConfig {
  return {
    id: `host-${Date.now()}`,
    name: '',
    group: '默认分组',
    host: '',
    port: 22,
    username: 'root',
    authChain: {
      methods: [defaultAuthMethod('sshAgent'), defaultAuthMethod('password')],
      stopOnCancel: true
    },
    proxyJump: null,
    x11: {
      enabled: false,
      trusted: false,
      cookieProxy: true,
      screenNumber: 0,
      localDisplayOverride: null,
      untrustedTimeoutSecs: 1200
    },
    monitor: { enabled: true, intervalSecs: 2 },
    remoteRoot: null,
    keepaliveSecs: 30
  };
}

export interface HostFormCallbacks {
  onCancel: () => void;
  onSaved: (host: HostConfig, connectAfter: boolean) => void;
  onDeleted: (hostId: string) => void;
}

/** 可复用的 SSH 主机配置表单控制器（供编辑弹层与统一新建连接弹层共用） */
export class HostFormController {
  private draft: HostConfig | null = null;
  private draftPassword = '';
  private hasSavedPassword = false;
  private openSeq = 0;
  private isEdit = false;
  private allHosts: HostConfig[] = [];
  private bodyEl: HTMLElement | null = null;
  private footEl: HTMLElement | null = null;
  private callbacks: HostFormCallbacks;

  constructor(callbacks: HostFormCallbacks) {
    this.callbacks = callbacks;
  }

  public prepare(host: HostConfig | null, allHosts: HostConfig[]): void {
    this.allHosts = allHosts;
    this.isEdit = !!host;
    this.draftPassword = '';
    this.hasSavedPassword = false;
    this.openSeq++;
    this.draft = host ? JSON.parse(JSON.stringify(host)) : createDefaultHostConfig();
  }

  public updateHosts(allHosts: HostConfig[]): void {
    this.allHosts = allHosts;
  }

  public mount(bodyEl: HTMLElement, footEl: HTMLElement): void {
    this.bodyEl = bodyEl;
    this.footEl = footEl;
    this.render();

    if (this.isEdit && this.draft) {
      const targetId = this.draft.id;
      const seq = this.openSeq;
      void hostHasSavedPassword(targetId)
        .then((saved) => {
          if (seq !== this.openSeq || this.draft?.id !== targetId) return;
          this.hasSavedPassword = saved;
          this.syncInputs();
          this.render();
        })
        .catch(() => {});
    }
  }

  public unmount(): void {
    this.syncInputs();
    this.bodyEl = null;
    this.footEl = null;
  }

  public reset(): void {
    this.openSeq++;
    this.draft = null;
    this.draftPassword = '';
    this.hasSavedPassword = false;
    this.bodyEl = null;
    this.footEl = null;
  }

  public hasDraft(): boolean {
    return this.draft !== null;
  }

  public getDraftName(): string {
    return this.draft?.name ?? '';
  }

  public syncInputs(): void {
    if (!this.draft || !this.bodyEl) return;
    const val = (id: string) =>
      this.bodyEl?.querySelector<HTMLInputElement | HTMLSelectElement>(id)?.value ?? '';
    const hostEl = this.bodyEl.querySelector<HTMLInputElement>('#hm-host');
    if (!hostEl) return;

    this.draft.host = hostEl.value.trim();
    this.draft.name = val('#hm-name').trim() || this.draft.host;
    this.draft.port = Number(val('#hm-port')) || 22;
    this.draft.group = val('#hm-group').trim() || '默认分组';
    this.draft.username = val('#hm-user').trim() || 'root';
    this.draft.proxyJump = val('#hm-jump') || null;
    this.draft.remoteRoot = val('#hm-root').trim() || null;

    const primary = this.draft.authChain.methods[0];
    if (primary?.type === 'publicKey') {
      primary.keyPath = val('#hm-key-path').trim() || primary.keyPath;
    } else if (primary?.type === 'sshAgent') {
      primary.socketOverride = val('#hm-agent-sock').trim() || null;
    } else if (primary?.type === 'openSshCertificate') {
      primary.privateKeyPath = val('#hm-cert-key').trim() || primary.privateKeyPath;
      primary.certificatePath = val('#hm-cert-pub').trim() || primary.certificatePath;
    } else if (primary?.type === 'hardwareKeyFido2') {
      primary.handlePath = val('#hm-fido-path').trim() || primary.handlePath;
    }

    const pwdInput = this.bodyEl.querySelector<HTMLInputElement>('#hm-password');
    if (pwdInput) this.draftPassword = pwdInput.value;

    const disp = this.bodyEl.querySelector<HTMLInputElement>('#hm-x11-display');
    if (disp) this.draft.x11.localDisplayOverride = disp.value.trim() || null;
    const xmode = this.bodyEl.querySelector<HTMLSelectElement>('#hm-x11-mode');
    if (xmode) this.draft.x11.trusted = xmode.value === 'trusted';
  }

  private renderAuthDetail(m: AuthMethod): string {
    switch (m.type) {
      case 'password': {
        const pwdPlaceholder = this.hasSavedPassword
          ? '已保存本地加密密码，留空保持不变，输入新密码可覆盖'
          : '可选，留空则在首次连接时输入并自动记住';
        return `
          <div class="field">
            <label style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <span>SSH 登录密码</span>
              ${this.isEdit && this.hasSavedPassword ? '<span class="badge ok">已记住密码</span>' : ''}
            </label>
            <input class="input" id="hm-password" type="password" value="${esc(this.draftPassword)}" placeholder="${esc(pwdPlaceholder)}" autocomplete="new-password" />
          </div>
          ${
            this.isEdit && this.hasSavedPassword
              ? `<div style="display:flex;justify-content:flex-end">
                  <button type="button" class="btn danger sm" id="hm-clear-password">清除已保存密码</button>
                </div>`
              : ''
          }
          <div class="callout info">密码将使用 AES-256-GCM 加密保存在 rterm 本地应用目录中（不调用系统钥匙串），首次输入后下次连接自动登录。</div>`;
      }
      case 'publicKey':
        return `<div class="field"><label>私钥文件路径</label><input class="input mono" id="hm-key-path" value="${esc(m.keyPath)}" /></div>`;
      case 'sshAgent':
        return `
          <div class="field"><label>自定义 SSH Agent 套接字（留空自动探测）</label><input class="input mono" id="hm-agent-sock" value="${esc(m.socketOverride ?? '')}" placeholder="自动探测 SSH_AUTH_SOCK / Named Pipe" /></div>
          <div class="callout warn">默认禁用 Agent Forwarding，防止跳板机侧滥用本机身份。</div>`;
      case 'keyboardInteractive':
        return `<div class="callout info">连接时通过 russh 异步状态机挂起并弹窗接收多轮 PAM / TOTP 动态码应答。</div>`;
      case 'openSshCertificate':
        return `
          <div class="form-grid">
            <div class="field"><label>私钥路径</label><input class="input mono" id="hm-cert-key" value="${esc(m.privateKeyPath)}" /></div>
            <div class="field"><label>CA 证书路径 (-cert.pub)</label><input class="input mono" id="hm-cert-pub" value="${esc(m.certificatePath)}" /></div>
          </div>`;
      case 'hardwareKeyFido2':
        return `
          <div class="field"><label>FIDO2 / SK 句柄路径</label><input class="input mono" id="hm-fido-path" value="${esc(m.handlePath)}" /></div>
          <div class="callout info">通过本机 SSH Agent / 硬件设备完成 sk-ssh-ed25519@openssh.com 触摸签名验证。</div>`;
    }
  }

  public render(): void {
    const d = this.draft;
    const body = this.bodyEl;
    const foot = this.footEl;
    if (!d || !body || !foot) return;
    const primary = d.authChain.methods[0] ?? defaultAuthMethod('password');

    body.innerHTML = `
      <div class="form-section-title">基础连接与跳板</div>
      <div class="form-grid-3">
        <div class="field"><label>主机别名</label><input class="input" id="hm-name" value="${esc(d.name)}" placeholder="例如 prod-k8s-01" /></div>
        <div class="field"><label>端口</label><input class="input mono" id="hm-port" type="number" value="${d.port}" /></div>
        <div class="field"><label>分组</label><input class="input" id="hm-group" value="${esc(d.group)}" /></div>
      </div>
      <div class="form-grid">
        <div class="field"><label>主机地址 / 域名</label><input class="input mono" id="hm-host" value="${esc(d.host)}" placeholder="192.168.1.10" /></div>
        <div class="field"><label>用户名</label><input class="input mono" id="hm-user" value="${esc(d.username)}" /></div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>ProxyJump 跳板机</label>
          <select class="select" id="hm-jump">
            <option value="">直连目标主机</option>
            ${this.allHosts
              .filter((h) => h.id !== d.id)
              .map((h) => `<option value="${esc(h.id)}" ${d.proxyJump === h.id ? 'selected' : ''}>${esc(h.name)} (${esc(h.host)})</option>`)
              .join('')}
          </select>
        </div>
        <div class="field"><label>默认远端目录</label><input class="input mono" id="hm-root" value="${esc(d.remoteRoot ?? '')}" placeholder="留空使用用户主目录" /></div>
      </div>

      <div class="form-section-title">首选认证方式（失败自动回退至 Password）</div>
      <div class="auth-tabs">
        ${AUTH_OPTIONS.map((o) => `<button type="button" class="auth-tab-btn ${primary.type === o.type ? 'active' : ''}" data-pick-auth="${o.type}">${o.label}</button>`).join('')}
      </div>
      <div class="auth-detail-box">${this.renderAuthDetail(primary)}</div>

      <div class="form-section-title">X11 图形转发</div>
      <div class="auth-detail-box">
        <div style="display:flex;align-items:center;justify-content:space-between">
          <div>
            <div style="font-size:12.5px;font-weight:600">启用 X11 转发</div>
            <div style="font-size:11px;color:var(--color-muted)">启用后，在远端运行图形程序即可直接弹出本地窗口</div>
          </div>
          <button type="button" class="switch x11 ${d.x11.enabled ? 'on' : ''}" id="hm-x11-switch"></button>
        </div>
        ${
          d.x11.enabled
            ? `<div class="form-grid">
                <div class="field"><label>安全模式</label>
                  <select class="select" id="hm-x11-mode">
                    <option value="untrusted" ${!d.x11.trusted ? 'selected' : ''}>Untrusted (-X 隔离推荐)</option>
                    <option value="trusted" ${d.x11.trusted ? 'selected' : ''}>Trusted (-Y 兼容 GLX)</option>
                  </select>
                </div>
                <div class="field"><label>覆盖本地 DISPLAY（可选）</label>
                  <div style="display:flex;gap:6px">
                    <input class="input mono" id="hm-x11-display" value="${esc(d.x11.localDisplayOverride ?? '')}" placeholder="自动探测" />
                    <button type="button" class="btn" id="hm-x11-probe">探测</button>
                  </div>
                </div>
              </div>`
            : ''
        }
      </div>`;

    foot.innerHTML = `
      <div>${this.isEdit ? `<button class="btn danger sm" id="hm-delete">删除主机</button>` : `<span class="mon-sub">凭据 AES-256-GCM 加密保存于本地应用目录</span>`}</div>
      <div style="display:flex;gap:8px;flex-shrink:0">
        <button class="btn" id="hm-cancel">取消</button>
        <button class="btn" id="hm-save">保存</button>
        <button class="btn primary" id="hm-save-connect">保存并连接</button>
      </div>`;

    foot.querySelector('#hm-cancel')?.addEventListener('click', () => this.callbacks.onCancel());

    body.querySelectorAll<HTMLButtonElement>('[data-pick-auth]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.draft) return;
        this.syncInputs();
        const t = btn.dataset.pickAuth as AuthMethod['type'];
        const methods: AuthMethod[] = [defaultAuthMethod(t)];
        if (t !== 'password') methods.push(defaultAuthMethod('password'));
        this.draft.authChain.methods = methods;
        this.render();
      });
    });

    body.querySelector('#hm-x11-switch')?.addEventListener('click', () => {
      if (!this.draft) return;
      this.syncInputs();
      this.draft.x11.enabled = !this.draft.x11.enabled;
      this.render();
    });

    body.querySelector('#hm-clear-password')?.addEventListener('click', async () => {
      if (!this.draft) return;
      try {
        await hostClearPassword(this.draft.id);
        this.hasSavedPassword = false;
        this.syncInputs();
        this.render();
        showToast('已清除该主机的本地保存密码');
      } catch (e) {
        showToast(`清除密码失败：${String(e)}`);
      }
    });

    body.querySelector('#hm-x11-probe')?.addEventListener('click', async () => {
      const list = await x11ProbeLocal();
      const ok = list.find((p) => p.available);
      showToast(ok ? `已检测到本地 X Server：${ok.endpoint}` : '未检测到本地 X Server，请确认已启动 XQuartz / VcXsrv');
    });

    const handleSave = async (connectAfter: boolean) => {
      if (!this.draft) return;
      this.syncInputs();
      if (!this.draft.host) {
        showToast('请输入主机地址或域名');
        return;
      }
      try {
        const saved = await saveHost(this.draft);
        if (this.draftPassword.length > 0) {
          await hostSetPassword(saved.id, this.draftPassword);
          this.draftPassword = '';
        }
        this.callbacks.onSaved(saved, connectAfter);
      } catch (e) {
        showToast(`保存主机失败：${String(e)}`);
      }
    };

    foot.querySelector('#hm-save')?.addEventListener('click', () => void handleSave(false));
    foot.querySelector('#hm-save-connect')?.addEventListener('click', () => void handleSave(true));
    foot.querySelector('#hm-delete')?.addEventListener('click', async () => {
      if (!this.draft) return;
      if (!window.confirm(`确认删除主机 ${this.draft.name}？`)) return;
      await deleteHost(this.draft.id);
      this.callbacks.onDeleted(this.draft.id);
    });
  }
}

/** 独立 SSH 主机编辑弹层 */
export class HostModal {
  private backdrop: HTMLElement;
  private form: HostFormController;

  constructor(
    backdrop: HTMLElement,
    onSaved: (host: HostConfig, connectAfter: boolean) => void,
    onDeleted: (hostId: string) => void
  ) {
    this.backdrop = backdrop;
    this.form = new HostFormController({
      onCancel: () => this.close(),
      onSaved: (saved, connectAfter) => {
        this.close();
        onSaved(saved, connectAfter);
      },
      onDeleted: (deletedId) => {
        this.close();
        onDeleted(deletedId);
      }
    });
    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });
  }

  public open(host: HostConfig | null, allHosts: HostConfig[]): void {
    this.form.prepare(host, allHosts);
    const title = host ? `编辑主机 · ${esc(this.form.getDraftName())}` : '新建 SSH 主机连接';
    this.backdrop.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-head">
          <h2 class="modal-title">${title}</h2>
          <button class="btn ghost icon" id="hm-close">×</button>
        </div>
        <div class="modal-body" id="hm-body"></div>
        <div class="modal-foot" id="hm-foot"></div>
      </div>`;
    this.backdrop.querySelector('#hm-close')?.addEventListener('click', () => this.close());
    this.form.mount(
      this.backdrop.querySelector('#hm-body')!,
      this.backdrop.querySelector('#hm-foot')!
    );
    this.backdrop.classList.add('open');
  }

  public close(): void {
    this.backdrop.classList.remove('open');
    this.form.reset();
  }
}
