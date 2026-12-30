export type AuthMethod =
  | { type: 'password'; credentialRef: string | null; saveToKeyring: boolean }
  | { type: 'publicKey'; keyId: string | null; keyPath: string; hasPassphrase: boolean }
  | { type: 'sshAgent'; socketOverride: string | null; allowAgentForwarding: boolean }
  | { type: 'keyboardInteractive'; label: string; autoOtpRef: string | null }
  | { type: 'openSshCertificate'; privateKeyPath: string; certificatePath: string; expectedPrincipals: string[] }
  | { type: 'hardwareKeyFido2'; handlePath: string; requirePin: boolean; residentKey: boolean };

export interface AuthFallbackChain {
  methods: AuthMethod[];
  stopOnCancel: boolean;
}

export interface X11ForwardConfig {
  enabled: boolean;
  trusted: boolean;
  cookieProxy: boolean;
  screenNumber: number;
  localDisplayOverride: string | null;
  untrustedTimeoutSecs: number;
}

export interface MonitorConfig {
  enabled: boolean;
  intervalSecs: number;
}

export interface HostConfig {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authChain: AuthFallbackChain;
  proxyJump: string | null;
  x11: X11ForwardConfig;
  monitor: MonitorConfig;
  remoteRoot: string | null;
  keepaliveSecs: number;
}

export interface SessionInfo {
  sessionId: string;
  hostId: string;
  hostName: string;
  username: string;
  host: string;
  port: number;
  authUsed: string;
  kexAlgorithm: string;
  cipherAlgorithm: string;
  x11Enabled: boolean;
  x11Trusted: boolean;
  x11Display: string | null;
  remoteRoot: string;
}

export interface SftpEntry {
  name: string;
  fullPath: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  mode: number;
  permsText: string;
  mtimeSecs: number;
}

export type FilePreviewKind = 'text' | 'image' | 'pdf' | 'audio' | 'video' | 'binary' | 'tooLarge';
export type FilePreviewMode = 'auto' | 'head' | 'tail';

export interface RemoteFilePreview {
  path: string;
  name: string;
  size: number;
  mode: number;
  permsText: string;
  mtimeSecs: number;
  mime: string;
  kind: FilePreviewKind;
  truncated: boolean;
  fromTail: boolean;
  editable: boolean;
  readBytes: number;
  textContent?: string | null;
  binaryBase64?: string | null;
  hexDump?: string | null;
}

export interface DirListing {
  path: string;
  entries: SftpEntry[];
}

export interface LocalRootItem {
  label: string;
  path: string;
  kind: 'home' | 'folder' | 'drive' | 'root';
}

export interface TransferProgress {
  id: string;
  sessionId: string;
  targetSessionId?: string | null;
  sourceLabel?: string | null;
  targetLabel?: string | null;
  fileName: string;
  localPath: string;
  remotePath: string;
  direction: 'upload' | 'download' | 'remoteToRemote';
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  totalBytes: number;
  transferredBytes: number;
  speedBps: number;
  resumedFromOffset: number;
  error: string | null;
}

export interface CpuCoreMetric {
  core: number;
  usagePct: number;
}

export interface DiskMetric {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  usedPct: number;
  iops: number;
}

export interface ProcessMetric {
  pid: number;
  user: string;
  cpuPct: number;
  memPct: number;
  command: string;
}

export interface HostMetricsSnapshot {
  sessionId: string;
  timestampMs: number;
  osName: string;
  kernel: string;
  uptimeText: string;
  load1: number;
  load5: number;
  load15: number;
  rttMs: number;
  cpuTotalPct: number;
  cpuUserPct: number;
  cpuSysPct: number;
  cpuCores: CpuCoreMetric[];
  memTotalBytes: number;
  memUsedBytes: number;
  memCacheBytes: number;
  memBufBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  netRxBps: number;
  netTxBps: number;
  disks: DiskMetric[];
  processes: ProcessMetric[];
  degraded: boolean;
}

export interface X11ProbeResult {
  platform: string;
  name: string;
  available: boolean;
  status: string;
  endpoint: string;
  detail: string;
}

export interface X11ChannelStats {
  channelId: number;
  sessionId: string;
  hostName: string;
  peerAddr: string;
  display: string;
  trusted: boolean;
  cookieReplaced: boolean;
  bytesTx: number;
  bytesRx: number;
  openedAtMs: number;
}

export interface TunnelRule {
  id: string;
  name: string;
  tunnelType: 'local' | 'remote' | 'dynamic';
  hostId: string;
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
  autoStart?: boolean;
  active: boolean;
  bytesForwarded: number;
  activeConnections?: number;
  actualBindPort?: number | null;
  sessionId?: string | null;
}

