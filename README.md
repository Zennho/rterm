# rterm

基于 **Rust + Tauri 2**（`russh` + `russh-sftp` + `@xterm/xterm`）构建的全平台桌面 SSH 客户端，原生整合多认证回退链、安全 X11 转发代理、双栏并发 SFTP 传输与零侵入实时性能监控。

## 核心特性

- **多认证回退链与 `known_hosts` 校验**：完整支持 Password、PublicKey、SSH Agent（Unix `SSH_AUTH_SOCK` / Windows Named Pipe & Pageant）、Keyboard-Interactive（2FA / PAM）、OpenSSH Certificate 与 FIDO2 / SK 硬件密钥；密码与口令托管于系统原生密钥链（macOS Keychain / Linux Secret Service / Windows Credential Manager），内存容器离开作用域自动零化（`ZeroizeOnDrop`）。
- **安全 X11 转发代理**：发送随机 128-bit 欺骗 `MIT-MAGIC-COOKIE-1` 注册 `x11-req`，在本地恒定时间校验后替换为真实 `~/.Xauthority` 凭证并双向零拷贝透传；支持 macOS（XQuartz）、Linux（X11 / XWayland）、Windows（VcXsrv / X410 / WSLg）自动探测与诊断，默认 `Untrusted (-X)` 隔离模式。
- **双栏并发 SFTP 传输**：复用当前活跃 SSH 会话通道，支持本地/远端双栏浏览、新建目录、权限修改（`chmod`）、删除、64 KiB 异步分片传输、**BLAKE3 尾部校验断点续传**、信号量并发控制、全局限速与暂停/恢复/取消。
- **零侵入式性能监控**：无需在远端安装 Agent，通过复用 `exec` 通道执行合并探针采集 Linux `/proc`（非 Linux 目标自动降级），增量差分计算 CPU 总量/多核利用率、内存分段、网络 RX/TX、磁盘挂载与 Top 进程，维护 300 点环形缓冲区并在前端以高清 Canvas 绘制。
- **高级网络能力与分屏终端**：支持递归 `ProxyJump` 跳板机、Local (`-L`) / Remote (`-R`) / Dynamic SOCKS5 (`-D`) 端口转发；基于 Tauri 2 `InvokeResponseBody::Raw` 二进制流 + 8ms/16KB 微批合并驱动 `@xterm/xterm`（WebGL 加速与自动回退）及左右分屏 PTY。

## Workspace 结构

```text
rterm/
├── crates/
│   ├── rterm-core/        # 领域模型、错误枚举、SecretString 零化、密钥链与原子持久化
│   ├── rterm-auth/        # 6 类认证调度器、known_hosts 校验、Agent 与 Vault Ed25519 密钥
│   ├── rterm-x11/         # 欺骗 Cookie、.Xauthority 解析、Setup 报文替换与三平台 X Server 探测
│   ├── rterm-sftp/        # SFTP 客户端封装与并发/断点续传/限速传输引擎
│   ├── rterm-monitor/     # 零侵入探针脚本、差分计算解析器与 300 点环形缓冲
│   └── rterm-ssh/         # 会话池、ProxyJump、PTY 微批流、X11 代理与 L/R/D 端口转发
├── apps/
│   └── rterm-desktop/     # Tauri 2 桌面应用宿主与 Vite + TypeScript + xterm.js 前端
├── design/                # 零构建可双击体验的交互式 HTML/CSS/JS 高保真原型
└── docs/
    └── architecture.md    # 完整架构设计与协议时序文档
```

## 快速开始

### 环境要求

- Rust 1.92+（`edition = "2024"`）
- Node.js 20+ 与 npm
- 各平台构建 Tauri 2 所需的系统工具链（macOS Xcode Command Line Tools、Linux WebKitGTK、Windows MSVC + WebView2）

### 运行 Rust 单元与端到端测试

```bash
cargo test -p rterm-core -p rterm-x11 -p rterm-monitor -p rterm-auth -p rterm-sftp -p rterm-ssh
```

### 前端开发与桌面应用启动

```bash
cd apps/rterm-desktop
npm install

# 开发热更新模式
npx tauri dev

# 构建原生安装包（.app / .dmg / .AppImage / .msi）
npx tauri build
```

如需在不启动 Vite 的情况下直接运行独立 Debug 二进制，请启用 `custom-protocol` 特性内嵌前端静态资源：

```bash
cd apps/rterm-desktop && npm run build
cd ../.. && cargo build -p rterm-desktop --features custom-protocol
```

### 查看交互式原型

直接用浏览器打开 [design/index.html](design/index.html) 即可零构建体验全套界面与交互流程；架构细节请见 [docs/architecture.md](docs/architecture.md)。

## 许可证

基于 [MIT License](LICENSE) 开源。
