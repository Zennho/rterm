use std::net::Ipv6Addr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::task::{Context, Poll};

use rterm_core::{RtermError, RtermResult, TunnelRule, TunnelType};
use russh::client::Handle;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

use crate::handler::{RemoteForwardMap, RemoteForwardTarget, RtermSshHandler};

/// 透明流包装器：在每次读写完成时实时原子累加转发字节数（双向精确计数，无重复统计）。
pub struct CountingStream<S> {
    inner: S,
    bytes: Arc<AtomicU64>,
}

impl<S> CountingStream<S> {
    pub fn new(inner: S, bytes: Arc<AtomicU64>) -> Self {
        Self { inner, bytes }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for CountingStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let res = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &res {
            let delta = buf.filled().len().saturating_sub(before);
            if delta > 0 {
                self.bytes.fetch_add(delta as u64, Ordering::Relaxed);
            }
        }
        res
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for CountingStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let res = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = &res {
            if *n > 0 {
                self.bytes.fetch_add(*n as u64, Ordering::Relaxed);
            }
        }
        res
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 活跃连接计数 RAII 守卫，连接退出或取消时自动归零防泄漏。
pub struct ActiveConnGuard(Arc<AtomicU32>);

impl ActiveConnGuard {
    pub fn new(counter: Arc<AtomicU32>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// 运行中的单条端口转发句柄。
pub struct ActiveTunnel {
    pub rule: TunnelRule,
    pub session_id: String,
    pub actual_bind_port: u16,
    pub bytes: Arc<AtomicU64>,
    pub active_conns: Arc<AtomicU32>,
    pub cancel: CancellationToken,
}

impl ActiveTunnel {
    pub fn is_active(&self) -> bool {
        !self.cancel.is_cancelled()
    }

    pub fn snapshot(&self) -> TunnelRule {
        let mut r = self.rule.clone();
        r.active = self.is_active();
        r.bytes_forwarded = self.bytes.load(Ordering::Relaxed);
        r.active_connections = self.active_conns.load(Ordering::Relaxed);
        r.actual_bind_port = Some(self.actual_bind_port);
        r.session_id = Some(self.session_id.clone());
        r
    }
}

/// 校验并规范化隧道规则参数。
pub fn validate_tunnel_rule(rule: &mut TunnelRule) -> RtermResult<()> {
    rule.name = rule.name.trim().to_owned();
    if rule.name.is_empty() {
        return Err(RtermError::InvalidInput("隧道名称不能为空".to_owned()));
    }
    if rule.host_id.trim().is_empty() {
        return Err(RtermError::InvalidInput("请选择承载该隧道的 SSH 主机".to_owned()));
    }
    rule.bind_host = rule.bind_host.trim().to_owned();
    if rule.bind_host.is_empty() {
        rule.bind_host = "127.0.0.1".to_owned();
    }
    match rule.tunnel_type {
        TunnelType::Local | TunnelType::Remote => {
            rule.target_host = rule.target_host.trim().to_owned();
            if rule.target_host.is_empty() {
                return Err(RtermError::InvalidInput("目标主机地址不能为空".to_owned()));
            }
            if rule.target_port == 0 {
                return Err(RtermError::InvalidInput("目标端口必须在 1–65535 之间".to_owned()));
            }
        }
        TunnelType::Dynamic => {
            rule.target_host = "*".to_owned();
            rule.target_port = 0;
        }
    }
    Ok(())
}

/// 启动一条端口转发规则（支持 Local `-L`、Remote `-R`、Dynamic SOCKS5 `-D`）。
///
/// 使用 `session_cancel.child_token()` 绑定宿主 SSH 会话生命周期：
/// 单条隧道可独立停止，同时 SSH 会话断开时会自动级联释放全部监听器与活跃连接。
pub async fn start_tunnel(
    mut rule: TunnelRule,
    session_id: String,
    handle: Arc<tokio::sync::Mutex<Handle<RtermSshHandler>>>,
    remote_forwards: RemoteForwardMap,
    session_cancel: CancellationToken,
) -> RtermResult<ActiveTunnel> {
    validate_tunnel_rule(&mut rule)?;

    let bytes = Arc::new(AtomicU64::new(0));
    let active_conns = Arc::new(AtomicU32::new(0));
    let cancel = session_cancel.child_token();

    let actual_bind_port = match rule.tunnel_type {
        TunnelType::Local => {
            let listener = TcpListener::bind((rule.bind_host.as_str(), rule.bind_port))
                .await
                .map_err(|e| {
                    RtermError::Tunnel(format!(
                        "绑定本地转发端口 ({}:{}) 失败：{e}",
                        rule.bind_host, rule.bind_port
                    ))
                })?;
            let bound_port = listener
                .local_addr()
                .map(|a| a.port())
                .unwrap_or(rule.bind_port);

            let target_host = rule.target_host.clone();
            let target_port = rule.target_port;
            let bytes_c = Arc::clone(&bytes);
            let conns_c = Arc::clone(&active_conns);
            let cancel_c = cancel.clone();

            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel_c.cancelled() => break,
                        res = listener.accept() => {
                            let Ok((tcp, peer)) = res else { break };
                            let _ = tcp.set_nodelay(true);
                            let h = Arc::clone(&handle);
                            let th = target_host.clone();
                            let bc = Arc::clone(&bytes_c);
                            let cc = Arc::clone(&conns_c);
                            let conn_cancel = cancel_c.clone();
                            tokio::spawn(async move {
                                let _guard = ActiveConnGuard::new(cc);
                                let ch_res = tokio::select! {
                                    _ = conn_cancel.cancelled() => return,
                                    res = async {
                                        let guard = h.lock().await;
                                        guard
                                            .channel_open_direct_tcpip(
                                                th,
                                                target_port as u32,
                                                peer.ip().to_string(),
                                                peer.port() as u32,
                                            )
                                            .await
                                    } => res,
                                };
                                if let Ok(ch) = ch_res {
                                    let mut counting_tcp = CountingStream::new(tcp, bc);
                                    let mut ssh_stream = ch.into_stream();
                                    tokio::select! {
                                        _ = conn_cancel.cancelled() => {}
                                        _ = tokio::io::copy_bidirectional(&mut counting_tcp, &mut ssh_stream) => {}
                                    }
                                }
                            });
                        }
                    }
                }
            });
            bound_port
        }

        TunnelType::Dynamic => {
            let listener = TcpListener::bind((rule.bind_host.as_str(), rule.bind_port))
                .await
                .map_err(|e| {
                    RtermError::Tunnel(format!(
                        "绑定 SOCKS5 代理端口 ({}:{}) 失败：{e}",
                        rule.bind_host, rule.bind_port
                    ))
                })?;
            let bound_port = listener
                .local_addr()
                .map(|a| a.port())
                .unwrap_or(rule.bind_port);

            let bytes_c = Arc::clone(&bytes);
            let conns_c = Arc::clone(&active_conns);
            let cancel_c = cancel.clone();

            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel_c.cancelled() => break,
                        res = listener.accept() => {
                            let Ok((tcp, _peer)) = res else { break };
                            let _ = tcp.set_nodelay(true);
                            let h = Arc::clone(&handle);
                            let bc = Arc::clone(&bytes_c);
                            let cc = Arc::clone(&conns_c);
                            let conn_cancel = cancel_c.clone();
                            tokio::spawn(async move {
                                let _guard = ActiveConnGuard::new(cc);
                                let _ = handle_socks5_client(tcp, h, bc, conn_cancel).await;
                            });
                        }
                    }
                }
            });
            bound_port
        }

        TunnelType::Remote => {
            let actual_port = {
                let guard = handle.lock().await;
                guard
                    .tcpip_forward(rule.bind_host.clone(), rule.bind_port as u32)
                    .await
                    .map_err(|e| RtermError::Tunnel(format!("请求远程端口转发失败：{e}")))?
            };
            let port_key = if rule.bind_port == 0 {
                actual_port
            } else {
                rule.bind_port as u32
            };
            remote_forwards.write().await.insert(
                port_key,
                RemoteForwardTarget {
                    target_host: rule.target_host.clone(),
                    target_port: rule.target_port,
                    bytes: Arc::clone(&bytes),
                    active_conns: Arc::clone(&active_conns),
                    cancel: cancel.clone(),
                },
            );

            let cancel_c = cancel.clone();
            let rf_c = Arc::clone(&remote_forwards);
            let bind_host = rule.bind_host.clone();
            let h_c = Arc::clone(&handle);
            tokio::spawn(async move {
                cancel_c.cancelled().await;
                rf_c.write().await.remove(&port_key);
                let guard = h_c.lock().await;
                let _ = guard.cancel_tcpip_forward(bind_host, port_key).await;
            });
            port_key as u16
        }
    };

    Ok(ActiveTunnel {
        rule,
        session_id,
        actual_bind_port,
        bytes,
        active_conns,
        cancel,
    })
}

