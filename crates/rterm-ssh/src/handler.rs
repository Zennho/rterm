use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use chrono::Utc;
use rterm_auth::{AuthCallback, trust_host_key, verify_host_key};
use rterm_core::{
    HostKeyVerdict, RtermError, SessionEvent, X11ChannelStats,
};
use rterm_x11::{X11ProxyContext, proxy_x11_to_local};
use russh::client::{ChannelOpenHandle, Handler, Msg, Session};
use russh::keys::PublicKeyOrCertificate;
use russh::{Channel, ChannelOpenFailure, Disconnect, Names};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;

use crate::tunnels::{ActiveConnGuard, CountingStream};

/// 单个活跃 X11 转发通道内部追踪项。
pub struct ActiveX11Channel {
    pub stats: X11ChannelStats,
    pub tx_bytes: Arc<AtomicU64>,
    pub rx_bytes: Arc<AtomicU64>,
    pub cancel: CancellationToken,
}

impl ActiveX11Channel {
    pub fn snapshot(&self) -> X11ChannelStats {
        let mut s = self.stats.clone();
        s.bytes_tx = self.tx_bytes.load(Ordering::Relaxed);
        s.bytes_rx = self.rx_bytes.load(Ordering::Relaxed);
        s
    }
}

/// 协商完成后记录的算法名称。
#[derive(Debug, Clone, Default)]
pub struct NegotiatedAlgorithms {
    pub kex: String,
    pub cipher: String,
}

/// 远程端口转发目标与实时遥测上下文。
#[derive(Clone)]
pub struct RemoteForwardTarget {
    pub target_host: String,
    pub target_port: u16,
    pub bytes: Arc<AtomicU64>,
    pub active_conns: Arc<AtomicU32>,
    pub cancel: CancellationToken,
}

/// 远程端口转发映射条目（`bind_port -> RemoteForwardTarget`）。
pub type RemoteForwardMap = Arc<RwLock<HashMap<u32, RemoteForwardTarget>>>;

/// `russh::client::Handler` 核心实现。
pub struct RtermSshHandler {
    pub session_id: String,
    pub host_name: String,
    pub host: String,
    pub port: u16,
    pub known_hosts_path: PathBuf,
    pub callback: Arc<dyn AuthCallback>,
    pub on_event: Arc<dyn Fn(SessionEvent) + Send + Sync>,
    pub x11_ctx: Arc<RwLock<Option<X11ProxyContext>>>,
    pub x11_channels: Arc<Mutex<HashMap<u32, ActiveX11Channel>>>,
    pub next_x11_id: Arc<AtomicU32>,
    pub negotiated: Arc<RwLock<NegotiatedAlgorithms>>,
    pub remote_forwards: RemoteForwardMap,
    pub session_cancel: CancellationToken,
    pub display_label: String,
}

/// `russh::client::Handler` 专用错误包装（满足 orphan rule 实现 `From<russh::Error>`）。
#[derive(Debug)]
pub struct SshHandlerError(pub RtermError);

impl From<russh::Error> for SshHandlerError {
    fn from(e: russh::Error) -> Self {
        Self(RtermError::Ssh(e.to_string()))
    }
}

impl From<RtermError> for SshHandlerError {
    fn from(e: RtermError) -> Self {
        Self(e)
    }
}

impl std::fmt::Display for SshHandlerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for SshHandlerError {}

