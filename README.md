<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="rterm logo" />

# rterm

**基于 Rust + Tauri 2 构建的全平台现代 SSH · 串口 · 本地终端工作台**

多认证回退链 · 本地终端 · 串口调试 · 安全 X11 转发 · 拖拽/续传 SFTP · 零侵入性能监控

<p>
  <a href="https://github.com/Zennho/rterm/releases/latest"><img src="https://img.shields.io/github/v/release/Zennho/rterm?style=flat-square&color=0891b2&label=Release" alt="Release" /></a>
  <a href="https://github.com/Zennho/rterm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Zennho/rterm/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Rust-2024%20Edition-ea580c?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" />
  <img src="https://img.shields.io/badge/Tauri-2.x-24c8db?style=flat-square&logo=tauri&logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-475569?style=flat-square" alt="Platforms" />
</p>

<p>
  <strong>简体中文</strong> | <a href="README_EN.md">English</a>
</p>

<p>
  <a href="#核心亮点">核心亮点</a> •
  <a href="#界面预览">界面预览</a> •
  <a href="#功能支持矩阵">功能矩阵</a> •
  <a href="#架构与安全">架构设计</a> •
  <a href="#安装与使用">安装使用</a> •
  <a href="#路线图">路线图</a>
</p>

<br />

<img src="docs/assets/preview-workspace-dark.png" width="100%" alt="rterm 主工作台界面预览（深色主题）" />

</div>

---

## 核心亮点

`rterm` 摒弃了传统终端工具依赖 C/OpenSSL 动态库绑定或沉重远端 Agent 的架构，完全基于 **纯 Rust 异步内核（`russh` + `russh-sftp` + `serialport` + `portable-pty` + `tokio`）** 与轻量 **Tauri 2 + `@xterm/xterm`** 渲染层构建：

- **三协议统一工作台**：同时覆盖 **SSH 远程会话**（含左右分屏 PTY）、**跨平台串口终端**（热切换波特率、DTR/RTS、Break、HEX 对照）与 **本地 Shell 终端**（自动探测 Zsh/Bash/Fish/PowerShell/CMD/WSL），统一标签栏与 `⌘K` 检索。
- **单连接多通道复用**：一个已认证 SSH 会话同时承载交互式 PTY（含左右分屏）、双栏 SFTP 子系统、X11 反向图形通道、端口转发与性能采集，免去重复握手与二次认证。
- **高帧率二进制终端流与内嵌搜索**：采用 Tauri 2 `InvokeResponseBody::Raw` 直传原始 PTY 字节流 + `8ms / 16KB` 微批合并（本地 PTY 使用 `recv_timeout(8ms)` 聚合防止提示符滞留），搭配 `@xterm/xterm` WebGL 渲染与 **`@xterm/addon-search`（`⌘F` / `Ctrl+F`）**。
- **安全默认优先（Secure by Default）**：密码与私钥口令包裹在 `ZeroizeOnDrop` 内存中自动擦除，持久化于软件自有配置目录的 **AES-256-GCM 本地加密凭据库**（`credentials.key` + `credentials.enc`，Unix 强制 `0600` 权限，彻底免除 macOS Keychain 反复弹窗）；`Agent Forwarding` 默认禁用；`X11` 默认启用 `Untrusted (-X)` 隔离与欺骗 Cookie 替换代理；`HostKey` 指纹变更默认强告警阻断。
- **零侵入式性能监控**：无需向目标服务器安装任何 Daemon 或探针进程，单次合并 POSIX 脚本采集 Linux `/proc`（非 Linux 目标自动降级），本地增量差分计算并维护 300 点环形缓冲区。

---

## 界面预览

> 下列截图来自仓库内置的零构建高保真交互原型 [design/index.html](design/index.html)（含深色冷石墨与浅色工程灰双主题、macOS / Windows 11 窗框自适应）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-auth-modal.png" alt="6 类认证方式与 X11 配置抽屉" /><br />
      <sub><strong>6 类认证回退链与 X11 安全策略配置</strong></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-x11-forwarding.png" alt="X11 图形转发通道与实时预览" /><br />
      <sub><strong>X11 反向转发通道与 Cookie 代理状态</strong></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workspace-dark.png" alt="深色精密石墨主题（macOS）" /><br />
      <sub><strong>主工作台：终端 + 双栏 SFTP + 实时 Canvas 监控（macOS）</strong></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workspace-light-win.png" alt="浅色工程冷灰主题（Windows）" /><br />
      <sub><strong>浅色工程灰主题与跨平台窗框适配（Windows 11）</strong></sub>
    </td>
  </tr>
</table>

---

## 功能支持矩阵

### 1. 多认证方式与凭据安全