export interface AutoTunnelsResult {
  started: TunnelRule[];
  failed: string[];
}

export interface VaultKeyMeta {
  id: string;
  name: string;
  algorithm: string;
  fingerprintSha256: string;
  keyPath: string;
  pubPath: string;
  loadedInAgent: boolean;
  source: string;
  createdAt: string;
}

export interface AgentKeySummary {
  algorithm: string;
  fingerprintSha256: string;
  comment: string;
}

export interface KnownHostRecord {
  line: number;
  hostPattern: string;
  algorithm: string;
  fingerprintSha256: string;
  hashed: boolean;
}

export interface AppSettings {
  theme: string;
  terminalFontSize: number;
  sftpConcurrency: number;
  sftpSpeedLimitBps: number;
  defaultX11Trusted: boolean;
  strictHostKey: boolean;
  agentForwardDefault: boolean;
  keepaliveSecs: number;
  autoUpdate: boolean;
}

export type SerialDataBits = 'five' | 'six' | 'seven' | 'eight';
export type SerialParity = 'none' | 'odd' | 'even';
export type SerialStopBits = 'one' | 'two';
export type SerialFlowControl = 'none' | 'software' | 'hardware';
export type SerialLineEnding = 'cr' | 'lf' | 'crLf';

export interface SerialPortInfo {
  portName: string;
  portType: string;
  manufacturer: string | null;
  product: string | null;
  serialNumber: string | null;
  vid: number | null;
  pid: number | null;
  displayLabel: string;
}

export interface SerialProfile {
  id: string;
  name: string;
  group: string;
  portName: string;
  baudRate: number;
  dataBits: SerialDataBits;
  parity: SerialParity;
  stopBits: SerialStopBits;
  flowControl: SerialFlowControl;
  dtr: boolean;
  rts: boolean;
  localEcho: boolean;
  lineEnding: SerialLineEnding;
  hexDisplay: boolean;
}

export interface SerialSessionInfo {
  sessionId: string;
  profileId: string | null;
  name: string;
  portName: string;
  baudRate: number;
  dataBits: SerialDataBits;
  parity: SerialParity;
  stopBits: SerialStopBits;
  flowControl: SerialFlowControl;
  dtr: boolean;
  rts: boolean;
  localEcho: boolean;
  lineEnding: SerialLineEnding;
  hexDisplay: boolean;
}

export interface DirTransferSummary {
  queuedFiles: number;
  createdDirs: number;
  skipped: number;
}

export interface LocalShellInfo {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
}

export interface LocalSessionInfo {
  sessionId: string;
  shellName: string;
  shellPath: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface RuntimeEnvInfo {
  os: string;
  arch: string;
  agentAvailable: boolean;
  agentSummary: string;
  x11Probes: X11ProbeResult[];
  serialPortCount: number;
  defaultShell?: string | null;
}

export type HostKeyVerdict =
  | { status: 'trusted' }
  | { status: 'unknown'; fingerprintSha256: string; algorithm: string }
  | { status: 'mismatch'; expectedSha256: string; actualSha256: string; algorithm: string; knownHostsLine: number | null };

export type AuthChallenge =
  | { kind: 'hostKeyConfirm'; challengeId: string; host: string; port: number; verdict: HostKeyVerdict }
  | { kind: 'passwordPrompt'; challengeId: string; host: string; username: string; reason: string }
  | { kind: 'passphrasePrompt'; challengeId: string; keyPath: string }
  | { kind: 'keyboardPrompt'; challengeId: string; name: string; instructions: string; prompts: { prompt: string; echo: boolean }[] }
  | { kind: 'fido2Touch'; challengeId: string; deviceHint: string; timeoutSecs: number };

export type ChallengeAnswer =
  | { kind: 'hostKeyDecision'; trust: boolean }
  | { kind: 'password'; password: string; save: boolean }
  | { kind: 'passphrase'; passphrase: string }
  | { kind: 'keyboardResponses'; responses: string[] }
  | { kind: 'cancel' };

export type SessionEvent =
  | { event: 'handshakeStage'; sessionId: string; stage: string; detail: string }
  | { event: 'challengeIssued'; sessionId: string; challenge: AuthChallenge }
  | { event: 'sessionReady'; info: SessionInfo }
  | { event: 'metricsUpdated'; snapshot: HostMetricsSnapshot }
  | { event: 'monitorError'; sessionId: string; message: string }
  | { event: 'transferUpdated'; progress: TransferProgress }
  | { event: 'x11ChannelOpened'; stats: X11ChannelStats }
  | { event: 'x11ChannelClosed'; sessionId: string; channelId: number; bytesTx: number; bytesRx: number }
  | { event: 'disconnected'; sessionId: string; reason: string };
