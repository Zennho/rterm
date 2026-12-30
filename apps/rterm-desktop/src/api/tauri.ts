import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type {
  AgentKeySummary,
  AppSettings,
  AutoTunnelsResult,
  ChallengeAnswer,
  DirListing,
  DirTransferSummary,
  FilePreviewMode,
  HostConfig,
  HostMetricsSnapshot,
  KnownHostRecord,
  LocalRootItem,
  LocalSessionInfo,
  LocalShellInfo,
  RemoteFilePreview,
  RuntimeEnvInfo,
  SerialPortInfo,
  SerialProfile,
  SerialSessionInfo,
  SessionEvent,
  SessionInfo,
  SftpEntry,
  TransferProgress,
  TunnelRule,
  VaultKeyMeta,
  X11ChannelStats,
  X11ProbeResult
} from './types';

/** 判断当前是否运行于 Tauri 2 原生 WebView 宿主环境 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 解码 Rust 侧 `encode_pty_frame` 发送的原始二进制 PTY 帧 */
export function decodePtyFrame(raw: ArrayBuffer | Uint8Array): { paneId: string; data: Uint8Array } {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 4) {
    return { paneId: 'main', data: bytes };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pidLen = view.getUint32(0, true);
  if (4 + pidLen > bytes.byteLength) {
    return { paneId: 'main', data: bytes };
  }
  const paneId = new TextDecoder().decode(bytes.subarray(4, 4 + pidLen));
  return { paneId, data: bytes.subarray(4 + pidLen) };
}

export async function subscribeEvents(handler: (evt: SessionEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<SessionEvent>('rterm://event', (e) => handler(e.payload));
}

export async function listHosts(): Promise<HostConfig[]> {
  if (!isTauriRuntime()) return [];
  return invoke<HostConfig[]>('list_hosts');
}

export async function saveHost(host: HostConfig): Promise<HostConfig> {
  return invoke<HostConfig>('save_host', { host });
}

export async function deleteHost(hostId: string): Promise<void> {
  return invoke('delete_host', { hostId });
}

export async function hostHasSavedPassword(hostId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('host_has_saved_password', { hostId });
}

export async function hostSetPassword(hostId: string, password: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke('host_set_password', { hostId, password });
}

export async function hostClearPassword(hostId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke('host_clear_password', { hostId });
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return {
      theme: 'dark',
      terminalFontSize: 13,
      sftpConcurrency: 3,
      sftpSpeedLimitBps: 0,
      defaultX11Trusted: false,
      strictHostKey: true,
      agentForwardDefault: false,
      keepaliveSecs: 30,
      autoUpdate: true
    };
  }
  return invoke<AppSettings>('get_settings');
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  return invoke<AppSettings>('save_settings', { settings });
}

export async function connectSession(
  hostId: string,
  cols: number,
  rows: number,
  onFrame: (paneId: string, data: Uint8Array) => void
): Promise<SessionInfo> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (raw) => {
    const decoded = decodePtyFrame(raw);
    onFrame(decoded.paneId, decoded.data);
  };
  return invoke<SessionInfo>('connect_session', { hostId, cols, rows, ptyChannel: ch });
}

export async function respondChallenge(challengeId: string, answer: ChallengeAnswer): Promise<void> {
  return invoke('respond_challenge', { challengeId, answer });
}

export async function disconnectSession(sessionId: string): Promise<void> {
  return invoke('disconnect_session', { sessionId });
}

export async function openSplitPty(
  sessionId: string,
  paneId: string,
  cols: number,
  rows: number,
  onFrame: (paneId: string, data: Uint8Array) => void
): Promise<void> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (raw) => {
    const decoded = decodePtyFrame(raw);
    onFrame(decoded.paneId, decoded.data);
  };
  return invoke('open_split_pty', { sessionId, paneId, cols, rows, ptyChannel: ch });
}

export async function closeSplitPty(sessionId: string, paneId: string): Promise<void> {
  return invoke('close_split_pty', { sessionId, paneId });
}

export async function terminalWrite(sessionId: string, paneId: string, data: Uint8Array): Promise<void> {
  return invoke('terminal_write', { sessionId, paneId, data: Array.from(data) });
}

