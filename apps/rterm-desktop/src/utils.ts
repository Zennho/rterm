import type { HostMetricsSnapshot } from './api/types';

export function esc(str: string | number | null | undefined): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let idx = 0;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  return idx === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[idx]}`;
}

export function fmtRate(bps: number): string {
  return `${fmtBytes(bps)}/s`;
}

export function fmtTime(secs: number): string {
  if (!secs) return '-';
  const d = new Date(secs * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function showToast(msg: string): void {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const last = stack.lastElementChild;
  if (last && last.textContent === msg) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  stack.appendChild(el);
  const durationMs = msg.length > 40 ? 6500 : 2800;
  window.setTimeout(() => el.remove(), durationMs);
}

/** 根据快照绘制高清 DPR Canvas 折线图 */
export function drawMetricLineChart(
  canvas: HTMLCanvasElement | null,
  series: { data: number[]; color: string; fill: boolean }[],
  fixedMax?: number
): void {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const isLight = document.documentElement.dataset.theme === 'light';
  ctx.strokeStyle = isLight ? 'rgba(20,30,50,0.08)' : 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 2; i++) {
    const y = (rect.height / 3) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(rect.width, y);
    ctx.stroke();
  }

  let maxVal = fixedMax ?? 1;
  if (!fixedMax) {
    for (const s of series) {
      for (const v of s.data) maxVal = Math.max(maxVal, v * 1.15);
    }
  }

  for (const s of series) {
    if (s.data.length < 2) continue;
    ctx.beginPath();
    s.data.forEach((v, i) => {
      const x = (i / (s.data.length - 1)) * rect.width;
      const y = rect.height - (Math.min(maxVal, Math.max(0, v)) / maxVal) * (rect.height - 6) - 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    if (s.fill) {
      ctx.lineTo(rect.width, rect.height);
      ctx.lineTo(0, rect.height);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = s.color;
      ctx.fill();
      ctx.restore();
    }
  }
}

export function extractSeries(history: HostMetricsSnapshot[]): {
  cpuTotal: number[];
  cpuSys: number[];
  netRx: number[];
  netTx: number[];
} {
  return {
    cpuTotal: history.map((s) => s.cpuTotalPct),
    cpuSys: history.map((s) => s.cpuSysPct),
    netRx: history.map((s) => s.netRxBps),
    netTx: history.map((s) => s.netTxBps)
  };
}
