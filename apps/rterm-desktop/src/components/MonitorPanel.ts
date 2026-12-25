import { monitorSetInterval, monitorSetPaused } from '../api/tauri';
import type { HostMetricsSnapshot } from '../api/types';
import { drawMetricLineChart, esc, extractSeries, fmtBytes, fmtRate } from '../utils';

export class MonitorPanel {
  private root: HTMLElement;
  private sortKey: 'cpuPct' | 'memPct' = 'cpuPct';
  private intervalSec = 2;
  private paused = false;
  private currentSessionId: string | null = null;
  private history: HostMetricsSnapshot[] = [];
  private lastError: string | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.renderShell();
  }

  public setVisible(visible: boolean): void {
    this.root.classList.toggle('collapsed', !visible);
    if (visible) this.redrawCharts();
  }

  public setSessionData(
    sessionId: string | null,
    history: HostMetricsSnapshot[],
    mergeExisting = false
  ): void {
    if (this.currentSessionId !== sessionId) {
      this.lastError = null;
    }
    if (mergeExisting && this.currentSessionId === sessionId && history.length === 0 && this.history.length > 0) {
      return;
    }
    this.currentSessionId = sessionId;
    this.history = history;
    this.updateView();
  }

  public setError(sessionId: string, message: string): void {
    if (this.currentSessionId !== sessionId) return;
    this.lastError = message;
    this.updateView();
  }

  public pushSnapshot(snapshot: HostMetricsSnapshot): void {
    if (this.currentSessionId !== snapshot.sessionId) return;
    this.lastError = null;
    this.history.push(snapshot);
    if (this.history.length > 300) this.history.shift();
    this.updateView();
  }

  public redrawCharts(): void {
    if (this.root.classList.contains('collapsed') || this.history.length < 2) return;
    const styles = getComputedStyle(document.documentElement);
    const primary = styles.getPropertyValue('--color-primary').trim() || '#38c7c4';
    const accent = styles.getPropertyValue('--color-accent').trim() || '#6c9eff';
    const x11Col = styles.getPropertyValue('--color-x11').trim() || '#f0b45b';
    const s = extractSeries(this.history.slice(-60));
    drawMetricLineChart(
      this.root.querySelector<HTMLCanvasElement>('#mon-canvas-cpu'),
      [
        { data: s.cpuTotal, color: primary, fill: true },
        { data: s.cpuSys, color: x11Col, fill: true }
      ],
      100
    );
    drawMetricLineChart(
      this.root.querySelector<HTMLCanvasElement>('#mon-canvas-net'),
      [
        { data: s.netRx, color: accent, fill: true },
        { data: s.netTx, color: primary, fill: false }
      ]
    );
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="monitor-head">
        <div class="monitor-title">
          <span class="status-dot offline" id="mon-live-dot"></span>
          <span>实时性能监控</span>
        </div>
        <div class="monitor-controls">
          <div class="interval-seg" id="mon-interval-seg">
            <button class="interval-btn" data-sec="1">1s</button>
            <button class="interval-btn active" data-sec="2">2s</button>
            <button class="interval-btn" data-sec="5">5s</button>
          </div>
          <button class="btn ghost icon" id="mon-pause-btn" title="暂停/恢复采样" style="width:24px;height:24px">
            <svg class="ico ico-sm" id="mon-pause-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 5v14M15 5v14"/></svg>
          </button>
        </div>
      </div>
      <div class="monitor-body" id="mon-body"></div>`;

    this.root.querySelectorAll<HTMLButtonElement>('#mon-interval-seg .interval-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.intervalSec = Number(btn.dataset.sec);
        this.root.querySelectorAll('#mon-interval-seg .interval-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        if (this.currentSessionId) {
          void monitorSetInterval(this.currentSessionId, this.intervalSec);
        }
      });
    });

    this.root.querySelector('#mon-pause-btn')?.addEventListener('click', () => {
      this.paused = !this.paused;
      const ico = this.root.querySelector('#mon-pause-ico');
      if (ico) {
        ico.innerHTML = this.paused
          ? '<polygon points="7 5 19 12 7 19 7 5"/>'
          : '<path d="M9 5v14M15 5v14"/>';
      }
      if (this.currentSessionId) {
        void monitorSetPaused(this.currentSessionId, this.paused);
      }
      this.updateDot();
    });

    this.updateView();
  }

  private updateDot(): void {
    const dot = this.root.querySelector('#mon-live-dot');
    if (!dot) return;
    if (!this.currentSessionId) dot.className = 'status-dot offline';
    else if (this.paused || this.lastError) dot.className = 'status-dot busy';
    else dot.className = 'status-dot online';
  }

  private updateView(): void {
    this.updateDot();
    const body = this.root.querySelector('#mon-body');
    if (!body) return;

    const latest = this.history[this.history.length - 1];
    if (!this.currentSessionId || !latest) {
      if (this.currentSessionId && this.lastError) {
        body.innerHTML = `
          <div class="mon-block" style="padding:18px 14px;text-align:center;color:var(--color-muted);gap:8px">
            <div style="font-weight:600;color:var(--color-warning)">性能监控暂不可用</div>
            <div style="font-size:11px;line-height:1.5;color:var(--color-text-secondary);word-break:break-word;user-select:text">${esc(this.lastError)}</div>
            <div style="font-size:10.5px;line-height:1.45">将自动退避重试；请检查远端 SSH 是否允许 exec 通道、Shell 环境及 /proc 读取权限。</div>
          </div>`;
        return;
      }
      body.innerHTML = `
        <div class="mon-block" style="padding:20px 14px;text-align:center;color:var(--color-muted)">
          <div style="font-weight:600;color:var(--color-text-secondary)">${this.currentSessionId ? '正在采集首帧性能数据…' : '未连接活跃会话'}</div>
          <div style="font-size:11px;line-height:1.5">连接 SSH 主机后，rterm 将自动通过复用 exec 通道执行零侵入 /proc 采样。</div>
        </div>`;
      return;
    }

    const memPct = (v: number) => (latest.memTotalBytes > 0 ? ((v / latest.memTotalBytes) * 100).toFixed(1) : '0');
    const coresHtml = latest.cpuCores
      .slice(0, 8)
      .map((c) => {
        const col = c.usagePct > 80 ? 'var(--color-danger)' : c.usagePct > 60 ? 'var(--color-warning)' : 'var(--color-primary)';
        return `
          <div class="core-cell">
            <div class="core-cell-col">
              <div class="core-cell-top"><span>C${c.core}</span><span style="color:${col}">${Math.round(c.usagePct)}%</span></div>
              <div class="core-bar-bg"><div style="width:${Math.min(100, c.usagePct)}%;height:100%;background:${col}"></div></div>
            </div>
          </div>`;
      })
      .join('');

    const disksHtml = latest.disks
      .map(
        (d) => `
      <div class="disk-row">
        <div class="disk-row-top">
          <span>${esc(d.mount)}</span>
          <span>${fmtBytes(d.usedBytes)} / ${fmtBytes(d.totalBytes)} (${d.usedPct.toFixed(0)}%)</span>
        </div>
        <div class="disk-bar"><div class="disk-fill ${d.usedPct >= 75 ? 'high' : ''}" style="width:${Math.min(100, d.usedPct)}%"></div></div>
      </div>`
      )
      .join('');

    const sortedProcs = [...latest.processes].sort((a, b) => b[this.sortKey] - a[this.sortKey]).slice(0, 7);
    const procsHtml = sortedProcs
      .map(
        (p) => `
      <tr>
        <td style="color:var(--color-muted)">${p.pid}</td>
        <td>${esc(p.command)}</td>
        <td class="right">${p.cpuPct.toFixed(1)}</td>
        <td class="right">${p.memPct.toFixed(1)}</td>
      </tr>`
      )
      .join('');

    body.innerHTML = `
      <div class="mon-block">
        <div class="mon-head-row">
          <span class="mon-label">${esc(latest.osName)}</span>
          <span class="badge ${latest.degraded ? 'warn' : 'ok'}">${latest.degraded ? '降级采集' : '零侵入 /proc'}</span>
        </div>
        <div class="mon-meta-grid">
          <div class="mon-kpi"><span class="mon-kpi-label">运行时间</span><span class="mon-kpi-val">${esc(latest.uptimeText)}</span></div>
          <div class="mon-kpi"><span class="mon-kpi-label">Load</span><span class="mon-kpi-val">${latest.load1.toFixed(2)} / ${latest.load5.toFixed(2)}</span></div>
          <div class="mon-kpi"><span class="mon-kpi-label">RTT 延迟</span><span class="mon-kpi-val">${latest.rttMs} ms</span></div>
        </div>
      </div>

      <div class="mon-block">
        <div class="mon-head-row">
          <span class="mon-label">CPU 利用率</span>
          <span class="mon-cpu-right">
            <span class="mon-big-val">${latest.cpuTotalPct.toFixed(1)}%</span>
            <span class="mon-sub">U ${latest.cpuUserPct.toFixed(0)}% · S ${latest.cpuSysPct.toFixed(0)}%</span>
          </span>
        </div>
        <canvas class="mon-canvas" id="mon-canvas-cpu"></canvas>
        ${coresHtml ? `<div class="core-grid">${coresHtml}</div>` : ''}
      </div>

      <div class="mon-block">
        <div class="mon-head-row">
          <span class="mon-label">内存 &amp; Swap</span>
          <span class="mon-sub">${fmtBytes(latest.memUsedBytes + latest.memCacheBytes + latest.memBufBytes)} / ${fmtBytes(latest.memTotalBytes)}</span>
        </div>
        <div class="stacked-bar">
          <div class="stacked-seg seg-used" style="width:${memPct(latest.memUsedBytes)}%"></div>
          <div class="stacked-seg seg-cache" style="width:${memPct(latest.memCacheBytes)}%"></div>
          <div class="stacked-seg seg-buf" style="width:${memPct(latest.memBufBytes)}%"></div>
        </div>
        <div class="mem-legend">
          <span><i class="legend-dot" style="background:var(--color-primary)"></i>Used ${fmtBytes(latest.memUsedBytes)}</span>
          <span><i class="legend-dot" style="background:var(--color-accent)"></i>Cache ${fmtBytes(latest.memCacheBytes)}</span>
          <span><i class="legend-dot" style="background:var(--color-x11)"></i>Buf ${fmtBytes(latest.memBufBytes)}</span>
        </div>
      </div>

      <div class="mon-block">
        <div class="mon-head-row">
          <span class="mon-label">网络 RX / TX</span>
          <span class="mon-sub">↓ ${fmtRate(latest.netRxBps)} · ↑ ${fmtRate(latest.netTxBps)}</span>
        </div>
        <canvas class="mon-canvas" id="mon-canvas-net"></canvas>
      </div>

      <div class="mon-block">
        <div class="mon-head-row"><span class="mon-label">磁盘挂载</span><span class="mon-sub">df -Pk</span></div>
        <div style="display:flex;flex-direction:column;gap:6px">${disksHtml || '<span class="mon-sub">暂无挂载信息</span>'}</div>
      </div>

      <div class="mon-block">
        <div class="mon-head-row"><span class="mon-label">Top 进程</span><span class="mon-sub">点击表头排序</span></div>
        <table class="proc-table">
          <thead>
            <tr>
              <th style="width:44px">PID</th>
              <th>命令</th>
              <th class="right" style="width:44px"><button class="sort-link ${this.sortKey === 'cpuPct' ? 'active' : ''}" data-sort="cpuPct">CPU</button></th>
              <th class="right" style="width:44px"><button class="sort-link ${this.sortKey === 'memPct' ? 'active' : ''}" data-sort="memPct">MEM</button></th>
            </tr>
          </thead>
          <tbody>${procsHtml}</tbody>
        </table>
      </div>`;

    body.querySelectorAll<HTMLButtonElement>('[data-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.sortKey = btn.dataset.sort === 'memPct' ? 'memPct' : 'cpuPct';
        this.updateView();
      });
    });

    this.redrawCharts();
  }
}