export async function terminalResize(sessionId: string, paneId: string, cols: number, rows: number): Promise<void> {
  return invoke('terminal_resize', { sessionId, paneId, cols, rows });
}

export async function sftpListLocal(path?: string): Promise<DirListing> {
  if (!isTauriRuntime()) return { path: '~', entries: [] };
  return invoke<DirListing>('sftp_list_local', { path: path ?? null });
}

export async function sftpListLocalRoots(): Promise<LocalRootItem[]> {
  if (!isTauriRuntime()) {
    return [{ label: '根目录 /', path: '/', kind: 'root' }];
  }
  return invoke<LocalRootItem[]>('sftp_list_local_roots');
}

export async function sftpListRemote(sessionId: string, path: string): Promise<DirListing> {
  return invoke<DirListing>('sftp_list_remote', { sessionId, path });
}

export async function sftpMkdir(sessionId: string, path: string): Promise<void> {
  return invoke('sftp_mkdir', { sessionId, path });
}

export async function sftpCreateFile(sessionId: string, path: string): Promise<void> {
  return invoke('sftp_create_file', { sessionId, path });
}

export async function sftpChmod(sessionId: string, path: string, mode: number): Promise<void> {
  return invoke('sftp_chmod', { sessionId, path, mode });
}

export async function sftpRename(sessionId: string, from: string, to: string): Promise<void> {
  return invoke('sftp_rename', { sessionId, from, to });
}

export async function sftpRemove(
  sessionId: string,
  path: string,
  isDir: boolean,
  recursive = false
): Promise<void> {
  return invoke('sftp_remove', { sessionId, path, isDir, recursive });
}

export async function sftpPreviewRemoteFile(
  sessionId: string,
  path: string,
  mode: FilePreviewMode = 'auto'
): Promise<RemoteFilePreview> {
  return invoke<RemoteFilePreview>('sftp_preview_remote_file', { sessionId, path, mode });
}

export async function sftpWriteRemoteFile(
  sessionId: string,
  path: string,
  content: string,
  modeHint?: number
): Promise<SftpEntry> {
  return invoke<SftpEntry>('sftp_write_remote_file', {
    sessionId,
    path,
    content,
    modeHint: modeHint ?? null
  });
}

export async function sftpUpload(sessionId: string, localPath: string, remotePath: string): Promise<TransferProgress> {
  return invoke<TransferProgress>('sftp_upload', { sessionId, localPath, remotePath });
}

export async function sftpDownload(sessionId: string, remotePath: string, localPath: string): Promise<TransferProgress> {
  return invoke<TransferProgress>('sftp_download', { sessionId, remotePath, localPath });
}

export async function sftpUploadDir(
  sessionId: string,
  localPath: string,
  remotePath: string
): Promise<DirTransferSummary> {
  return invoke<DirTransferSummary>('sftp_upload_dir', { sessionId, localPath, remotePath });
}

export async function sftpDownloadDir(
  sessionId: string,
  remotePath: string,
  localPath: string
): Promise<DirTransferSummary> {
  return invoke<DirTransferSummary>('sftp_download_dir', { sessionId, remotePath, localPath });
}

export async function sftpTransferRemoteToRemote(
  sourceSessionId: string,
  targetSessionId: string,
  sourcePath: string,
  targetPath: string
): Promise<TransferProgress> {
  return invoke<TransferProgress>('sftp_transfer_remote_to_remote', {
    sourceSessionId,
    targetSessionId,
    sourcePath,
    targetPath
  });
}

export async function sftpTransferRemoteToRemoteDir(
  sourceSessionId: string,
  targetSessionId: string,
  sourcePath: string,
  targetPath: string
): Promise<DirTransferSummary> {
  return invoke<DirTransferSummary>('sftp_transfer_remote_to_remote_dir', {
    sourceSessionId,
    targetSessionId,
    sourcePath,
    targetPath
  });
}

export async function sftpUploadLocalPaths(
  sessionId: string,
  localPaths: string[],
  remoteDir: string
): Promise<DirTransferSummary> {
  return invoke<DirTransferSummary>('sftp_upload_local_paths', { sessionId, localPaths, remoteDir });
}

