use std::path::PathBuf;

use rterm_core::{RtermError, RtermResult, X11ProbeResult};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

/// 本机 X Server 传输端点。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalX11Endpoint {
    UnixSocket(PathBuf),
    Tcp(String, u16),
}

impl LocalX11Endpoint {
    /// 返回对应的显示编号（如 `"0"`）。
    pub fn display_number(&self) -> Option<String> {
        match self {
            Self::UnixSocket(path) => {
                let s = path.to_string_lossy();
                if let Some(pos) = s.rfind(":X") {
                    return Some(s[pos + 2..].to_owned());
                }
                if let Some(pos) = s.rfind("/X") {
                    return Some(s[pos + 2..].to_owned());
                }
                s.rsplit(':').next().map(ToOwned::to_owned)
            }
            Self::Tcp(_, port) => port.checked_sub(6000).map(|n| n.to_string()),
        }
    }

    /// 供界面显示的端点字符串。
    pub fn label(&self) -> String {
        match self {
            Self::UnixSocket(p) => p.display().to_string(),
            Self::Tcp(host, port) => format!("{host}:{port}"),
        }
    }
}

/// 跨平台异步流抽象（统一封装 Unix Domain Socket 与 TCP 回环连接）。
pub trait X11Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> X11Stream for T {}

/// 解析 `$DISPLAY` 字符串为本机可连接端点。
pub fn parse_display_endpoint(display: &str) -> RtermResult<LocalX11Endpoint> {
    let trimmed = display.trim();
    if trimmed.is_empty() {
        return Err(RtermError::X11("DISPLAY 环境变量为空".to_owned()));
    }

    // macOS XQuartz launchd 套接字路径（例如 /private/tmp/com.apple.launchd.xxx/org.xquartz:0）
    if trimmed.starts_with('/') && PathBuf::from(trimmed).exists() {
        return Ok(LocalX11Endpoint::UnixSocket(PathBuf::from(trimmed)));
    }

    let Some((host_part, screen_part)) = trimmed.rsplit_once(':') else {
        return Err(RtermError::X11(format!("无法解析 DISPLAY 格式：{trimmed}")));
    };

    let display_num: u16 = screen_part
        .split('.')
        .next()
        .unwrap_or("0")
        .parse()
        .map_err(|_| RtermError::X11(format!("无效的 DISPLAY 屏幕号：{screen_part}")))?;

    if host_part.is_empty() || host_part == "unix" {
        #[cfg(unix)]
        {
            return Ok(LocalX11Endpoint::UnixSocket(PathBuf::from(format!(
                "/tmp/.X11-unix/X{display_num}"
            ))));
        }
        #[cfg(not(unix))]
        {
            return Ok(LocalX11Endpoint::Tcp(
                "127.0.0.1".to_owned(),
                6000 + display_num,
            ));
        }
    }

    let tcp_host = if host_part == "localhost" {
        "127.0.0.1"
    } else {
        host_part
    };
    Ok(LocalX11Endpoint::Tcp(
        tcp_host.to_owned(),
        6000 + display_num,
    ))
}

/// 自动解析本地可用的 X Server 端点。
pub fn resolve_local_endpoint(override_display: Option<&str>) -> RtermResult<LocalX11Endpoint> {
    if let Some(d) = override_display
        && !d.trim().is_empty()
    {
        return parse_display_endpoint(d);
    }

    if let Ok(env_display) = std::env::var("DISPLAY")
        && let Ok(ep) = parse_display_endpoint(&env_display)
    {
        return Ok(ep);
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(p) = find_xquartz_socket() {
            return Ok(LocalX11Endpoint::UnixSocket(p));
        }
        let fallback = PathBuf::from("/tmp/.X11-unix/X0");
        if fallback.exists() {
            return Ok(LocalX11Endpoint::UnixSocket(fallback));
        }
        Ok(LocalX11Endpoint::Tcp("127.0.0.1".to_owned(), 6000))
    }

    #[cfg(target_os = "linux")]
    {
        let sock = PathBuf::from("/tmp/.X11-unix/X0");
        if sock.exists() {
            return Ok(LocalX11Endpoint::UnixSocket(sock));
        }
        Ok(LocalX11Endpoint::Tcp("127.0.0.1".to_owned(), 6000))
    }

    #[cfg(target_os = "windows")]
    {
        Ok(LocalX11Endpoint::Tcp("127.0.0.1".to_owned(), 6000))
    }
}

