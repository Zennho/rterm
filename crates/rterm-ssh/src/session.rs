use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use rterm_auth::{AuthCallback, authenticate_session, default_known_hosts_path};
use rterm_core::{
    HostConfig, HostMetricsSnapshot, RtermError, RtermResult, SecretStore, SessionEvent,
    SessionInfo, TunnelRule, X11ChannelStats,
};
use rterm_monitor::{MetricsHistory, RawCounters, UNIVERSAL_PROBE_CMD, parse_probe_output};
use rterm_sftp::SftpClient;
use rterm_x11::X11ProxyContext;
use russh::client::{self, Handle, Msg};
use russh::{ChannelMsg, ChannelWriteHalf};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::handler::{
    ActiveX11Channel, NegotiatedAlgorithms, RemoteForwardMap, RtermSshHandler, SshHandlerError,
};
use crate::tunnels::{ActiveTunnel, start_tunnel};

/// 单个终端窗格句柄（支持同一 SSH 会话开启左右分屏多 PTY）。
pub struct PtyPane {
    pub writer: ChannelWriteHalf<Msg>,
    pub cancel: CancellationToken,
}

/// 单个已认证 SSH 会话的完整运行态。
pub struct ActiveSession {
    pub info: SessionInfo,
    pub handle: Arc<Mutex<Handle<RtermSshHandler>>>,
    pub pty_panes: Arc<Mutex<HashMap<String, PtyPane>>>,
    pub sftp: Arc<Mutex<Option<SftpClient>>>,
    pub x11_ctx: Arc<RwLock<Option<X11ProxyContext>>>,
    pub x11_channels: Arc<Mutex<HashMap<u32, ActiveX11Channel>>>,
    pub remote_forwards: RemoteForwardMap,
    pub metrics_history: Arc<Mutex<MetricsHistory>>,
    pub monitor_interval_secs: Arc<AtomicU64>,
    pub monitor_paused: Arc<AtomicBool>,
    pub cancel: CancellationToken,
}

/// 全局多会话管理器。
pub struct SessionManager {
    sessions: Arc<RwLock<HashMap<String, Arc<ActiveSession>>>>,
    tunnels: Arc<Mutex<HashMap<String, ActiveTunnel>>>,
    known_hosts_path: PathBuf,
}

