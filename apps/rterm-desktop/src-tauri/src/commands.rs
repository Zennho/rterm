use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use rterm_auth::{
    AgentKeySummary, AuthCallback, default_known_hosts_path, generate_ed25519_keypair,
    list_agent_identities, list_known_hosts, remove_known_host_line,
};
use rterm_core::{
    AppSettings, AuthChallenge, ChallengeAnswer, ConflictPolicy, DirTransferSummary,
    FilePreviewMode, HostConfig, HostKeyVerdict, HostMetricsSnapshot, KnownHostRecord,
    LocalSessionInfo, LocalShellInfo, RemoteFilePreview, RtermError, RtermResult, RuntimeEnvInfo,
    SecretString, SerialPortInfo, SerialProfile, SerialSessionInfo, SessionEvent, SessionInfo,
    SftpEntry, TransferProgress, TunnelRule, VaultKeyMeta, X11ChannelStats, X11ProbeResult,
    host_password_credential_key,
};
use rterm_local::detect_available_shells;
use rterm_serial::list_serial_ports;
use rterm_sftp::{join_remote_path, list_local_dir};
use rterm_ssh::validate_tunnel_rule;
use rterm_x11::probe_local_x_servers;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{Mutex, oneshot};
use uuid::Uuid;

use crate::state::AppState;

/// 推送给前端的二进制 PTY 帧：前 4 字节为小端 `pane_id` 长度，随后为 UTF-8 `pane_id` 与原始终端字节。
fn encode_pty_frame(pane_id: &str, chunk: &[u8]) -> Vec<u8> {
    let pid_bytes = pane_id.as_bytes();
    let mut frame = Vec::with_capacity(4 + pid_bytes.len() + chunk.len());
    frame.extend_from_slice(&(pid_bytes.len() as u32).to_le_bytes());
    frame.extend_from_slice(pid_bytes);
    frame.extend_from_slice(chunk);
    frame
}

/// 将 `rterm-auth` 异步质询桥接为 Tauri 事件 + `oneshot` 挂起等待。
struct TauriAuthCallback {
    app: AppHandle,
    session_id: String,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<ChallengeAnswer>>>>,
}

impl TauriAuthCallback {
    async fn await_challenge(&self, challenge_id: String, challenge: AuthChallenge) -> RtermResult<ChallengeAnswer> {
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(challenge_id.clone(), tx);
        let _ = self.app.emit(
            "rterm://event",
            SessionEvent::ChallengeIssued {
                session_id: self.session_id.clone(),
                challenge,
            },
        );
        match rx.await {
            Ok(ans) => Ok(ans),
            Err(_) => {
                self.pending.lock().await.remove(&challenge_id);
                Err(RtermError::Cancelled)
            }
        }
    }
}

#[async_trait]
impl AuthCallback for TauriAuthCallback {
    async fn on_stage(&self, stage: &str, detail: &str) {
        let _ = self.app.emit(
            "rterm://event",
            SessionEvent::HandshakeStage {
                session_id: self.session_id.clone(),
                stage: stage.to_owned(),
                detail: detail.to_owned(),
            },
        );
    }

    async fn on_host_key(&self, host: &str, port: u16, verdict: HostKeyVerdict) -> RtermResult<bool> {
        let cid = Uuid::new_v4().to_string();
        let ans = self
            .await_challenge(
                cid.clone(),
                AuthChallenge::HostKeyConfirm {
                    challenge_id: cid,
                    host: host.to_owned(),
                    port,
                    verdict,
                },
            )
            .await?;
        match ans {
            ChallengeAnswer::HostKeyDecision { trust } => Ok(trust),
            _ => Ok(false),
        }
    }

