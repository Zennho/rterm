use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use rterm_core::{RtermError, RtermResult};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use zeroize::ZeroizeOnDrop;

use crate::cookie::{SpoofedCookie, load_local_xauthority};
use crate::local::{LocalX11Endpoint, connect_local_x11, resolve_local_endpoint};
use crate::protocol::{read_x11_setup_packet, rewrite_x11_setup_packet};

/// 单个 SSH 会话持有的 X11 转发代理上下文。
#[derive(Clone, ZeroizeOnDrop)]
pub struct X11ProxyContext {
    pub spoofed_cookie: SpoofedCookie,
    pub real_cookie: Option<Vec<u8>>,
    #[zeroize(skip)]
    pub endpoint: LocalX11Endpoint,
    #[zeroize(skip)]
    pub trusted: bool,
    #[zeroize(skip)]
    pub cookie_proxy: bool,
    #[zeroize(skip)]
    pub screen_number: u32,
}

impl X11ProxyContext {
    /// 根据配置创建 X11 代理上下文（自动生成欺骗 Cookie 并尝试加载本机 `.Xauthority`）。
    pub fn from_config(
        trusted: bool,
        cookie_proxy: bool,
        screen_number: u32,
        local_display_override: Option<&str>,
    ) -> RtermResult<Self> {
        let spoofed_cookie = SpoofedCookie::generate()?;
        let endpoint = resolve_local_endpoint(local_display_override)?;
        let real_cookie = if cookie_proxy {
            load_local_xauthority(endpoint.display_number().as_deref())
        } else {
            None
        };
        Ok(Self {
            spoofed_cookie,
            real_cookie,
            endpoint,
            trusted,
            cookie_proxy,
            screen_number,
        })
    }

    /// 供测试或直连场景显式注入本地端点与真实 Cookie。
    pub fn with_explicit(
        spoofed_cookie: SpoofedCookie,
        real_cookie: Option<Vec<u8>>,
        endpoint: LocalX11Endpoint,
        trusted: bool,
    ) -> Self {
        Self {
            spoofed_cookie,
            real_cookie,
            endpoint,
            trusted,
            cookie_proxy: true,
            screen_number: 0,
        }
    }
}

/// 在远端反向打开的 SSH `x11` 通道与本地 X Server 之间执行安全的 Setup Cookie 替换与双向转发。
pub async fn proxy_x11_to_local<S>(
    ssh_stream: S,
    ctx: &X11ProxyContext,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
    cancel: CancellationToken,
) -> RtermResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let local_stream = connect_local_x11(&ctx.endpoint).await?;
    proxy_x11_streams(ssh_stream, local_stream, ctx, tx_bytes, rx_bytes, cancel).await
}

/// 面向任意双工异步流的核心 X11 代理实现（便于端到端单测与协议模拟）。
pub async fn proxy_x11_streams<S, L>(
    mut ssh_stream: S,
    mut local_stream: L,
    ctx: &X11ProxyContext,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
    cancel: CancellationToken,
) -> RtermResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
    L: AsyncRead + AsyncWrite + Unpin + Send,
{
    if ctx.cookie_proxy {
        let setup_raw = tokio::select! {
            _ = cancel.cancelled() => return Err(RtermError::Cancelled),
            res = read_x11_setup_packet(&mut ssh_stream) => res?,
        };
        let rewritten = rewrite_x11_setup_packet(
            &setup_raw,
            ctx.spoofed_cookie.raw(),
            ctx.real_cookie.as_deref(),
        )?;
        local_stream
            .write_all(&rewritten)
            .await
            .map_err(|e| RtermError::X11(format!("转发 X11 Setup 报文失败：{e}")))?;
        local_stream
            .flush()
            .await
            .map_err(|e| RtermError::X11(format!("刷新 X11 Setup 报文失败：{e}")))?;
        tx_bytes.fetch_add(rewritten.len() as u64, Ordering::Relaxed);
    }

    let (mut sr, mut sw) = tokio::io::split(ssh_stream);
    let (mut lr, mut lw) = tokio::io::split(local_stream);

    let tx_counter = Arc::clone(&tx_bytes);
    let rx_counter = Arc::clone(&rx_bytes);

    let c2s = async {
        let mut buf = [0u8; 8192];
        loop {
            let n = sr.read(&mut buf).await?;
            if n == 0 {
                let _ = lw.shutdown().await;
                break;
            }
            lw.write_all(&buf[..n]).await?;
            tx_counter.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok::<(), std::io::Error>(())
    };

    let s2c = async {
        let mut buf = [0u8; 8192];
        loop {
            let n = lr.read(&mut buf).await?;
            if n == 0 {
                let _ = sw.shutdown().await;
                break;
            }
            sw.write_all(&buf[..n]).await?;
            rx_counter.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok::<(), std::io::Error>(())
    };

    tokio::select! {
        _ = cancel.cancelled() => Ok(()),
        res = async { tokio::try_join!(c2s, s2c) } => {
            res.map(|_| ()).map_err(|e| RtermError::X11(format!("X11 双向转发中断：{e}")))
        }
    }
}
