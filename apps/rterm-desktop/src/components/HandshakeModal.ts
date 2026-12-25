import { respondChallenge } from '../api/tauri';
import type { AuthChallenge, ChallengeAnswer } from '../api/types';
import { esc } from '../utils';

interface StageItem {
  stage: string;
  detail: string;
}

export class HandshakeModal {
  private backdrop: HTMLElement;
  private stages: StageItem[] = [];
  private activeChallenge: AuthChallenge | null = null;
  private hostTitle = '';

  constructor(backdrop: HTMLElement) {
    this.backdrop = backdrop;
  }

  public open(hostTitle: string): void {
    this.hostTitle = hostTitle;
    this.stages = [{ stage: 'init', detail: '正在初始化 Tokio 异步 SSH 会话…' }];
    this.activeChallenge = null;
    this.render();
    this.backdrop.classList.add('open');
  }

  public addStage(stage: string, detail: string): void {
    this.stages.push({ stage, detail });
    this.render();
  }

  public showChallenge(challenge: AuthChallenge): void {
    this.activeChallenge = challenge;
    this.render();
  }

  public close(): void {
    this.backdrop.classList.remove('open');
    this.activeChallenge = null;
  }

  private async submit(challengeId: string, answer: ChallengeAnswer): Promise<void> {
    this.activeChallenge = null;
    this.render();
    await respondChallenge(challengeId, answer);
  }

  private renderChallengeHtml(ch: AuthChallenge): string {
    if (ch.kind === 'hostKeyConfirm') {
      if (ch.verdict.status === 'mismatch') {
        return `
          <div class="challenge-box" style="border-color:var(--color-danger);background:var(--color-danger-soft)">
            <strong style="color:var(--color-danger);font-size:12.5px">高危警告：服务器 HostKey 指纹已变更！</strong>
            <div class="mono" style="font-size:11px">原指纹：${esc(ch.verdict.expectedSha256)}</div>
            <div class="mono" style="font-size:11px">新指纹：${esc(ch.verdict.actualSha256)}</div>
            <div style="display:flex;justify-content:flex-end;gap:8px">
              <button class="btn" id="ch-reject">立即中止（推荐）</button>
              <button class="btn danger" id="ch-trust">仍要信任并继续</button>
            </div>
          </div>`;
      }
      if (ch.verdict.status === 'unknown') {
        return `
          <div class="challenge-box">
            <strong style="color:var(--color-x11);font-size:12.5px">首次连接：确认服务器 HostKey 指纹 (${esc(ch.host)}:${ch.port})</strong>
            <div class="mono" style="font-size:11px;word-break:break-all">${esc(ch.verdict.algorithm)} · ${esc(ch.verdict.fingerprintSha256)}</div>
            <div style="display:flex;justify-content:flex-end;gap:8px">
              <button class="btn" id="ch-reject">拒绝</button>
              <button class="btn primary" id="ch-trust">信任并写入 known_hosts</button>
            </div>
          </div>`;
      }
      return '';
    }

    if (ch.kind === 'passwordPrompt') {
      return `
        <div class="challenge-box">
          <strong style="font-size:12.5px">${esc(ch.reason)} (${esc(ch.username)}@${esc(ch.host)})</strong>
          <input class="input" id="ch-secret" type="password" placeholder="输入 SSH 登录密码" autofocus />
          <label style="font-size:11px;color:var(--color-muted);display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="ch-save-kr" checked /> 记住密码（加密保存至软件本地目录，下次自动登录）
          </label>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button class="btn" id="ch-reject">取消</button>
            <button class="btn primary" id="ch-submit">确认</button>
          </div>
        </div>`;
    }

    if (ch.kind === 'passphrasePrompt') {
      return `
        <div class="challenge-box">
          <strong style="font-size:12.5px">输入私钥解密口令 (Passphrase)</strong>
          <div class="mono" style="font-size:11px;color:var(--color-muted)">${esc(ch.keyPath)}</div>
          <input class="input" id="ch-secret" type="password" placeholder="私钥口令" autofocus />
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button class="btn" id="ch-reject">取消</button>
            <button class="btn primary" id="ch-submit">解锁私钥</button>
          </div>
        </div>`;
    }

    if (ch.kind === 'keyboardPrompt') {
      return `
        <div class="challenge-box">
          <strong style="font-size:12.5px;color:var(--color-x11)">${esc(ch.name)}</strong>
          ${ch.instructions ? `<div style="font-size:11px;color:var(--color-text-secondary)">${esc(ch.instructions)}</div>` : ''}
          ${ch.prompts
            .map(
              (p, i) => `
            <div class="field">
              <label>${esc(p.prompt)}</label>
              <input class="input mono" data-ki-idx="${i}" type="${p.echo ? 'text' : 'password'}" />
            </div>`
            )
            .join('')}
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button class="btn" id="ch-reject">取消</button>
            <button class="btn primary" id="ch-submit">提交应答</button>
          </div>
        </div>`;
    }

    return `
      <div class="challenge-box">
        <strong style="font-size:12.5px;color:var(--color-x11)">${esc(ch.deviceHint)}</strong>
        <div class="mon-sub">请在 ${ch.timeoutSecs} 秒内确认硬件设备触摸信号…</div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button class="btn" id="ch-reject">取消</button>
          <button class="btn primary" id="ch-submit">已轻触，继续</button>
        </div>
      </div>`;
  }

