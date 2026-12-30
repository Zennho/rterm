# 更新日志 (Changelog)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范与语义化版本控制（SemVer）。

## [0.1.10] - 2026-12-30

### 优化 (Changed)
- **统一新建连接入口**：新增统一弹层 `ConnectionModal`（顶部三选一类型切换器：SSH 主机 / 本地终端 / 串口终端，复用 `HostFormController` 与 `SerialFormController` 表单控制器并保留切换草稿）；顶部栏仅保留唯一「+ 新建连接」入口（`⌘T` / `⌘K` 同步收拢），移除顶部栏拆分图标、侧栏 `+ 主机` / `+ 串口`、空状态新建按钮、环境栏点击创建及本地终端「新建 Shell…」下拉框。
- **移除独立 X11 转发通道查看面板**：移除顶部栏 `X11 · N` 胶囊按钮、原「活跃 X11 转发通道」列表与 X11 诊断卡片；左侧导航栏与 `TunnelsView` 专注于 SSH 端口转发隧道（`-L` / `-R` / `-D`），底部状态栏 X11 提示改为只读；后端 X11 转发代理与主机配置开关保持完整，支持 X11 的 SSH 会话打开远端图形程序时仍正常弹出本地窗口。

## [0.1.9] - 2026-12-30

### 新增与优化 (Added & Changed)
- **远程文件管理与常见文件在线预览**：`rterm-core` 新增 `FilePreviewKind`、`FilePreviewMode`（`auto` / `head` / `tail`）与 `RemoteFilePreview`；`rterm-sftp` 新增零依赖 `preview` 模块（RFC 4648 Base64、16 字节 Hex + ASCII Dump、魔数/扩展名/无后缀配置与二进制控制字符探测）及 `stat_entry`、`create_file`、`write_text_file`（保留原有 Unix 权限）、`read_file_preview`、`remove_dir_all`（拒绝删除 `/` 或 `.`，不穿透符号链接）；新增 `sftp_create_file`、`sftp_preview_remote_file`、`sftp_write_remote_file` IPC 命令并升级 `sftp_remove` 支持 `recursive` 递归删除。
- **多功能预览 / 在线编辑弹窗（`FilePreviewModal`）**：双击远端文件即可预览（支持左/右双远端栏）；支持文本/代码/配置/日志（行号、自动换行、字号缩放、`⌘F` 文件内搜索、在线编辑 + `⌘S` 保存、大日志首/尾 256KB 切片）、Markdown 安全渲染、JSON 校验/美化/压缩、CSV/TSV 表格（前 500 行）、HTML 沙箱预览、SVG 安全预览、图片（缩放/棋盘格/分辨率）、PDF、音频/视频原生播放、二进制 Hex Dump 与同目录上/下一个文件快速切换。
- **SFTP 面板交互增强**：新增「预览」「新建文件」「重命名」按钮与递归删除确认，左右面板新增刷新按钮与实时名称筛选框，并新增远端右键上下文菜单（预览、编辑、下载、跨服发送、复制路径、重命名、改权限、递归删除、新建与刷新）。
- **顶部会话标签栏溢出布局修复**：标签栏改为弹性收缩（自动缩写标题并保留悬停全名提示），拥挤时自动隐藏未激活标签关闭按钮；当标签仍超出宽度时自动显示 `‹`/`›` 滚动按钮与带计数的全部会话下拉菜单（挂于 `document.body` 防裁切），支持鼠标滚轮横向滚动、中键关闭与切换标签自动 `scrollIntoView`。
- **测试覆盖**：新增 `rterm-sftp` Base64、Hex Dump、SVG/无后缀配置/魔数截断保护/伪文本降级单测，以及 `rterm-ssh` 真协议端到端远端文件管理与预览集成测试（全量 45/45 通过）。

## [0.1.8] - 2026-12-30

