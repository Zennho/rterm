<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="rterm logo" />

# rterm

**A modern cross-platform SSH, Serial & Local terminal workbench built with Rust & Tauri 2**

Multi-factor auth fallback · Local PTY · Serial console · Secure X11 proxy · Drag-and-drop resumable SFTP · Agentless monitoring

<p>
  <a href="https://github.com/Zennho/rterm/releases/latest"><img src="https://img.shields.io/github/v/release/Zennho/rterm?style=flat-square&color=0891b2&label=Release" alt="Release" /></a>
  <a href="https://github.com/Zennho/rterm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Zennho/rterm/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Rust-2024%20Edition-ea580c?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" />
  <img src="https://img.shields.io/badge/Tauri-2.x-24c8db?style=flat-square&logo=tauri&logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-475569?style=flat-square" alt="Platforms" />
</p>

<p>
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

<br />

<img src="docs/assets/preview-workspace-dark.png" width="100%" alt="rterm workspace preview (dark theme)" />

</div>

---

## Highlights

`rterm` replaces legacy C/OpenSSL-bound clients with a **pure-Rust async core (`russh` + `russh-sftp` + `serialport` + `portable-pty` + `tokio`)** paired with a lightweight **Tauri 2 + `@xterm/xterm`** desktop frontend:

- **Three Protocols in One Workbench**: Manage **SSH sessions** (with split PTY panes), **cross-platform Serial consoles** (live baud rate switching, DTR/RTS, Break, HEX view), and **Local Shell terminals** (auto-detecting Zsh/Bash/Fish/PowerShell/CMD/WSL) from a unified tab strip and `⌘K` palette.
- **Single-Connection Multiplexing**: One authenticated SSH session powers split PTY panes, dual-pane SFTP, X11 reverse channels, port forwarding (`-L` / `-R` / `-D`), and telemetry probes without re-authenticating.
- **High-Throughput Binary Stream & Search**: Streams raw PTY bytes over Tauri 2 `InvokeResponseBody::Raw` with `8ms / 16KB` micro-batching (and bounded 8ms aggregation for local PTYs) into WebGL-accelerated `@xterm/xterm` with built-in **`@xterm/addon-search` (`⌘F` / `Ctrl+F`)**.
- **Secure by Default**: Secrets are wrapped in `ZeroizeOnDrop` and stored in an app-local **AES-256-GCM encrypted store** (`credentials.key` + `credentials.enc`, `0600` on Unix, avoiding repeated macOS Keychain prompts); `Agent Forwarding` is disabled by default; X11 defaults to `Untrusted (-X)` with spoofed `MIT-MAGIC-COOKIE-1` replacement; `known_hosts` mismatches trigger explicit hard warnings.
- **Agentless Real-Time Monitoring**: Runs a single combined POSIX `/proc` probe (with graceful fallback on non-Linux hosts) over a reused `exec` channel, computing deltas locally inside a 300-point ring buffer.

---

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-auth-modal.png" alt="Auth fallback chain & X11 configuration" /><br />
      <sub><strong>6 Auth Methods, Fallback Chain &amp; X11 Policy</strong></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-x11-forwarding.png" alt="X11 forwarding preview" /><br />
      <sub><strong>Active X11 Reverse Channel &amp; Cookie Replacement</strong></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workspace-dark.png" alt="Dark theme (macOS)" /><br />
      <sub><strong>Workspace: Terminal + Dual-Pane SFTP + Live Telemetry (macOS)</strong></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/preview-workspace-light-win.png" alt="Light theme (Windows 11)" /><br />
      <sub><strong>Light Engineering Theme &amp; Platform Chrome (Windows 11)</strong></sub>
    </td>
  </tr>
</table>

---

## Feature Matrix

