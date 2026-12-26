use std::collections::HashSet;
use std::path::Path;

use rterm_core::LocalShellInfo;

/// 探测当前操作系统中可用的本地 Shell 列表，默认 Shell 排在首位。
pub fn detect_available_shells() -> Vec<LocalShellInfo> {
    #[cfg(unix)]
    {
        detect_unix_shells()
    }
    #[cfg(windows)]
    {
        detect_windows_shells()
    }
}

/// 解析目标 Shell 路径与友好显示名称（未指定时回退到系统默认 Shell）。
pub fn resolve_shell(requested_path: Option<&str>) -> (String, String) {
    if let Some(req) = requested_path.map(str::trim).filter(|s| !s.is_empty()) {
        let name = shell_display_name(req);
        return (req.to_owned(), name);
    }

    let available = detect_available_shells();
    if let Some(first) = available.into_iter().next() {
        return (first.path, first.name);
    }

    #[cfg(unix)]
    {
        let fallback = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_owned());
        let name = shell_display_name(&fallback);
        (fallback, name)
    }
    #[cfg(windows)]
    {
        ("cmd.exe".to_owned(), "Command Prompt".to_owned())
    }
}

/// 将 Shell 可执行路径映射为简洁可读的显示名称。
pub fn shell_display_name(path: &str) -> String {
    let base = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| path.to_lowercase());
    match base.as_str() {
        "zsh" => "Zsh".to_owned(),
        "bash" => "Bash".to_owned(),
        "fish" => "Fish".to_owned(),
        "nu" => "Nushell".to_owned(),
        "sh" => "sh".to_owned(),
        "dash" => "dash".to_owned(),
        "tcsh" | "csh" => "csh".to_owned(),
        "pwsh" | "pwsh.exe" => "PowerShell".to_owned(),
        "powershell" | "powershell.exe" => "Windows PowerShell".to_owned(),
        "cmd" | "cmd.exe" => "Command Prompt".to_owned(),
        "wsl" | "wsl.exe" => "WSL".to_owned(),
        other => other.to_owned(),
    }
}

#[cfg(unix)]
fn detect_unix_shells() -> Vec<LocalShellInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let env_shell = std::env::var("SHELL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let mut push_if_exists = |raw: String, is_default: bool| {
        let trimmed = raw.trim().to_owned();
        if trimmed.is_empty() || !seen.insert(trimmed.clone()) {
            return;
        }
        if !Path::new(&trimmed).is_file() {
            return;
        }
        let name = shell_display_name(&trimmed);
        out.push(LocalShellInfo {
            id: trimmed.clone(),
            name,
            path: trimmed,
            is_default,
        });
    };

    let mut first_is_env = false;
    if let Some(ref sh) = env_shell {
        push_if_exists(sh.clone(), true);
        first_is_env = true;
    }

    for candidate in [
        "/bin/zsh",
        "/opt/homebrew/bin/zsh",
        "/bin/bash",
        "/opt/homebrew/bin/bash",
        "/opt/homebrew/bin/fish",
        "/usr/bin/fish",
        "/usr/local/bin/fish",
        "/usr/bin/zsh",
        "/usr/bin/bash",
        "/bin/sh",
    ] {
        let is_def = !first_is_env && env_shell.as_deref() == Some(candidate);
        push_if_exists(candidate.to_owned(), is_def);
    }

    if let Ok(etc_shells) = std::fs::read_to_string("/etc/shells") {
        for line in etc_shells.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            push_if_exists(line.to_owned(), false);
        }
    }

    if !out.is_empty() && !out.iter().any(|s| s.is_default) {
        out[0].is_default = true;
    }
    out
}

#[cfg(windows)]
fn detect_windows_shells() -> Vec<LocalShellInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let candidates = [
        ("PowerShell", "pwsh.exe"),
        ("Windows PowerShell", "powershell.exe"),
        ("Command Prompt", "cmd.exe"),
        ("Git Bash", r"C:\Program Files\Git\bin\bash.exe"),
        ("WSL", "wsl.exe"),
    ];

    for (label, bin) in candidates {
        let exists = if bin.contains('\\') {
            Path::new(bin).is_file()
        } else {
            which_on_path(bin).is_some()
        };
        if exists && seen.insert(bin.to_owned()) {
            out.push(LocalShellInfo {
                id: bin.to_owned(),
                name: label.to_owned(),
                path: bin.to_owned(),
                is_default: out.is_empty(),
            });
        }
    }

    out
}

#[cfg(windows)]
fn which_on_path(exe: &str) -> Option<std::path::PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}
