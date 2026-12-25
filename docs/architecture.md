# rterm 技术架构与协议设计文档

> **定位**：面向研发、SRE 与科学计算工程师的全平台（macOS / Linux / Windows）Rust SSH 客户端，基于 **Tauri 2 + Rust 异步协议内核** 构建，原生整合多认证回退链、安全 X11 转发代理、并发 SFTP 双栏传输引擎与零侵入式实时性能监控。

---

## 1. 产品定位与总体架构

`rterm` 采用「**纯 Rust 异步内核 + 轻量 Web 渲染层**」的双层解耦架构：所有网络 I/O、SSH 加密握手、私钥与硬件认证、X11 Cookie 拦截代理、SFTP 流水线传输和 `/proc` 遥测解析均在 Rust 进程内通过 Tokio 运行时完成；前端仅负责高帧率终端渲染（`@xterm/xterm` WebGL）、双栏文件交互、实时图表呈现与设置表单。

```mermaid
flowchart TD
    subgraph UI["Tauri 2 Web 渲染层 (React / TypeScript)"]
        TERM["xterm.js WebGL 终端与分屏"]
        SFTP_UI["双栏 SFTP 文件管理器与队列"]
        MON_UI["实时 Canvas 遥测面板"]
        VAULT_UI["密钥库 / 主机与 X11 诊断"]
    end

    subgraph IPC["Tauri 2 IPC 桥接层"]
        CMD["invoke Commands (控制指令 / 状态查询)"]
        CHAN["Binary Channel (8ms / 16KB 微批终端流)"]
        EVT["Tauri Events (握手状态 / 传输进度 / 监控快照)"]
    end

    subgraph CORE["Rust Cargo Workspace (Tokio 异步内核)"]
        APP["apps/rterm-desktop (应用宿主与生命周期)"]
        R_CORE["crates/rterm-core (公共模型 / 错误码 / 加密 Vault)"]
        R_SSH["crates/rterm-ssh (russh 会话复用 / ProxyJump 跳板链)"]
        R_AUTH["crates/rterm-auth (6 类认证回退链 / Agent / FIDO2)"]
        R_X11["crates/rterm-x11 (x11-req / Cookie 欺骗替换代理)"]
        R_SFTP["crates/rterm-sftp (russh-sftp 并发流水线与限速)"]
        R_MON["crates/rterm-monitor (零侵入 /proc 差分采样与环形缓冲)"]
    end

    subgraph OS["宿主操作系统设施"]
        KEYRING["系统密钥链 (Keychain / Secret Service / Credential Vault)"]
        AGENT["SSH Agent (SSH_AUTH_SOCK / Named Pipe / Pageant)"]
        XSRV["本地 X Server (XQuartz / X11-unix / VcXsrv / WSLg)"]
    end

    TERM <--> CHAN
    TERM --> CMD
    SFTP_UI <--> CMD
    SFTP_UI <--> EVT
    MON_UI <--> EVT
    VAULT_UI <--> CMD

    CMD --> APP
    CHAN <--> APP
    EVT <-- APP

    APP --> R_SSH
    APP --> R_AUTH
    APP --> R_X11
    APP --> R_SFTP
    APP --> R_MON
    R_SSH --> R_CORE
    R_AUTH --> R_CORE
    R_X11 --> R_SSH
    R_SFTP --> R_SSH
    R_MON --> R_SSH

    R_AUTH <--> KEYRING
    R_AUTH <--> AGENT
    R_X11 <--> XSRV
```

### 1.1 Cargo Workspace 目录布局

```text
rterm/
├── Cargo.toml                  # Workspace 依赖锁定与 LTO 发布配置
├── apps/
│   └── rterm-desktop/          # Tauri 2 桌面宿主（src-tauri + frontend/）
├── crates/
│   ├── rterm-core/             # 公共领域类型、HostConfig、统一错误枚举、Vault 存储接口
│   ├── rterm-ssh/              # 会话池管理、单连接多通道复用、Keepalive、ProxyJump 隧道
│   ├── rterm-auth/             # 多认证调度器、known_hosts 校验、Agent/Cert/FIDO2 适配器
│   ├── rterm-x11/              # X11 Connection Setup 解析、Cookie 代理与三平台端点探测
│   ├── rterm-sftp/             # SFTP 异步分片传输队列、断点续传、令牌桶限速、目录同步
│   └── rterm-monitor/          # 远端指标采集脚本分发、增量差分计算与内存环形缓冲
├── design/                     # 本阶段交互式高保真 UI 原型（HTML/CSS/JS，零构建双击即用）
└── docs/
    └── architecture.md         # 本架构设计文档
```