/// 精简 RFC 1928 SOCKS5 CONNECT 代理处理（无认证 + IPv4/Domain/IPv6，支持实时字节统计与即时取消）。
async fn handle_socks5_client(
    mut tcp: TcpStream,
    handle: Arc<tokio::sync::Mutex<Handle<RtermSshHandler>>>,
    bytes: Arc<AtomicU64>,
    cancel: CancellationToken,
) -> RtermResult<()> {
    // 1. 协商阶段：[VER=5, NMETHODS, METHODS...]
    let mut head = [0u8; 2];
    tcp.read_exact(&mut head).await?;
    if head[0] != 0x05 {
        return Err(RtermError::Tunnel("仅支持 SOCKS5 协议".to_owned()));
    }
    let mut methods = vec![0u8; head[1] as usize];
    tcp.read_exact(&mut methods).await?;
    tcp.write_all(&[0x05, 0x00]).await?;

    // 2. 请求阶段：[VER=5, CMD=1(CONNECT), RSV=0, ATYP, DST.ADDR, DST.PORT]
    let mut req = [0u8; 4];
    tcp.read_exact(&mut req).await?;
    if req[0] != 0x05 || req[1] != 0x01 {
        let _ = tcp.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
        return Err(RtermError::Tunnel("仅支持 SOCKS5 CONNECT 指令".to_owned()));
    }

    let dest_host = match req[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            tcp.read_exact(&mut ip).await?;
            std::net::Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len_b = [0u8; 1];
            tcp.read_exact(&mut len_b).await?;
            let mut domain = vec![0u8; len_b[0] as usize];
            tcp.read_exact(&mut domain).await?;
            String::from_utf8_lossy(&domain).into_owned()
        }
        0x04 => {
            let mut ip6 = [0u8; 16];
            tcp.read_exact(&mut ip6).await?;
            Ipv6Addr::from(ip6).to_string()
        }
        _ => {
            let _ = tcp.write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            return Err(RtermError::Tunnel("不支持的 SOCKS5 地址类型".to_owned()));
        }
    };

    let mut port_b = [0u8; 2];
    tcp.read_exact(&mut port_b).await?;
    let dest_port = u16::from_be_bytes(port_b);

    let ch_res = tokio::select! {
        _ = cancel.cancelled() => return Ok(()),
        res = async {
            let guard = handle.lock().await;
            guard
                .channel_open_direct_tcpip(dest_host, dest_port as u32, "127.0.0.1", 0)
                .await
        } => res,
    };

    let ch = match ch_res {
        Ok(c) => c,
        Err(e) => {
            let _ = tcp.write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            return Err(RtermError::Tunnel(format!("SOCKS5 打开远端通道失败：{e}")));
        }
    };

    tcp.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await?;
    let mut counting_tcp = CountingStream::new(tcp, bytes);
    let mut ssh_stream = ch.into_stream();
    tokio::select! {
        _ = cancel.cancelled() => {}
        _ = tokio::io::copy_bidirectional(&mut counting_tcp, &mut ssh_stream) => {}
    }
    Ok(())
}