export type WindowDragDropPayload =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' };

/** 订阅 Tauri 2 原生窗口文件拖拽事件 */
export async function subscribeWindowDragDrop(
  handler: (payload: WindowDragDropPayload) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  const win = getCurrentWebviewWindow();
  return win.onDragDropEvent((e) => {
    handler(e.payload as WindowDragDropPayload);
  });
}

export async function sftpListTransfers(): Promise<TransferProgress[]> {
  if (!isTauriRuntime()) return [];
  return invoke<TransferProgress[]>('sftp_list_transfers');
}

export async function sftpCancelTransfer(transferId: string): Promise<void> {
  return invoke('sftp_cancel_transfer', { transferId });
}

export async function sftpTogglePauseTransfer(transferId: string): Promise<boolean> {
  return invoke<boolean>('sftp_toggle_pause_transfer', { transferId });
}

export async function sftpClearFinished(): Promise<void> {
  return invoke('sftp_clear_finished');
}

export async function monitorGetHistory(sessionId: string): Promise<HostMetricsSnapshot[]> {
  return invoke<HostMetricsSnapshot[]>('monitor_get_history', { sessionId });
}

export async function monitorSetInterval(sessionId: string, secs: number): Promise<void> {
  return invoke('monitor_set_interval', { sessionId, secs });
}

export async function monitorSetPaused(sessionId: string, paused: boolean): Promise<void> {
  return invoke('monitor_set_paused', { sessionId, paused });
}

export async function x11ProbeLocal(): Promise<X11ProbeResult[]> {
  if (!isTauriRuntime()) return [];
  return invoke<X11ProbeResult[]>('x11_probe_local');
}

export async function x11ListChannels(): Promise<X11ChannelStats[]> {
  if (!isTauriRuntime()) return [];
  return invoke<X11ChannelStats[]>('x11_list_channels');
}

export async function x11CloseChannel(sessionId: string, channelId: number): Promise<void> {
  return invoke('x11_close_channel', { sessionId, channelId });
}

export async function tunnelsList(): Promise<TunnelRule[]> {
  if (!isTauriRuntime()) return [];
  return invoke<TunnelRule[]>('tunnels_list');
}

export async function tunnelsAdd(rule: TunnelRule): Promise<TunnelRule> {
  return invoke<TunnelRule>('tunnels_add', { rule });
}

export async function tunnelsToggle(
  ruleId: string,
  enable: boolean,
  sessionId?: string | null
): Promise<TunnelRule> {
  return invoke<TunnelRule>('tunnels_toggle', {
    ruleId,
    enable,
    sessionId: sessionId ?? null
  });
}

export async function tunnelsStartAutoForSession(
  sessionId: string,
  hostId: string
): Promise<AutoTunnelsResult> {
  if (!isTauriRuntime()) return { started: [], failed: [] };
  return invoke<AutoTunnelsResult>('tunnels_start_auto_for_session', { sessionId, hostId });
}

export async function tunnelsRemove(ruleId: string): Promise<void> {
  return invoke('tunnels_remove', { ruleId });
}

export async function vaultListKeys(): Promise<VaultKeyMeta[]> {
  if (!isTauriRuntime()) return [];
  return invoke<VaultKeyMeta[]>('vault_list_keys');
}

export async function vaultGenerateEd25519(name: string, passphrase?: string): Promise<[VaultKeyMeta, string]> {
  return invoke<[VaultKeyMeta, string]>('vault_generate_ed25519', { name, passphrase: passphrase ?? null });
}

export async function vaultListAgentKeys(): Promise<AgentKeySummary[]> {
  if (!isTauriRuntime()) return [];
  return invoke<AgentKeySummary[]>('vault_list_agent_keys');
}

export async function vaultListKnownHosts(): Promise<KnownHostRecord[]> {
  if (!isTauriRuntime()) return [];
  return invoke<KnownHostRecord[]>('vault_list_known_hosts');
}

export async function vaultRemoveKnownHost(line: number): Promise<void> {
  return invoke('vault_remove_known_host', { line });
}

/* ===== 串口终端 API ===== */