---

## 2. 核心 Rust Crate 选型矩阵

| 领域 | 选定方案 | 备选方案 | 选型理由 |
| :--- | :--- | :--- | :--- |
| SSH 协议栈 | **`russh` + `russh-keys` + `russh-sftp`** | `ssh2` (`libssh2` C 绑定) | 纯 Rust 异步 Tokio 原生实现，免去 OpenSSL / libssh2 跨平台 C 工具链编译负担；原生支持单连接多通道复用（PTY + SFTP + X11 + exec 监控共存）以及精细的 `x11` 反向通道回调控制；无全局阻塞锁，内存安全边界清晰。 |
| 异步运行时 | **`tokio`**（`rt-multi-thread`, `net`, `io-util`, `sync`, `time`） | `async-std` / `smol` | 与 `russh`、Tauri 2 生态深度对齐，提供高性能异步 I/O、`tokio::io::copy_bidirectional`、信号量与取消令牌 `CancellationToken`。 |
| 密钥与证书解析 | **`ssh-key`**（RustCrypto 生态） | 自行解析 OpenSSH 二进制格式 | 完整支持 Ed25519、ECDSA、RSA、OpenSSH Certificate（`-cert.pub`）及 `sk-ssh-ed25519@openssh.com` / `sk-ecdsa-sha2-nistp256@openssh.com` 结构解析与 SHA256 指纹计算。 |
| 系统密钥链 | **`keyring`** | 明文配置文件存储 | 统一封装 macOS Keychain、Linux Secret Service（libsecret / KWallet）与 Windows Credential Manager，主机密码与私钥口令（Passphrase）永不明文落盘。 |
| 敏感内存安全 | **`zeroize` + `secrecy`** | 普通 `String` / `Vec<u8>` | 密码、TOTP 动态码、欺骗/真实 X11 Cookie、私钥解密缓冲区在离开作用域时自动清零，防止调试日志意外 `Debug` 打印。 |
| 本地持久化 | **`rusqlite`（可选 `sqlcipher`）** | 明文 JSON | 主机清单、分组标签、端口转发规则、历史命令与 `known_hosts` 策略统一事务管理；凭据库主密钥由系统密钥链托管。 |
| 硬件安全密钥 | **`ctap-hid-fido2` / OpenSSH `sk-libfido2` 桥接** | 仅软件密钥 | 支持 YubiKey 等 FIDO2/U2F 设备触摸验证（User Presence）与 PIN 交互，覆盖高安全跳板机场景。 |
| 前端终端引擎 | **`@xterm/xterm` + WebGL / Fit / Search / Unicode11** | 自研 DOM 终端 | 成熟支持真彩色 ANSI、IME 中文输入法、宽字符对齐、高帧率 GPU 渲染与零拷贝流式写入。 |

---

## 3. 多认证方式与连接状态机设计

`rterm-ssh` 与 `rterm-auth` 将连接建立建模为确定性状态机，所有可交互中断（HostKey 确认、2FA 动态码输入、FIDO2 硬件轻触）均通过 `oneshot` 通道挂起等待前端响应，既避免阻塞 Tokio 工作线程，也保证取消操作可瞬时回收套接字。

