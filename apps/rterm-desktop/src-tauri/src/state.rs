use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rterm_core::{ChallengeAnswer, ConfigStore, FileSecretStore, MemorySecretStore, SecretStore};
use rterm_local::LocalPtyManager;
use rterm_serial::SerialManager;
use rterm_sftp::TransferManager;
use rterm_ssh::SessionManager;
use tokio::sync::{Mutex, oneshot};

/// 备份损坏或无法解密的本地凭据文件，便于后续重建新凭据库。
fn backup_corrupt_credentials(base_dir: &Path) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    for file_name in ["credentials.enc", "credentials.key"] {
        let path = base_dir.join(file_name);
        if path.exists() {
            let backup = base_dir.join(format!("{file_name}.corrupt.{ts}"));
            if let Err(e) = fs::rename(&path, &backup) {
                tracing::error!("备份异常凭据文件失败 ({} -> {})：{e}", path.display(), backup.display());
            } else {
                tracing::warn!("已备份异常凭据文件：{} -> {}", path.display(), backup.display());
            }
        }
    }
}

/// 初始化软件自有配置目录内的 AES-256-GCM 加密凭据库（不调用 macOS Keychain 等系统钥匙串）。
fn open_local_secret_store(base_dir: &Path) -> Arc<dyn SecretStore> {
    match FileSecretStore::open_in_dir(base_dir) {
        Ok(store) => Arc::new(store),
        Err(first_err) => {
            tracing::error!("打开本地加密凭据库失败，尝试备份并重建：{first_err}");
            backup_corrupt_credentials(base_dir);
            match FileSecretStore::open_in_dir(base_dir) {
                Ok(store) => Arc::new(store),
                Err(retry_err) => {
                    tracing::error!("重建本地加密凭据库仍失败，降级为内存凭据存储：{retry_err}");
                    Arc::new(MemorySecretStore::new())
                }
            }
        }
    }
}

/// Tauri 2 进程级共享应用状态。
pub struct AppState {
    pub config: Arc<ConfigStore>,
    pub secrets: Arc<dyn SecretStore>,
    pub sessions: Arc<SessionManager>,
    pub serial_sessions: Arc<SerialManager>,
    pub local_sessions: Arc<LocalPtyManager>,
    pub transfers: Arc<TransferManager>,
    /// 挂起等待前端确认的认证/HostKey 质询表。
    pub pending_challenges: Arc<Mutex<HashMap<String, oneshot::Sender<ChallengeAnswer>>>>,
}

impl AppState {
    /// 初始化应用持久化目录、本地加密凭据库、会话池、串口管理器、本地 PTY 管理器与 SFTP 传输调度器。
    pub fn bootstrap() -> Self {
        let config = Arc::new(
            ConfigStore::open_default()
                .unwrap_or_else(|_| ConfigStore::open_in_dir(std::env::temp_dir().join("rterm-fallback")).expect("创建回退配置目录失败")),
        );
        let settings = config.get_settings().unwrap_or_default();
        let secrets = open_local_secret_store(config.base_dir());
        let sessions = Arc::new(SessionManager::new());
        let serial_sessions = Arc::new(SerialManager::new());
        let local_sessions = Arc::new(LocalPtyManager::new());
        let transfers = Arc::new(TransferManager::new(
            settings.sftp_concurrency,
            settings.sftp_speed_limit_bps,
        ));
        Self {
            config,
            secrets,
            sessions,
            serial_sessions,
            local_sessions,
            transfers,
            pending_challenges: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}