### 新增与优化 (Added & Changed)
- **SSH 端口隧道引擎与生命周期管理**：`rterm-core` 向后兼容扩展 `TunnelRule` 模型（新增 `autoStart`、`activeConnections`、`actualBindPort`、`sessionId`）；`rterm-ssh` 新增透明双向流计数器 `CountingStream` 与 RAII 连接守卫 `ActiveConnGuard` 实现长连接实时流量与活跃连接统计，支持 `bindPort = 0` 随机端口自动分配与统一参数校验 `validate_tunnel_rule`；所有隧道绑定宿主 SSH 会话取消令牌，会话断开或停止时自动级联回收监听端口与活跃连接。
- **隧道 Tauri IPC 增强**：升级 `tunnels_list`、`tunnels_add`（支持编辑并热重启运行中隧道）与 `tunnels_toggle`（支持指定承载会话），新增 `tunnels_start_auto_for_session` 自动开启连接时自启隧道。
- **可视化隧道弹窗与实时控制台**：新增 `TunnelModal`（Local `-L` / Remote `-R` / Dynamic SOCKS5 `-D` 三模式卡片、实时拓扑预览、常用服务模板、自定义绑定/目标地址、连接自启开关、等效 OpenSSH 命令预览与复制）；重构 `TunnelsView` 提供 KPI 统计、模式筛选、点击复制入口地址、每 1.5s 实时刷新及未连接主机自动拉起连接；顶栏新增「隧道 · N」状态胶囊，`⌘K` 新增新建隧道入口。
- **测试覆盖**：新增 `rterm-core` 旧版 `TunnelRule` JSON 向后兼容与 `autoStart` 持久化单测，以及 `rterm-ssh` 真实 `russh` 服务端端到端 `-L` / `-R` / `-D`、随机端口、实时统计与断线回收集成测试。

## [0.1.7] - 2026-12-29

### 新增与优化 (Added & Changed)
- **跨服务器 SFTP 文件与目录直传引擎**：`rterm-core` 新增 `TransferDirection::RemoteToRemote` 及源/目标服务器标签元数据；`rterm-sftp` 新增 `enqueue_remote_to_remote` 与 `enqueue_remote_to_remote_dir`，支持从源服务器 SFTP 通道直接内存流式写入目标服务器 SFTP 通道（零本地临时文件），原生继承并发信号量控制、全局限速、暂停/恢复/取消、BLAKE3 尾部 64 KiB 校验断点续传、Unix 权限保留、自动跳过符号链接防循环，以及同服务器防自覆盖/防目录自嵌套校验。
- **双栏跨服工作台与快捷「跨服发送」**：新增 `sftp_transfer_remote_to_remote` 与 `sftp_transfer_remote_to_remote_dir` Tauri IPC 命令；SFTP 双栏左右面板均支持随时切换为任意已连接 SSH 服务器（左栏支持在「本地目录」与「远端服务器」之间一键切换，并支持从下拉菜单直接连接其他已保存主机），实现两台服务器间并排浏览、跨栏拖拽与 `→`/`←` 双向直传；顶栏新增「跨服发送」弹窗，支持指定目标服务器、目录与重命名；传输队列新增 `⇄` 跨服路由标识与完成后目标面板自动刷新。
- **测试覆盖**：新增 `rterm-sftp` 远端路径规范化与子路径守卫单测，以及 `rterm-ssh` 双真实 `russh` 服务端端到端跨服直传、BLAKE3 断点续传、递归目录传输与防自覆盖集成测试。

## [0.1.6] - 2026-12-28