```mermaid
sequenceDiagram
    participant UI as "前端工作台"
    participant SSH as "rterm-ssh 会话引擎"
    participant AUTH as "rterm-auth 调度器"
    participant SRV as "目标 SSHD"

    UI->>SSH: connect(HostConfig)
    SSH->>SSH: 建立 TCP 或 ProxyJump 跳板隧道
    SSH->>SRV: SSH-2.0 版本协商与 KEX (curve25519-sha256)
    SRV-->>SSH: Server HostKey + 指纹
    SSH->>AUTH: verify_host_key(host, port, pubkey)
    alt 首次连接 (Unknown) 或指纹变更 (Mismatch)
        AUTH-->>UI: 推送 HostKeyChallenge (指纹/算法/风险级别)
        UI-->>AUTH: 用户决策 (信任写入 known_hosts / 中断)
    end
    AUTH->>SSH: 按优先级遍历 AuthFallbackChain
    loop 依次尝试认证方式
        alt SSH Agent
            AUTH->>SRV: userauth_publickey_with_agent
        else PublicKey / OpenSSH Cert
            AUTH->>SRV: userauth_publickey (或带 -cert.pub)
        else FIDO2 / SK
            AUTH-->>UI: 请求轻触硬件密钥 (User Presence)
            UI-->>AUTH: 确认并完成签名
            AUTH->>SRV: userauth_publickey (sk-*)
        else Keyboard-Interactive (2FA / PAM)
            SRV-->>AUTH: InfoRequest (Verification code)
            AUTH-->>UI: 弹出 TOTP/PAM 输入挑战
            UI-->>AUTH: 提交 SecretString 应答
            AUTH->>SRV: InfoResponse
        else Password
            AUTH->>SRV: userauth_password
        end
    end
    SRV-->>SSH: AuthSuccess
    opt 开启 X11 转发
        SSH->>SRV: x11-req (随机 128-bit 欺骗 Cookie)
    end
    SSH->>SRV: 开启 PTY 终端 + SFTP 子系统 + 监控通道
    SSH-->>UI: SessionReady (绑定二进制 Channel)
```

### 3.1 跨平台 SSH Agent 与 FIDO2 发现策略

- **macOS / Linux**：读取环境变量 `SSH_AUTH_SOCK`；若缺失，在 macOS 下补充探测 `/private/tmp/com.apple.launchd.*/Listeners`，在 Linux 下探测 `$XDG_RUNTIME_DIR/openssh_agent`、`gpg-agent` 与 `gnome-keyring` 套接字。
- **Windows**：优先连接 OpenSSH Named Pipe `\\.\pipe\openssh-ssh-agent`；未检测到时降级探测 PuTTY Pageant 共享内存窗口接口。
- **FIDO2 / SK 硬件密钥**：优先识别 `~/.ssh/id_ed25519_sk` / `id_ecdsa_sk` 密钥句柄，通过 HID 与本机 FIDO2 认证器交互签名；若用户未安装驱动或环境受限，支持无缝回退至系统 OpenSSH `ssh-agent` 代理签名。

### 3.2 核心 Rust 类型契约

```rust
use serde::{Deserialize, Serialize};
use zeroize::ZeroizeOnDrop;

/// 单一 SSH 认证方式配置（敏感信息仅在内存以 Secret 引用，绝不写入普通日志）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthMethod {
    /// 密码认证：credential_ref 指向系统密钥链条目，也可在连接时临时输入
    Password {
        credential_ref: Option<String>,
        save_to_keyring: bool,
    },
    /// 本地私钥或 Vault 密钥认证
    PublicKey {
        key_id: Option<String>,
        key_path: String,
        has_passphrase: bool,
    },
    /// 系统 SSH Agent 代理签名
    SshAgent {
        socket_override: Option<String>,
        /// 默认必须关闭，防止跳板机侧滥用本机身份
        allow_agent_forwarding: bool,
    },
    /// 键盘交互式认证（PAM / Google Authenticator TOTP / Duo 等）
    KeyboardInteractive {
        label: String,
        auto_otp_ref: Option<String>,
    },
    /// OpenSSH 短期证书认证（配合 CA 签发的 -cert.pub 文件）
    OpenSshCertificate {
        private_key_path: String,
        certificate_path: String,
        expected_principals: Vec<String>,
    },
    /// FIDO2 / U2F 硬件安全密钥（sk-ssh-ed25519 / sk-ecdsa-sha2-nistp256）
    HardwareKeyFido2 {
        handle_path: String,
        require_pin: bool,
        resident_key: bool,
    },
}

/// 按序执行的认证回退链
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthFallbackChain {
    pub methods: Vec<AuthMethod>,
    pub stop_on_cancel: bool,
}

/// HostKey 校验裁决结果
#[derive(Debug, Clone, Serialize, Deserialize)]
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

/// 挂起等待前端人工确认的认证挑战
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthChallenge {
    HostKeyConfirm { verdict: HostKeyVerdict },
    KeyboardPrompt {
        name: String,
        instruction: String,
        prompts: Vec<(String, bool)>,
    },
    Fido2Touch {
        device_hint: String,
        timeout_secs: u64,
    },
}

/// 敏感应答容器：析构时自动擦除内存
#[derive(ZeroizeOnDrop)]
pub struct SecretResponse(pub String);

/// 推向前端界面的会话生命周期事件
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum SessionEvent {
    StateChanged { session_id: String, stage: String, detail: String },
    ChallengeIssued { session_id: String, challenge: AuthChallenge },
    X11ChannelOpened { channel_id: u32, peer: String, trusted: bool },
    X11ChannelClosed { channel_id: u32, bytes_tx: u64, bytes_rx: u64 },
    Disconnected { session_id: String, reason: String },
}
```

