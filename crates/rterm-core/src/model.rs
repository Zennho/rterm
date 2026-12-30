use serde::{Deserialize, Serialize};

/// 单一 SSH 认证方式配置（明文凭据绝不落盘到 `state.json`，仅引用本地加密凭据库或连接时交互输入）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AuthMethod {
    /// 密码认证。
    Password {
        /// 本地加密凭据库中的凭据引用键名。
        credential_ref: Option<String>,
        /// 是否在首次输入成功后保存到本地加密凭据库。
        save_to_keyring: bool,
    },
    /// 本地私钥或 Vault 密钥文件认证。
    PublicKey {
        key_id: Option<String>,
        key_path: String,
        has_passphrase: bool,
    },
    /// 系统 SSH Agent 代理签名。
    SshAgent {
        socket_override: Option<String>,
        /// 遵循最小权限原则，默认强制关闭。
        allow_agent_forwarding: bool,
    },
    /// 键盘交互式认证（PAM / Google Authenticator TOTP / Duo）。
    KeyboardInteractive {
        label: String,
        auto_otp_ref: Option<String>,
    },
    /// OpenSSH CA 短期证书认证（配合 `-cert.pub`）。
    OpenSshCertificate {
        private_key_path: String,
        certificate_path: String,
        expected_principals: Vec<String>,
    },
    /// FIDO2 / U2F 硬件安全密钥（`sk-ssh-ed25519@openssh.com` 等）。
    HardwareKeyFido2 {
        handle_path: String,
        require_pin: bool,
        resident_key: bool,
    },
}

impl AuthMethod {
    /// 返回简短的界面显示名称。
    pub fn short_label(&self) -> &'static str {
        match self {
            Self::Password { .. } => "密码",
            Self::PublicKey { .. } => "公钥",
            Self::SshAgent { .. } => "Agent",
            Self::KeyboardInteractive { .. } => "2FA",
            Self::OpenSshCertificate { .. } => "证书",
            Self::HardwareKeyFido2 { .. } => "SK",
        }
    }

    /// 返回标准协议显示名称。
    pub fn display_name(&self) -> &'static str {
        match self {
            Self::Password { .. } => "Password",
            Self::PublicKey { .. } => "PublicKey",
            Self::SshAgent { .. } => "SSH Agent",
            Self::KeyboardInteractive { .. } => "2FA / PAM",
            Self::OpenSshCertificate { .. } => "OpenSSH Cert",
            Self::HardwareKeyFido2 { .. } => "FIDO2 / SK",
        }
    }
}

/// 按序执行的认证回退链。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthFallbackChain {
    pub methods: Vec<AuthMethod>,
    /// 用户主动取消某一步交互挑战时是否立即终止整个连接。
    pub stop_on_cancel: bool,
}

impl Default for AuthFallbackChain {
    fn default() -> Self {
        Self {
            methods: vec![
                AuthMethod::SshAgent {
                    socket_override: None,
                    allow_agent_forwarding: false,
                },
                AuthMethod::Password {
                    credential_ref: None,
                    save_to_keyring: true,
                },
            ],
            stop_on_cancel: true,
        }
    }
}

/// X11 图形转发配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct X11ForwardConfig {
    pub enabled: bool,
    /// `false` = Untrusted 隔离模式（默认推荐）；`true` = Trusted 模式。
    pub trusted: bool,
    /// 自动生成欺骗 Cookie 并在本地替换为真实 `~/.Xauthority` Cookie。
    pub cookie_proxy: bool,
    pub screen_number: u32,
    pub local_display_override: Option<String>,
    pub untrusted_timeout_secs: u64,
}

impl Default for X11ForwardConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            trusted: false,
            cookie_proxy: true,
            screen_number: 0,
            local_display_override: None,
            untrusted_timeout_secs: 1200,
        }
    }
}

/// 活跃 X11 转发通道实时统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct X11ChannelStats {
    pub channel_id: u32,
    pub session_id: String,
    pub host_name: String,
    pub peer_addr: String,
    pub display: String,
    pub trusted: bool,
    pub cookie_replaced: bool,
    pub bytes_tx: u64,
    pub bytes_rx: u64,
    pub opened_at_ms: i64,
}

/// 本地 X Server 探测诊断结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct X11ProbeResult {
    pub platform: String,
    pub name: String,
    pub available: bool,
    pub status: String,
    pub endpoint: String,
    pub detail: String,
}

/// 性能监控采集配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MonitorConfig {
    pub enabled: bool,
    pub interval_secs: u64,
}

impl Default for MonitorConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_secs: 2,
        }
    }
}

/// 主机资产完整配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub id: String,
    pub name: String,
    pub group: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_chain: AuthFallbackChain,
    /// 可选 ProxyJump 跳板主机 ID。
    pub proxy_jump: Option<String>,
    pub x11: X11ForwardConfig,
    pub monitor: MonitorConfig,
    pub remote_root: Option<String>,
    pub keepalive_secs: u64,
}

/// 单核 CPU 利用率指标。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuCoreMetric {
    pub core: usize,
    pub usage_pct: f32,
}

