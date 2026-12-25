use std::collections::HashMap;
use std::sync::Arc;

use rterm_core::{ChallengeAnswer, ConfigStore, OsKeyringStore, SecretStore};
use rterm_sftp::TransferManager;
use rterm_ssh::SessionManager;
use tokio::sync::{Mutex, oneshot};

/// Tauri 2 进程级共享应用状态。
pub struct AppState {
    pub config: Arc<ConfigStore>,
    pub secrets: Arc<dyn SecretStore>,
    pub sessions: Arc<SessionManager>,
    pub transfers: Arc<TransferManager>,
    /// 挂起等待前端确认的认证/HostKey 质询表。
    pub pending_challenges: Arc<Mutex<HashMap<String, oneshot::Sender<ChallengeAnswer>>>>,
}

impl AppState {
    /// 初始化应用持久化目录、系统密钥链、会话池与 SFTP 传输调度器。
    pub fn bootstrap() -> Self {
        let config = Arc::new(
            ConfigStore::open_default()
                .unwrap_or_else(|_| ConfigStore::open_in_dir(std::env::temp_dir().join("rterm-fallback")).expect("创建回退配置目录失败")),
        );
        let settings = config.get_settings().unwrap_or_default();
        let secrets: Arc<dyn SecretStore> = Arc::new(OsKeyringStore::default());
        let sessions = Arc::new(SessionManager::new());
        let transfers = Arc::new(TransferManager::new(
            settings.sftp_concurrency,
            settings.sftp_speed_limit_bps,
        ));
        Self {
            config,
            secrets,
            sessions,
            transfers,
            pending_challenges: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}