impl SessionManager {
    /// 使用系统默认 `~/.ssh/known_hosts` 创建管理器。
    pub fn new() -> Self {
        let kh = default_known_hosts_path().unwrap_or_else(|_| PathBuf::from("known_hosts"));
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            tunnels: Arc::new(Mutex::new(HashMap::new())),
            known_hosts_path: kh,
        }
    }

    /// 指定自定义 `known_hosts` 路径（便于单元测试隔离）。
    pub fn with_known_hosts(path: PathBuf) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            tunnels: Arc::new(Mutex::new(HashMap::new())),
            known_hosts_path: path,
        }
    }

    /// 按主机 ID 查询已有会话句柄。
    pub async fn get_session(&self, session_id: &str) -> RtermResult<Arc<ActiveSession>> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| RtermError::NotFound(format!("未找到活跃会话：{session_id}")))
    }

    /// 建立完整 SSH 会话（支持递归 ProxyJump、6 类认证、X11 代理、主 PTY 与性能监控协程）。
    #[allow(clippy::too_many_arguments)]
    pub async fn connect_host<F, P>(
        &self,
        host: HostConfig,
        all_hosts: &[HostConfig],
        secret_store: Arc<dyn SecretStore>,
        callback: Arc<dyn AuthCallback>,
        on_event: F,
        on_pty_output: P,
        cols: u32,
        rows: u32,
        explicit_x11_ctx: Option<X11ProxyContext>,
    ) -> RtermResult<SessionInfo>
    where
        F: Fn(SessionEvent) + Send + Sync + 'static,
        P: Fn(String, String, Vec<u8>) + Send + Sync + 'static,
    {
        let on_event_arc: Arc<dyn Fn(SessionEvent) + Send + Sync> = Arc::new(on_event);
        let session_id = Uuid::new_v4().to_string();
        let cancel = CancellationToken::new();

        let (handle_raw, x11_ctx_arc, x11_channels, remote_forwards, negotiated) = self
            .dial_and_auth(
                &session_id,
                &host,
                all_hosts,
                0,
                Arc::clone(&secret_store),
                Arc::clone(&callback),
                Arc::clone(&on_event_arc),
                explicit_x11_ctx,
                cancel.clone(),
            )
            .await?;

        let algos = negotiated.read().await.clone();
        let x11_enabled = host.x11.enabled;
        let x11_display = if x11_enabled {
            Some(format!("localhost:{}.{}", 10, host.x11.screen_number))
        } else {
            None
        };

        let info = SessionInfo {
            session_id: session_id.clone(),
            host_id: host.id.clone(),
            host_name: host.name.clone(),
            username: host.username.clone(),
            host: host.host.clone(),
            port: host.port,
            auth_used: handle_raw.1,
            kex_algorithm: algos.kex,
            cipher_algorithm: algos.cipher,
            x11_enabled,
            x11_trusted: host.x11.trusted,
            x11_display,
            remote_root: host.remote_root.clone().unwrap_or_else(|| ".".to_owned()),
        };

        let handle_arc = Arc::new(Mutex::new(handle_raw.0));
        let metrics_history = Arc::new(Mutex::new(MetricsHistory::default()));
        let mon_interval = Arc::new(AtomicU64::new(host.monitor.interval_secs.max(1)));
        let mon_paused = Arc::new(AtomicBool::new(!host.monitor.enabled));

        let session = Arc::new(ActiveSession {
            info: info.clone(),
            handle: Arc::clone(&handle_arc),
            pty_panes: Arc::new(Mutex::new(HashMap::new())),
            sftp: Arc::new(Mutex::new(None)),
            x11_ctx: x11_ctx_arc,
            x11_channels,
            remote_forwards,
            metrics_history: Arc::clone(&metrics_history),
            monitor_interval_secs: Arc::clone(&mon_interval),
            monitor_paused: Arc::clone(&mon_paused),
            cancel: cancel.clone(),
        });

        self.sessions
            .write()
            .await
            .insert(session_id.clone(), Arc::clone(&session));

        // 尝试打开默认主 PTY 窗格（部分仅测试 SFTP/exec 的服务端允许忽略失败，但正常 SSH 都会成功）
        let pty_cb = Arc::new(on_pty_output);
        if let Err(e) = self
            .open_pty_pane_internal(&session, "main".to_owned(), cols, rows, pty_cb)
            .await
        {
            tracing::warn!("打开默认 PTY 失败（可能为受限会话）：{e}");
        }

        // 启动零侵入式性能监控后台协程
        if host.monitor.enabled {
            spawn_monitor_loop(
                session_id.clone(),
                handle_arc,
                metrics_history,
                mon_interval,
                mon_paused,
                Arc::clone(&on_event_arc),
                cancel,
            );
        }

        (on_event_arc)(SessionEvent::SessionReady { info: info.clone() });
        Ok(info)
    }

    #[allow(clippy::too_many_arguments)]
    async fn dial_and_auth(
        &self,
        session_id: &str,
        host: &HostConfig,
        all_hosts: &[HostConfig],
        depth: usize,
        secret_store: Arc<dyn SecretStore>,
        callback: Arc<dyn AuthCallback>,
        on_event: Arc<dyn Fn(SessionEvent) + Send + Sync>,
        explicit_x11_ctx: Option<X11ProxyContext>,
        session_cancel: CancellationToken,
    ) -> RtermResult<(
        (Handle<RtermSshHandler>, String),
        Arc<RwLock<Option<X11ProxyContext>>>,
        Arc<Mutex<HashMap<u32, ActiveX11Channel>>>,
        RemoteForwardMap,
        Arc<RwLock<NegotiatedAlgorithms>>,
    )> {
        if depth > 4 {
            return Err(RtermError::Ssh("ProxyJump 跳板层级过深或存在循环引用".to_owned()));
        }

        let x11_ctx_val = if let Some(ctx) = explicit_x11_ctx {
            Some(ctx)
        } else if host.x11.enabled {
            match X11ProxyContext::from_config(
                host.x11.trusted,
                host.x11.cookie_proxy,
                host.x11.screen_number,
                host.x11.local_display_override.as_deref(),
            ) {
                Ok(ctx) => Some(ctx),
                Err(e) => {
                    tracing::warn!("初始化本地 X11 代理上下文失败，已降级关闭：{e}");
                    None
                }
            }
        } else {
            None
        };

        let x11_ctx_arc = Arc::new(RwLock::new(x11_ctx_val));
        let x11_channels = Arc::new(Mutex::new(HashMap::new()));
        let negotiated = Arc::new(RwLock::new(NegotiatedAlgorithms::default()));
        let remote_forwards: RemoteForwardMap = Arc::new(RwLock::new(HashMap::new()));

        let handler = RtermSshHandler {
            session_id: session_id.to_owned(),
            host_name: host.name.clone(),
            host: host.host.clone(),
            port: host.port,
            known_hosts_path: self.known_hosts_path.clone(),
            callback: Arc::clone(&callback),
            on_event: Arc::clone(&on_event),
            x11_ctx: Arc::clone(&x11_ctx_arc),
            x11_channels: Arc::clone(&x11_channels),
            next_x11_id: Arc::new(AtomicU32::new(1)),
            negotiated: Arc::clone(&negotiated),
            remote_forwards: Arc::clone(&remote_forwards),
            session_cancel: session_cancel.clone(),
            display_label: format!("localhost:10.{}", host.x11.screen_number),
        };

        let mut cfg_val = client::Config::default();
        cfg_val.keepalive_interval = if host.keepalive_secs > 0 {
            Some(Duration::from_secs(host.keepalive_secs))
        } else {
            None
        };
        cfg_val.keepalive_max = 3;
        let cfg = Arc::new(cfg_val);

        let mut handle = if let Some(jump_id) = host.proxy_jump.as_deref().filter(|s| !s.is_empty()) {
            let jump_host = all_hosts
                .iter()
                .find(|h| h.id == jump_id)
                .ok_or_else(|| RtermError::NotFound(format!("未找到 ProxyJump 跳板主机：{jump_id}")))?;
            callback
                .on_stage(
                    "tcp",
                    &format!("正在经由跳板 {} 建立 ProxyJump 隧道…", jump_host.name),
                )
                .await;

            // 递归连接跳板机（支持多级跳板，禁用 Box 递归问题使用 Box::pin）
            let (jump_handle, _, _, _, _) = Box::pin(self.dial_and_auth(
                &format!("{session_id}-jump-{depth}"),
                jump_host,
                all_hosts,
                depth + 1,
                Arc::clone(&secret_store),
                Arc::clone(&callback),
                Arc::clone(&on_event),
                None,
                session_cancel.child_token(),
            ))
            .await?;

            let tunnel_ch = jump_handle
                .0
                .channel_open_direct_tcpip(host.host.clone(), host.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| RtermError::Ssh(format!("ProxyJump 打开直连隧道失败：{e}")))?;

            callback
                .on_stage("kex", "正在隧道上执行 SSH-2.0 握手与密钥交换…")
                .await;
            client::connect_stream(cfg, tunnel_ch.into_stream(), handler)
                .await
                .map_err(|e| unwrap_handler_error("经由跳板机握手失败", e))?
        } else {
            callback
                .on_stage("tcp", &format!("正在连接 {}:{}…", host.host, host.port))
                .await;
            let stream = tokio::time::timeout(
                Duration::from_secs(15),
                tokio::net::TcpStream::connect((host.host.as_str(), host.port)),
            )
            .await
            .map_err(|_| {
                RtermError::Ssh(format!(
                    "连接 {}:{} 超时，请检查网络连通性与防火墙规则",
                    host.host, host.port
                ))
            })?
            .map_err(|e| format_tcp_connect_error(&host.host, host.port, &e))?;
            let _ = stream.set_nodelay(true);
            client::connect_stream(cfg, stream, handler)
                .await
                .map_err(|e| unwrap_handler_error("建立 SSH 会话失败", e))?
        };

        let auth_used =
            authenticate_session(&mut handle, host, secret_store.as_ref(), callback.as_ref())
                .await?;

        Ok((
            (handle, auth_used),
            x11_ctx_arc,
            x11_channels,
            remote_forwards,
            negotiated,
        ))
    }

    /// 在已有 SSH 会话内新建一个 PTY 窗格（用于主终端及左右分屏），启用 **8ms / 16KB 微批合并**。
    pub async fn open_pty_pane_internal<P>(
        &self,
        session: &Arc<ActiveSession>,
        pane_id: String,
        cols: u32,
        rows: u32,
        on_pty_output: Arc<P>,
    ) -> RtermResult<()>
    where
        P: Fn(String, String, Vec<u8>) + Send + Sync + 'static,
    {
        let channel = {
            let guard = session.handle.lock().await;
            guard
                .channel_open_session()
                .await
                .map_err(|e| RtermError::Ssh(format!("打开 PTY 会话通道失败：{e}")))?
        };

        if let Some(ctx) = session.x11_ctx.read().await.clone() {
            let _ = channel
                .request_x11(
                    true,
                    false,
                    "MIT-MAGIC-COOKIE-1",
                    ctx.spoofed_cookie.hex(),
                    ctx.screen_number,
                )
                .await;
        }

        channel
            .request_pty(true, "xterm-256color", cols.max(20), rows.max(6), 0, 0, &[])
            .await
            .map_err(|e| RtermError::Ssh(format!("请求 PTY 失败：{e}")))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| RtermError::Ssh(format!("请求远端 Shell 失败：{e}")))?;

        let (mut reader, writer) = channel.split();
        let pane_cancel = CancellationToken::new();
        session.pty_panes.lock().await.insert(
            pane_id.clone(),
            PtyPane {
                writer,
                cancel: pane_cancel.clone(),
            },
        );

        let sid = session.info.session_id.clone();
        let pid = pane_id.clone();
        let session_cancel = session.cancel.clone();
        tokio::spawn(async move {
            let mut batch: Vec<u8> = Vec::with_capacity(16 * 1024);
            let mut flush_tick = tokio::time::interval(Duration::from_millis(8));
            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                tokio::select! {
                    _ = pane_cancel.cancelled() => break,
                    _ = session_cancel.cancelled() => break,
                    _ = flush_tick.tick(), if !batch.is_empty() => {
                        let out = std::mem::take(&mut batch);
                        (on_pty_output)(sid.clone(), pid.clone(), out);
                    }
                    msg = reader.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                                batch.extend_from_slice(&data);
                                if batch.len() >= 16 * 1024 {
                                    let out = std::mem::take(&mut batch);
                                    (on_pty_output)(sid.clone(), pid.clone(), out);
                                }
                            }
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                                if !batch.is_empty() {
                                    let out = std::mem::take(&mut batch);
                                    (on_pty_output)(sid.clone(), pid.clone(), out);
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
        });

        Ok(())
    }

    /// 向指定 PTY 窗格写入原始字节。
    pub async fn write_terminal(&self, session_id: &str, pane_id: &str, data: &[u8]) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        let panes = session.pty_panes.lock().await;
        let pane = panes
            .get(pane_id)
            .ok_or_else(|| RtermError::NotFound(format!("未找到终端窗格：{pane_id}")))?;
        pane.writer
            .data(data)
            .await
            .map_err(|e| RtermError::Ssh(format!("写入终端数据失败：{e}")))
    }

    /// 调整指定 PTY 窗格窗口行列尺寸。
    pub async fn resize_terminal(
        &self,
        session_id: &str,
        pane_id: &str,
        cols: u32,
        rows: u32,
    ) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        let panes = session.pty_panes.lock().await;
        let pane = panes
            .get(pane_id)
            .ok_or_else(|| RtermError::NotFound(format!("未找到终端窗格：{pane_id}")))?;
        pane.writer
            .window_change(cols.max(20), rows.max(6), 0, 0)
            .await
            .map_err(|e| RtermError::Ssh(format!("调整终端尺寸失败：{e}")))
    }

    /// 关闭指定分屏 PTY 窗格。
    pub async fn close_pty_pane(&self, session_id: &str, pane_id: &str) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        if let Some(pane) = session.pty_panes.lock().await.remove(pane_id) {
            pane.cancel.cancel();
            let _ = pane.writer.close().await;
        }
        Ok(())
    }

    /// 复用当前 SSH 会话延迟打开或获取 SFTP 子系统客户端。
    pub async fn get_or_open_sftp(&self, session_id: &str) -> RtermResult<SftpClient> {
        let session = self.get_session(session_id).await?;
        let mut guard = session.sftp.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        let channel = {
            let h = session.handle.lock().await;
            h.channel_open_session()
                .await
                .map_err(|e| RtermError::Sftp(format!("打开 SFTP 会话通道失败：{e}")))?
        };
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| RtermError::Sftp(format!("请求 sftp 子系统失败：{e}")))?;
        let client = SftpClient::new(channel.into_stream()).await?;
        *guard = Some(client.clone());
        Ok(client)
    }

    /// 查询会话最近 300 点性能监控历史。
    pub async fn monitor_history(&self, session_id: &str) -> RtermResult<Vec<HostMetricsSnapshot>> {
        let session = self.get_session(session_id).await?;
        Ok(session.metrics_history.lock().await.as_vec())
    }

    /// 动态调整性能监控采样间隔（秒）。
    pub async fn monitor_set_interval(&self, session_id: &str, secs: u64) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        session
            .monitor_interval_secs
            .store(secs.clamp(1, 30), Ordering::Relaxed);
        Ok(())
    }

    /// 暂停或恢复性能监控采样。
    pub async fn monitor_set_paused(&self, session_id: &str, paused: bool) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        session.monitor_paused.store(paused, Ordering::Relaxed);
        Ok(())
    }

    /// 列出全部活跃会话的 X11 通道统计。
    pub async fn list_x11_channels(&self) -> Vec<X11ChannelStats> {
        let sessions: Vec<Arc<ActiveSession>> = self.sessions.read().await.values().cloned().collect();
        let mut out = Vec::new();
        for s in sessions {
            for ch in s.x11_channels.lock().await.values() {
                out.push(ch.snapshot());
            }
        }
        out
    }

    /// 强制断开指定 X11 转发通道。
    pub async fn close_x11_channel(&self, session_id: &str, channel_id: u32) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        if let Some(ch) = session.x11_channels.lock().await.remove(&channel_id) {
            ch.cancel.cancel();
        }
        Ok(())
    }

    /// 启用指定端口转发规则（要求对应主机已有活跃 SSH 会话；若同名规则已运行则先平滑停止旧监听器）。
    pub async fn start_tunnel_rule(&self, rule: TunnelRule) -> RtermResult<TunnelRule> {
        self.start_tunnel_rule_on_session(rule, None).await
    }

    /// 在指定会话（或按 `host_id` 匹配的活跃会话）上启用端口转发规则。
    pub async fn start_tunnel_rule_on_session(
        &self,
        rule: TunnelRule,
        preferred_session_id: Option<&str>,
    ) -> RtermResult<TunnelRule> {
        let session = {
            let map = self.sessions.read().await;
            preferred_session_id
                .and_then(|sid| map.get(sid).cloned())
                .or_else(|| {
                    map.values()
                        .find(|s| s.info.host_id == rule.host_id || s.info.session_id == rule.host_id)
                        .cloned()
                })
                .ok_or_else(|| RtermError::Tunnel("请先连接对应主机后再启动端口转发".to_owned()))?
        };

        // 防止重复启动同一规则导致旧端口监听泄漏
        if let Some(prev) = self.tunnels.lock().await.remove(&rule.id) {
            prev.cancel.cancel();
            tokio::task::yield_now().await;
        }

        let active = start_tunnel(
            rule,
            session.info.session_id.clone(),
            Arc::clone(&session.handle),
            Arc::clone(&session.remote_forwards),
            session.cancel.clone(),
        )
        .await?;
        let snap = active.snapshot();
        self.tunnels.lock().await.insert(snap.id.clone(), active);
        Ok(snap)
    }

    /// 停止指定端口转发规则。
    pub async fn stop_tunnel_rule(&self, rule_id: &str) {
        if let Some(t) = self.tunnels.lock().await.remove(rule_id) {
            t.cancel.cancel();
        }
    }

    /// 停止并清理归属指定 SSH 会话的全部活跃隧道。
    pub async fn stop_tunnels_for_session(&self, session_id: &str) {
        let mut guard = self.tunnels.lock().await;
        let to_remove: Vec<String> = guard
            .iter()
            .filter(|(_, t)| t.session_id == session_id || !t.is_active())
            .map(|(k, _)| k.clone())
            .collect();
        for id in to_remove {
            if let Some(t) = guard.remove(&id) {
                t.cancel.cancel();
            }
        }
    }

    /// 查询某条隧道当前是否处于活跃状态。
    pub async fn is_tunnel_active(&self, rule_id: &str) -> bool {
        let guard = self.tunnels.lock().await;
        guard.get(rule_id).is_some_and(ActiveTunnel::is_active)
    }

    /// 返回当前运行中的隧道快照（并自动清理因会话断开已终止的隧道条目）。
    pub async fn active_tunnel_snapshots(&self) -> Vec<TunnelRule> {
        let mut guard = self.tunnels.lock().await;
        guard.retain(|_, t| t.is_active());
        guard.values().map(ActiveTunnel::snapshot).collect()
    }

    /// 关闭指定 SSH 会话并释放所有子通道、端口隧道与监控任务。
    pub async fn disconnect(&self, session_id: &str) -> RtermResult<()> {
        if let Some(session) = self.sessions.write().await.remove(session_id) {
            session.cancel.cancel();
            self.stop_tunnels_for_session(session_id).await;
            for ch in session.x11_channels.lock().await.values() {
                ch.cancel.cancel();
            }
            for pane in session.pty_panes.lock().await.values() {
                pane.cancel.cancel();
            }
            let h = session.handle.lock().await;
            let _ = h.disconnect(russh::Disconnect::ByApplication, "用户主动断开", "en").await;
        }
        Ok(())
    }
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}

