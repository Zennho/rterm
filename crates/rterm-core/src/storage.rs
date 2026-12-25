use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use crate::error::{RtermError, RtermResult};
use crate::model::{AppSettings, HostConfig, SerialProfile, TunnelRule, VaultKeyMeta};

/// 持久化在本地配置目录下的完整非敏感状态。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    #[serde(default)]
    pub hosts: Vec<HostConfig>,
    #[serde(default)]
    pub serial_profiles: Vec<SerialProfile>,
    #[serde(default)]
    pub tunnels: Vec<TunnelRule>,
    #[serde(default)]
    pub vault_keys: Vec<VaultKeyMeta>,
    #[serde(default)]
    pub settings: AppSettings,
}

/// 基于「临时文件 + rename」原子写入的配置存储。
pub struct ConfigStore {
    base_dir: PathBuf,
    path: PathBuf,
    vault_dir: PathBuf,
    state: RwLock<PersistedState>,
}

impl ConfigStore {
    /// 打开默认配置目录（`dirs::config_dir()/rterm`）。
    pub fn open_default() -> RtermResult<Self> {
        let base = dirs::config_dir()
            .ok_or_else(|| RtermError::Config("无法定位系统配置目录".to_owned()))?
            .join("rterm");
        Self::open_in_dir(base)
    }

    /// 打开指定目录（便于单元测试或便携模式隔离）。
    pub fn open_in_dir(dir: impl Into<PathBuf>) -> RtermResult<Self> {
        let dir = dir.into();
        let vault_dir = dir.join("vault");
        fs::create_dir_all(&vault_dir)?;
        let path = dir.join("state.json");
        let loaded = if path.exists() {
            let content = fs::read_to_string(&path)?;
            serde_json::from_str::<PersistedState>(&content)
                .map_err(|e| RtermError::Config(format!("解析配置文件失败：{e}")))?
        } else {
            PersistedState::default()
        };
        Ok(Self {
            base_dir: dir,
            path,
            vault_dir,
            state: RwLock::new(loaded),
        })
    }

    /// 返回配置根目录路径。
    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    /// 返回本地加密私钥托管目录路径。
    pub fn vault_dir(&self) -> &Path {
        &self.vault_dir
    }

    /// 返回 `state.json` 绝对路径。
    pub fn state_path(&self) -> &Path {
        &self.path
    }

    /// 原子落盘当前内存状态。
    fn persist_locked(&self, snapshot: &PersistedState) -> RtermResult<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp_path = self.path.with_extension("json.tmp");
        let json = serde_json::to_string_pretty(snapshot)
            .map_err(|e| RtermError::Config(format!("序列化配置失败：{e}")))?;
        fs::write(&tmp_path, json)?;
        fs::rename(&tmp_path, &self.path)?;
        Ok(())
    }

    /// 读取全部主机配置。
    pub fn list_hosts(&self) -> RtermResult<Vec<HostConfig>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .hosts
            .clone())
    }

    /// 按 ID 查询单台主机配置。
    pub fn get_host(&self, id: &str) -> RtermResult<Option<HostConfig>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .hosts
            .iter()
            .find(|h| h.id == id)
            .cloned())
    }

    /// 新增或更新主机配置并立即原子落盘。
    pub fn upsert_host(&self, host: HostConfig) -> RtermResult<HostConfig> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        if let Some(pos) = guard.hosts.iter().position(|h| h.id == host.id) {
            guard.hosts[pos] = host.clone();
        } else {
            guard.hosts.insert(0, host.clone());
        }
        self.persist_locked(&guard)?;
        Ok(host)
    }

    /// 删除主机配置。
    pub fn delete_host(&self, id: &str) -> RtermResult<()> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        guard.hosts.retain(|h| h.id != id);
        guard.tunnels.retain(|t| t.host_id != id);
        self.persist_locked(&guard)?;
        Ok(())
    }

    /// 读取全部串口连接配置。
    pub fn list_serial_profiles(&self) -> RtermResult<Vec<SerialProfile>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .serial_profiles
            .clone())
    }

    /// 按 ID 查询单个串口连接配置。
    pub fn get_serial_profile(&self, id: &str) -> RtermResult<Option<SerialProfile>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .serial_profiles
            .iter()
            .find(|p| p.id == id)
            .cloned())
    }

    /// 新增或更新串口连接配置并立即原子落盘。
    pub fn upsert_serial_profile(&self, profile: SerialProfile) -> RtermResult<SerialProfile> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        if let Some(pos) = guard.serial_profiles.iter().position(|p| p.id == profile.id) {
            guard.serial_profiles[pos] = profile.clone();
        } else {
            guard.serial_profiles.insert(0, profile.clone());
        }
        self.persist_locked(&guard)?;
        Ok(profile)
    }

    /// 删除串口连接配置并立即原子落盘。
    pub fn delete_serial_profile(&self, id: &str) -> RtermResult<()> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        guard.serial_profiles.retain(|p| p.id != id);
        self.persist_locked(&guard)?;
        Ok(())
    }

    /// 读取端口转发规则。
    pub fn list_tunnels(&self) -> RtermResult<Vec<TunnelRule>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .tunnels
            .clone())
    }

    /// 新增或更新端口转发规则。
    pub fn upsert_tunnel(&self, rule: TunnelRule) -> RtermResult<TunnelRule> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        if let Some(pos) = guard.tunnels.iter().position(|t| t.id == rule.id) {
            guard.tunnels[pos] = rule.clone();
        } else {
            guard.tunnels.push(rule.clone());
        }
        self.persist_locked(&guard)?;
        Ok(rule)
    }

    /// 删除端口转发规则。
    pub fn delete_tunnel(&self, id: &str) -> RtermResult<()> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        guard.tunnels.retain(|t| t.id != id);
        self.persist_locked(&guard)?;
        Ok(())
    }

    /// 读取 Vault 密钥元数据列表。
    pub fn list_vault_keys(&self) -> RtermResult<Vec<VaultKeyMeta>> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .vault_keys
            .clone())
    }

    /// 添加 Vault 密钥元数据。
    pub fn add_vault_key(&self, meta: VaultKeyMeta) -> RtermResult<()> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        guard.vault_keys.retain(|k| k.id != meta.id);
        guard.vault_keys.insert(0, meta);
        self.persist_locked(&guard)?;
        Ok(())
    }

    /// 读取全局设置。
    pub fn get_settings(&self) -> RtermResult<AppSettings> {
        Ok(self
            .state
            .read()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?
            .settings
            .clone())
    }

    /// 保存全局设置。
    pub fn save_settings(&self, settings: AppSettings) -> RtermResult<AppSettings> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| RtermError::Config("配置读写锁已损坏".to_owned()))?;
        guard.settings = settings.clone();
        self.persist_locked(&guard)?;
        Ok(settings)
    }
}