| 认证方式 | 协议 / 实现细节 | 凭据存储与安全策略 | 状态 |
| :--- | :--- | :--- | :---: |
| **Password** | RFC 4252 密码认证，支持连接时弹窗、主机配置预存与清除 | 软件自有配置目录 AES-256-GCM 加密文件（`0600`，免系统弹窗） | ✅ |
| **PublicKey** | Ed25519 / ECDSA / RSA（自动协商 `best_supported_rsa_hash`） | 支持本地私钥与 Vault 托管生成（`chmod 0600`） | ✅ |
| **SSH Agent** | Unix `SSH_AUTH_SOCK`（含 macOS launchd）、Windows Named Pipe / Pageant | 默认强制关闭 `ForwardAgent` | ✅ |
| **2FA / PAM** | `keyboard-interactive` 多轮动态质询应答 | 内存 `ZeroizeOnDrop`，不落盘 | ✅ |
| **OpenSSH Cert** | CA 签发 `-cert.pub` 与私钥配对认证 | 自动校验有效期与 Principals | ✅ |
| **FIDO2 / SK** | `sk-ssh-ed25519@openssh.com` 等硬件密钥（经 Agent 代理触摸签名） | 交互式 User Presence 提示 | ✅ |

> 完整支持按优先级配置 **认证回退链（`AuthFallbackChain`）** 与 **`~/.ssh/known_hosts` 首次信任 / 指纹变更强阻断**。

### 2. X11 图形转发子系统

- **欺骗 Cookie 隔离代理**：`rterm-x11` 生成随机 128-bit Fake Cookie 发送给远端 `x11-req`，永不暴露本机 `~/.Xauthority`；收到反向 `x11` 通道后恒定时间校验首个 Connection Setup 报文（兼容大小端），验证通过后替换为本机真实 Cookie 再双向零拷贝透传。
- **安全模式**：默认 `Untrusted (-X)` 隔离模式，可选 `Trusted (-Y)` 兼容旧版 OpenGL / GLX 应用。
- **三平台端点探测**：
  - **macOS**：自动扫描 XQuartz launchd 套接字与 `$DISPLAY`
  - **Linux**：优先 `/tmp/.X11-unix/X<n>`，兼容 XWayland 与 `xauth`
  - **Windows**：探测 `127.0.0.1:6000+<screen>`（兼容 VcXsrv / X410 / MobaXterm / WSLg）

### 3. SFTP、本地终端、串口与性能监控

| 子系统 | 核心能力 |
| :--- | :--- |
| **SFTP 双栏引擎** | 通道复用免重连、本地/远端路径直编跳转、名称筛选与刷新、新建文件/目录、重命名、`chmod` 权限修改、递归删除与远端右键菜单；支持**常见文件在线预览与编辑**（文本/代码/大日志首尾切片/Markdown/JSON/CSV/HTML 沙箱/SVG/图片/PDF/音视频/Hex Dump，双击即开、在线编辑 `⌘S` 保存）、**跨服务器直接流式发送文件与递归目录**（零本地临时文件）、**递归目录上传/下载**、**面板内 HTML5 跨栏拖拽与操作系统文件管理器拖入上传**、**OSC 7 自动跟随终端目录**；`TransferManager` 提供信号量并发控制、64 KiB 分片、**BLAKE3 尾部 64 KiB 校验断点续传**、全局限速、暂停/恢复/取消与 100ms 节流进度上报 |
| **本地终端 (`rterm-local`)** | 基于 `portable-pty 0.9` 跨平台支持 POSIX PTY / Windows ConPTY；自动探测 `$SHELL`、`/etc/shells`、`zsh`/`bash`/`fish`/`sh`/`pwsh`/`powershell`/`cmd`/Git Bash/`wsl`；支持 `⌘T` 一键启动、多 Shell 下拉新建、OSC 7 目录显示、搜索、清屏与退出后重启 |
| **串口终端 (`rterm-serial`)** | 基于 `serialport 4` 自动发现本机串口（macOS 去重 `tty.*` 优先 `cu.*` 与 USB）；支持不断线热切波特率、DTR/RTS 控制、Break 脉冲、本地回显、CR/LF/CRLF 行尾切换、毫秒时间戳 16 字节对照 HEX 接收与底部快捷文本/HEX 发送栏 |
| **终端搜索** | 基于 `@xterm/addon-search`，覆盖 SSH 主/分屏、串口与本地终端；支持 `⌘F` / `Ctrl+F` 唤起、区分大小写（`Aa`）、全词匹配（`\b`）、正则（`.*`）、匹配计数与 `Enter` / `Shift+Enter` 跳转 |
| **零侵入性能监控** | 单次合并 POSIX 探针采集 Linux `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/net/dev`、`/proc/diskstats`、`df -Pk`、`ps`；增量差分计算 CPU 总量与多核利用率、内存分段、网络 RX/TX 带宽、磁盘挂载与 Top 进程；支持 `1s / 2s / 5s` 采样、暂停与异常诊断卡片 |
| **隧道与跳板机** | 支持递归 `ProxyJump`（最大深度 4 防循环）、Local (`-L`)、Remote (`-R`) 与完整 RFC 1928 Dynamic SOCKS5 (`-D`) 代理；内置可视化隧道配置弹窗（模板、拓扑预览与等效 SSH 命令复制）、实时流量与活跃连接监控、随机端口分配、连接时自启与断线自动回收 |

