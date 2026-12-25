# 更新日志 (Changelog)

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范与语义化版本控制（SemVer）。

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