/// 连接至本机 X Server 端点。
pub async fn connect_local_x11(endpoint: &LocalX11Endpoint) -> RtermResult<Box<dyn X11Stream>> {
    match endpoint {
        LocalX11Endpoint::Tcp(host, port) => {
            let stream = TcpStream::connect((host.as_str(), *port))
                .await
                .map_err(|e| {
                    RtermError::X11(format!("无法连接本地 X Server ({host}:{port})：{e}"))
                })?;
            let _ = stream.set_nodelay(true);
            Ok(Box::new(stream))
        }
        #[cfg(unix)]
        LocalX11Endpoint::UnixSocket(path) => {
            let stream = tokio::net::UnixStream::connect(path)
                .await
                .map_err(|e| {
                    RtermError::X11(format!(
                        "无法连接本地 X11 套接字 ({})：{e}",
                        path.display()
                    ))
                })?;
            Ok(Box::new(stream))
        }
        #[cfg(not(unix))]
        LocalX11Endpoint::UnixSocket(path) => Err(RtermError::X11(format!(
            "当前平台不支持 Unix Domain Socket：{}",
            path.display()
        ))),
    }
}

/// 扫描 macOS launchd 目录寻找 XQuartz 套接字。
#[cfg(target_os = "macos")]
fn find_xquartz_socket() -> Option<PathBuf> {
    let entries = std::fs::read_dir("/private/tmp").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().starts_with("com.apple.launchd.") {
            let candidate = entry.path().join("org.xquartz:0");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 生成三平台 X Server 自动探测诊断报告。
pub fn probe_local_x_servers() -> Vec<X11ProbeResult> {
    let env_display = std::env::var("DISPLAY").ok();

    let mac_ep = {
        #[cfg(target_os = "macos")]
        {
            find_xquartz_socket()
                .map(|p| p.display().to_string())
                .or_else(|| env_display.clone().filter(|s| !s.is_empty()))
        }
        #[cfg(not(target_os = "macos"))]
        {
            None::<String>
        }
    };
    let mac_ok = mac_ep.is_some();

    let linux_sock = PathBuf::from("/tmp/.X11-unix/X0");
    let linux_ok = cfg!(target_os = "linux") && (linux_sock.exists() || env_display.is_some());

    let win_ok = cfg!(target_os = "windows")
        && std::net::TcpStream::connect_timeout(
            &"127.0.0.1:6000".parse().unwrap(),
            std::time::Duration::from_millis(120),
        )
        .is_ok();

    vec![
        X11ProbeResult {
            platform: "macos".to_owned(),
            name: "macOS · XQuartz".to_owned(),
            available: mac_ok,
            status: if mac_ok {
                "已就绪".to_owned()
            } else {
                "未检测到".to_owned()
            },
            endpoint: mac_ep.unwrap_or_else(|| "/private/tmp/com.apple.launchd.*/org.xquartz:0".to_owned()),
            detail: if mac_ok {
                "已发现 XQuartz 套接字，支持 MIT-MAGIC-COOKIE-1 自动替换代理。".to_owned()
            } else {
                "安装并启动 XQuartz（或设置 DISPLAY）后即可启用本地图形转发。".to_owned()
            },
        },
        X11ProbeResult {
            platform: "linux".to_owned(),
            name: "Linux · X11 / XWayland".to_owned(),
            available: linux_ok,
            status: if linux_ok {
                "已就绪".to_owned()
            } else {
                "兼容路径".to_owned()
            },
            endpoint: if linux_sock.exists() {
                "/tmp/.X11-unix/X0".to_owned()
            } else {
                "/tmp/.X11-unix/X0 (fallback: @/tmp/.X11-unix/X0)".to_owned()
            },
            detail: "优先通过 Unix Domain Socket 零拷贝转发，兼容 XWayland 与 xauth。".to_owned(),
        },
        X11ProbeResult {
            platform: "windows".to_owned(),
            name: "Windows · VcXsrv / WSLg".to_owned(),
            available: win_ok,
            status: if win_ok {
                "已就绪".to_owned()
            } else {
                "兼容路径".to_owned()
            },
            endpoint: "127.0.0.1:6000 (DISPLAY=127.0.0.1:0.0)".to_owned(),
            detail: "兼容 VcXsrv / X410 / MobaXterm X Server / WSLg 回环端口。".to_owned(),
        },
    ]
}