fn spawn_monitor_loop(
    session_id: String,
    handle: Arc<Mutex<Handle<RtermSshHandler>>>,
    history: Arc<Mutex<MetricsHistory>>,
    interval_secs: Arc<AtomicU64>,
    paused: Arc<AtomicBool>,
    on_event: Arc<dyn Fn(SessionEvent) + Send + Sync>,
    cancel: CancellationToken,
) {
    tokio::spawn(async move {
        let mut prev: Option<RawCounters> = None;
        let mut first_tick = true;
        let mut consecutive_failures: u32 = 0;
        loop {
            let base_secs = interval_secs.load(Ordering::Relaxed).max(1);
            let sleep_dur = if first_tick {
                first_tick = false;
                Duration::from_millis(120)
            } else if consecutive_failures >= 3 {
                Duration::from_secs(base_secs.max(6))
            } else {
                Duration::from_secs(base_secs)
            };
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(sleep_dur) => {}
            }
            if paused.load(Ordering::Relaxed) {
                continue;
            }
            let started = Instant::now();
            let exec_res = run_probe_exec(&handle).await;
            let rtt_ms = started.elapsed().as_millis() as u32;
            match exec_res {
                Ok(output) => match parse_probe_output(&session_id, &output, prev.as_ref(), rtt_ms) {
                    Ok((snapshot, counters)) => {
                        consecutive_failures = 0;
                        prev = Some(counters);
                        history.lock().await.push(snapshot.clone());
                        (on_event)(SessionEvent::MetricsUpdated { snapshot });
                    }
                    Err(e) => {
                        consecutive_failures = consecutive_failures.saturating_add(1);
                        tracing::warn!("会话 {session_id} 性能数据解析失败：{e}");
                        (on_event)(SessionEvent::MonitorError {
                            session_id: session_id.clone(),
                            message: e.to_string(),
                        });
                    }
                },
                Err(e) => {
                    consecutive_failures = consecutive_failures.saturating_add(1);
                    tracing::warn!("会话 {session_id} 性能监控采样失败：{e}");
                    (on_event)(SessionEvent::MonitorError {
                        session_id: session_id.clone(),
                        message: e.to_string(),
                    });
                }
            }
        }
    });
}