---

## 4. X11 转发子系统深度设计

为防止远端恶意进程窃取本机真实 X11 凭证，`rterm-x11` 严格实现 **Spoofed Cookie（欺骗 Cookie）双向校验与替换代理**，决不将本机 `~/.Xauthority` 中的真实 `MIT-MAGIC-COOKIE-1` 暴露给远端主机。

```mermaid
sequenceDiagram
    participant APP as "远端 GUI 程序 (xclock)"
    participant SSHD as "远端 SSHD"
    participant PROXY as "rterm-x11 代理内核"
    participant XSRV as "本机 X Server"

    PROXY->>PROXY: 生成 128-bit 随机欺骗 Cookie (FakeCookie)
    PROXY->>SSHD: x11-req (single_conn=false, auth_proto=MIT-MAGIC-COOKIE-1, FakeCookie, screen=0)
    SSHD-->>PROXY: Success (分配 DISPLAY=localhost:10.0)
    Note over APP,SSHD: 用户在终端运行 xclock / glxgears
    APP->>SSHD: 建立 X11 Setup 连接 (携带 FakeCookie)
    SSHD->>PROXY: 反向打开 SSH x11 通道 (origin_addr, origin_port)
    PROXY->>PROXY: 解析首个 X11 Connection Setup 报文
    PROXY->>PROXY: 恒定时间比对 FakeCookie（不匹配则立即 RST）
    PROXY->>PROXY: 替换为本机 ~/.Xauthority 真实 Cookie (RealCookie)
    PROXY->>XSRV: 连接本地端点并转发改写后的 Setup 报文
    XSRV-->>PROXY: Setup Success
    PROXY->>SSHD: tokio::io::copy_bidirectional 零拷贝双向转发
```

### 4.1 三平台本地 X Server 自动发现与诊断

| 平台 | 首选探测端点 | 备选兼容路径 | 常见问题诊断项 |
| :--- | :--- | :--- | :--- |
| **macOS** | `$DISPLAY`（launchd 套接字 `/private/tmp/com.apple.launchd.*/org.xquartz:0`） | `/tmp/.X11-unix/X0`、`127.0.0.1:6000` | 是否安装 XQuartz、是否勾选「允许来自网络客户端的连接」、是否需要重启 XQuartz 进程 |
| **Linux** | `$DISPLAY` 对应 Unix Domain Socket `/tmp/.X11-unix/X<n>` | 抽象命名空间 `@/tmp/.X11-unix/X<n>`、XWayland | `$DISPLAY` 是否为空、`/tmp/.X11-unix` 权限、`xauth` 授权文件读取权限 |
| **Windows** | `$DISPLAY` 或默认 `127.0.0.1:6000+<screen>` | WSLg `\\wslg\...`、VcXsrv、X410、MobaXterm X Server | 本地防火墙是否放行回环 TCP 6000 端口、X Server 是否开启 Access Control |

### 4.2 `Untrusted` 与 `Trusted` 安全策略

