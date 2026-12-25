import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

export interface ManagedTerminal {
  term: Terminal;
  fit: FitAddon;
  container: HTMLDivElement;
  observer: ResizeObserver;
  mount: (host: HTMLElement) => void;
  refit: (forceNotify?: boolean) => void;
  dispose: () => void;
}

/** 创建挂载了 FitAddon 与可选 WebGL 加速的真实 `@xterm/xterm` 终端实例 */
export function createManagedTerminal(options: {
  fontSize: number;
  onData: (bytes: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
}): ManagedTerminal {
  const container = document.createElement('div');
  container.className = 'xterm-mount';

  const term = new Terminal({
    cursorBlink: true,
    fontSize: options.fontSize,
    fontFamily: '"SF Mono", "JetBrains Mono", Menlo, Consolas, ui-monospace, monospace',
    scrollback: 5000,
    theme: {
      background: '#0b0e13',
      foreground: '#dde6f2',
      cursor: '#5ed7d3',
      selectionBackground: 'rgba(94, 215, 211, 0.25)',
      black: '#151a24',
      red: '#f17c7c',
      green: '#6ad38f',
      yellow: '#f0b45b',
      blue: '#7aa8ff',
      magenta: '#b89bff',
      cyan: '#5ed7d3',
      white: '#dde6f2'
    }
  });

  const fit = new FitAddon();
  term.loadAddon(fit);

  let opened = false;
  let disposed = false;
  let lastCols = 0;
  let lastRows = 0;
  let rafId = 0;
  let pendingForce = false;

  const refit = (forceNotify = false): void => {
    if (disposed || !opened || !container.isConnected) return;
    try {
      if (container.clientWidth > 40 && container.clientHeight > 40) {
        fit.fit();
        if (forceNotify || term.cols !== lastCols || term.rows !== lastRows) {
          lastCols = term.cols;
          lastRows = term.rows;
          options.onResize(term.cols, term.rows);
        }
      }
    } catch {
      // 忽略隐藏状态或尚未完成布局时的 fit 异常
    }
  };

  const scheduleRefit = (forceNotify = false): void => {
    if (disposed) return;
    if (forceNotify) pendingForce = true;
    if (rafId !== 0) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      const force = pendingForce;
      pendingForce = false;
      refit(force);
    });
  };

  const encoder = new TextEncoder();
  const dataSub = term.onData((text) => {
    options.onData(encoder.encode(text));
  });

  const observer = new ResizeObserver(() => {
    scheduleRefit();
  });

  const mount = (host: HTMLElement): void => {
    if (disposed) return;
    if (container.parentElement !== host) {
      host.appendChild(container);
    }
    if (!opened) {
      term.open(container);
      // 尝试启用 WebGL GPU 加速渲染，失败则自动回退 Canvas/DOM
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      } catch {
        // 无 WebGL 上下文时静默回退
      }
      opened = true;
      observer.observe(container);
      // 字体就绪后补一次重新测量，避免初始字高偏差
      if (document.fonts?.ready) {
        void document.fonts.ready.then(() => {
          scheduleRefit();
        });
      }
    }
    scheduleRefit(true);
  };

  return {
    term,
    fit,
    container,
    observer,
    mount,
    refit,
    dispose: () => {
      disposed = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      observer.disconnect();
      dataSub.dispose();
      term.dispose();
    }
  };
}