export async function serialListPorts(): Promise<SerialPortInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SerialPortInfo[]>('serial_list_ports');
}

export async function serialListProfiles(): Promise<SerialProfile[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SerialProfile[]>('serial_list_profiles');
}

export async function serialSaveProfile(profile: SerialProfile): Promise<SerialProfile> {
  return invoke<SerialProfile>('serial_save_profile', { profile });
}

export async function serialDeleteProfile(profileId: string): Promise<void> {
  return invoke('serial_delete_profile', { profileId });
}

export async function serialConnect(
  config: SerialProfile,
  onFrame: (paneId: string, data: Uint8Array) => void
): Promise<SerialSessionInfo> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (raw) => {
    const decoded = decodePtyFrame(raw);
    onFrame(decoded.paneId, decoded.data);
  };
  return invoke<SerialSessionInfo>('serial_connect', { config, ptyChannel: ch });
}

export async function serialDisconnect(sessionId: string): Promise<void> {
  return invoke('serial_disconnect', { sessionId });
}

export async function serialWrite(sessionId: string, data: Uint8Array): Promise<void> {
  return invoke('serial_write', { sessionId, data: Array.from(data) });
}

export async function serialSetSignals(
  sessionId: string,
  dtr?: boolean,
  rts?: boolean
): Promise<[boolean, boolean]> {
  return invoke<[boolean, boolean]>('serial_set_signals', {
    sessionId,
    dtr: dtr ?? null,
    rts: rts ?? null
  });
}

export async function serialSendBreak(sessionId: string, durationMs = 250): Promise<void> {
  return invoke('serial_send_break', { sessionId, durationMs });
}

export async function serialSetBaudRate(sessionId: string, baudRate: number): Promise<void> {
  return invoke('serial_set_baud_rate', { sessionId, baudRate });
}

/* ===== 本地终端 PTY API ===== */

export async function localListShells(): Promise<LocalShellInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<LocalShellInfo[]>('local_list_shells');
}

export async function localOpen(
  shellPath: string | null,
  cwd: string | null,
  cols: number,
  rows: number,
  onFrame: (paneId: string, data: Uint8Array) => void
): Promise<LocalSessionInfo> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (raw) => {
    const decoded = decodePtyFrame(raw);
    onFrame(decoded.paneId, decoded.data);
  };
  return invoke<LocalSessionInfo>('local_open', {
    shellPath,
    cwd,
    cols,
    rows,
    ptyChannel: ch
  });
}

export async function localClose(sessionId: string): Promise<void> {
  return invoke('local_close', { sessionId });
}

export async function localWrite(sessionId: string, data: Uint8Array): Promise<void> {
  return invoke('local_write', { sessionId, data: Array.from(data) });
}

export async function localResize(sessionId: string, cols: number, rows: number): Promise<void> {
  return invoke('local_resize', { sessionId, cols, rows });
}

export async function getRuntimeEnv(): Promise<RuntimeEnvInfo> {
  if (!isTauriRuntime()) {
    return {
      os: 'browser-preview',
      arch: 'web',
      agentAvailable: false,
      agentSummary: '浏览器预览模式',
      serialPortCount: 0,
      defaultShell: null,
      x11Probes: [
        {
          platform: 'macos',
          name: 'macOS · XQuartz',
          available: false,
          status: '预览',
          endpoint: '/private/tmp/com.apple.launchd.*/org.xquartz:0',
          detail: '启动 Tauri 原生应用后将自动探测本机 X Server 与 SSH Agent。'
        },
        {
          platform: 'linux',
          name: 'Linux · X11 / XWayland',
          available: false,
          status: '预览',
          endpoint: '/tmp/.X11-unix/X0',
          detail: '支持 Unix Domain Socket 零拷贝转发。'
        },
        {
          platform: 'windows',
          name: 'Windows · VcXsrv / WSLg',
          available: false,
          status: '预览',
          endpoint: '127.0.0.1:6000',
          detail: '兼容 VcXsrv / X410 / WSLg 回环端口。'
        }
      ]
    };
  }
  return invoke<RuntimeEnvInfo>('get_runtime_env');
}
