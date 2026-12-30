import { sftpPreviewRemoteFile, sftpWriteRemoteFile } from '../api/tauri';
import type { FilePreviewMode, RemoteFilePreview, SftpEntry } from '../api/types';
import { esc, fmtBytes, fmtTime, showToast } from '../utils';

interface PreviewOpenContext {
  sessionId: string;
  entry: SftpEntry;
  siblings: SftpEntry[];
  startInEdit?: boolean;
  onDownload: (entry: SftpEntry) => void;
  onSaved?: (updated: SftpEntry) => void;
}

type TextSubMode = 'preview' | 'source' | 'edit';

function extOf(name: string): string {
  const lower = name.toLowerCase();
  const idx = lower.lastIndexOf('.');
  return idx > 0 ? lower.slice(idx + 1) : '';
}

function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/** 安全 Markdown 渲染器（先转义全部 HTML，再转换常见块级与行内语法，防 XSS） */
function renderSafeMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inCode = false;
  let codeLang = '';
  let codeLines: string[] = [];
  let inUl = false;
  let inOl = false;
  let inQuote = false;

  const closeLists = () => {
    if (inUl) {
      out.push('</ul>');
      inUl = false;
    }
    if (inOl) {
      out.push('</ol>');
      inOl = false;
    }
    if (inQuote) {
      out.push('</blockquote>');
      inQuote = false;
    }
  };

  const inline = (text: string): string => {
    let s = esc(text);
    // 行内代码先占位避免被强调语法误匹配
    const codes: string[] = [];
    s = s.replace(/`([^`]+)`/g, (_m, g1: string) => {
      const idx = codes.push(`<code>${g1}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? '');
    return s;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      if (inCode) {
        out.push(
          `<pre class="fp-md-pre"><code class="mono" data-lang="${esc(codeLang)}">${esc(codeLines.join('\n'))}</code></pre>`
        );
        inCode = false;
        codeLang = '';
        codeLines = [];
      } else {
        closeLists();
        inCode = true;
        codeLang = line.slice(3).trim();
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeLists();
      continue;
    }

    // 表格检测：当前行含 | 且下一行为 --- 分隔行
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]) &&
      lines[i + 1].includes('-')
    ) {
      closeLists();
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      i--;
      out.push(
        `<div class="fp-md-table-wrap"><table class="fp-md-table"><thead><tr>${headers
          .map((h) => `<th>${inline(h)}</th>`)
          .join('')}</tr></thead><tbody>${bodyRows
          .map((r) => `<tr>${headers.map((_h, idx) => `<td>${inline(r[idx] ?? '')}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      closeLists();
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inline(heading[2])}</h${lvl}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      closeLists();
      out.push('<hr />');
      continue;
    }

    const bq = /^>\s?(.*)$/.exec(trimmed);
    if (bq) {
      if (!inQuote) {
        closeLists();
        out.push('<blockquote>');
        inQuote = true;
      }
      out.push(`<p>${inline(bq[1])}</p>`);
      continue;
    }

    const ul = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (ul) {
      if (!inUl) {
        closeLists();
        out.push('<ul>');
        inUl = true;
      }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }

    const ol = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (ol) {
      if (!inOl) {
        closeLists();
        out.push('<ol>');
        inOl = true;
      }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p>${inline(trimmed)}</p>`);
  }

  if (inCode) {
    out.push(`<pre class="fp-md-pre"><code class="mono">${esc(codeLines.join('\n'))}</code></pre>`);
  }
  closeLists();
  return out.join('\n');
}

/** 解析 CSV / TSV 行（支持双引号转义） */
function parseDelimited(raw: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && raw[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c !== '') || rows.length === 0) rows.push(row);
      row = [];
      field = '';
      if (rows.length >= 500) break;
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** 在纯文本中安全高亮搜索匹配项 */
function highlightSearchInText(text: string, query: string): { html: string; count: number } {
  if (!query) return { html: esc(text), count: 0 };
  const lowerText = text.toLowerCase();
  const lowerQ = query.toLowerCase();
  let html = '';
  let cursor = 0;
  let count = 0;

  while (cursor < text.length) {
    const hit = lowerText.indexOf(lowerQ, cursor);
    if (hit < 0) {
      html += esc(text.slice(cursor));
      break;
    }
    html += esc(text.slice(cursor, hit));
    html += `<mark class="fp-hit" data-hit-idx="${count}">${esc(text.slice(hit, hit + query.length))}</mark>`;
    count++;
    cursor = hit + query.length;
  }
  return { html, count };
}

export class FilePreviewModal {
  private backdrop: HTMLElement | null = null;
  private ctx: PreviewOpenContext | null = null;
  private preview: RemoteFilePreview | null = null;
  private mode: FilePreviewMode = 'auto';
  private subMode: TextSubMode = 'source';
  private editBuffer = '';
  private dirty = false;
  private loading = false;
  private saving = false;
  private errorMsg: string | null = null;
  private wrapLines = false;
  private fontSize = 12.5;
  private imgZoom = 1;
  private imgChecker = true;
  private imgDims = '';
  private searchQuery = '';
  private searchIdx = 0;
  private searchTotal = 0;
  private objectUrl: string | null = null;
  private loadSeq = 0;
  private onKeyDownBound: ((e: KeyboardEvent) => void) | null = null;

  public open(ctx: PreviewOpenContext): void {
    if (this.dirty && !window.confirm('当前文件有未保存的修改，确定放弃并打开新文件吗？')) {
      return;
    }
    this.ctx = ctx;
    this.mode = 'auto';
    this.dirty = false;
    this.errorMsg = null;
    this.searchQuery = '';
    this.searchIdx = 0;
    this.searchTotal = 0;
    this.imgZoom = 1;
    this.imgDims = '';
    this.revokeObjectUrl();

    if (!this.backdrop) {
      const el = document.createElement('div');
      el.className = 'modal-backdrop';
      el.id = 'modal-file-preview';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
      el.addEventListener('click', (e) => {
        if (e.target === el) this.close();
      });
      document.body.appendChild(el);
      this.backdrop = el;
    }

    if (!this.onKeyDownBound) {
      this.onKeyDownBound = (e: KeyboardEvent) => this.handleKeyDown(e);
      document.addEventListener('keydown', this.onKeyDownBound, true);
    }

    this.backdrop.classList.add('open');
    void this.load(Boolean(ctx.startInEdit));
  }

  public close(force = false): void {
    if (!force && this.dirty && !window.confirm('当前文件有未保存的修改，确定关闭预览吗？')) {
      return;
    }
    this.loadSeq++;
    this.revokeObjectUrl();
    this.backdrop?.classList.remove('open');
    if (this.onKeyDownBound) {
      document.removeEventListener('keydown', this.onKeyDownBound, true);
      this.onKeyDownBound = null;
    }
    this.ctx = null;
    this.preview = null;
    this.dirty = false;
  }

  private revokeObjectUrl(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private hasRichPreview(p: RemoteFilePreview): boolean {
    const ext = extOf(p.name);
    return (
      ext === 'md' ||
      ext === 'markdown' ||
      ext === 'html' ||
      ext === 'htm' ||
      ext === 'csv' ||
      ext === 'tsv' ||
      p.mime === 'image/svg+xml'
    );
  }

  private async load(preferEdit = false): Promise<void> {
    if (!this.ctx) return;
    const seq = ++this.loadSeq;
    this.loading = true;
    this.errorMsg = null;
    this.revokeObjectUrl();
    this.render();

    try {
      const p = await sftpPreviewRemoteFile(this.ctx.sessionId, this.ctx.entry.fullPath, this.mode);
      if (seq !== this.loadSeq) return;
      this.preview = p;
      this.loading = false;
      this.dirty = false;

      if (p.kind === 'text') {
        this.editBuffer = p.textContent ?? '';
        if (preferEdit && p.editable) {
          this.subMode = 'edit';
        } else if (this.hasRichPreview(p) && !p.truncated) {
          this.subMode = 'preview';
        } else {
          this.subMode = 'source';
        }
      } else if (
        (p.kind === 'image' || p.kind === 'pdf' || p.kind === 'audio' || p.kind === 'video') &&
        p.binaryBase64
      ) {
        const blob = base64ToBlob(p.binaryBase64, p.mime);
        this.objectUrl = URL.createObjectURL(blob);
      }

      this.render();
    } catch (e) {
      if (seq !== this.loadSeq) return;
      this.loading = false;
      this.errorMsg = String(e);
      this.render();
    }
  }

  private async saveCurrent(): Promise<void> {
    if (!this.ctx || !this.preview || !this.preview.editable || this.saving) return;
    this.saving = true;
    this.renderFooterAndButtons();

    try {
      const updated = await sftpWriteRemoteFile(
        this.ctx.sessionId,
        this.preview.path,
        this.editBuffer,
        this.preview.mode
      );
      this.preview.textContent = this.editBuffer;
      this.preview.size = updated.size;
      this.preview.mtimeSecs = updated.mtimeSecs;
      this.preview.mode = updated.mode;
      this.preview.permsText = updated.permsText;
      this.ctx.entry = updated;
      this.dirty = false;
      this.ctx.onSaved?.(updated);
      showToast(`已保存远端文件：${updated.name}`);
    } catch (e) {
      showToast(`保存失败：${String(e)}`);
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private navigateSibling(delta: number): void {
    if (!this.ctx) return;
    const files = this.ctx.siblings.filter((e) => !e.isDir);
    if (files.length <= 1) return;
    const curIdx = files.findIndex((e) => e.fullPath === this.ctx!.entry.fullPath);
    if (curIdx < 0) return;
    const nextIdx = (curIdx + delta + files.length) % files.length;
    if (this.dirty && !window.confirm('当前文件有未保存的修改，确定放弃并切换文件吗？')) return;
    this.open({
      ...this.ctx,
      entry: files[nextIdx],
      startInEdit: false
    });
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.backdrop?.classList.contains('open')) return;
    const isMod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (isMod && e.key.toLowerCase() === 's' && this.preview?.kind === 'text' && this.preview.editable && this.subMode === 'edit') {
      e.preventDefault();
      e.stopPropagation();
      void this.saveCurrent();
      return;
    }
    if (isMod && e.key.toLowerCase() === 'f' && this.preview?.kind === 'text' && this.subMode === 'source') {
      const searchEl = this.backdrop.querySelector<HTMLInputElement>('#fp-search-input');
      if (searchEl) {
        e.preventDefault();
        e.stopPropagation();
        searchEl.focus();
        searchEl.select();
      }
    }
  }

  private renderFooterAndButtons(): void {
    const saveBtn = this.backdrop?.querySelector<HTMLButtonElement>('#fp-save-btn');
    if (saveBtn) {
      saveBtn.disabled = this.saving || !this.dirty;
      saveBtn.textContent = this.saving ? '保存中…' : this.dirty ? '保存 *' : '已保存';
    }
    const dirtyDot = this.backdrop?.querySelector<HTMLElement>('#fp-dirty-dot');
    if (dirtyDot) dirtyDot.style.display = this.dirty ? 'inline-block' : 'none';
  }

  private render(): void {
    if (!this.backdrop || !this.ctx) return;
    const entry = this.ctx.entry;
    const p = this.preview;
    const files = this.ctx.siblings.filter((e) => !e.isDir);
    const curIdx = files.findIndex((e) => e.fullPath === entry.fullPath);
    const canNav = files.length > 1 && curIdx >= 0;

    const ext = extOf(entry.name);
    const isJson = ext === 'json';
    const isMd = ext === 'md' || ext === 'markdown';
    const isHtml = ext === 'html' || ext === 'htm';
    const isCsv = ext === 'csv' || ext === 'tsv';
    const isSvg = p?.mime === 'image/svg+xml';

    let jsonStatus = '';
    if (isJson && p?.kind === 'text') {
      try {
        JSON.parse(this.subMode === 'edit' ? this.editBuffer : (p.textContent ?? ''));
        jsonStatus = `<span class="badge ok">JSON 有效</span>`;
      } catch {
        jsonStatus = `<span class="badge danger">JSON 语法错误</span>`;
      }
    }

    let typeBadge = '加载中';
    if (p) {
      const map: Record<RemoteFilePreview['kind'], string> = {
        text: isSvg ? 'SVG' : isMd ? 'Markdown' : isJson ? 'JSON' : isCsv ? ext.toUpperCase() : isHtml ? 'HTML' : '文本',
        image: '图片',
        pdf: 'PDF',
        audio: '音频',
        video: '视频',
        binary: '二进制',
        tooLarge: '文件过大'
      };
      typeBadge = map[p.kind];
    }

    const bodyHtml = this.buildBodyHtml(isMd, isHtml, isCsv, isSvg);
    const toolbarHtml = this.buildSubToolbarHtml(isMd, isJson, isHtml, isCsv, isSvg);

    this.backdrop.innerHTML = `
      <div class="modal-dialog fp-modal">
        <div class="fp-head">
          <div class="fp-title-wrap">
            <span class="fp-dirty-dot" id="fp-dirty-dot" style="display:${this.dirty ? 'inline-block' : 'none'}" title="有未保存修改"></span>
            <span class="fp-filename mono" title="${esc(entry.fullPath)}">${esc(entry.name)}</span>
            <span class="badge neutral">${esc(typeBadge)}</span>
            ${jsonStatus}
            ${p?.truncated ? `<span class="badge warn">${p.fromTail ? '末尾切片' : '头部切片'} ${fmtBytes(p.readBytes)}</span>` : ''}
          </div>
          <div class="fp-head-actions">
            ${
              canNav
                ? `<div class="fp-nav-group">
                    <button type="button" class="btn ghost icon sm" id="fp-prev-btn" title="上一个文件">‹</button>
                    <span class="fp-nav-count mono">${curIdx + 1}/${files.length}</span>
                    <button type="button" class="btn ghost icon sm" id="fp-next-btn" title="下一个文件">›</button>
                  </div>`
                : ''
            }
            <button type="button" class="btn ghost sm" id="fp-copy-path" title="复制完整远端路径">复制路径</button>
            <button type="button" class="btn ghost sm" id="fp-refresh-btn" title="重新从服务器读取">刷新</button>
            <button type="button" class="btn sm" id="fp-download-btn">下载</button>
            ${
              p?.kind === 'text' && p.editable && this.subMode === 'edit'
                ? `<button type="button" class="btn primary sm" id="fp-save-btn" ${this.saving || !this.dirty ? 'disabled' : ''}>${
                    this.saving ? '保存中…' : this.dirty ? '保存 *' : '已保存'
                  }</button>`
                : ''
            }
            <button type="button" class="btn ghost icon" id="fp-close-btn" title="关闭 (Esc)">×</button>
          </div>
        </div>

        ${toolbarHtml}

        <div class="fp-body" id="fp-body">${bodyHtml}</div>

        <div class="fp-foot">
          <div class="fp-meta mono">
            <span title="完整路径">${esc(entry.fullPath)}</span>
            <span class="fp-meta-sep">·</span>
            <span>${fmtBytes(p?.size ?? entry.size)}</span>
            <span class="fp-meta-sep">·</span>
            <span>${esc(p?.permsText ?? entry.permsText)}</span>
            <span class="fp-meta-sep">·</span>
            <span>${fmtTime(p?.mtimeSecs ?? entry.mtimeSecs)}</span>
            ${p?.mime ? `<span class="fp-meta-sep">·</span><span>${esc(p.mime)}</span>` : ''}
            ${this.imgDims ? `<span class="fp-meta-sep">·</span><span>${esc(this.imgDims)}</span>` : ''}
          </div>
          <span class="mon-sub">${
            p?.kind === 'text' && p.editable && this.subMode === 'edit'
              ? '⌘S / Ctrl+S 保存 · Esc 关闭'
              : p?.kind === 'text' && this.subMode === 'source'
              ? '⌘F / Ctrl+F 文件内搜索 · Esc 关闭'
              : 'Esc 关闭预览'
          }</span>
        </div>
      </div>`;

    this.bindEvents(isMd, isJson, isHtml, isCsv, isSvg);
  }

  private buildSubToolbarHtml(isMd: boolean, isJson: boolean, isHtml: boolean, isCsv: boolean, isSvg: boolean): string {
    const p = this.preview;
    if (!p || this.loading || this.errorMsg) return '';

    if (p.kind === 'text') {
      const rich = isMd || isHtml || isCsv || isSvg;
      const showSliceSwitch = p.truncated;
      return `
        <div class="fp-subbar">
          <div class="fp-subbar-group">
            ${
              rich && !p.truncated
                ? `<button type="button" class="chip ${this.subMode === 'preview' ? 'active' : ''}" data-fp-sub="preview">预览</button>`
                : ''
            }
            <button type="button" class="chip ${this.subMode === 'source' ? 'active' : ''}" data-fp-sub="source">只读源码</button>
            ${
              p.editable
                ? `<button type="button" class="chip ${this.subMode === 'edit' ? 'active' : ''}" data-fp-sub="edit">编辑</button>`
                : ''
            }
            ${
              showSliceSwitch
                ? `<span class="fp-sub-sep"></span>
                  <button type="button" class="chip ${!p.fromTail ? 'active' : ''}" data-fp-slice="head">文件头部 256KB</button>
                  <button type="button" class="chip ${p.fromTail ? 'active' : ''}" data-fp-slice="tail">文件末尾 256KB</button>`
                : ''
            }
            ${
              isJson && p.editable
                ? `<span class="fp-sub-sep"></span>
                  <button type="button" class="btn ghost sm" id="fp-json-fmt">美化</button>
                  <button type="button" class="btn ghost sm" id="fp-json-min">压缩</button>`
                : ''
            }
          </div>
          <div class="fp-subbar-group">
            ${
              this.subMode === 'source'
                ? `<div class="fp-search-box">
                    <input type="text" id="fp-search-input" placeholder="搜索内容…" value="${esc(this.searchQuery)}" />
                    <span class="fp-search-count mono" id="fp-search-count">${
                      this.searchQuery ? `${this.searchTotal > 0 ? this.searchIdx + 1 : 0}/${this.searchTotal}` : ''
                    }</span>
                    <button type="button" class="btn ghost icon sm" id="fp-search-prev" title="上一处">↑</button>
                    <button type="button" class="btn ghost icon sm" id="fp-search-next" title="下一处">↓</button>
                  </div>`
                : ''
            }
            ${
              this.subMode === 'source' || this.subMode === 'edit'
                ? `<button type="button" class="chip ${this.wrapLines ? 'active' : ''}" id="fp-wrap-btn">自动换行</button>
                  <button type="button" class="btn ghost sm" id="fp-font-dec" title="缩小字号">A-</button>
                  <button type="button" class="btn ghost sm" id="fp-font-inc" title="放大字号">A+</button>`
                : ''
            }
            <button type="button" class="btn ghost sm" id="fp-copy-content">复制全文</button>
          </div>
        </div>`;
    }

    if (p.kind === 'image') {
      return `
        <div class="fp-subbar">
          <div class="fp-subbar-group">
            <button type="button" class="btn ghost sm" id="fp-img-out">缩小</button>
            <span class="mono" id="fp-img-zoom-label" style="font-size:11px;min-width:44px;text-align:center">${Math.round(this.imgZoom * 100)}%</span>
            <button type="button" class="btn ghost sm" id="fp-img-in">放大</button>
            <button type="button" class="btn ghost sm" id="fp-img-reset">适应 / 1:1</button>
          </div>
          <div class="fp-subbar-group">
            <button type="button" class="chip ${this.imgChecker ? 'active' : ''}" id="fp-img-checker">透明棋盘格</button>
          </div>
        </div>`;
    }

    return '';
  }

  private buildBodyHtml(isMd: boolean, isHtml: boolean, isCsv: boolean, isSvg: boolean): string {
    if (this.loading) {
      return `<div class="fp-state"><span class="mon-sub">正在从远端服务器读取文件…</span></div>`;
    }
    if (this.errorMsg) {
      return `<div class="fp-state">
        <div style="color:var(--color-danger);font-weight:600;margin-bottom:6px">读取远端文件失败</div>
        <div class="mono" style="font-size:11.5px;color:var(--color-text-secondary);max-width:560px;word-break:break-all">${esc(this.errorMsg)}</div>
      </div>`;
    }
    const p = this.preview;
    if (!p) return '';

    if (p.kind === 'text') {
      const content = p.textContent ?? '';
      if (this.subMode === 'edit' && p.editable) {
        return `<textarea class="fp-editor mono ${this.wrapLines ? 'wrap' : ''}" id="fp-editor" style="font-size:${this.fontSize}px" spellcheck="false">${esc(this.editBuffer)}</textarea>`;
      }
      if (this.subMode === 'preview') {
        if (isMd) {
          return `<div class="fp-md-view">${renderSafeMarkdown(content)}</div>`;
        }
        if (isHtml) {
          return `<iframe class="fp-html-frame" sandbox="" srcdoc="${esc(content)}" title="HTML 安全沙箱预览"></iframe>`;
        }
        if (isCsv) {
          const delim = extOf(p.name) === 'tsv' ? '\t' : ',';
          const rows = parseDelimited(content, delim);
          if (rows.length === 0) return `<div class="fp-state">表格为空</div>`;
          const head = rows[0];
          const body = rows.slice(1);
          return `<div class="fp-csv-wrap">
            <table class="fp-md-table">
              <thead><tr><th class="fp-row-num">#</th>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>
              <tbody>${body
                .map(
                  (r, ri) =>
                    `<tr><td class="fp-row-num mono">${ri + 1}</td>${head
                      .map((_h, ci) => `<td>${esc(r[ci] ?? '')}</td>`)
                      .join('')}</tr>`
                )
                .join('')}</tbody>
            </table>
            ${rows.length >= 500 ? `<div class="callout info" style="margin:10px">仅预览前 500 行，可切换「只读源码」或下载查看完整文件。</div>` : ''}
          </div>`;
        }
        if (isSvg && p.binaryBase64) {
          return `<div class="fp-media-stage ${this.imgChecker ? 'checker' : ''}">
            <img class="fp-image" id="fp-img-el" src="data:image/svg+xml;base64,${p.binaryBase64}" alt="${esc(p.name)}" />
          </div>`;
        }
      }

      // 默认只读源码（带行号 + 文件内搜索高亮）
      const lineCount = content === '' ? 1 : content.split('\n').length;
      const lineNums = Array.from({ length: Math.min(lineCount, 20000) }, (_, i) => i + 1).join('\n');
      const { html, count } = highlightSearchInText(content, this.searchQuery);
      this.searchTotal = count;
      if (this.searchIdx >= count) this.searchIdx = 0;

      return `
        ${
          p.truncated
            ? `<div class="fp-banner">文件较大（${fmtBytes(p.size)}），当前仅显示${p.fromTail ? '末尾' : '头部'} ${fmtBytes(p.readBytes)} 只读切片（如需完整查看或编辑请下载）。</div>`
            : ''
        }
        <div class="fp-code-wrap" style="font-size:${this.fontSize}px">
          ${this.wrapLines ? '' : `<pre class="fp-gutter mono" aria-hidden="true">${lineNums}</pre>`}
          <pre class="fp-code mono ${this.wrapLines ? 'wrap' : ''}" id="fp-code-pre">${html || ' '}</pre>
        </div>`;
    }

    if (p.kind === 'image' && this.objectUrl) {
      return `<div class="fp-media-stage ${this.imgChecker ? 'checker' : ''}">
        <img class="fp-image" id="fp-img-el" src="${this.objectUrl}" alt="${esc(p.name)}" style="transform:scale(${this.imgZoom})" />
      </div>`;
    }

    if (p.kind === 'pdf' && this.objectUrl) {
      return `<iframe class="fp-pdf-frame" src="${this.objectUrl}" title="${esc(p.name)}"></iframe>`;
    }

    if (p.kind === 'audio' && this.objectUrl) {
      return `<div class="fp-state">
        <div style="font-weight:600;font-size:14px;margin-bottom:12px">${esc(p.name)}</div>
        <audio controls src="${this.objectUrl}" style="width:min(520px, 90%)"></audio>
        <div class="mon-sub" style="margin-top:10px">${esc(p.mime)} · ${fmtBytes(p.size)}</div>
      </div>`;
    }

    if (p.kind === 'video' && this.objectUrl) {
      return `<div class="fp-media-stage">
        <video class="fp-video" controls src="${this.objectUrl}"></video>
      </div>`;
    }

    if (p.kind === 'binary') {
      return `<div class="fp-binary-wrap">
        <div class="fp-banner">检测到二进制文件（${esc(p.mime)}，共 ${fmtBytes(p.size)}），以下为前 ${fmtBytes(p.readBytes)} 的十六进制与 ASCII 对照预览。</div>
        <pre class="fp-hex mono">${esc(p.hexDump ?? '')}</pre>
      </div>`;
    }

    return `<div class="fp-state">
      <div style="font-weight:600;font-size:14px;margin-bottom:6px">文件体积超出在线预览上限</div>
      <div class="mon-sub" style="margin-bottom:14px">${esc(p.name)}（${fmtBytes(p.size)} · ${esc(p.mime)}）</div>
      <button type="button" class="btn primary" id="fp-state-download">下载到本地查看</button>
    </div>`;
  }

  private scrollToActiveSearchHit(): void {
    const pre = this.backdrop?.querySelector<HTMLElement>('#fp-code-pre');
    if (!pre) return;
    pre.querySelectorAll('.fp-hit.active').forEach((el) => el.classList.remove('active'));
    const countEl = this.backdrop?.querySelector<HTMLElement>('#fp-search-count');
    if (this.searchTotal === 0 || !this.searchQuery) {
      if (countEl) countEl.textContent = '';
      return;
    }
    const target = pre.querySelector<HTMLElement>(`[data-hit-idx="${this.searchIdx}"]`);
    if (target) {
      target.classList.add('active');
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
    if (countEl) countEl.textContent = `${this.searchIdx + 1}/${this.searchTotal}`;
  }

  private bindEvents(isMd: boolean, isJson: boolean, isHtml: boolean, isCsv: boolean, isSvg: boolean): void {
    if (!this.backdrop || !this.ctx) return;

    this.backdrop.querySelector('#fp-close-btn')?.addEventListener('click', () => this.close());
    this.backdrop.querySelector('#fp-refresh-btn')?.addEventListener('click', () => void this.load(this.subMode === 'edit'));
    this.backdrop.querySelector('#fp-prev-btn')?.addEventListener('click', () => this.navigateSibling(-1));
    this.backdrop.querySelector('#fp-next-btn')?.addEventListener('click', () => this.navigateSibling(1));
    this.backdrop.querySelector('#fp-download-btn')?.addEventListener('click', () => {
      if (this.ctx) this.ctx.onDownload(this.ctx.entry);
    });
    this.backdrop.querySelector('#fp-state-download')?.addEventListener('click', () => {
      if (this.ctx) this.ctx.onDownload(this.ctx.entry);
    });
    this.backdrop.querySelector('#fp-copy-path')?.addEventListener('click', async () => {
      if (!this.ctx) return;
      try {
        await navigator.clipboard.writeText(this.ctx.entry.fullPath);
        showToast('已复制远端路径');
      } catch {
        showToast(this.ctx.entry.fullPath);
      }
    });
    this.backdrop.querySelector('#fp-copy-content')?.addEventListener('click', async () => {
      const text = this.subMode === 'edit' ? this.editBuffer : (this.preview?.textContent ?? '');
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制文件内容');
      } catch {
        showToast('复制失败');
      }
    });
    this.backdrop.querySelector('#fp-save-btn')?.addEventListener('click', () => void this.saveCurrent());

    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-fp-sub]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.fpSub as TextSubMode;
        if (next === this.subMode) return;
        this.subMode = next;
        this.render();
      });
    });

    this.backdrop.querySelectorAll<HTMLButtonElement>('[data-fp-slice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.mode = btn.dataset.fpSlice as FilePreviewMode;
        void this.load(false);
      });
    });

    if (isJson) {
      this.backdrop.querySelector('#fp-json-fmt')?.addEventListener('click', () => {
        try {
          const parsed = JSON.parse(this.subMode === 'edit' ? this.editBuffer : (this.preview?.textContent ?? ''));
          this.editBuffer = JSON.stringify(parsed, null, 2);
          this.subMode = 'edit';
          this.dirty = this.editBuffer !== (this.preview?.textContent ?? '');
          this.render();
        } catch (e) {
          showToast(`JSON 格式化失败：${String(e)}`);
        }
      });
      this.backdrop.querySelector('#fp-json-min')?.addEventListener('click', () => {
        try {
          const parsed = JSON.parse(this.subMode === 'edit' ? this.editBuffer : (this.preview?.textContent ?? ''));
          this.editBuffer = JSON.stringify(parsed);
          this.subMode = 'edit';
          this.dirty = this.editBuffer !== (this.preview?.textContent ?? '');
          this.render();
        } catch (e) {
          showToast(`JSON 压缩失败：${String(e)}`);
        }
      });
    }

    this.backdrop.querySelector('#fp-wrap-btn')?.addEventListener('click', () => {
      this.wrapLines = !this.wrapLines;
      this.render();
    });
    this.backdrop.querySelector('#fp-font-dec')?.addEventListener('click', () => {
      this.fontSize = Math.max(10.5, this.fontSize - 1);
      this.render();
    });
    this.backdrop.querySelector('#fp-font-inc')?.addEventListener('click', () => {
      this.fontSize = Math.min(20, this.fontSize + 1);
      this.render();
    });

    const editorEl = this.backdrop.querySelector<HTMLTextAreaElement>('#fp-editor');
    editorEl?.addEventListener('input', () => {
      this.editBuffer = editorEl.value;
      this.dirty = this.editBuffer !== (this.preview?.textContent ?? '');
      this.renderFooterAndButtons();
    });
    editorEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = editorEl.selectionStart;
        const end = editorEl.selectionEnd;
        editorEl.value = `${editorEl.value.slice(0, start)}  ${editorEl.value.slice(end)}`;
        editorEl.selectionStart = editorEl.selectionEnd = start + 2;
        this.editBuffer = editorEl.value;
        this.dirty = true;
        this.renderFooterAndButtons();
      }
    });

    const searchInput = this.backdrop.querySelector<HTMLInputElement>('#fp-search-input');
    searchInput?.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      this.searchIdx = 0;
      const body = this.backdrop?.querySelector<HTMLElement>('#fp-body');
      if (body) body.innerHTML = this.buildBodyHtml(isMd, isHtml, isCsv, isSvg);
      this.scrollToActiveSearchHit();
    });
    searchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && this.searchTotal > 0) {
        e.preventDefault();
        this.searchIdx = e.shiftKey
          ? (this.searchIdx - 1 + this.searchTotal) % this.searchTotal
          : (this.searchIdx + 1) % this.searchTotal;
        this.scrollToActiveSearchHit();
      }
    });
    this.backdrop.querySelector('#fp-search-prev')?.addEventListener('click', () => {
      if (this.searchTotal <= 0) return;
      this.searchIdx = (this.searchIdx - 1 + this.searchTotal) % this.searchTotal;
      this.scrollToActiveSearchHit();
    });
    this.backdrop.querySelector('#fp-search-next')?.addEventListener('click', () => {
      if (this.searchTotal <= 0) return;
      this.searchIdx = (this.searchIdx + 1) % this.searchTotal;
      this.scrollToActiveSearchHit();
    });
    if (this.subMode === 'source' && this.searchQuery) {
      this.scrollToActiveSearchHit();
    }

    const imgEl = this.backdrop.querySelector<HTMLImageElement>('#fp-img-el');
    imgEl?.addEventListener('load', () => {
      const dims = `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`;
      if (this.imgDims !== dims) {
        this.imgDims = dims;
        const meta = this.backdrop?.querySelector('.fp-meta');
        if (meta && !meta.textContent?.includes(dims)) {
          const sep = document.createElement('span');
          sep.className = 'fp-meta-sep';
          sep.textContent = '·';
          const span = document.createElement('span');
          span.textContent = dims;
          meta.appendChild(sep);
          meta.appendChild(span);
        }
      }
    });
    const updateZoom = (next: number) => {
      this.imgZoom = Math.min(5, Math.max(0.2, Math.round(next * 100) / 100));
      if (imgEl) imgEl.style.transform = `scale(${this.imgZoom})`;
      const label = this.backdrop?.querySelector<HTMLElement>('#fp-img-zoom-label');
      if (label) label.textContent = `${Math.round(this.imgZoom * 100)}%`;
    };
    this.backdrop.querySelector('#fp-img-in')?.addEventListener('click', () => updateZoom(this.imgZoom * 1.25));
    this.backdrop.querySelector('#fp-img-out')?.addEventListener('click', () => updateZoom(this.imgZoom / 1.25));
    this.backdrop.querySelector('#fp-img-reset')?.addEventListener('click', () => updateZoom(1));
    this.backdrop.querySelector('#fp-img-checker')?.addEventListener('click', () => {
      this.imgChecker = !this.imgChecker;
      this.render();
    });
  }
}