### 4. 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `⌘K` / `Ctrl+K` | 打开命令面板（检索主机、串口、本地 Shell、视图与检查更新） |
| `⌘T` / `Ctrl+T` | 新建本地终端标签（默认 Shell） |
| `⌘F` / `Ctrl+F` | 在当前聚焦终端窗格内打开搜索条（`Enter` 下一个，`Shift+Enter` 上一个，`Esc` 关闭） |

---

## 架构与安全

```mermaid
flowchart LR
    subgraph FE["Tauri 2 前端 (Vite + TypeScript)"]
        XTERM["xterm.js (WebGL / Fit / Search / OSC 7)"]
        SFTPUI["双栏 SFTP (递归 / 拖拽 / 跟随目录)"]
        MONUI["Canvas 实时遥测面板"]
        VAULTUI["Vault / X11 / 隧道 / 串口配置"]
    end

    subgraph IPC["Tauri 2 IPC"]
        RAW["Binary Channel (InvokeResponseBody::Raw)"]
        CMD["invoke Commands (61 个接口)"]
        EVT["rterm://event 异步事件流"]
    end

    subgraph RS["Rust Workspace (Tokio)"]
        CORE["rterm-core (模型 / Zeroize / AES-256-GCM)"]
        AUTH["rterm-auth (6 类认证 / known_hosts)"]
        X11["rterm-x11 (Cookie 替换代理)"]
        SFTP["rterm-sftp (并发 / 递归 / BLAKE3 续传)"]
        MON["rterm-monitor (差分解析 / 环形缓冲)"]
        SSH["rterm-ssh (russh 会话 / ProxyJump / L·R·D)"]
        SERIAL["rterm-serial (serialport 串口会话)"]
        LOCAL["rterm-local (portable-pty 本地终端)"]
    end

    XTERM <--> RAW
    SFTPUI <--> CMD
    EVT --> MONUI
    VAULTUI <--> CMD
    RAW <--> SSH
    RAW <--> SERIAL
    RAW <--> LOCAL
    CMD <--> SSH
    CMD <--> SERIAL
    CMD <--> LOCAL
    SSH --> EVT
    SERIAL --> EVT
    LOCAL --> EVT
    SSH --> CORE
    SSH --> AUTH
    SSH --> X11
    SSH --> SFTP
    SSH --> MON
    SERIAL --> CORE
    LOCAL --> CORE
```

### Cargo Workspace 目录结构

```text
rterm/
├── crates/
│   ├── rterm-core/        # 统一错误、SecretString 零化、领域模型、本地 AES-256-GCM 凭据库与原子持久化
│   ├── rterm-auth/        # 6 类认证调度器、known_hosts 校验、SSH Agent 与 Ed25519 Vault 生成
│   ├── rterm-x11/         # 欺骗 Cookie、.Xauthority 解析、Setup 报文替换与三平台 X Server 探测
│   ├── rterm-sftp/        # SFTP 双栏操作封装、递归目录传输与并发/断点续传/限速传输管理器
│   ├── rterm-monitor/     # 通用 POSIX 探针、增量差分计算与 300 点环形缓冲
│   ├── rterm-ssh/         # 多会话管理、递归 ProxyJump、PTY 微批合并、X11 与 L/R/D 隧道
│   ├── rterm-serial/      # 跨平台串口枚举、热切波特率、DTR/RTS 控制与微批读取
│   └── rterm-local/       # 跨平台 Shell 自动探测、portable-pty 会话与 8ms 低延迟聚合推送
├── apps/
│   └── rterm-desktop/     # Tauri 2 桌面宿主（src-tauri）与 Vite + TypeScript + xterm.js 前端
├── design/                # 零构建 HTML/CSS/JS 高保真交互原型
├── docs/
│   ├── architecture.md    # 详细技术架构、协议时序与数据结构契约
│   └── assets/            # 品牌 SVG 徽标与 README 预览图
└── .github/workflows/     # CI 自动化测试与跨平台签名发布构建工作流
```

> 深入协议时序与核心 Rust Trait 契约请查阅 [docs/architecture.md](docs/architecture.md)。

---

## 安装与使用

### 方式一：下载预编译版本（推荐）