impl Handler for RtermSshHandler {
    type Error = SshHandlerError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pubkey = server_public_key.public_key();
        let verdict = verify_host_key(&self.host, self.port, &pubkey, &self.known_hosts_path);
        match verdict {
            HostKeyVerdict::Trusted => Ok(true),
            other => {
                let trusted = self
                    .callback
                    .on_host_key(&self.host, self.port, other)
                    .await?;
                if trusted {
                    let _ = trust_host_key(&self.host, self.port, &pubkey, &self.known_hosts_path);
                }
                Ok(trusted)
            }
        }
    }

    async fn kex_done(
        &mut self,
        _shared_secret: Option<&[u8]>,
        names: &Names,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let mut guard = self.negotiated.write().await;
        guard.kex = names.kex.as_ref().to_owned();
        guard.cipher = names.client_cipher.as_ref().to_owned();
        Ok(())
    }

    async fn server_channel_open_x11(
        &mut self,
        channel: Channel<Msg>,
        originator_address: &str,
        originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let ctx_opt = self.x11_ctx.read().await.clone();
        let Some(ctx) = ctx_opt else {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };

        reply.accept().await;

        let ch_id = self.next_x11_id.fetch_add(1, Ordering::Relaxed);
        let tx = Arc::new(AtomicU64::new(0));
        let rx = Arc::new(AtomicU64::new(0));
        let cancel = CancellationToken::new();

        let stats = X11ChannelStats {
            channel_id: ch_id,
            session_id: self.session_id.clone(),
            host_name: self.host_name.clone(),
            peer_addr: format!("{originator_address}:{originator_port}"),
            display: self.display_label.clone(),
            trusted: ctx.trusted,
            cookie_replaced: ctx.cookie_proxy,
            bytes_tx: 0,
            bytes_rx: 0,
            opened_at_ms: Utc::now().timestamp_millis(),
        };

        self.x11_channels.lock().await.insert(
            ch_id,
            ActiveX11Channel {
                stats: stats.clone(),
                tx_bytes: Arc::clone(&tx),
                rx_bytes: Arc::clone(&rx),
                cancel: cancel.clone(),
            },
        );
        (self.on_event)(SessionEvent::X11ChannelOpened { stats });

        let channels_map = Arc::clone(&self.x11_channels);
        let on_event = Arc::clone(&self.on_event);
        let sid = self.session_id.clone();
        tokio::spawn(async move {
            let stream = channel.into_stream();
            let _ = proxy_x11_to_local(stream, &ctx, Arc::clone(&tx), Arc::clone(&rx), cancel).await;
            channels_map.lock().await.remove(&ch_id);
            (on_event)(SessionEvent::X11ChannelClosed {
                session_id: sid,
                channel_id: ch_id,
                bytes_tx: tx.load(Ordering::Relaxed),
                bytes_rx: rx.load(Ordering::Relaxed),
            });
        });

        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let target_opt = self.remote_forwards.read().await.get(&connected_port).cloned();
        let Some(target) = target_opt else {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        if target.cancel.is_cancelled() {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }

        reply.accept().await;

        tokio::spawn(async move {
            let _guard = ActiveConnGuard::new(Arc::clone(&target.active_conns));
            if let Ok(local) = TcpStream::connect((target.target_host.as_str(), target.target_port)).await {
                let _ = local.set_nodelay(true);
                let mut counting_local = CountingStream::new(local, Arc::clone(&target.bytes));
                let mut remote = channel.into_stream();
                tokio::select! {
                    _ = target.cancel.cancelled() => {}
                    _ = tokio::io::copy_bidirectional(&mut remote, &mut counting_local) => {}
                }
            }
        });
        Ok(())
    }

    async fn disconnected(
        &mut self,
        reason: russh::client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        self.session_cancel.cancel();
        let text = match reason {
            russh::client::DisconnectReason::ReceivedDisconnect(info) => {
                if info.message.is_empty() {
                    format!("远端主动断开 ({:?})", info.reason_code)
                } else {
                    info.message
                }
            }
            russh::client::DisconnectReason::Error(e) => e.to_string(),
        };
        (self.on_event)(SessionEvent::Disconnected {
            session_id: self.session_id.clone(),
            reason: text,
        });
        Ok(())
    }
}

/// 辅助：检查断开码常量是否被未使用警告。
#[allow(dead_code)]
fn _disconnect_code() -> Disconnect {
    Disconnect::ByApplication
}
