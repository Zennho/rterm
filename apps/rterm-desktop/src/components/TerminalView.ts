import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

export interface ManagedTerminal {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  container: HTMLDivElement;
  observer: ResizeObserver;
  mount: (host: HTMLElement) => void;
  refit: (forceNotify?: boolean) => void;
  openSearch: () => void;
  closeSearch: () => void;
  dispose: () => void;
}

/** 安全解析终端 OSC 7 上报的工作目录 URI（支持 file://hostname/path 与中文百分号解码） */
export function parseOsc7Cwd(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let pathPart = '';
  if (trimmed.toLowerCase().startsWith('file://')) {
    const afterScheme = trimmed.slice(7);
    const slashIdx = afterScheme.indexOf('/');
    if (slashIdx < 0) return null;
    pathPart = afterScheme.slice(slashIdx);
  } else if (trimmed.startsWith('/')) {
    pathPart = trimmed;
  } else {
    return null;
  }

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // 保留原始文本，避免非法百分号序列导致崩溃
  }

  // 过滤控制字符，防止恶意输出注入路径
  if (/[\x00-\x1f\x7f]/.test(decoded)) return null;

  // 兼容 Windows 风格 file://host/C:/Users/...
  if (/^\/[A-Za-z]:\//.test(decoded)) {
    decoded = decoded.slice(1);
  }

  // 去除末尾多余斜杠（根目录 "/" 除外）
  if (decoded.length > 1) {
    decoded = decoded.replace(/\/+$/, '') || '/';
  }
  return decoded || null;
}