### 新增与优化 (Added & Changed)
- **SFTP 本地磁盘盘符与常用目录快捷切换**：新增 `sftp_list_local_roots` Tauri IPC 命令及 `LocalRootItem` 类型，自动枚举常用目录（主目录、桌面、下载、文档）与平台磁盘/挂载点（Windows `A:\`–`Z:\` 可用盘符、macOS `/` 与 `/Volumes/*`、Linux `/` 与 `/mnt/*` / `/media/*`）；SFTP 本地栏头部新增动态盘符切换按钮与防裁切悬浮下拉菜单（支持 `Esc` 或点击外部关闭，打开时实时刷新）。

### 修复 (Fixed)
- **Windows 本地路径规范化与上级目录跳转**：`rterm-sftp` 新增 `strip_windows_verbatim` 去除 `fs::canonicalize` 返回的 `\\?\` 扩展前缀（并还原 `\\?\UNC\` 为 `\\`），补充单元测试；修复 `SftpPanel` `parentDir()` 在 Windows 下返回上级目录错误的问题（`C:\Users` → `C:\`，`C:\` → `C:\`）。

## [0.1.5] - 2026-12-26

### 新增与优化 (Added & Changed)
- **跨平台本地终端内核 `rterm-local`**：基于 `portable-pty 0.9` 支持 macOS / Linux / Windows 本地 Shell 自动探测（`$SHELL`、`/etc/shells`、`zsh`/`bash`/`fish`/`sh`/`pwsh`/`powershell`/`cmd`/Git Bash/`wsl`）、窗口尺寸动态同步与退出感知；采用独立聚合线程 + `recv_timeout(8ms)` 微批合并（16KB 上限），确保交互式短输出低延迟实时送达且大流量高吞吐推送。
- **终端工作台本地 Shell 集成**：新增 `local_list_shells` / `local_open` / `local_close` / `local_write` / `local_resize` 5 个 Tauri IPC 命令；顶栏新增本地终端按钮（`⌘T` / `Ctrl+T`），侧栏环境区、空状态页与 `⌘K` 命令面板支持一键启动或选择 Shell，支持 OSC 7 目录显示、清屏与进程退出后重启。
- **终端内嵌搜索（`@xterm/addon-search`）**：SSH 主/分屏终端、串口与本地终端全部支持 `⌘F` / `Ctrl+F`（分屏自动定位当前聚焦窗格）及头部「搜索」按钮唤起浮动搜索条，提供区分大小写（`Aa`）、全词匹配（`\b`）、正则（`.*`）、匹配计数与 `Enter` / `Shift+Enter` 上下跳转。
- **SFTP 递归目录传输与双模式拖拽**：`rterm-sftp` 新增 `create_dir_all`、`enqueue_upload_dir`、`enqueue_download_dir`、`collect_local_tree`（自动跳过符号链接防循环，复用并发信号量、限速与 BLAKE3 断点续传）及 `sftp_upload_dir` / `sftp_download_dir` / `sftp_upload_local_paths` 命令；SFTP 面板支持中间 `→` / `←` 递归传目录、面板内 HTML5 跨栏拖拽，以及从操作系统文件管理器拖入文件/文件夹自动递归上传。
- **SFTP 跟随终端目录（OSC 7）与路径直编**：`TerminalView` 安全解析 OSC 7（UTF-8 百分号解码与 Windows 路径规范化），SFTP 顶栏新增「跟随终端」开关（持久化偏好、160ms 防抖静默切换），终端头部目录标签支持点击同步面板，本地/远端路径栏改为可直接编辑回车跳转。
- **测试与 CI 升级**：新增 `rterm-local` 单元测试（含真实 PTY 读写/resize/关闭集成测试）与 `rterm-sftp` 递归目录扫描单测，CI 纳入 `rterm-local` 回归验证。

## [0.1.4] - 2026-12-26

### 新增与优化 (Added & Changed)
- **独立跨平台串口核心 `rterm-serial`**：基于 `serialport 4` 实现本机串口枚举（macOS 自动去重 `/dev/tty.*` 优先 `/dev/cu.*` 并按 USB 优先排序）、8ms/16KB 微批读取、断线检测、动态波特率热切换、DTR/RTS 控制、`Break` 脉冲与句柄干净释放；兼容 macOS 伪终端（`ENOTTY` 时自动回退 `baud_rate=0`），并移除阻塞 `flush/tcdrain` 以防硬件流控或伪终端场景下死锁。
- **核心模型与 Tauri IPC 集成**：扩展 `rterm-core` 串口强类型模型、`ConfigStore` 原子持久化（向后兼容旧 `state.json`），新增并注册 10 个串口 IPC 命令（复用零 JSON 开销二进制帧通道）与环境诊断串口计数。
- **串口配置弹窗与 SSH/串口双协议工作台**：新增 `SerialModal`（设备扫描与手动输入、常用/自定义波特率、数据位/校验位/停止位/流控/行尾、DTR/RTS/本地回显/HEX 显示）；工作台支持侧栏与 `⌘K` 统一资产管理、终端头部内联波特率热切换与信号控制、毫秒时间戳 16 字节对照 HEX 接收、可折叠底部快捷发送栏（文本附加行尾与严格 HEX 发送），并在串口会话下自动隐藏 SFTP 与监控面板。
- **测试与发布流水线增强**：新增 `rterm-core` 串口持久化单测与 `rterm-serial` 单元测试（含真实 Unix PTY 双向收发回归测试）；CI/Release 补齐 `libudev-dev` 依赖，并合并 macOS 单机双架构构建以减少 runner 队列争抢及并发更新 `latest.json` 竞态。

## [0.1.3] - 2026-12-25

### 新增与优化 (Added & Changed)
- **本地 AES-256-GCM 加密凭据库**：桌面端切换至保存在软件自有配置目录下的 `FileSecretStore`（`credentials.key` 与 `credentials.enc`，Unix 权限强制 `0600`、`Zeroizing` 擦除敏感内存与原子落盘），不再调用 macOS Keychain 等系统钥匙串，彻底免除每次连接弹出系统密码授权框。
- **统一凭据键名与回归测试**：新增 `password_credential_key` / `host_password_credential_key` / `passphrase_credential_key` 统一键名函数，并补充 `rterm-core` 单元测试（覆盖加解密、防篡改与 `0600` 权限校验）及真协议端到端测试 `e2e_file_secret_store_remembers_password_across_restarts`。

### 修复与体验改进 (Fixed)
- **认证回退与凭据生命周期管理**：已保存密码失效时明确提示重新输入；不勾选保存时自动清理失效凭据；删除主机时按引用计数安全回收本地凭据；启动时若本地凭据文件损坏或密钥缺失，自动备份为 `*.corrupt.<时间戳>` 并重建（不回退系统钥匙串）。
- **主机密码管理界面**：主机编辑抽屉新增可选密码输入框、「已记住密码」状态徽标及「清除已保存密码」按钮，握手弹窗复选框同步更新为本地加密存储说明。
- **SFTP 文件列表点击跳回顶部**：重构 SftpPanel 为骨架复用、按栏局部更新与事件委托，点击文件时原地切换选中态而不再重建列表 DOM，彻底消除滚动条跳顶及双击进目录被打断的问题，同时在同目录刷新或展开/还原面板时独立保留左右两栏滚动位置。

## [0.1.2] - 2026-12-25

### 修复 (Fixed)
- **非交互 SSH `exec` 残缺 `PATH` 导致监控失效**：针对部分 Linux 服务器报错 `sh: command not found` 的问题，将探针入口改为绝对路径 `/bin/sh -c`，并在脚本首行补全标准系统 `PATH`（`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH`）。
- **探针跨 Shell 兼容性与防挂起**：将 `UNIVERSAL_PROBE_CMD` 重构为单行、无嵌套反斜杠转义、无 `awk` 依赖的命令，为 `df` 增加 `-l`（仅本地文件系统）与 `timeout 2` 保护，并将 `PRETTY_NAME=` 清洗、`df -Pk`/`df -Pkl` 虚拟文件系统过滤及 `ps` 表头/BusyBox 回退全部移至 Rust 侧解析。
- **前端监控与 RTT 同步**：修复关闭当前标签后剩余标签未同步监控面板/SFTP，以及切换或断开会话时底部状态栏 `#sb-rtt` 残留旧数值的问题。

### 新增与优化 (Added & Changed)
- **监控异常诊断卡片**：新增 `SessionEvent::MonitorError` 事件与前端诊断展示，采集失败时不再无限卡在「正在采集首帧性能数据…」，直接显示具体原因（如远端拒绝 `exec`、stderr 详情等）并在连续失败时自动退避重试。
- **首帧即时采集与通道回收**：性能监控首帧改为连接后 120ms 立即采集（无需先等待 2 秒），每次采样结束显式关闭远端通道防止耗尽 `MaxSessions`，同时将 `/proc/meminfo` 读取行数扩充至 36 行避免新内核截断 Swap 信息。

## [0.1.1] - 2026-12-25

### 新增 (Added)
- **应用内自动更新**：接入 `tauri-plugin-updater` 与 `tauri-plugin-process`，支持启动后静默检查及每 6 小时自动复查 GitHub Releases `latest.json`；发现新版本后自动在后台静默下载并执行 Minisign 签名校验。
- **更新交互与会话保护**：新增顶栏更新状态胶囊、设置页「应用自动更新」管理卡片（版本、进度条、更新说明与自动更新开关）、`⌘K` 检查更新入口，以及包含活跃 SSH 会话断开提示的一键重启安装确认弹窗（不强行中断活跃连接）。
- **自动签名发布流水线**：升级 `.github/workflows/release.yml` 支持推送 `v*` 标签自动注入 Minisign 签名密钥构建并生成多平台 `latest.json`；新增零依赖脚本 `scripts/generate-latest-json.mjs` 支持本机生成标准更新清单。

### 优化 (Changed)
- **全新品牌应用图标**：采用「深空曜石与冰青」设计重制 1024×1024 透明应用图标，遵循 macOS 22.45% 连续圆角比例并补齐 `.icns` / `.ico` 全平台全尺寸图标集，彻底消除旧版黑边与锯齿，同步更新 `docs/assets/logo.svg`。
- **SSH 错误诊断与防重复连接**：为直连 TCP 添加 15 秒超时并启用 `TCP_NODELAY`，针对 macOS `No route to host (os error 65)` 输出清晰的本地网络授权排查提示，消除重复嵌套的「SSH 会话错误：」前缀；前端增加 `connectingHostId` 防重入锁与重复 Toast 去重，并延长长提示展示时间。

### 修复 (Fixed)
- **macOS 15+ 局域网连接被拦截**：新增 `apps/rterm-desktop/src-tauri/Info.plist` 声明 `NSLocalNetworkUsageDescription`，并在 `tauri.conf.json` 配置 `signingIdentity: "-"` 绑定 `dev.rterm.desktop` 身份与资源封签，解决连接局域网主机报错 `No route to host (os error 65)` 的问题。
- **终端底部最后一行被裁切**：修复 `.xterm-mount` 内边距与 `FitAddon` 高度计算冲突，为 `.terminal-split` 补齐 `grid-template-rows: minmax(0, 1fr)`；重构 `TerminalView.ts` 为挂载后初始化并统一防抖 `refit()` 同步远端 PTY 尺寸。
- **Ubuntu CI 构建依赖**：为 `ci.yml` 与 `release.yml` 补齐 `libdbus-1-dev`，修复 `libdbus-sys` 编译缺少 `dbus-1.pc` 的问题。

## [0.1.0] - 2026-12-25

首个全功能开源预览版，覆盖 Rust 核心异步协议内核、Tauri 2 桌面客户端、交互原型与架构文档。

### 新增 (Added)
- **Rust Cargo Workspace（6 个核心 crate）**：
  - `rterm-core`：统一 `RtermError`、`SecretString`（`ZeroizeOnDrop` 与日志脱敏）、全套 `camelCase` 领域模型、系统原生密钥链抽象（`keyring`）与原子 `state.json` 持久化。
  - `rterm-auth`：6 类认证回退链（Password / PublicKey / SSH Agent / Keyboard-Interactive 2FA / OpenSSH Certificate / FIDO2 SK）、`~/.ssh/known_hosts` 信任校验与变更阻断、跨平台 Agent 探测及本地 Ed25519 密钥对生成（`chmod 0600`）。
  - `rterm-x11`：随机 128-bit 欺骗 `MIT-MAGIC-COOKIE-1`、恒定时间校验、`.Xauthority` 解析、大小端 X11 Connection Setup 报文校验替换代理与三平台 X Server 自动探测（XQuartz / X11-unix / VcXsrv & WSLg）。
  - `rterm-sftp`：基于 `russh-sftp 4.0` 的双栏目录浏览、`mkdir`/`chmod`/`rename`/`remove`、64 KiB 分片异步传输、`BLAKE3` 尾部校验断点续传、信号量并发控制、全局限速与暂停/恢复/取消。
  - `rterm-monitor`：零侵入单次合并 POSIX 探针脚本（Linux `/proc` + 非 Linux 降级）、增量差分计算与 300 点内存环形缓冲区。
  - `rterm-ssh`：基于 `russh 0.67` 的单连接多通道复用、递归 `ProxyJump`、8ms/16KB PTY 微批合并、分屏多 PTY、X11 反向通道代理及 Local (`-L`) / Remote (`-R`) / Dynamic SOCKS5 (`-D`) 端口转发。
- **Tauri 2 桌面客户端（`apps/rterm-desktop`）**：39 个 IPC Commands、`InvokeResponseBody::Raw` 零 JSON 开销二进制终端流、Vite + TypeScript + `@xterm/xterm 6.0` 工作台（含双栏 SFTP、Canvas 监控面板、6 类认证主机配置抽屉、握手质询弹窗、Vault、X11/隧道及设置视图）。
- **端到端真协议测试套件（`crates/rterm-ssh/tests/e2e_ssh.rs`）**：完整覆盖密码/公钥/2FA 认证、`ProxyJump`、SFTP 上传下载改权限与 70 KiB 断点续传、X11 欺骗 Cookie 替换与错误拦截、Local & SOCKS5 转发。
- **高保真交互原型与文档**：`design/index.html`、`docs/architecture.md`、`README.md` / `README_EN.md`、`CONTRIBUTING.md` 与品牌 SVG Logo / Retina 截图画廊。
- **CI / Release 工作流**：新增 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml`。

### 修复 (Fixed)
- 为 `rterm-desktop/src-tauri` 显式补齐 `custom-protocol` 特性、主窗口 `#0c0f14` 深色底色与 `core:event:default` 权限，解决独立运行二进制因未内嵌 `dist/` 导致白板的问题。
- 为 `rterm-core` 中 5 个带结构体变体的枚举（`AuthMethod`、`HostKeyVerdict`、`AuthChallenge`、`ChallengeAnswer`、`SessionEvent`）补齐 `rename_all_fields = "camelCase"`，修复主机保存与质询字段名不匹配问题。
- 将 `apps/rterm-desktop/src-tauri/tauri.conf.json` 中的 macOS bundle identifier 由 `dev.rterm.app` 调整为 `dev.rterm.desktop`，消除包后缀冲突警告。
- 修复 `main.ts` 中 `connectSession` 返回前到达的早期 PTY 字节丢失问题，并支持握手弹窗密码/口令/2FA 回车直接提交。