    async fn on_challenge(&self, challenge: AuthChallenge) -> RtermResult<ChallengeAnswer> {
        let cid = match &challenge {
            AuthChallenge::HostKeyConfirm { challenge_id, .. }
            | AuthChallenge::PasswordPrompt { challenge_id, .. }
            | AuthChallenge::PassphrasePrompt { challenge_id, .. }
            | AuthChallenge::KeyboardPrompt { challenge_id, .. }
            | AuthChallenge::Fido2Touch { challenge_id, .. } => challenge_id.clone(),
        };
        self.await_challenge(cid, challenge).await
    }
}

/// 统一返回目录路径与列表的响应结构。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<SftpEntry>,
}

/* ===== 主机与全局设置 ===== */

#[tauri::command]
pub fn list_hosts(state: State<'_, AppState>) -> RtermResult<Vec<HostConfig>> {
    state.config.list_hosts()
}

#[tauri::command]
pub fn save_host(state: State<'_, AppState>, host: HostConfig) -> RtermResult<HostConfig> {
    state.config.upsert_host(host)
}

#[tauri::command]
pub fn delete_host(state: State<'_, AppState>, host_id: String) -> RtermResult<()> {
    let target_key = state
        .config
        .get_host(&host_id)?
        .map(|h| host_password_credential_key(&h));
    state.config.delete_host(&host_id)?;
    if let Some(key) = target_key {
        let still_used = state
            .config
            .list_hosts()?
            .iter()
            .any(|h| host_password_credential_key(h) == key);
        if !still_used {
            let _ = state.secrets.delete_secret(&key);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn host_has_saved_password(state: State<'_, AppState>, host_id: String) -> RtermResult<bool> {
    let Some(host) = state.config.get_host(&host_id)? else {
        return Ok(false);
    };
    let key = host_password_credential_key(&host);
    state.secrets.has_secret(&key)
}

#[tauri::command]
pub fn host_set_password(
    state: State<'_, AppState>,
    host_id: String,
    password: String,
) -> RtermResult<()> {
    if password.is_empty() {
        return Err(RtermError::InvalidInput("登录密码不能为空".to_owned()));
    }
    let host = state
        .config
        .get_host(&host_id)?
        .ok_or_else(|| RtermError::NotFound(format!("未找到主机配置：{host_id}")))?;
    let key = host_password_credential_key(&host);
    let secret = SecretString::new(password);
    state.secrets.set_secret(&key, &secret)
}

#[tauri::command]
pub fn host_clear_password(state: State<'_, AppState>, host_id: String) -> RtermResult<()> {
    if let Some(host) = state.config.get_host(&host_id)? {
        let key = host_password_credential_key(&host);
        state.secrets.delete_secret(&key)?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> RtermResult<AppSettings> {
    state.config.get_settings()
}

#[tauri::command]
pub async fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> RtermResult<AppSettings> {
    state.transfers.set_concurrency(settings.sftp_concurrency).await;
    state.transfers.set_speed_limit(settings.sftp_speed_limit_bps);
    state.config.save_settings(settings)
}

/* ===== 会话、握手与零 JSON 开销二进制终端流 ===== */

#[tauri::command]
pub async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    cols: u32,
    rows: u32,
    pty_channel: Channel<InvokeResponseBody>,
) -> RtermResult<SessionInfo> {
    let host = state
        .config
        .get_host(&host_id)?
        .ok_or_else(|| RtermError::NotFound(format!("未找到主机配置：{host_id}")))?;
    let all_hosts = state.config.list_hosts()?;

    let event_app = app.clone();
    let cb = Arc::new(TauriAuthCallback {
        app,
        session_id: host_id.clone(),
        pending: Arc::clone(&state.pending_challenges),
    });

    state
        .sessions
        .connect_host(
            host,
            &all_hosts,
            Arc::clone(&state.secrets),
            cb,
            move |evt| {
                let _ = event_app.emit("rterm://event", evt);
            },
            move |_sid, pane_id, chunk| {
                let frame = encode_pty_frame(&pane_id, &chunk);
                let _ = pty_channel.send(InvokeResponseBody::Raw(frame));
            },
            cols,
            rows,
            None,
        )
        .await
}

#[tauri::command]
pub async fn respond_challenge(
    state: State<'_, AppState>,
    challenge_id: String,
    answer: ChallengeAnswer,
) -> RtermResult<()> {
    if let Some(tx) = state.pending_challenges.lock().await.remove(&challenge_id) {
        let _ = tx.send(answer);
    }
    Ok(())
}

#[tauri::command]
pub async fn disconnect_session(state: State<'_, AppState>, session_id: String) -> RtermResult<()> {
    state.sessions.disconnect(&session_id).await
}

#[tauri::command]
pub async fn open_split_pty(
    state: State<'_, AppState>,
    session_id: String,
    pane_id: String,
    cols: u32,
    rows: u32,
    pty_channel: Channel<InvokeResponseBody>,
) -> RtermResult<()> {
    let session = state.sessions.get_session(&session_id).await?;
    let cb = Arc::new(move |_sid: String, pid: String, chunk: Vec<u8>| {
        let frame = encode_pty_frame(&pid, &chunk);
        let _ = pty_channel.send(InvokeResponseBody::Raw(frame));
    });
    state
        .sessions
        .open_pty_pane_internal(&session, pane_id, cols, rows, cb)
        .await
}

#[tauri::command]
pub async fn close_split_pty(
    state: State<'_, AppState>,
    session_id: String,
    pane_id: String,
) -> RtermResult<()> {
    state.sessions.close_pty_pane(&session_id, &pane_id).await
}

#[tauri::command]
pub async fn terminal_write(
    state: State<'_, AppState>,
    session_id: String,
    pane_id: String,
    data: Vec<u8>,
) -> RtermResult<()> {
    state.sessions.write_terminal(&session_id, &pane_id, &data).await
}

#[tauri::command]
pub async fn terminal_resize(
    state: State<'_, AppState>,
    session_id: String,
    pane_id: String,
    cols: u32,
    rows: u32,
) -> RtermResult<()> {
    state
        .sessions
        .resize_terminal(&session_id, &pane_id, cols, rows)
        .await
}

/* ===== SFTP 双栏与并发传输队列 ===== */

/// 本地常用目录或磁盘盘符快捷项。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRootItem {
    pub label: String,
    pub path: String,
    /// `"home"` | `"folder"` | `"drive"` | `"root"`
    pub kind: String,
}

#[tauri::command]
pub fn sftp_list_local_roots() -> Vec<LocalRootItem> {
    let mut items = Vec::new();
    let push_dir = |out: &mut Vec<LocalRootItem>, label: &str, path: Option<PathBuf>, kind: &str| {
        if let Some(p) = path {
            if p.exists() {
                let s = p.display().to_string();
                if !out.iter().any(|existing| existing.path == s) {
                    out.push(LocalRootItem {
                        label: label.to_owned(),
                        path: s,
                        kind: kind.to_owned(),
                    });
                }
            }
        }
    };

    push_dir(&mut items, "主目录", dirs::home_dir(), "home");
    push_dir(&mut items, "桌面", dirs::desktop_dir(), "folder");
    push_dir(&mut items, "下载", dirs::download_dir(), "folder");
    push_dir(&mut items, "文档", dirs::document_dir(), "folder");

    #[cfg(windows)]
    {
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if std::path::Path::new(&root).exists() {
                items.push(LocalRootItem {
                    label: format!("{}:", letter as char),
                    path: root,
                    kind: "drive".to_owned(),
                });
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        items.push(LocalRootItem {
            label: "根目录 /".to_owned(),
            path: "/".to_owned(),
            kind: "root".to_owned(),
        });
        if let Ok(read_dir) = std::fs::read_dir("/Volumes") {
            let mut vols: Vec<LocalRootItem> = Vec::new();
            for entry in read_dir.flatten() {
                let path = entry.path();
                if let Ok(meta) = std::fs::symlink_metadata(&path) {
                    if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        vols.push(LocalRootItem {
                            label: name,
                            path: path.display().to_string(),
                            kind: "drive".to_owned(),
                        });
                    }
                }
            }
            vols.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
            items.extend(vols);
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        items.push(LocalRootItem {
            label: "根目录 /".to_owned(),
            path: "/".to_owned(),
            kind: "root".to_owned(),
        });
        for base in ["/mnt", "/media"] {
            if let Ok(read_dir) = std::fs::read_dir(base) {
                let mut mounts: Vec<LocalRootItem> = Vec::new();
                for entry in read_dir.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        mounts.push(LocalRootItem {
                            label: name,
                            path: path.display().to_string(),
                            kind: "drive".to_owned(),
                        });
                    }
                }
                mounts.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
                items.extend(mounts);
            }
        }
    }

    items
}

#[tauri::command]
pub fn sftp_list_local(path: Option<String>) -> RtermResult<DirListing> {
    let target = path
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let (resolved, entries) = list_local_dir(&target)?;
    Ok(DirListing {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn sftp_list_remote(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> RtermResult<DirListing> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    let (resolved, entries) = client.list_dir(&path).await?;
    Ok(DirListing {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, AppState>, session_id: String, path: String) -> RtermResult<()> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client.create_dir(&path).await
}

#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    mode: u32,
) -> RtermResult<()> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client.chmod(&path, mode).await
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    session_id: String,
    from: String,
    to: String,
) -> RtermResult<()> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client.rename(&from, &to).await
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    is_dir: bool,
    recursive: Option<bool>,
) -> RtermResult<()> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    if is_dir {
        if recursive.unwrap_or(false) {
            client.remove_dir_all(&path).await?;
        } else {
            client.remove_dir(&path).await?;
        }
    } else {
        client.remove_file(&path).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_create_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> RtermResult<()> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client.create_file(&path).await
}

#[tauri::command]
pub async fn sftp_preview_remote_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    mode: Option<FilePreviewMode>,
) -> RtermResult<RemoteFilePreview> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client
        .read_file_preview(&path, mode.unwrap_or(FilePreviewMode::Auto))
        .await
}

#[tauri::command]
pub async fn sftp_write_remote_file(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    content: String,
    mode_hint: Option<u32>,
) -> RtermResult<SftpEntry> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    client.write_text_file(&path, &content, mode_hint).await
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> RtermResult<TransferProgress> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    state
        .transfers
        .enqueue_upload(
            session_id,
            client,
            PathBuf::from(local_path),
            remote_path,
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    local_path: String,
) -> RtermResult<TransferProgress> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    state
        .transfers
        .enqueue_download(
            session_id,
            client,
            remote_path,
            PathBuf::from(local_path),
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

#[tauri::command]
pub async fn sftp_upload_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> RtermResult<DirTransferSummary> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    state
        .transfers
        .enqueue_upload_dir(
            session_id,
            client,
            PathBuf::from(local_path),
            remote_path,
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

#[tauri::command]
pub async fn sftp_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    local_path: String,
) -> RtermResult<DirTransferSummary> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    state
        .transfers
        .enqueue_download_dir(
            session_id,
            client,
            remote_path,
            PathBuf::from(local_path),
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

/// 跨服务器直传单个文件（源服务器 SFTP 直接流式写入目标服务器 SFTP，零本地临时文件）。
#[tauri::command]
pub async fn sftp_transfer_remote_to_remote(
    app: AppHandle,
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    source_path: String,
    target_path: String,
) -> RtermResult<TransferProgress> {
    let source_session = state.sessions.get_session(&source_session_id).await?;
    let target_session = state.sessions.get_session(&target_session_id).await?;
    let source_client = state.sessions.get_or_open_sftp(&source_session_id).await?;
    let target_client = state.sessions.get_or_open_sftp(&target_session_id).await?;

    state
        .transfers
        .enqueue_remote_to_remote(
            source_session_id,
            target_session_id,
            Some(source_session.info.host_name.clone()),
            Some(target_session.info.host_name.clone()),
            source_client,
            target_client,
            source_path,
            target_path,
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

/// 跨服务器递归直传目录（保留目录结构并自动跳过符号链接）。
#[tauri::command]
pub async fn sftp_transfer_remote_to_remote_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    source_session_id: String,
    target_session_id: String,
    source_path: String,
    target_path: String,
) -> RtermResult<DirTransferSummary> {
    let source_session = state.sessions.get_session(&source_session_id).await?;
    let target_session = state.sessions.get_session(&target_session_id).await?;
    let source_client = state.sessions.get_or_open_sftp(&source_session_id).await?;
    let target_client = state.sessions.get_or_open_sftp(&target_session_id).await?;

    state
        .transfers
        .enqueue_remote_to_remote_dir(
            source_session_id,
            target_session_id,
            Some(source_session.info.host_name.clone()),
            Some(target_session.info.host_name.clone()),
            source_client,
            target_client,
            source_path,
            target_path,
            ConflictPolicy::ResumeOrOverwrite,
            move |progress| {
                let _ = app.emit("rterm://event", SessionEvent::TransferUpdated { progress });
            },
        )
        .await
}

/// 批量上传拖拽进 SFTP 面板的本地路径（自动区分文件与目录并递归入队）。
#[tauri::command]
pub async fn sftp_upload_local_paths(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    local_paths: Vec<String>,
    remote_dir: String,
) -> RtermResult<DirTransferSummary> {
    let client = state.sessions.get_or_open_sftp(&session_id).await?;
    let mut queued_files = 0usize;
    let mut created_dirs = 0usize;
    let mut skipped = 0usize;

    for raw in local_paths {
        let local_path = PathBuf::from(&raw);
        let Ok(meta) = tokio::fs::metadata(&local_path).await else {
            skipped += 1;
            continue;
        };
        let Some(name) = local_path.file_name().map(|n| n.to_string_lossy().into_owned()) else {
            skipped += 1;
            continue;
        };
        let target_remote = join_remote_path(&remote_dir, &name);
        if meta.is_dir() {
            let app_cb = app.clone();
            let summary = state
                .transfers
                .enqueue_upload_dir(
                    session_id.clone(),
                    client.clone(),
                    local_path,
                    target_remote,
                    ConflictPolicy::ResumeOrOverwrite,
                    move |progress| {
                        let _ = app_cb.emit("rterm://event", SessionEvent::TransferUpdated { progress });
                    },
                )
                .await?;
            queued_files += summary.queued_files;
            created_dirs += summary.created_dirs;
            skipped += summary.skipped;
        } else if meta.is_file() {
            let app_cb = app.clone();
            state
                .transfers
                .enqueue_upload(
                    session_id.clone(),
                    client.clone(),
                    local_path,
                    target_remote,
                    ConflictPolicy::ResumeOrOverwrite,
                    move |progress| {
                        let _ = app_cb.emit("rterm://event", SessionEvent::TransferUpdated { progress });
                    },
                )
                .await?;
            queued_files += 1;
        } else {
            skipped += 1;
        }
    }

    Ok(DirTransferSummary {
        queued_files,
        created_dirs,
        skipped,
    })
}

#[tauri::command]
pub async fn sftp_list_transfers(state: State<'_, AppState>) -> RtermResult<Vec<TransferProgress>> {
    Ok(state.transfers.list_transfers().await)
}

#[tauri::command]
pub async fn sftp_cancel_transfer(state: State<'_, AppState>, transfer_id: String) -> RtermResult<()> {
    state.transfers.cancel(&transfer_id).await;
    Ok(())
}

#[tauri::command]
pub async fn sftp_toggle_pause_transfer(state: State<'_, AppState>, transfer_id: String) -> RtermResult<bool> {
    state.transfers.toggle_pause(&transfer_id).await
}

#[tauri::command]
pub async fn sftp_clear_finished(state: State<'_, AppState>) -> RtermResult<()> {
    state.transfers.clear_finished().await;
    Ok(())
}

/* ===== 性能监控 ===== */

#[tauri::command]
pub async fn monitor_get_history(
    state: State<'_, AppState>,
    session_id: String,
) -> RtermResult<Vec<HostMetricsSnapshot>> {
    state.sessions.monitor_history(&session_id).await
}

#[tauri::command]
pub async fn monitor_set_interval(
    state: State<'_, AppState>,
    session_id: String,
    secs: u64,
) -> RtermResult<()> {
    state.sessions.monitor_set_interval(&session_id, secs).await
}

#[tauri::command]
pub async fn monitor_set_paused(
    state: State<'_, AppState>,
    session_id: String,
    paused: bool,
) -> RtermResult<()> {
    state.sessions.monitor_set_paused(&session_id, paused).await
}

/* ===== X11 与端口转发 ===== */

#[tauri::command]
pub fn x11_probe_local() -> Vec<X11ProbeResult> {
    probe_local_x_servers()
}

#[tauri::command]
pub async fn x11_list_channels(state: State<'_, AppState>) -> RtermResult<Vec<X11ChannelStats>> {
    Ok(state.sessions.list_x11_channels().await)
}

#[tauri::command]
pub async fn x11_close_channel(
    state: State<'_, AppState>,
    session_id: String,
    channel_id: u32,
) -> RtermResult<()> {
    state.sessions.close_x11_channel(&session_id, channel_id).await
}

/// 自动开启主机关联隧道的执行汇总。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoTunnelsResult {
    pub started: Vec<TunnelRule>,
    pub failed: Vec<String>,
}

#[tauri::command]
pub async fn tunnels_list(state: State<'_, AppState>) -> RtermResult<Vec<TunnelRule>> {
    let mut rules = state.config.list_tunnels()?;
    let active = state.sessions.active_tunnel_snapshots().await;
    for r in &mut rules {
        if let Some(a) = active.iter().find(|x| x.id == r.id) {
            r.active = a.active;
            r.bytes_forwarded = a.bytes_forwarded;
            r.active_connections = a.active_connections;
            r.actual_bind_port = a.actual_bind_port;
            r.session_id = a.session_id.clone();
        } else {
            r.active = false;
            r.bytes_forwarded = 0;
            r.active_connections = 0;
            r.actual_bind_port = None;
            r.session_id = None;
        }
    }
    Ok(rules)
}

#[tauri::command]
pub async fn tunnels_add(state: State<'_, AppState>, mut rule: TunnelRule) -> RtermResult<TunnelRule> {
    validate_tunnel_rule(&mut rule)?;
    let was_active = state.sessions.is_tunnel_active(&rule.id).await;
    let mut persisted = rule.clone();
    persisted.active = false;
    persisted.bytes_forwarded = 0;
    persisted.active_connections = 0;
    persisted.actual_bind_port = None;
    persisted.session_id = None;

    let saved = state.config.upsert_tunnel(persisted)?;
    if was_active {
        state.sessions.stop_tunnel_rule(&saved.id).await;
        if let Ok(restarted) = state.sessions.start_tunnel_rule(saved.clone()).await {
            return Ok(restarted);
        }
    }
    Ok(saved)
}

#[tauri::command]
pub async fn tunnels_toggle(
    state: State<'_, AppState>,
    rule_id: String,
    enable: bool,
    session_id: Option<String>,
) -> RtermResult<TunnelRule> {
    let mut rule = state
        .config
        .list_tunnels()?
        .into_iter()
        .find(|r| r.id == rule_id)
        .ok_or_else(|| RtermError::NotFound(format!("未找到隧道规则：{rule_id}")))?;
    if enable {
        let active = state
            .sessions
            .start_tunnel_rule_on_session(rule.clone(), session_id.as_deref())
            .await?;
        rule.active = active.active;
        rule.bytes_forwarded = active.bytes_forwarded;
        rule.active_connections = active.active_connections;
        rule.actual_bind_port = active.actual_bind_port;
        rule.session_id = active.session_id;
    } else {
        state.sessions.stop_tunnel_rule(&rule_id).await;
        rule.active = false;
        rule.bytes_forwarded = 0;
        rule.active_connections = 0;
        rule.actual_bind_port = None;
        rule.session_id = None;
    }
    Ok(rule)
}

/// 在刚建立的 SSH 会话上自动启动该主机勾选了 `autoStart` 的全部端口隧道。
#[tauri::command]
pub async fn tunnels_start_auto_for_session(
    state: State<'_, AppState>,
    session_id: String,
    host_id: String,
) -> RtermResult<AutoTunnelsResult> {
    let rules = state.config.list_tunnels()?;
    let mut started = Vec::new();
    let mut failed = Vec::new();
    for rule in rules {
        if rule.host_id != host_id || !rule.auto_start {
            continue;
        }
        if state.sessions.is_tunnel_active(&rule.id).await {
            continue;
        }
        match state
            .sessions
            .start_tunnel_rule_on_session(rule.clone(), Some(&session_id))
            .await
        {
            Ok(active) => started.push(active),
            Err(err) => failed.push(format!("{}：{}", rule.name, err)),
        }
    }
    Ok(AutoTunnelsResult { started, failed })
}

#[tauri::command]
pub async fn tunnels_remove(state: State<'_, AppState>, rule_id: String) -> RtermResult<()> {
    state.sessions.stop_tunnel_rule(&rule_id).await;
    state.config.delete_tunnel(&rule_id)
}

/* ===== 密钥库 Vault 与宿主环境 ===== */

#[tauri::command]
pub fn vault_list_keys(state: State<'_, AppState>) -> RtermResult<Vec<VaultKeyMeta>> {
    state.config.list_vault_keys()
}

#[tauri::command]
pub fn vault_generate_ed25519(
    state: State<'_, AppState>,
    name: String,
    passphrase: Option<String>,
) -> RtermResult<(VaultKeyMeta, String)> {
    let (meta, pubkey) =
        generate_ed25519_keypair(state.config.vault_dir(), &name, passphrase.as_deref())?;
    state.config.add_vault_key(meta.clone())?;
    Ok((meta, pubkey))
}

#[tauri::command]
pub async fn vault_list_agent_keys() -> RtermResult<Vec<AgentKeySummary>> {
    list_agent_identities(None).await
}

#[tauri::command]
pub fn vault_list_known_hosts() -> RtermResult<Vec<KnownHostRecord>> {
    let path = default_known_hosts_path()?;
    list_known_hosts(&path)
}

#[tauri::command]
pub fn vault_remove_known_host(line: usize) -> RtermResult<()> {
    let path = default_known_hosts_path()?;
    remove_known_host_line(line, &path)
}

/* ===== 串口终端设备发现、配置与实时会话 ===== */

#[tauri::command]
pub fn serial_list_ports() -> RtermResult<Vec<SerialPortInfo>> {
    list_serial_ports()
}

#[tauri::command]
pub fn serial_list_profiles(state: State<'_, AppState>) -> RtermResult<Vec<SerialProfile>> {
    state.config.list_serial_profiles()
}

#[tauri::command]
pub fn serial_save_profile(
    state: State<'_, AppState>,
    profile: SerialProfile,
) -> RtermResult<SerialProfile> {
    state.config.upsert_serial_profile(profile)
}

#[tauri::command]
pub fn serial_delete_profile(state: State<'_, AppState>, profile_id: String) -> RtermResult<()> {
    state.config.delete_serial_profile(&profile_id)
}

#[tauri::command]
pub async fn serial_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    config: SerialProfile,
    pty_channel: Channel<InvokeResponseBody>,
) -> RtermResult<SerialSessionInfo> {
    let profile_id = state
        .config
        .get_serial_profile(&config.id)?
        .map(|p| p.id);
    let event_app = app.clone();
    state
        .serial_sessions
        .open_port(
            config,
            profile_id,
            move |evt| {
                let _ = event_app.emit("rterm://event", evt);
            },
            move |_sid, chunk| {
                let frame = encode_pty_frame("main", &chunk);
                let _ = pty_channel.send(InvokeResponseBody::Raw(frame));
            },
        )
        .await
}

#[tauri::command]
pub async fn serial_disconnect(state: State<'_, AppState>, session_id: String) -> RtermResult<()> {
    state.serial_sessions.disconnect(&session_id).await
}

#[tauri::command]
pub async fn serial_write(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> RtermResult<()> {
    state.serial_sessions.write(&session_id, data).await
}

#[tauri::command]
pub async fn serial_set_signals(
    state: State<'_, AppState>,
    session_id: String,
    dtr: Option<bool>,
    rts: Option<bool>,
) -> RtermResult<(bool, bool)> {
    state.serial_sessions.set_signals(&session_id, dtr, rts).await
}

#[tauri::command]
pub async fn serial_send_break(
    state: State<'_, AppState>,
    session_id: String,
    duration_ms: Option<u64>,
) -> RtermResult<()> {
    state
        .serial_sessions
        .send_break(&session_id, duration_ms.unwrap_or(250))
        .await
}

#[tauri::command]
pub async fn serial_set_baud_rate(
    state: State<'_, AppState>,
    session_id: String,
    baud_rate: u32,
) -> RtermResult<()> {
    state
        .serial_sessions
        .set_baud_rate(&session_id, baud_rate)
        .await
}

/* ===== 本地终端 PTY 会话 ===== */

#[tauri::command]
pub fn local_list_shells() -> Vec<LocalShellInfo> {
    detect_available_shells()
}

#[tauri::command]
pub async fn local_open(
    app: AppHandle,
    state: State<'_, AppState>,
    shell_path: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    pty_channel: Channel<InvokeResponseBody>,
) -> RtermResult<LocalSessionInfo> {
    let event_app = app.clone();
    state
        .local_sessions
        .open_shell(
            shell_path,
            cwd,
            cols,
            rows,
            move |evt| {
                let _ = event_app.emit("rterm://event", evt);
            },
            move |_sid, chunk| {
                let frame = encode_pty_frame("main", &chunk);
                let _ = pty_channel.send(InvokeResponseBody::Raw(frame));
            },
        )
        .await
}

#[tauri::command]
pub async fn local_close(state: State<'_, AppState>, session_id: String) -> RtermResult<()> {
    state.local_sessions.close(&session_id).await
}

#[tauri::command]
pub async fn local_write(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> RtermResult<()> {
    state.local_sessions.write(&session_id, data).await
}

#[tauri::command]
pub async fn local_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> RtermResult<()> {
    state.local_sessions.resize(&session_id, cols, rows).await
}

#[tauri::command]
pub async fn get_runtime_env() -> RuntimeEnvInfo {
    let agent = list_agent_identities(None).await;
    let (agent_available, agent_summary) = match agent {
        Ok(keys) => (true, format!("{} keys · 已就绪", keys.len())),
        Err(_) => (false, "未检测到 Agent".to_owned()),
    };
    let serial_port_count = list_serial_ports().map(|v| v.len()).unwrap_or(0);
    let default_shell = detect_available_shells().into_iter().next().map(|s| s.name);
    RuntimeEnvInfo {
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        agent_available,
        agent_summary,
        x11_probes: probe_local_x_servers(),
        serial_port_count,
        default_shell,
    }
}