- **Authentication**: Password, PublicKey (Ed25519 / ECDSA / RSA), SSH Agent (`SSH_AUTH_SOCK` / Named Pipe / Pageant), Keyboard-Interactive (2FA / PAM), OpenSSH Certificate (`-cert.pub`), and FIDO2 / SK (`sk-ssh-ed25519@openssh.com`).
- **X11 Forwarding**: 128-bit spoofed `MIT-MAGIC-COOKIE-1` generation, constant-time validation, little/big-endian X11 Setup rewriting, local `~/.Xauthority` replacement, and auto-probing for macOS (XQuartz), Linux (X11 / XWayland), and Windows (VcXsrv / X410 / WSLg).
- **SFTP Engine**: Dual-pane browsing with editable path bars, `mkdir`, `chmod`, `rm`, **recursive directory upload/download**, **in-panel & OS native drag-and-drop**, **OSC 7 follow terminal folder**, 64 KiB async streaming transfers, **BLAKE3 tail-checksum resume**, semaphore concurrency control, global bandwidth limiting, pause/resume/cancel, and 100ms throttled progress events.
- **Local Terminal (`rterm-local`)**: Cross-platform POSIX PTY / Windows ConPTY via `portable-pty 0.9`, automatic shell detection (`zsh` / `bash` / `fish` / `sh` / `pwsh` / `powershell` / `cmd` / Git Bash / `wsl`), `⌘T` / `Ctrl+T` quick launch, OSC 7 cwd tracking, search, clear, and one-click restart.
- **Serial Console (`rterm-serial`)**: Cross-platform port discovery via `serialport 4` (macOS `cu.*` deduplication & USB priority), live baud rate switching, DTR/RTS signals, Break pulse, local echo, CR/LF/CRLF line endings, timestamped HEX dump view, and collapsible quick-send bar.
- **Terminal Search**: Built-in floating search bar (`@xterm/addon-search`) across SSH (main/split), Serial, and Local panes with `⌘F` / `Ctrl+F`, case sensitivity, whole word, regex, match counter, and `Enter` / `Shift+Enter` navigation.
- **Networking**: Recursive `ProxyJump` (cycle-safe depth limit), Local (`-L`), Remote (`-R`), and RFC 1928 Dynamic SOCKS5 (`-D`) forwarding.

---

## Installation

### Download Release

Grab the latest artifact from [GitHub Releases](https://github.com/Zennho/rterm/releases/latest):

- **macOS**: `rterm_0.1.10_aarch64.dmg` (Apple Silicon) / `rterm_0.1.10_x64.dmg` (Intel) — drag `rterm.app` into `/Applications`.
- **Linux (`x86_64`)**: `rterm_0.1.10_amd64.AppImage` / `rterm_0.1.10_amd64.deb` / `rterm-0.1.10-1.x86_64.rpm`.
- **Windows (`x86_64`)**: `rterm_0.1.10_x64-setup.exe` (NSIS) / `rterm_0.1.10_x64_en-US.msi`.
- **Auto-update**: Starting from `v0.1.1`, rterm automatically checks GitHub Releases (`latest.json` with Minisign signature verification) and downloads updates silently in the background.
- **Note (upgrading from ≤ `v0.1.2`)**: Starting in `v0.1.3`, saved passwords moved from OS keyrings to an app-local AES-256-GCM encrypted file (to avoid repeated macOS Keychain prompts). Upgrading from ≤ `v0.1.2` requires re-entering passwords once; future updates preserve them automatically.
- Verify checksums with `shasum -a 256 -c SHA256SUMS.txt`.
- If macOS Gatekeeper flags the unsigned preview build, clear the quarantine attribute: `xattr -cr /Applications/rterm.app`.

### Build from Source

Requires **Rust 1.92+** (`edition = "2024"`), **Node.js 20+**, and Tauri 2 system prerequisites.

```bash
git clone https://github.com/Zennho/rterm.git
cd rterm

# Run all 8 Rust core crate unit & end-to-end protocol tests
cargo test -p rterm-core -p rterm-x11 -p rterm-monitor -p rterm-auth -p rterm-sftp -p rterm-ssh -p rterm-serial -p rterm-local

# Run desktop app in development mode
cd apps/rterm-desktop
npm install
npx tauri dev

# Build native release bundle
CI=true npx tauri build
```

For architecture diagrams and protocol details, see [docs/architecture.md](docs/architecture.md). To explore the zero-build interactive prototype, open [design/index.html](design/index.html) directly in a browser.

---

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). Licensed under the [MIT License](LICENSE).