- **默认采用 `Untrusted`（`-X` 等价模式）**：通过 X11 `SECURITY` 扩展为远端应用生成受限凭证（默认超时 `1200s`），禁止窃听其他窗口键盘事件、截屏与合成全局输入，降低多租户集群与 GPU 节点被横向攻击的风险。
- **可选 `Trusted`（`-Y` 等价模式）**：仅在用户明确开启并确认提示后启用，用于依赖 OpenGL/GLX（如 `glxgears`、部分 CAD 或科研可视化程序）的旧版软件。

### 4.3 核心 Rust 数据结构

```rust
use serde::{Deserialize, Serialize};

/// 单个主机的 X11 转发策略配置
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct X11ForwardConfig {
    pub enabled: bool,
    /// false = Untrusted 安全隔离模式（推荐默认）；true = Trusted 模式
    pub trusted: bool,
    /// 自动拦截并替换 MIT-MAGIC-COOKIE-1
    pub cookie_proxy: bool,
    /// 目标 Screen 号，默认 0
    pub screen_number: u32,
    /// 覆盖自动探测的本地 DISPLAY 端点
    pub local_display_override: Option<String>,
    /// Untrusted 授权超时时间（秒），默认 1200
    pub untrusted_timeout_secs: u64,
}

/// 活跃 X11 通道实时统计指标
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct X11ChannelStats {
    pub channel_id: u32,
    pub session_id: String,
    pub peer_addr: String,
    pub display: String,
    pub trusted: bool,
    pub cookie_replaced: bool,
    pub bytes_tx: u64,
    pub bytes_rx: u64,
    pub rtt_ms: u32,
    pub opened_at_ms: i64,
}
```

---

## 5. SFTP 文件传输引擎设计

`rterm-sftp` 复用当前已认证的 SSH 会话，按需打开独立的 `sftp` subsystem 通道，用户打开双栏管理器或拖拽上传时无需二次握手或重复输入密码。

- **并发调度器（`TransferManager`）**：基于 `tokio::sync::Semaphore` 控制全局并发任务数（默认 3，用户可在设置中调整 1–8）以及单任务最大在途请求窗口（Pipelining Window，默认 8–16 帧）。
- **异步流水线分片读写**：支持 32 KiB / 64 KiB / 128 KiB 可调块大小，结合 `russh-sftp` 异步流实现读写请求流水线重叠，最大化高 RTT 跨洲际链路吞吐率。
- **断点续传与校验**：重启或重试上传/下载任务时，先执行 `stat` 比对远端已写入偏移量，并对尾部 64 KiB 数据块计算快速哈希（BLAKE3）校验一致性；通过后直接 `seek` 续传，否则安全回退至覆盖。
- **令牌桶限速**：按全局或单任务维度提供可选 KB/s / MB/s 速率上限，避免大文件传输挤占同连接 PTY 交互带宽（SSH 通道层面亦给 PTY 更高发送权重）。
- **冲突策略与递归遍历**：支持覆盖、跳过、自动重命名、较新覆盖四种策略；目录上传/下载采用广度优先流式遍历并实时统计剩余文件数与字节总量。
- **IPC 节流上报**：内部原子计数器持续累加字节进度，独立聚合任务每 **100ms** 合并推送一次进度快照给前端，杜绝高频小文件刷屏导致的 WebView 掉帧。

---

## 6. 无侵入式性能监控架构

为满足生产集群与受限算力节点「零 Agent 安装、不污染远端环境」的要求，`rterm-monitor` 复用现有 SSH 会话开辟一条低优先级的 `exec` 通道（或长驻轻量 POSIX sh 采集循环），定时拉取紧凑文本并本地解析。

- **Linux 合并采样命令**：单次读取以下内核接口，通过自定义分隔符输出，将每次采样的网络往返合并为 1 次：
  - `/proc/stat`（整体与各核心 jiffies，增量差分计算 User / Sys / IOWait / Idle）；
  - `/proc/meminfo`（严格对齐 `MemTotal = Used + Buffers + Cached + Free` 与 Swap）；
  - `/proc/loadavg`、`uptime`；
  - `/proc/net/dev`（过滤 `lo` 与虚拟回环，增量差分计算 RX / TX 带宽）；
  - `/proc/diskstats` 与 `df -Pk`（磁盘挂载利用率、读写吞吐与 IOPS）；
  - `ps -eo pid,user,pcpu,pmem,comm --sort=-pcpu | head -n 12`（Top 进程快照）。
