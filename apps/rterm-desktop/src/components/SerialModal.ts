import { serialDeleteProfile, serialListPorts, serialSaveProfile } from '../api/tauri';
import type {
  SerialDataBits,
  SerialFlowControl,
  SerialLineEnding,
  SerialParity,
  SerialPortInfo,
  SerialProfile,
  SerialStopBits
} from '../api/types';
import { esc, showToast } from '../utils';

export const BAUD_PRESETS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 1500000, 2000000];

function defaultSerialProfile(): SerialProfile {
  return {
    id: `serial-${Date.now()}`,
    name: '',
    group: '串口设备',
    portName: '',
    baudRate: 115200,
    dataBits: 'eight',
    parity: 'none',
    stopBits: 'one',
    flowControl: 'none',
    dtr: true,
    rts: false,
    localEcho: false,
    lineEnding: 'cr',
    hexDisplay: false
  };
}

/** 从串口路径提取简短可读别名 */
function shortPortLabel(portName: string): string {
  return portName.replace(/^\/dev\/(cu|tty)\./, '').replace(/^\/dev\//, '') || portName;
}

/** 串口连接配置新建/编辑弹层 */
export class SerialModal {
  private backdrop: HTMLElement;
  private draft: SerialProfile | null = null;
  private isEdit = false;
  private customBaud = false;
  private ports: SerialPortInfo[] = [];
  private loadingPorts = false;
  private openSeq = 0;
  private onSaved: (profile: SerialProfile, connectAfter: boolean) => void;
  private onDeleted: (profileId: string) => void;

  constructor(
    backdrop: HTMLElement,
    onSaved: (profile: SerialProfile, connectAfter: boolean) => void,
    onDeleted: (profileId: string) => void
  ) {
    this.backdrop = backdrop;
    this.onSaved = onSaved;
    this.onDeleted = onDeleted;
    this.backdrop.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });
  }

  public open(profile: SerialProfile | null): void {
    this.isEdit = !!profile;
    this.draft = profile ? JSON.parse(JSON.stringify(profile)) : defaultSerialProfile();
    this.customBaud = !BAUD_PRESETS.includes(this.draft!.baudRate);
    this.ports = [];
    const seq = ++this.openSeq;
    this.render();
    this.backdrop.classList.add('open');
    void this.loadPorts(seq);
  }

  public close(): void {
    this.openSeq++;
    this.backdrop.classList.remove('open');
    this.draft = null;
  }

  private async loadPorts(seq: number): Promise<void> {
    this.loadingPorts = true;
    this.renderPortPickerState();
    try {
      const list = await serialListPorts();
      if (seq !== this.openSeq || !this.draft) return;
      this.ports = list;
      // 新建且尚未填路径时默认选中首个探测到的串口
      if (!this.isEdit && !this.draft.portName && list.length > 0) {
        this.draft.portName = list[0].portName;
        if (!this.draft.name) {
          this.draft.name = shortPortLabel(list[0].portName);
        }
      }
      this.loadingPorts = false;
      this.syncInputs();
      this.render();
    } catch (e) {
      if (seq !== this.openSeq) return;
      this.loadingPorts = false;
      this.renderPortPickerState();
      showToast(`扫描本机串口失败：${String(e)}`);
    }
  }

  private renderPortPickerState(): void {
    const btn = this.backdrop.querySelector<HTMLButtonElement>('#sm-refresh-ports');
    if (btn) {
      btn.disabled = this.loadingPorts;
      btn.textContent = this.loadingPorts ? '扫描中…' : '刷新端口';
    }
  }

  private syncInputs(): void {
    if (!this.draft) return;
    const val = (id: string) =>
      this.backdrop.querySelector<HTMLInputElement | HTMLSelectElement>(id)?.value ?? '';
    const checked = (id: string) =>
      this.backdrop.querySelector<HTMLInputElement>(id)?.checked ?? false;

    const portEl = this.backdrop.querySelector<HTMLInputElement>('#sm-port');
    if (portEl) this.draft.portName = portEl.value.trim();
    const nameEl = this.backdrop.querySelector<HTMLInputElement>('#sm-name');
    if (nameEl) this.draft.name = nameEl.value.trim();
    const groupEl = this.backdrop.querySelector<HTMLInputElement>('#sm-group');
    if (groupEl) this.draft.group = groupEl.value.trim() || '串口设备';

    const baudPreset = val('#sm-baud-preset');
    if (baudPreset === 'custom') {
      this.customBaud = true;
      const customVal = Number(val('#sm-baud-custom'));
      if (Number.isFinite(customVal) && customVal > 0) {
        this.draft.baudRate = Math.round(customVal);
      }
    } else if (baudPreset) {
      this.customBaud = false;
      this.draft.baudRate = Number(baudPreset) || 115200;
    }

    const db = val('#sm-databits') as SerialDataBits;
    if (db) this.draft.dataBits = db;
    const par = val('#sm-parity') as SerialParity;
    if (par) this.draft.parity = par;
    const sb = val('#sm-stopbits') as SerialStopBits;
    if (sb) this.draft.stopBits = sb;
    const fc = val('#sm-flow') as SerialFlowControl;
    if (fc) this.draft.flowControl = fc;
    const le = val('#sm-eol') as SerialLineEnding;
    if (le) this.draft.lineEnding = le;

    if (this.backdrop.querySelector('#sm-dtr')) this.draft.dtr = checked('#sm-dtr');
    if (this.backdrop.querySelector('#sm-rts')) this.draft.rts = checked('#sm-rts');
    if (this.backdrop.querySelector('#sm-echo')) this.draft.localEcho = checked('#sm-echo');
    if (this.backdrop.querySelector('#sm-hex')) this.draft.hexDisplay = checked('#sm-hex');
  }

  private render(): void {
    const d = this.draft;
    if (!d) return;

    const portOptions =
      this.ports.length === 0
        ? `<option value="">${this.loadingPorts ? '正在扫描本机串口…' : '未探测到串口（可在下方手动输入路径）'}</option>`
        : [
            `<option value="">— 选择探测到的串口 —</option>`,
            ...this.ports.map(
              (p) =>
                `<option value="${esc(p.portName)}" ${d.portName === p.portName ? 'selected' : ''}>${esc(p.portName)} · ${esc(p.displayLabel)}</option>`
            )
          ].join('');

    this.backdrop.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-head">
          <h2 class="modal-title">${this.isEdit ? `编辑串口 · ${esc(d.name || d.portName)}` : '新建串口终端连接'}</h2>
          <button class="btn ghost icon" id="sm-close">×</button>
        </div>
        <div class="modal-body">
          <div class="form-section-title">设备与基础信息</div>
          <div class="field">
            <label>本机探测串口</label>
            <div style="display:flex;gap:6px">
              <select class="select mono" id="sm-port-pick" style="flex:1">${portOptions}</select>
              <button type="button" class="btn" id="sm-refresh-ports" ${this.loadingPorts ? 'disabled' : ''}>${this.loadingPorts ? '扫描中…' : '刷新端口'}</button>
            </div>
          </div>
          <div class="form-grid-3">
            <div class="field">
              <label>串口设备路径</label>
              <input class="input mono" id="sm-port" value="${esc(d.portName)}" placeholder="/dev/cu.usbserial-0001 或 COM3" />
            </div>
            <div class="field">
              <label>连接别名</label>
              <input class="input" id="sm-name" value="${esc(d.name)}" placeholder="留空自动使用端口简称" />
            </div>
            <div class="field">
              <label>分组</label>
              <input class="input" id="sm-group" value="${esc(d.group)}" />
            </div>
          </div>

          <div class="form-section-title">串口通讯参数</div>
          <div class="form-grid-3">
            <div class="field">
              <label>波特率</label>
              <select class="select mono" id="sm-baud-preset">
                ${BAUD_PRESETS.map(
                  (b) => `<option value="${b}" ${!this.customBaud && d.baudRate === b ? 'selected' : ''}>${b}</option>`
                ).join('')}
                <option value="custom" ${this.customBaud ? 'selected' : ''}>自定义…</option>
              </select>
            </div>
            ${
              this.customBaud
                ? `<div class="field">
                    <label>自定义波特率</label>
                    <input class="input mono" id="sm-baud-custom" type="number" min="1" value="${d.baudRate}" />
                  </div>`
                : `<div class="field">
                    <label>数据位</label>
                    <select class="select mono" id="sm-databits">
                      <option value="eight" ${d.dataBits === 'eight' ? 'selected' : ''}>8 位</option>
                      <option value="seven" ${d.dataBits === 'seven' ? 'selected' : ''}>7 位</option>
                      <option value="six" ${d.dataBits === 'six' ? 'selected' : ''}>6 位</option>
                      <option value="five" ${d.dataBits === 'five' ? 'selected' : ''}>5 位</option>
                    </select>
                  </div>`
            }
            <div class="field">
              <label>校验位</label>
              <select class="select" id="sm-parity">
                <option value="none" ${d.parity === 'none' ? 'selected' : ''}>无 (None)</option>
                <option value="odd" ${d.parity === 'odd' ? 'selected' : ''}>奇校验 (Odd)</option>
                <option value="even" ${d.parity === 'even' ? 'selected' : ''}>偶校验 (Even)</option>
              </select>
            </div>
          </div>
          <div class="form-grid-3">
            ${
              this.customBaud
                ? `<div class="field">
                    <label>数据位</label>
                    <select class="select mono" id="sm-databits">
                      <option value="eight" ${d.dataBits === 'eight' ? 'selected' : ''}>8 位</option>
                      <option value="seven" ${d.dataBits === 'seven' ? 'selected' : ''}>7 位</option>
                      <option value="six" ${d.dataBits === 'six' ? 'selected' : ''}>6 位</option>
                      <option value="five" ${d.dataBits === 'five' ? 'selected' : ''}>5 位</option>
                    </select>
                  </div>`
                : ''
            }
            <div class="field">
              <label>停止位</label>
              <select class="select mono" id="sm-stopbits">
                <option value="one" ${d.stopBits === 'one' ? 'selected' : ''}>1</option>
                <option value="two" ${d.stopBits === 'two' ? 'selected' : ''}>2</option>
              </select>
            </div>
            <div class="field">
              <label>流控</label>
              <select class="select" id="sm-flow">
                <option value="none" ${d.flowControl === 'none' ? 'selected' : ''}>无 (None)</option>
                <option value="hardware" ${d.flowControl === 'hardware' ? 'selected' : ''}>硬件 (RTS/CTS)</option>
                <option value="software" ${d.flowControl === 'software' ? 'selected' : ''}>软件 (XON/XOFF)</option>
              </select>
            </div>
            <div class="field">
              <label>发送行尾换行符</label>
              <select class="select mono" id="sm-eol">
                <option value="cr" ${d.lineEnding === 'cr' ? 'selected' : ''}>CR (\\r)</option>
                <option value="lf" ${d.lineEnding === 'lf' ? 'selected' : ''}>LF (\\n)</option>
                <option value="crLf" ${d.lineEnding === 'crLf' ? 'selected' : ''}>CRLF (\\r\\n)</option>
              </select>
            </div>
          </div>

          <div class="form-section-title">控制信号与终端行为</div>
          <div class="auth-detail-box">
            <div class="serial-toggle-grid">
              <label class="serial-check"><input type="checkbox" id="sm-dtr" ${d.dtr ? 'checked' : ''} /><span>DTR 初始拉高</span></label>
              <label class="serial-check"><input type="checkbox" id="sm-rts" ${d.rts ? 'checked' : ''} /><span>RTS 初始拉高</span></label>
              <label class="serial-check"><input type="checkbox" id="sm-echo" ${d.localEcho ? 'checked' : ''} /><span>本地回显</span></label>
              <label class="serial-check"><input type="checkbox" id="sm-hex" ${d.hexDisplay ? 'checked' : ''} /><span>HEX 十六进制显示</span></label>
            </div>
            <div class="callout info">连接后可在终端顶部工具条随时热切换波特率、DTR/RTS、Break、行尾、HEX 显示及底部快捷发送栏。</div>
          </div>
        </div>
        <div class="modal-foot">
          <div>${this.isEdit ? `<button class="btn danger sm" id="sm-delete">删除配置</button>` : `<span class="mon-sub">macOS 自动优先使用 /dev/cu.* 避免阻塞</span>`}</div>
          <div style="display:flex;gap:8px;flex-shrink:0">
            <button class="btn" id="sm-cancel">取消</button>
            <button class="btn" id="sm-save">保存</button>
            <button class="btn primary" id="sm-save-connect">保存并连接</button>
          </div>
        </div>
      </div>`;

    this.backdrop.querySelector('#sm-close')?.addEventListener('click', () => this.close());
    this.backdrop.querySelector('#sm-cancel')?.addEventListener('click', () => this.close());
    this.backdrop.querySelector('#sm-refresh-ports')?.addEventListener('click', () => {
      this.syncInputs();
      void this.loadPorts(this.openSeq);
    });

    this.backdrop.querySelector('#sm-port-pick')?.addEventListener('change', (e) => {
      if (!this.draft) return;
      this.syncInputs();
      const picked = (e.target as HTMLSelectElement).value;
      if (!picked) return;
      this.draft.portName = picked;
      if (!this.draft.name) {
        this.draft.name = shortPortLabel(picked);
      }
      this.render();
    });

    this.backdrop.querySelector('#sm-baud-preset')?.addEventListener('change', (e) => {
      if (!this.draft) return;
      this.syncInputs();
      const v = (e.target as HTMLSelectElement).value;
      this.customBaud = v === 'custom';
      if (!this.customBaud) {
        this.draft.baudRate = Number(v) || 115200;
      }
      this.render();
    });

    const handleSave = async (connectAfter: boolean) => {
      if (!this.draft) return;
      this.syncInputs();
      if (!this.draft.portName) {
        showToast('请选择或输入串口设备路径');
        return;
      }
      if (!Number.isFinite(this.draft.baudRate) || this.draft.baudRate <= 0) {
        showToast('请输入有效的正整数波特率');
        return;
      }
      if (!this.draft.name) {
        this.draft.name = shortPortLabel(this.draft.portName);
      }
      try {
        const saved = await serialSaveProfile(this.draft);
        this.close();
        this.onSaved(saved, connectAfter);
      } catch (e) {
        showToast(`保存串口配置失败：${String(e)}`);
      }
    };

    this.backdrop.querySelector('#sm-save')?.addEventListener('click', () => void handleSave(false));
    this.backdrop.querySelector('#sm-save-connect')?.addEventListener('click', () => void handleSave(true));
    this.backdrop.querySelector('#sm-delete')?.addEventListener('click', async () => {
      if (!this.draft) return;
      if (!window.confirm(`确认删除串口配置 ${this.draft.name || this.draft.portName}？`)) return;
      try {
        await serialDeleteProfile(this.draft.id);
        const id = this.draft.id;
        this.close();
        this.onDeleted(id);
      } catch (e) {
        showToast(`删除串口配置失败：${String(e)}`);
      }
    });
  }
}