/// 磁盘挂载容量与吞吐指标。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetric {
    pub mount: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub used_pct: f32,
    pub iops: f64,
}

/// Top 进程条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMetric {
    pub pid: u32,
    pub user: String,
    pub cpu_pct: f32,
    pub mem_pct: f32,
    pub command: String,
}

/// 远端主机单次性能遥测快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMetricsSnapshot {
    pub session_id: String,
    pub timestamp_ms: i64,
    pub os_name: String,
    pub kernel: String,
    pub uptime_text: String,
    pub load_1: f32,
    pub load_5: f32,
    pub load_15: f32,
    pub rtt_ms: u32,
    pub cpu_total_pct: f32,
    pub cpu_user_pct: f32,
    pub cpu_sys_pct: f32,
    pub cpu_cores: Vec<CpuCoreMetric>,
    pub mem_total_bytes: u64,
    pub mem_used_bytes: u64,
    pub mem_cache_bytes: u64,
    pub mem_buf_bytes: u64,
    pub swap_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub net_rx_bps: f64,
    pub net_tx_bps: f64,
    pub disks: Vec<DiskMetric>,
    pub processes: Vec<ProcessMetric>,
    /// 当目标为 macOS / FreeBSD / 受限容器时标记降级模式。
    pub degraded: bool,
}

/// SFTP 文件或目录条目（本地与远端统一模型）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub full_path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mode: u32,
    pub perms_text: String,
    pub mtime_secs: i64,
}

/// 远端文件预览类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FilePreviewKind {
    Text,
    Image,
    Pdf,
    Audio,
    Video,
    Binary,
    TooLarge,
}

/// 远端文件预览读取模式。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum FilePreviewMode {
    #[default]
    Auto,
    Head,
    Tail,
}

/// 远端文件预览响应载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFilePreview {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mode: u32,
    pub perms_text: String,
    pub mtime_secs: i64,
    pub mime: String,
    pub kind: FilePreviewKind,
    pub truncated: bool,
    pub from_tail: bool,
    pub editable: bool,
    pub read_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hex_dump: Option<String>,
}

/// 传输方向。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
    RemoteToRemote,
}

/// 传输任务状态。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TransferStatus {
    Pending,
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

/// 文件冲突策略。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum ConflictPolicy {
    #[default]
    ResumeOrOverwrite,
    Overwrite,
    Skip,
    Rename,
}

/// SFTP 传输任务实时进度。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub id: String,
    pub session_id: String,
    /// 跨服务器直传时的目标会话 ID（本地上传/下载时为空）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    /// 跨服务器直传时的源服务器展示名称。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
    /// 跨服务器直传时的目标服务器展示名称。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    pub file_name: String,
    pub local_path: String,
    pub remote_path: String,
    pub direction: TransferDirection,
    pub status: TransferStatus,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub speed_bps: f64,
    pub resumed_from_offset: u64,
    pub error: Option<String>,
}

/// 端口转发类型。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TunnelType {
    Local,
    Remote,
    Dynamic,
}

/// 端口转发规则配置与运行态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelRule {
    pub id: String,
    pub name: String,
    pub tunnel_type: TunnelType,
    pub host_id: String,
    pub bind_host: String,
    pub bind_port: u16,
    pub target_host: String,
    pub target_port: u16,
    /// 连接对应 SSH 主机时是否自动启动该隧道。
    #[serde(default)]
    pub auto_start: bool,
    pub active: bool,
    pub bytes_forwarded: u64,
    /// 当前通过该隧道转发的实时活跃连接数。
    #[serde(default)]
    pub active_connections: u32,
    /// 实际监听端口（当 `bind_port == 0` 自动分配端口时用于展示真实端口）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_bind_port: Option<u16>,
    /// 承载该隧道的活跃 SSH 会话 ID（运行态）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Vault 密钥元数据（不包含私钥正文）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultKeyMeta {
    pub id: String,
    pub name: String,
    pub algorithm: String,
    pub fingerprint_sha256: String,
    pub key_path: String,
    pub pub_path: String,
    pub loaded_in_agent: bool,
    pub source: String,
    pub created_at: String,
}

/// `known_hosts` 记录项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostRecord {
    pub line: usize,
    pub host_pattern: String,
    pub algorithm: String,
    pub fingerprint_sha256: String,
    pub hashed: bool,
}

fn default_true() -> bool {
    true
}

/// 全局应用设置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String,
    pub terminal_font_size: f32,
    pub sftp_concurrency: usize,
    pub sftp_speed_limit_bps: u64,
    pub default_x11_trusted: bool,
    pub strict_host_key: bool,
    pub agent_forward_default: bool,
    pub keepalive_secs: u64,
    /// 启动时自动检查 GitHub 新版本并在后台静默下载更新。
    #[serde(default = "default_true")]
    pub auto_update: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "dark".to_owned(),
            terminal_font_size: 13.0,
            sftp_concurrency: 3,
            sftp_speed_limit_bps: 0,
            default_x11_trusted: false,
            strict_host_key: true,
            agent_forward_default: false,
            keepalive_secs: 30,
            auto_update: true,
        }
    }
}

