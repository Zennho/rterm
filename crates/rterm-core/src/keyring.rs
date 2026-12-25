use std::collections::HashMap;
use std::sync::Mutex;

use crate::error::{RtermError, RtermResult};
use crate::secret::SecretString;

/// 跨平台敏感凭据存储抽象接口。
pub trait SecretStore: Send + Sync {
    /// 写入或更新凭据。
    fn set_secret(&self, key: &str, value: &SecretString) -> RtermResult<()>;
    /// 读取凭据，不存在返回 `Ok(None)`。
    fn get_secret(&self, key: &str) -> RtermResult<Option<SecretString>>;
    /// 删除凭据。
    fn delete_secret(&self, key: &str) -> RtermResult<()>;
}

/// 基于系统原生密钥链（macOS Keychain / Windows Credential Manager / Linux Secret Service）的实现。
pub struct OsKeyringStore {
    service: String,
}

impl OsKeyringStore {
    /// 使用指定服务命名空间创建系统密钥链客户端。
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }
}

impl Default for OsKeyringStore {
    fn default() -> Self {
        Self::new("dev.rterm.app")
    }
}

impl SecretStore for OsKeyringStore {
    fn set_secret(&self, key: &str, value: &SecretString) -> RtermResult<()> {
        let entry = keyring::Entry::new(&self.service, key)
            .map_err(|e| RtermError::Keyring(format!("创建密钥链条目失败：{e}")))?;
        entry
            .set_password(value.expose())
            .map_err(|e| RtermError::Keyring(format!("写入密钥链失败：{e}")))
    }

    fn get_secret(&self, key: &str) -> RtermResult<Option<SecretString>> {
        let entry = keyring::Entry::new(&self.service, key)
            .map_err(|e| RtermError::Keyring(format!("访问密钥链条目失败：{e}")))?;
        match entry.get_password() {
            Ok(pwd) => Ok(Some(SecretString::new(pwd))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(RtermError::Keyring(format!("读取密钥链失败：{e}"))),
        }
    }

    fn delete_secret(&self, key: &str) -> RtermResult<()> {
        let entry = keyring::Entry::new(&self.service, key)
            .map_err(|e| RtermError::Keyring(format!("访问密钥链条目失败：{e}")))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(RtermError::Keyring(format!("删除密钥链条目失败：{e}"))),
        }
    }
}

/// 内存态凭据存储（用于自动化测试或无桌面密钥链环境降级）。
#[derive(Default)]
pub struct MemorySecretStore {
    map: Mutex<HashMap<String, SecretString>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn set_secret(&self, key: &str, value: &SecretString) -> RtermResult<()> {
        self.map
            .lock()
            .map_err(|_| RtermError::Keyring("内存凭据锁已损坏".to_owned()))?
            .insert(key.to_owned(), value.clone());
        Ok(())
    }

    fn get_secret(&self, key: &str) -> RtermResult<Option<SecretString>> {
        Ok(self
            .map
            .lock()
            .map_err(|_| RtermError::Keyring("内存凭据锁已损坏".to_owned()))?
            .get(key)
            .cloned())
    }

    fn delete_secret(&self, key: &str) -> RtermResult<()> {
        self.map
            .lock()
            .map_err(|_| RtermError::Keyring("内存凭据锁已损坏".to_owned()))?
            .remove(key);
        Ok(())
    }
}
