import {
  vaultGenerateEd25519,
  vaultListAgentKeys,
  vaultListKeys,
  vaultListKnownHosts,
  vaultRemoveKnownHost
} from '../api/tauri';
import { esc, showToast } from '../utils';

export async function renderVaultView(root: HTMLElement): Promise<void> {
  const [keys, agentKeys, knownHosts] = await Promise.all([
    vaultListKeys(),
    vaultListAgentKeys().catch(() => []),
    vaultListKnownHosts().catch(() => [])
  ]);

  const keyRows = keys.length
    ? keys
        .map(
          (k) => `
      <tr>
        <td class="mono" style="color:var(--color-text);font-weight:600">${esc(k.name)}</td>
        <td><span class="badge auth">${esc(k.algorithm)}</span></td>
        <td class="mono" style="font-size:11px">${esc(k.fingerprintSha256)}</td>
        <td><span class="badge neutral">${esc(k.source)}</span></td>
        <td class="num">${esc(k.createdAt)}</td>
        <td style="text-align:right"><button class="btn ghost sm" data-copy-fp="${esc(k.fingerprintSha256)}">复制指纹</button></td>
      </tr>`
        )
        .join('')
    : `<tr><td colspan="6" style="text-align:center;color:var(--color-muted);padding:18px">暂无托管密钥，点击右上角生成 Ed25519 密钥对。</td></tr>`;

  const agentRows = agentKeys.length
    ? agentKeys
        .map(
          (a) => `
      <tr>
        <td><span class="badge ok">${esc(a.algorithm)}</span></td>
        <td class="mono" style="font-size:11px">${esc(a.fingerprintSha256)}</td>
        <td>${esc(a.comment || '-')}</td>
      </tr>`
        )
        .join('')
    : `<tr><td colspan="3" style="text-align:center;color:var(--color-muted);padding:16px">未检测到本机 SSH Agent 中已加载的密钥。</td></tr>`;

  const khRows = knownHosts.length
    ? knownHosts
        .map(
          (r) => `
      <tr>
        <td class="mono" style="color:var(--color-text)">${esc(r.hashed ? '(HMAC 哈希主机)' : r.hostPattern)}</td>
        <td><span class="badge neutral">${esc(r.algorithm)}</span></td>
        <td class="mono" style="font-size:11px">${esc(r.fingerprintSha256)}</td>
        <td style="text-align:right"><button class="btn danger sm" data-rm-kh="${r.line}">移除信任</button></td>
      </tr>`
        )
        .join('')
    : `<tr><td colspan="4" style="text-align:center;color:var(--color-muted);padding:16px">~/.ssh/known_hosts 暂无记录。</td></tr>`;

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">密钥与凭据库 (Vault)</h1>
        <p class="page-desc">本地 Ed25519 密钥生成（chmod 0600）、本机 SSH Agent 身份探测与 ~/.ssh/known_hosts 信任管理。</p>
      </div>
      <button class="btn primary" id="vault-gen-btn">+ 生成 Ed25519 密钥对</button>
    </div>

    <div class="panel-card">
      <div class="panel-card-head"><h3 class="panel-card-title">Vault 托管密钥 (${keys.length})</h3><span class="badge ok">私钥 0600 隔离</span></div>
      <table class="data-table">
        <thead><tr><th>名称</th><th>算法</th><th>SHA256 指纹</th><th>来源</th><th>创建日期</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${keyRows}</tbody>
      </table>
    </div>

    <div class="panel-card">
      <div class="panel-card-head"><h3 class="panel-card-title">本机 SSH Agent 活跃身份 (${agentKeys.length})</h3><span class="mon-sub">SSH_AUTH_SOCK / Named Pipe</span></div>
      <table class="data-table">
        <thead><tr><th>算法</th><th>SHA256 指纹</th><th>注释</th></tr></thead>
        <tbody>${agentRows}</tbody>
      </table>
    </div>

    <div class="panel-card">
      <div class="panel-card-head"><h3 class="panel-card-title">known_hosts 指纹记录 (${knownHosts.length})</h3><span class="mon-sub">变更默认强阻断</span></div>
      <table class="data-table">
        <thead><tr><th>主机匹配</th><th>算法</th><th>SHA256 指纹</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${khRows}</tbody>
      </table>
    </div>`;

  root.querySelector('#vault-gen-btn')?.addEventListener('click', async () => {
    const name = window.prompt('输入密钥文件名称：', `rterm_ed25519_${keys.length + 1}`);
    if (!name) return;
    const pass = window.prompt('设置私钥口令 Passphrase（可留空）：') ?? undefined;
    try {
      const [meta, pub] = await vaultGenerateEd25519(name.trim(), pass || undefined);
      if (navigator.clipboard) void navigator.clipboard.writeText(pub).catch(() => {});
      showToast(`已生成 ${meta.name}，公钥已复制到剪贴板`);
      await renderVaultView(root);
    } catch (e) {
      showToast(`生成密钥失败：${String(e)}`);
    }
  });

  root.querySelectorAll<HTMLButtonElement>('[data-copy-fp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (navigator.clipboard) void navigator.clipboard.writeText(btn.dataset.copyFp ?? '').catch(() => {});
      showToast('已复制 SHA256 指纹');
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-rm-kh]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const line = Number(btn.dataset.rmKh);
      if (!window.confirm(`确认从 known_hosts 移除第 ${line} 行记录？`)) return;
      try {
        await vaultRemoveKnownHost(line);
        showToast('已移除信任记录');
        await renderVaultView(root);
      } catch (e) {
        showToast(`移除失败：${String(e)}`);
      }
    });
  });
}