/// HostKey 校验裁决结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostKeyVerdict {
    Trusted,
    Unknown {
        fingerprint_sha256: String,
        algorithm: String,
    },
    Mismatch {
        expected_sha256: String,
        actual_sha256: String,
        algorithm: String,
        known_hosts_line: Option<usize>,
    },
}

/// 挂起等待用户交互确认的质询信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AuthChallenge {
    HostKeyConfirm {
        challenge_id: String,
        host: String,
        port: u16,
        verdict: HostKeyVerdict,
    },
    PasswordPrompt {
        challenge_id: String,
        host: String,
        username: String,
        reason: String,
    },
    PassphrasePrompt {
        challenge_id: String,
        key_path: String,
    },
    KeyboardPrompt {
        challenge_id: String,
        name: String,
        instructions: String,
        prompts: Vec<KeyboardPromptItem>,
    },
    Fido2Touch {
        challenge_id: String,
        device_hint: String,
        timeout_secs: u64,
    },
}

/// Keyboard-Interactive 单个输入项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardPromptItem {
    pub prompt: String,
    pub echo: bool,
}

/// 前端对挂起质询的应答。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ChallengeAnswer {
    HostKeyDecision { trust: bool },
    Password { password: String, save: bool },
    Passphrase { passphrase: String },
    KeyboardResponses { responses: Vec<String> },
    Cancel,
}

/// 活跃会话元信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub host_id: String,
    pub host_name: String,
    pub username: String,
    pub host: String,
    pub port: u16,
    pub auth_used: String,
    pub kex_algorithm: String,
    pub cipher_algorithm: String,
    pub x11_enabled: bool,
    pub x11_trusted: bool,
    pub x11_display: Option<String>,
    pub remote_root: String,
}

/// 推向前端的会话生命周期与子系统事件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SessionEvent {
    HandshakeStage {
        session_id: String,
        stage: String,
        detail: String,
    },
    ChallengeIssued {
        session_id: String,
        challenge: AuthChallenge,
    },
    SessionReady {
        info: SessionInfo,
    },
    MetricsUpdated {
        snapshot: HostMetricsSnapshot,
    },
    MonitorError {
        session_id: String,
        message: String,
    },
    TransferUpdated {
        progress: TransferProgress,
    },
    X11ChannelOpened {
        stats: X11ChannelStats,
    },
    X11ChannelClosed {
        session_id: String,
        channel_id: u32,
        bytes_tx: u64,
        bytes_rx: u64,
    },
    Disconnected {
        session_id: String,
        reason: String,
    },
}

/// 串口数据位。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SerialDataBits {
    Five,
    Six,
    Seven,
    #[default]
    Eight,
}

/// 串口校验位。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SerialParity {
    #[default]
    None,
    Odd,
    Even,
}

/// 串口停止位。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SerialStopBits {
    #[default]
    One,
    Two,
}

/// 串口流控模式。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SerialFlowControl {
    #[default]
    None,
    Software,
    Hardware,
}

/// 串口发送行尾换行符。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SerialLineEnding {
    #[default]
    Cr,
    Lf,
    CrLf,
}

/// 本机探测到的可用串口设备信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SerialPortInfo {
    pub port_name: String,
    pub port_type: String,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
    pub serial_number: Option<String>,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub display_label: String,
}

/// 持久化保存的串口连接配置。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SerialProfile {
    pub id: String,
    pub name: String,
    pub group: String,
    pub port_name: String,
    pub baud_rate: u32,
    pub data_bits: SerialDataBits,
    pub parity: SerialParity,
    pub stop_bits: SerialStopBits,
    pub flow_control: SerialFlowControl,
    #[serde(default = "default_true")]
    pub dtr: bool,
    #[serde(default)]
    pub rts: bool,
    #[serde(default)]
    pub local_echo: bool,
    #[serde(default)]
    pub line_ending: SerialLineEnding,
    #[serde(default)]
    pub hex_display: bool,
}

/// 活跃串口会话元信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SerialSessionInfo {
    pub session_id: String,
    pub profile_id: Option<String>,
    pub name: String,
    pub port_name: String,
    pub baud_rate: u32,
    pub data_bits: SerialDataBits,
    pub parity: SerialParity,
    pub stop_bits: SerialStopBits,
    pub flow_control: SerialFlowControl,
    pub dtr: bool,
    pub rts: bool,
    pub local_echo: bool,
    pub line_ending: SerialLineEnding,
    pub hex_display: bool,
}

/// 递归目录传输汇总结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirTransferSummary {
    pub queued_files: usize,
    pub created_dirs: usize,
    pub skipped: usize,
}

/// 本机探测到的可用 Shell 信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalShellInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub is_default: bool,
}

/// 活跃本地终端会话元信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionInfo {
    pub session_id: String,
    pub shell_name: String,
    pub shell_path: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

/// 运行时宿主环境信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEnvInfo {
    pub os: String,
    pub arch: String,
    pub agent_available: bool,
    pub agent_summary: String,
    pub x11_probes: Vec<X11ProbeResult>,
    #[serde(default)]
    pub serial_port_count: usize,
    #[serde(default)]
    pub default_shell: Option<String>,
}