- **内存环形缓冲区**：`rterm-monitor` 为每个活跃会话维护固定容量的 Ring Buffer（默认保留最近 **300 秒** 历史样本），支持前端切换 `1s / 2s / 5s` 采样频率及临时暂停，无需重新拉起历史查询。
- **非 Linux 与受限容器优雅降级**：检测到 macOS / FreeBSD 或无权限读取某些 `/proc` 文件时，自动降级至 `vm_stat` / `sysctl` / `top -l 1` 或局部指标隐藏（标明「受限环境未提供」），绝不导致主 SSH 会话报错或断开。

---

## 7. 安全模型与 Tauri IPC 高性能传输

1. **高帧率终端二进制通道**：弃用 JSON 逐行事件推送，改用 Tauri 2 的 `tauri::ipc::Channel<Vec<u8>>` 直传原始 PTY 字节流。Rust 侧通过 **8ms 时间窗或 16KB 阈值** 做微批合并（Micro-batching），确保执行 `cat large.log`、`find /` 等海量输出时既保持流畅交互，又可随时响应 `Ctrl+C` 中断。
2. **敏感数据零化与隔离**：私钥全文不进入前端 DOM；密码、TOTP 与 Cookie 均包裹在 `SecretResponse` / `ZeroizeOnDrop` 类型中并在完成验证后立即清零。
3. **HostKey 变更硬阻断**：当服务端指纹与 `known_hosts` 不一致时默认阻断连接并显著展示前后指纹对比，禁止静默覆盖信任记录。
4. **最小权限默认值**：`Agent Forwarding` 默认强制关闭；`X11 Forwarding` 默认采用 `Untrusted`；所有前端渲染文本（终端输出、远端文件名、主机名）均严格转义防止 XSS 注入。
5. **Tauri 2 Capability 最小化**：严格限制前端仅能调用 `rterm` 声明的自定义命令集，禁用无约束的任意 Shell 执行或越界文件系统访问权限。

---

## 8. 实施路线图（M0–M4）

| 里程碑 | 阶段目标 | 核心交付物 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **M0（当前）** | **交互原型与架构确认** | `docs/architecture.md` + `design/` 可双击体验的高保真 HTML/CSS/JS 原型 | 覆盖多认证配置、握手状态机、X11 预览联动、SFTP 双栏队列与实时 Canvas 监控，通过视觉检查与用户确认。 |
| **M1** | **核心 SSH + PTY + 多标签** | Cargo Workspace 初始化、`rterm-ssh` 基础连接、`xterm.js` WebGL + Tauri `Channel` 二进制微批流 | 可直连真实 Linux/macOS 主机，支持密码/公钥登录、分屏多标签、`resize` 同步与高频输出压测不卡顿。 |
| **M2** | **全认证 + 跳板机 + 密钥库** | `rterm-auth` 全部 6 类认证回退链、ProxyJump、`keyring` 集成、Vault 管理与 `known_hosts` 策略 | 完成 Ed25519 / Agent / 2FA PAM / OpenSSH Cert / FIDO2 SK 真机联调，三平台 Agent 自动探测通过。 |
| **M3** | **SFTP 双栏引擎与传输队列** | `rterm-sftp` 流水线传输、断点续传、令牌桶限速、目录递归与权限编辑 | 10GB 大文件断点续传校验通过，限速生效，并发传输期间 PTY 延迟增幅 < 15ms。 |
| **M4** | **X11 转发 + 性能监控 + 发行打包** | `rterm-x11` Cookie 代理与三平台诊断、`rterm-monitor` 环形缓冲与降级策略、三平台签名安装包 | macOS (XQuartz) / Linux (XWayland) / Windows (VcXsrv/WSLg) 成功转发 `xclock` 并验证欺骗 Cookie 隔离；打包 dmg / AppImage / msi。 |