/** 创建挂载了 FitAddon、SearchAddon 与可选 WebGL 加速的真实 `@xterm/xterm` 终端实例 */
export function createManagedTerminal(options: {
  fontSize: number;
  onData: (bytes: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
  onCwdChange?: (cwd: string) => void;
  onFocus?: () => void;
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
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);

  // 构建内嵌浮动搜索条（⌘F / Ctrl+F 唤起）
  const searchBar = document.createElement('div');
  searchBar.className = 'term-search-bar';
  searchBar.innerHTML = `
    <input class="term-search-input" type="text" placeholder="搜索终端输出…" spellcheck="false" />
    <span class="term-search-count"></span>
    <button class="term-search-opt" data-opt="case" title="区分大小写">Aa</button>
    <button class="term-search-opt" data-opt="word" title="全词匹配">\\b</button>
    <button class="term-search-opt" data-opt="regex" title="正则表达式">.*</button>
    <button class="term-search-btn" data-act="prev" title="上一个 (Shift+Enter)">↑</button>
    <button class="term-search-btn" data-act="next" title="下一个 (Enter)">↓</button>
    <button class="term-search-btn" data-act="close" title="关闭 (Esc)">×</button>`;

  const searchInput = searchBar.querySelector<HTMLInputElement>('.term-search-input')!;
  const searchCount = searchBar.querySelector<HTMLElement>('.term-search-count')!;
  const optCase = searchBar.querySelector<HTMLButtonElement>('[data-opt="case"]')!;
  const optWord = searchBar.querySelector<HTMLButtonElement>('[data-opt="word"]')!;
  const optRegex = searchBar.querySelector<HTMLButtonElement>('[data-opt="regex"]')!;

  let caseSensitive = false;
  let wholeWord = false;
  let regex = false;
  let searchOpen = false;

  const getSearchOptions = (): ISearchOptions => ({
    caseSensitive,
    wholeWord,
    regex,
    decorations: {
      matchBackground: 'rgba(240, 180, 91, 0.3)',
      matchBorder: 'rgba(240, 180, 91, 0.65)',
      matchOverviewRuler: '#f0b45b',
      activeMatchBackground: 'rgba(94, 215, 211, 0.55)',
      activeMatchBorder: '#5ed7d3',
      activeMatchColorOverviewRuler: '#5ed7d3'
    }
  });

  const runSearch = (direction: 'next' | 'prev' = 'next', incremental = false): void => {
    const query = searchInput.value;
    if (!query) {
      search.clearDecorations();
      searchCount.textContent = '';
      searchInput.classList.remove('no-match');
      return;
    }
    const opts: ISearchOptions = { ...getSearchOptions(), incremental };
    const found = direction === 'prev' ? search.findPrevious(query, opts) : search.findNext(query, opts);
    searchInput.classList.toggle('no-match', !found);
    if (!found) searchCount.textContent = '无匹配';
  };

  const resultSub = search.onDidChangeResults((ev) => {
    if (!searchInput.value) {
      searchCount.textContent = '';
      return;
    }
    if (ev.resultCount <= 0) {
      searchCount.textContent = '无匹配';
      searchInput.classList.add('no-match');
    } else {
      const cur = ev.resultIndex >= 0 ? ev.resultIndex + 1 : 0;
      searchCount.textContent = `${cur} / ${ev.resultCount}`;
      searchInput.classList.remove('no-match');
    }
  });

  const openSearch = (): void => {
    if (!searchOpen) {
      searchOpen = true;
      searchBar.classList.add('open');
    }
    const selection = term.getSelection().trim();
    if (selection && !selection.includes('\n')) {
      searchInput.value = selection;
    }
    window.setTimeout(() => {
      searchInput.focus();
      searchInput.select();
      if (searchInput.value) runSearch('next', true);
    }, 0);
  };

  const closeSearch = (): void => {
    if (!searchOpen) return;
    searchOpen = false;
    searchBar.classList.remove('open');
    search.clearDecorations();
    searchCount.textContent = '';
    searchInput.classList.remove('no-match');
    term.focus();
  };

  searchInput.addEventListener('input', () => runSearch('next', true));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      runSearch(e.shiftKey ? 'prev' : 'next', false);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    }
  });

  const toggleOpt = (btn: HTMLButtonElement, kind: 'case' | 'word' | 'regex') => {
    if (kind === 'case') caseSensitive = !caseSensitive;
    else if (kind === 'word') wholeWord = !wholeWord;
    else regex = !regex;
    btn.classList.toggle('active', kind === 'case' ? caseSensitive : kind === 'word' ? wholeWord : regex);
    runSearch('next', true);
    searchInput.focus();
  };

  optCase.addEventListener('click', () => toggleOpt(optCase, 'case'));
  optWord.addEventListener('click', () => toggleOpt(optWord, 'word'));
  optRegex.addEventListener('click', () => toggleOpt(optRegex, 'regex'));
  searchBar.querySelector('[data-act="prev"]')?.addEventListener('click', () => runSearch('prev', false));
  searchBar.querySelector('[data-act="next"]')?.addEventListener('click', () => runSearch('next', false));
  searchBar.querySelector('[data-act="close"]')?.addEventListener('click', closeSearch);

  // 监听 OSC 7 上报的当前工作目录（供 SFTP 跟随与终端标题栏显示）
  const osc7Sub = term.parser.registerOscHandler(7, (data) => {
    const cwd = parseOsc7Cwd(data);
    if (cwd && options.onCwdChange) {
      options.onCwdChange(cwd);
    }
    return true;
  });

  const onContainerFocus = (): void => {
    options.onFocus?.();
  };
  container.addEventListener('focusin', onContainerFocus);
  container.addEventListener('mousedown', onContainerFocus);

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
      container.appendChild(searchBar);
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
    } else if (searchBar.parentElement !== container) {
      container.appendChild(searchBar);
    }
    scheduleRefit(true);
  };

  return {
    term,
    fit,
    search,
    container,
    observer,
    mount,
    refit,
    openSearch,
    closeSearch,
    dispose: () => {
      disposed = true;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      container.removeEventListener('focusin', onContainerFocus);
      container.removeEventListener('mousedown', onContainerFocus);
      observer.disconnect();
      resultSub.dispose();
      osc7Sub.dispose();
      dataSub.dispose();
      term.dispose();
    }
  };
}
