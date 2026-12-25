use std::net::Ipv6Addr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use rterm_core::{RtermError, RtermResult, TunnelRule, TunnelType};
use russh::client::Handle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

use crate::handler::{RemoteForwardMap, RtermSshHandler};

/// 运行中的单条端口转发句柄。
pub struct ActiveTunnel {
    pub rule: TunnelRule,
    pub bytes: Arc<AtomicU64>,
    pub cancel: CancellationToken,
}

impl ActiveTunnel {
    pub fn snapshot(&self) -> TunnelRule {
        let mut r = self.rule.clone();
        r.active = !self.cancel.is_cancelled();
        r.bytes_forwarded = self.bytes.load(Ordering::Relaxed);
        r
    }
}

/// 启动一条端口转发规则（支持 Local `-L`、Remote `-R`、Dynamic SOCKS5 `-D`）。
pub async fn start_tunnel(
    rule: TunnelRule,
    handle: Arc<tokio::sync::Mutex<Handle<RtermSshHandler>>>,
    remote_forwards: RemoteForwardMap,
) -> RtermResult<ActiveTunnel> {
    let bytes = Arc::new(AtomicU64::new(0));
    let cancel = CancellationToken::new();

    match rule.tunnel_type {
        TunnelType::Local => {
            let listener = TcpListener::bind((rule.bind_host.as_str(), rule.bind_port))
                .await
                .map_err(|e| {
                    RtermError::Tunnel(format!(
                        "绑定本地转发端口 ({}:{}) 失败：{e}",
                        rule.bind_host, rule.bind_port
                    ))
                })?;

            let target_host = rule.target_host.clone();
            let target_port = rule.target_port;
            let bytes_c = Arc::clone(&bytes);
            let cancel_c = cancel.clone();

            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel_c.cancelled() => break,
                        res = listener.accept() => {
                            let Ok((mut tcp, peer)) = res else { break };
                            let h = Arc::clone(&handle);
                            let th = target_host.clone();
                            let bc = Arc::clone(&bytes_c);
                            tokio::spawn(async move {
                                let ch_res = {
                                    let guard = h.lock().await;
                                    guard
                                        .channel_open_direct_tcpip(
                                            th,
                                            target_port as u32,
                                            peer.ip().to_string(),
                                            peer.port() as u32,
                                        )
                                        .await
                                };
                                if let Ok(ch) = ch_res {
                                    let mut ssh_stream = ch.into_stream();
                                    if let Ok((a, b)) = tokio::io::copy_bidirectional(&mut tcp, &mut ssh_stream).await {
                                        bc.fetch_add(a + b, Ordering::Relaxed);
                                    }
                                }
                            });
                        }
                    }
                }
            });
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

            let bytes_c = Arc::clone(&bytes);
            let cancel_c = cancel.clone();

            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel_c.cancelled() => break,
                        res = listener.accept() => {
                            let Ok((tcp, _peer)) = res else { break };
                            let h = Arc::clone(&handle);
                            let bc = Arc::clone(&bytes_c);
                            tokio::spawn(async move {
                                let _ = handle_socks5_client(tcp, h, bc).await;
                            });
                        }
                    }
                }
            });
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
                (rule.target_host.clone(), rule.target_port, Arc::clone(&bytes)),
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
        }
    }

    Ok(ActiveTunnel {
        rule,
        bytes,
        cancel,
    })
}

/// 精简 RFC 1928 SOCKS5 CONNECT 代理处理（无认证 + IPv4/Domain/IPv6）。
async fn handle_socks5_client(
    mut tcp: TcpStream,
    handle: Arc<tokio::sync::Mutex<Handle<RtermSshHandler>>>,
    bytes: Arc<AtomicU64>,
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

    let ch_res = {
        let guard = handle.lock().await;
        guard
            .channel_open_direct_tcpip(dest_host, dest_port as u32, "127.0.0.1", 0)
            .await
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
    let mut ssh_stream = ch.into_stream();
    if let Ok((a, b)) = tokio::io::copy_bidirectional(&mut tcp, &mut ssh_stream).await {
        bytes.fetch_add(a + b, Ordering::Relaxed);
    }
    Ok(())
}