async fn run_probe_exec(handle: &Arc<Mutex<Handle<RtermSshHandler>>>) -> RtermResult<String> {
    let mut channel = {
        let guard = handle.lock().await;
        guard
            .channel_open_session()
            .await
            .map_err(|e| RtermError::Monitor(format!("打开监控通道失败：{e}")))?
    };
    channel
        .exec(true, UNIVERSAL_PROBE_CMD.as_bytes())
        .await
        .map_err(|e| RtermError::Monitor(format!("执行性能探针失败：{e}")))?;

    let mut out = Vec::new();
    let mut stderr_buf = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut rejected = false;
    while Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_secs(4), channel.wait()).await {
            Ok(Some(ChannelMsg::Data { data })) => {
                out.extend_from_slice(&data);
                if out.len() > 256 * 1024 {
                    break;
                }
            }
            Ok(Some(ChannelMsg::ExtendedData { data, .. })) => {
                if stderr_buf.len() < 4096 {
                    stderr_buf.extend_from_slice(&data);
                }
            }
            Ok(Some(ChannelMsg::Failure)) => {
                rejected = true;
                break;
            }
            Ok(Some(ChannelMsg::Eof)) | Ok(Some(ChannelMsg::Close)) | Ok(None) => break,
            Err(_) => break,
            _ => {}
        }
    }
    let _ = channel.close().await;

    if rejected {
        return Err(RtermError::Monitor(
            "远端 SSH 服务器拒绝执行 exec 监控通道".to_owned(),
        ));
    }
    if out.is_empty() && !stderr_buf.is_empty() {
        let err_text = String::from_utf8_lossy(&stderr_buf);
        let snippet: String = err_text.trim().chars().take(200).collect();
        return Err(RtermError::Monitor(format!("探针执行报错：{snippet}")));
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// 格式化直连 TCP 失败原因，针对常见错误提供可执行的中文排查建议。
fn format_tcp_connect_error(host: &str, port: u16, err: &std::io::Error) -> RtermError {
    #[cfg(target_os = "macos")]
    {
        if err.raw_os_error() == Some(65) || err.kind() == std::io::ErrorKind::HostUnreachable {
            return RtermError::Ssh(format!(
                "无法连接到 {host}:{port}（{err}）。若目标为局域网主机，请在 macOS「系统设置 → 隐私与安全性 → 本地网络」中允许 rterm 访问本地网络后重试"
            ));
        }
    }
    match err.kind() {
        std::io::ErrorKind::ConnectionRefused => RtermError::Ssh(format!(
            "无法连接到 {host}:{port}（连接被拒绝），请检查目标主机 SSH 服务是否启动及端口是否正确"
        )),
        std::io::ErrorKind::TimedOut => RtermError::Ssh(format!(
            "连接 {host}:{port} 超时，请检查网络连通性与防火墙规则"
        )),
        _ => RtermError::Ssh(format!("无法连接到 {host}:{port}：{err}")),
    }
}

/// 展开 `SshHandlerError` 内部错误，避免重复嵌套「SSH 会话错误：」前缀。
fn unwrap_handler_error(context: &str, err: SshHandlerError) -> RtermError {
    match err.0 {
        RtermError::Ssh(inner) => RtermError::Ssh(format!("{context}：{inner}")),
        e @ (RtermError::HostKey(_) | RtermError::Auth(_) | RtermError::Cancelled) => e,
        other => RtermError::Ssh(format!("{context}：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwrap_handler_error_avoids_duplicate_ssh_prefix() {
        let wrapped = SshHandlerError(RtermError::Ssh("handshake failed".to_owned()));
        let unwrapped = unwrap_handler_error("建立 SSH 会话失败", wrapped);
        let msg = unwrapped.to_string();
        assert_eq!(msg.matches("SSH 会话错误").count(), 1);
        assert!(msg.contains("建立 SSH 会话失败：handshake failed"));
    }

    #[test]
    fn unwrap_handler_error_passthrough_auth_and_hostkey() {
        let auth_err = SshHandlerError(RtermError::Auth("密码错误".to_owned()));
        assert!(matches!(
            unwrap_handler_error("建立 SSH 会话失败", auth_err),
            RtermError::Auth(_)
        ));
        let hostkey_err = SshHandlerError(RtermError::HostKey("指纹变更".to_owned()));
        assert!(matches!(
            unwrap_handler_error("建立 SSH 会话失败", hostkey_err),
            RtermError::HostKey(_)
        ));
    }

    #[test]
    fn format_tcp_connect_error_formats_refused_and_macos_host_unreachable() {
        let refused = std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
        let refused_msg = format_tcp_connect_error("127.0.0.1", 22, &refused).to_string();
        assert!(refused_msg.contains("连接被拒绝"));

        #[cfg(target_os = "macos")]
        {
            let ehostunreach = std::io::Error::from_raw_os_error(65);
            let msg = format_tcp_connect_error("192.0.2.1", 22, &ehostunreach).to_string();
            assert!(msg.contains("本地网络"));
            assert!(msg.contains("系统设置 → 隐私与安全性 → 本地网络"));
        }
    }
}
