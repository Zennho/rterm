import type { HostConfig, LocalShellInfo, SerialProfile } from '../api/types';
import { esc } from '../utils';
import { HostFormController } from './HostModal';
import { SerialFormController } from './SerialModal';

export type ConnectionKind = 'ssh' | 'local' | 'serial';

export interface ConnectionModalOptions {
  getHosts: () => HostConfig[];
  getLocalShells: () => LocalShellInfo[];
  onHostSaved: (host: HostConfig, connectAfter: boolean) => void;
  onSerialSaved: (profile: SerialProfile, connectAfter: boolean) => void;
  onOpenLocal: (shellPath: string | null, cwd: string | null) => void;
}

const KIND_TABS: { kind: ConnectionKind; label: string; hint: string; icon: string }[] = [
  {
    kind: 'ssh',
    label: 'SSH 主机',
    hint: '远程加密终端 · SFTP · 可选 X11',
    icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>'
  },
  {
    kind: 'local',
    label: '本地终端',
    hint: '本机 PTY Shell',
    icon: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'
  },
  {
    kind: 'serial',
    label: '串口终端',
    hint: 'RS-232 / USB-TTL',
    icon: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>'
  }
];

/** 统一新建连接弹层：集中创建 SSH 主机、本地终端与串口连接 */
export class ConnectionModal {
  private backdrop: HTMLElement;
  private opts: ConnectionModalOptions;
  private kind: ConnectionKind = 'ssh';
  private selectedShellPath = '';
  private localCwdDraft = '';
  private isOpen = false;

  private hostForm: HostFormController;
  private serialForm: SerialFormController;