前往 [GitHub Releases](https://github.com/Zennho/rterm/releases/latest) 下载对应平台安装包：

- **macOS**：`rterm_0.1.10_aarch64.dmg`（Apple Silicon） / `rterm_0.1.10_x64.dmg`（Intel），打开并拖入 `Applications`。
- **Linux (`x86_64`)**：`rterm_0.1.10_amd64.AppImage` / `rterm_0.1.10_amd64.deb` / `rterm-0.1.10-1.x86_64.rpm`。
- **Windows (`x86_64`)**：`rterm_0.1.10_x64-setup.exe`（NSIS） / `rterm_0.1.10_x64_en-US.msi`。
- **应用内自动更新**：从 `v0.1.1` 起内置基于 GitHub Releases（`latest.json` + Minisign 签名校验）的自动检查与后台静默下载，下载就绪后点击顶栏胶囊即可重启升级。
- **注意（从 ≤ `v0.1.2` 升级）**：`v0.1.3` 起凭据存储由系统钥匙串切换为本地 AES-256-GCM 加密文件（免系统弹窗），首次从旧版升级需重新输入一次密码；后续版本升级将自动保留。
- **SHA256 校验**：
  ```bash
  shasum -a 256 -c SHA256SUMS.txt
  ```
- **macOS 首次打开未签名包提示「已损坏」或「无法验证开发者」时**：
  ```bash
  xattr -cr /Applications/rterm.app
  ```

### 方式二：从源码构建

**环境要求**：Rust 1.92+（`edition = "2024"`）、Node.js 20+ 与 npm。

<details>
<summary><strong>展开查看各平台系统依赖</strong></summary>

- **macOS**：安装 Xcode Command Line Tools（`xcode-select --install`）；使用 X11 转发需安装 [XQuartz](https://www.xquartz.org/)。
- **Linux (Ubuntu / Debian)**：
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev \
    libssl-dev libayatana-appindicator3-dev librsvg2-dev libsecret-1-dev libdbus-1-dev libudev-dev
  ```
- **Windows**：安装 Visual Studio C++ 构建工具（MSVC）与 WebView2 Runtime；使用 X11 转发可搭配 VcXsrv / X410 / WSLg。

</details>

```bash
# 1. 克隆仓库
git clone https://github.com/Zennho/rterm.git
cd rterm

# 2. 运行全部 8 个核心 Rust crate 的单元测试与端到端真协议集成测试
cargo test -p rterm-core -p rterm-x11 -p rterm-monitor -p rterm-auth -p rterm-sftp -p rterm-ssh -p rterm-serial -p rterm-local

# 3. 安装前端依赖并启动热更新开发模式
cd apps/rterm-desktop
npm install
npx tauri dev

# 4. 构建当前平台原生 Release 安装包
CI=true npx tauri build
```

如需在不启动 Vite 开发服务的情况下直接运行独立 Debug 二进制，请启用 `custom-protocol` 特性内嵌 `dist/` 静态资源：

```bash
cd apps/rterm-desktop && npm run build
cd ../.. && cargo build -p rterm-desktop --features custom-protocol
```

### 方式三：零构建体验交互原型

直接使用浏览器打开 [design/index.html](design/index.html) 即可体验全部核心界面与握手/X11/SFTP 模拟流程（也支持 `?modal=host`、`?modal=connect`、`?modal=x11`、`?view=tunnels`、`?theme=light&platform=windows` 参数直达对应视图）。

---

## 路线图

- [x] **M0**：高保真交互原型 [design/](design/index.html) 与完整架构设计文档 [docs/architecture.md](docs/architecture.md)
- [x] **M1**：Cargo Workspace、Tauri 2 二进制 `Channel` 终端、`@xterm/xterm` 与左右分屏 PTY
- [x] **M2**：6 类 SSH 认证回退链、`known_hosts` 信任校验、跨平台 SSH Agent 与 Ed25519 Vault
- [x] **M3**：双栏 SFTP 传输引擎（并发调度、BLAKE3 断点续传、限速与暂停恢复）
- [x] **M4**：X11 欺骗 Cookie 隔离代理、零侵入 `/proc` 性能监控、Local/Remote/SOCKS5 转发与 `v0.1.0` 发布
- [x] **M5**：自动更新（Minisign 签名）、本地 AES-256-GCM 凭据库、macOS/Linux/Windows 全平台 CI 自动发行、跨平台串口终端（`v0.1.4`）、本地终端与 SFTP 拖拽/递归/OSC 7 目录跟随及终端搜索（`v0.1.5`）
- [ ] **M6**：多窗格命令广播（MultiExec）、`~/.ssh/config` 一键导入、会话录制回放、快捷命令片段（Snippets）与自定义配色主题
- [ ] **M7**：可选主密码解锁（Argon2id 派生）、内置/联动远程文本编辑与跨平台代码签名公证

---

## 参与贡献

欢迎通过 Issue 或 Pull Request 参与改进！提交前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 并确保本地 Rust 测试与前端类型检查全部通过。版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