  private render(): void {
    const ch = this.activeChallenge;
    this.backdrop.innerHTML = `
      <div class="modal-dialog narrow">
        <div class="modal-head">
          <h2 class="modal-title">连接 ${esc(this.hostTitle)}</h2>
          <button class="btn ghost icon" id="hs-close-x">×</button>
        </div>
        <div class="modal-body">
          <div class="hs-list">
            ${this.stages
              .map(
                (s, i) => `
              <div class="hs-step ${i === this.stages.length - 1 ? 'active' : 'done'}">
                <span class="hs-icon">${i === this.stages.length - 1 ? i + 1 : '✓'}</span>
                <div class="hs-content">
                  <div class="hs-title">${esc(s.stage)}</div>
                  <div class="hs-detail">${esc(s.detail)}</div>
                </div>
              </div>`
              )
              .join('')}
          </div>
          ${ch ? this.renderChallengeHtml(ch) : ''}
        </div>
        <div class="modal-foot">
          <span class="mon-sub">russh 异步握手状态机</span>
          <button class="btn" id="hs-cancel-btn">中止</button>
        </div>
      </div>`;

    const cancelActive = () => {
      if (this.activeChallenge) void this.submit(this.activeChallenge.challengeId, { kind: 'cancel' });
      this.close();
    };
    this.backdrop.querySelector('#hs-close-x')?.addEventListener('click', cancelActive);
    this.backdrop.querySelector('#hs-cancel-btn')?.addEventListener('click', cancelActive);

    if (!ch) return;
    this.backdrop.querySelector('#ch-reject')?.addEventListener('click', () => {
      if (ch.kind === 'hostKeyConfirm') void this.submit(ch.challengeId, { kind: 'hostKeyDecision', trust: false });
      else void this.submit(ch.challengeId, { kind: 'cancel' });
    });
    this.backdrop.querySelector('#ch-trust')?.addEventListener('click', () => {
      void this.submit(ch.challengeId, { kind: 'hostKeyDecision', trust: true });
    });
    this.backdrop.querySelector('#ch-submit')?.addEventListener('click', () => {
      if (ch.kind === 'passwordPrompt') {
        const pwd = this.backdrop.querySelector<HTMLInputElement>('#ch-secret')?.value ?? '';
        const save = this.backdrop.querySelector<HTMLInputElement>('#ch-save-kr')?.checked ?? false;
        void this.submit(ch.challengeId, { kind: 'password', password: pwd, save });
      } else if (ch.kind === 'passphrasePrompt') {
        const pp = this.backdrop.querySelector<HTMLInputElement>('#ch-secret')?.value ?? '';
        void this.submit(ch.challengeId, { kind: 'passphrase', passphrase: pp });
      } else if (ch.kind === 'keyboardPrompt') {
        const inputs = Array.from(this.backdrop.querySelectorAll<HTMLInputElement>('[data-ki-idx]'));
        void this.submit(ch.challengeId, { kind: 'keyboardResponses', responses: inputs.map((el) => el.value) });
      } else if (ch.kind === 'fido2Touch') {
        void this.submit(ch.challengeId, { kind: 'keyboardResponses', responses: [] });
      }
    });

    // 支持密码、Passphrase 与 2FA 输入框按回车直接提交
    this.backdrop.querySelectorAll<HTMLInputElement>('#ch-secret, [data-ki-idx]').forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.backdrop.querySelector<HTMLButtonElement>('#ch-submit')?.click();
        }
      });
    });
  }
}
