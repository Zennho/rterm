import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

export interface ManagedTerminal {
  term: Terminal;
  fit: FitAddon;
  container: HTMLDivElement;
  observer: ResizeObserver;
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
  term.open(container);

  // 尝试启用 WebGL GPU 加速渲染，失败则自动回退 Canvas/DOM
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // 无 WebGL 上下文时静默回退
  }

  const encoder = new TextEncoder();
  const dataSub = term.onData((text) => {
    options.onData(encoder.encode(text));
  });

  const observer = new ResizeObserver(() => {
    try {
      if (container.clientWidth > 40 && container.clientHeight > 40) {
        fit.fit();
        options.onResize(term.cols, term.rows);
      }
    } catch {
      // 忽略隐藏状态下的 fit 异常
    }
  });
  observer.observe(container);

  return {
    term,
    fit,
    container,
    observer,
    dispose: () => {
      observer.disconnect();
      dataSub.dispose();
      term.dispose();
    }
  };
}