  constructor(backdrop: HTMLElement, opts: ConnectionModalOptions) {
    this.backdrop = backdrop;
    this.opts = opts;

    this.hostForm = new HostFormController({
      onCancel: () => this.close(),
      onSaved: (saved, connectAfter) => {
        this.close();
        this.opts.onHostSaved(saved, connectAfter);
      },
      onDeleted: () => {
        this.close();
      }
    });

    this.serialForm = new SerialFormController({
      onCancel: () => this.close(),
      onSaved: (saved, connectAfter) => {
        this.close();
        this.opts.onSerialSaved(saved, connectAfter);
      },
      onDeleted: () => {
        this.close();
      }
    });

    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });
  }

  public open(initialKind?: ConnectionKind): void {
    if (initialKind) {
      this.kind = initialKind;
    }
    const shells = this.opts.getLocalShells();
    const defaultShell = shells.find((s) => s.isDefault) ?? shells[0];
    this.selectedShellPath = defaultShell?.path ?? '';
    this.localCwdDraft = '';

    this.hostForm.reset();
    this.serialForm.reset();
    this.isOpen = true;
    this.renderShell();
    this.mountActiveKind();
    this.backdrop.classList.add('open');
  }

  public close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.backdrop.classList.remove('open');
    this.hostForm.reset();
    this.serialForm.reset();
    this.localCwdDraft = '';
  }

  public getIsOpen(): boolean {
    return this.isOpen;
  }

  private renderShell(): void {
    this.backdrop.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-head">
          <h2 class="modal-title">新建连接</h2>
          <button type="button" class="btn ghost icon" id="cm-close">×</button>
        </div>
        <div class="conn-type-bar" role="tablist" aria-label="连接类型">
          ${KIND_TABS.map(
            (t) => `
            <button type="button" class="conn-type-tab ${this.kind === t.kind ? 'active' : ''}" role="tab" aria-selected="${this.kind === t.kind ? 'true' : 'false'}" data-conn-kind="${t.kind}">
              <svg class="ico ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${t.icon}</svg>
              <span class="conn-type-text">
                <span class="conn-type-label">${esc(t.label)}</span>
                <span class="conn-type-hint">${esc(t.hint)}</span>
              </span>
            </button>`
          ).join('')}
        </div>
        <div class="modal-body" id="cm-body"></div>
        <div class="modal-foot" id="cm-foot"></div>
      </div>`;

    this.backdrop.querySelector('#cm-close')?.addEventListener('click', () => this.close());
    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-conn-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextKind = btn.dataset.connKind as ConnectionKind;
        if (nextKind === this.kind) return;
        this.unmountActiveKind();
        this.kind = nextKind;
        this.backdrop.querySelectorAll<HTMLButtonElement>('[data-conn-kind]').forEach((b) => {
          const active = b.dataset.connKind === nextKind;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', active ? 'true' : 'false');
        });
        this.mountActiveKind();
      });
    });
  }

  private unmountActiveKind(): void {
    if (this.kind === 'ssh') {
      this.hostForm.unmount();
    } else if (this.kind === 'serial') {
      this.serialForm.unmount();
    } else if (this.kind === 'local') {
      const cwdEl = this.backdrop.querySelector<HTMLInputElement>('#cm-local-cwd');
      if (cwdEl) this.localCwdDraft = cwdEl.value.trim();
    }
  }

  private mountActiveKind(): void {
    const body = this.backdrop.querySelector<HTMLElement>('#cm-body');
    const foot = this.backdrop.querySelector<HTMLElement>('#cm-foot');
    if (!body || !foot) return;

    if (this.kind === 'ssh') {
      if (!this.hostForm.hasDraft()) {
        this.hostForm.prepare(null, this.opts.getHosts());
      } else {
        this.hostForm.updateHosts(this.opts.getHosts());
      }
      this.hostForm.mount(body, foot);
      return;
    }

    if (this.kind === 'serial') {
      if (!this.serialForm.hasDraft()) {
        this.serialForm.prepare(null);
      }
      this.serialForm.mount(body, foot);
      return;
    }

    this.renderLocalForm(body, foot);
  }

  private renderLocalForm(body: HTMLElement, foot: HTMLElement): void {
    const shells = this.opts.getLocalShells();
    const shellListHtml =
      shells.length > 0
        ? `<div class="local-shell-grid">
            ${shells
              .map((s) => {
                const selected = s.path === this.selectedShellPath;
                return `
                  <button type="button" class="local-shell-card ${selected ? 'active' : ''}" data-pick-shell="${esc(s.path)}">
                    <div class="local-shell-card-top">
                      <span class="local-shell-name">${esc(s.name)}</span>
                      ${s.isDefault ? '<span class="badge ok">默认</span>' : ''}
                    </div>
                    <div class="local-shell-path mono">${esc(s.path)}</div>
                  </button>`;
              })
              .join('')}
          </div>`
        : `<div class="callout info">未检测到自定义 Shell 列表，打开时将自动使用系统默认 Shell。</div>`;

    body.innerHTML = `
      <div class="form-section-title">选择本机 Shell</div>
      ${shellListHtml}
      <div class="form-section-title" style="margin-top:4px">启动选项</div>
      <div class="field">
        <label>初始工作目录（可选）</label>
        <input class="input mono" id="cm-local-cwd" value="${esc(this.localCwdDraft)}" placeholder="留空使用用户主目录" spellcheck="false" />
      </div>
      <div class="callout info">本地终端运行在原生 PTY 会话中，支持目录自动跟踪与一键同步 SFTP 本地目录。</div>`;

    foot.innerHTML = `
      <span class="mon-sub">基于 portable-pty 跨平台原生终端</span>
      <div style="display:flex;gap:8px;flex-shrink:0">
        <button type="button" class="btn" id="cm-local-cancel">取消</button>
        <button type="button" class="btn primary" id="cm-local-open">打开本地终端</button>
      </div>`;

    body.querySelectorAll<HTMLButtonElement>('[data-pick-shell]').forEach((card) => {
      card.addEventListener('click', () => {
        this.selectedShellPath = card.dataset.pickShell ?? '';
        body.querySelectorAll<HTMLButtonElement>('[data-pick-shell]').forEach((c) => {
          c.classList.toggle('active', c.dataset.pickShell === this.selectedShellPath);
        });
      });
    });

    const launch = () => {
      const cwdEl = body.querySelector<HTMLInputElement>('#cm-local-cwd');
      const cwd = cwdEl?.value.trim() || null;
      const shellPath = this.selectedShellPath || null;
      this.close();
      this.opts.onOpenLocal(shellPath, cwd);
    };

    body.querySelector('#cm-local-cwd')?.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') {
        e.preventDefault();
        launch();
      }
    });
    foot.querySelector('#cm-local-cancel')?.addEventListener('click', () => this.close());
    foot.querySelector('#cm-local-open')?.addEventListener('click', launch);
  }
}
