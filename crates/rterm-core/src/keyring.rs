use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use aes_gcm::aead::{Aead, KeyInit, Nonce, Payload};
use aes_gcm::Aes256Gcm;
use zeroize::Zeroizing;

use crate::error::{RtermError, RtermResult};
use crate::model::{AuthMethod, HostConfig};
use crate::secret::SecretString;

const CREDENTIALS_MAGIC: &[u8; 8] = b"RTERMCR1";
const MASTER_KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;

/// 跨平台敏感凭据存储抽象接口。
pub trait SecretStore: Send + Sync {
    /// 写入或更新凭据。
    fn set_secret(&self, key: &str, value: &SecretString) -> RtermResult<()>;
    /// 读取凭据，不存在返回 `Ok(None)`。
    fn get_secret(&self, key: &str) -> RtermResult<Option<SecretString>>;
    /// 判断指定键是否已存在凭据（默认通过读取结果判断）。
    fn has_secret(&self, key: &str) -> RtermResult<bool> {
        Ok(self.get_secret(key)?.is_some())
    }
    /// 删除凭据。
    fn delete_secret(&self, key: &str) -> RtermResult<()>;
}

/// 生成主机密码认证对应的统一凭据键名。
pub fn password_credential_key(host: &HostConfig, credential_ref: Option<&str>) -> String {
    credential_ref
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("password:{}@{}:{}", host.username, host.host, host.port))
}

/// 从主机配置的首个密码认证项提取对应的凭据键名。
pub fn host_password_credential_key(host: &HostConfig) -> String {
    let credential_ref = host.auth_chain.methods.iter().find_map(|method| match method {
        AuthMethod::Password { credential_ref, .. } => credential_ref.as_deref(),
        _ => None,
    });
    password_credential_key(host, credential_ref)
}

/// 生成私钥口令对应的统一凭据键名。
pub fn passphrase_credential_key(key_path: &str) -> String {
    format!("passphrase:{key_path}")
}

/// 将字节内容以原子写入方式落盘，并在 Unix 上强制限制权限为 `0600`。
fn write_atomic_secure(target: &Path, bytes: &[u8]) -> RtermResult<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("credentials")
    );
    let tmp_path = target.with_file_name(tmp_name);

    let write_res = (|| -> RtermResult<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

/// 基于软件本地配置目录的 AES-256-GCM 加密凭据存储。
///
/// 不依赖 macOS Keychain 等系统原生密钥链，避免每次连接弹出系统密码授权提示。
pub struct FileSecretStore {
    key_path: PathBuf,
    data_path: PathBuf,
    master_key: Zeroizing<[u8; MASTER_KEY_LEN]>,
    entries: Mutex<HashMap<String, SecretString>>,
}

impl FileSecretStore {
    /// 打开默认配置目录下的本地加密凭据库（`dirs::config_dir()/rterm`）。
    pub fn open_default() -> RtermResult<Self> {
        let base = dirs::config_dir()
            .ok_or_else(|| RtermError::Keyring("无法定位系统配置目录".to_owned()))?
            .join("rterm");
        Self::open_in_dir(base)
    }

    /// 打开指定目录下的本地加密凭据库。
    pub fn open_in_dir(dir: impl Into<PathBuf>) -> RtermResult<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir)?;

        let key_path = dir.join("credentials.key");
        let data_path = dir.join("credentials.enc");

        let mut master_key = Zeroizing::new([0u8; MASTER_KEY_LEN]);
        if key_path.exists() {
            let raw_key = Zeroizing::new(fs::read(&key_path)?);
            if raw_key.len() != MASTER_KEY_LEN {
                return Err(RtermError::Keyring(format!(
                    "本地凭据密钥文件长度异常（期望 {MASTER_KEY_LEN} 字节，实际 {} 字节）",
                    raw_key.len()
                )));
            }
            master_key.copy_from_slice(&raw_key);
        } else {
            if data_path.exists() {
                return Err(RtermError::Keyring(
                    "本地凭据密钥文件缺失，无法解密已有凭据库".to_owned(),
                ));
            }
            getrandom::fill(&mut *master_key)
                .map_err(|e| RtermError::Keyring(format!("生成本地凭据主密钥失败：{e}")))?;
            write_atomic_secure(&key_path, &*master_key)?;
        }

        let entries = if data_path.exists() {
            Self::load_entries(&data_path, &master_key)?
        } else {
            HashMap::new()
        };

        Ok(Self {
            key_path,
            data_path,
            master_key,
            entries: Mutex::new(entries),
        })
    }

    /// 返回主密钥文件路径。
    pub fn key_path(&self) -> &Path {
        &self.key_path
    }

    /// 返回密文凭据库文件路径。
    pub fn data_path(&self) -> &Path {
        &self.data_path
    }

    /// 读取并解密已有凭据文件。
    fn load_entries(
        data_path: &Path,
        master_key: &[u8; MASTER_KEY_LEN],
    ) -> RtermResult<HashMap<String, SecretString>> {
        let blob = fs::read(data_path)?;
        let header_len = CREDENTIALS_MAGIC.len() + NONCE_LEN;
        if blob.len() < header_len + GCM_TAG_LEN {
            return Err(RtermError::Keyring("本地凭据库文件已损坏（长度不足）".to_owned()));
        }
        if &blob[..CREDENTIALS_MAGIC.len()] != CREDENTIALS_MAGIC {
            return Err(RtermError::Keyring("本地凭据库文件头魔数不匹配".to_owned()));
        }

        let mut nonce_bytes = [0u8; NONCE_LEN];
        nonce_bytes.copy_from_slice(&blob[CREDENTIALS_MAGIC.len()..header_len]);
        let ciphertext = &blob[header_len..];

        let cipher = Aes256Gcm::new_from_slice(master_key)
            .map_err(|e| RtermError::Keyring(format!("初始化 AES-256-GCM 失败：{e}")))?;
        let nonce = Nonce::<Aes256Gcm>::from(nonce_bytes);
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    &nonce,
                    Payload {
                        msg: ciphertext,
                        aad: CREDENTIALS_MAGIC,
                    },
                )
                .map_err(|_| RtermError::Keyring("解密本地凭据库失败，文件可能已损坏或密钥不匹配".to_owned()))?,
        );

        let parsed: BTreeMap<String, String> = serde_json::from_slice(&plaintext)
            .map_err(|e| RtermError::Keyring(format!("解析本地凭据库内容失败：{e}")))?;
        Ok(parsed
            .into_iter()
            .map(|(k, v)| (k, SecretString::new(v)))
            .collect())
    }

    /// 将当前快照加密并原子落盘。
    fn persist_snapshot(&self, snapshot: &BTreeMap<&str, &str>) -> RtermResult<()> {
        let plaintext = Zeroizing::new(
            serde_json::to_vec(snapshot)
                .map_err(|e| RtermError::Keyring(format!("序列化本地凭据库失败：{e}")))?,
        );
        let mut nonce_bytes = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce_bytes)
            .map_err(|e| RtermError::Keyring(format!("生成凭据加密 Nonce 失败：{e}")))?;

        let cipher = Aes256Gcm::new_from_slice(&*self.master_key)
            .map_err(|e| RtermError::Keyring(format!("初始化 AES-256-GCM 失败：{e}")))?;
        let nonce = Nonce::<Aes256Gcm>::from(nonce_bytes);
        let ciphertext = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext.as_ref(),
                    aad: CREDENTIALS_MAGIC,
                },
            )
            .map_err(|_| RtermError::Keyring("加密本地凭据库失败".to_owned()))?;

        let mut blob = Vec::with_capacity(CREDENTIALS_MAGIC.len() + NONCE_LEN + ciphertext.len());
        blob.extend_from_slice(CREDENTIALS_MAGIC);
        blob.extend_from_slice(&nonce_bytes);
        blob.extend_from_slice(&ciphertext);
        write_atomic_secure(&self.data_path, &blob)
    }
}

impl SecretStore for FileSecretStore {
    fn set_secret(&self, key: &str, value: &SecretString) -> RtermResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| RtermError::Keyring("本地凭据库锁已损坏".to_owned()))?;
        if let Some(existing) = guard.get(key)
            && existing.expose() == value.expose()
        {
            return Ok(());
        }

        let mut snapshot: BTreeMap<&str, &str> = guard
            .iter()
            .map(|(k, v)| (k.as_str(), v.expose()))
            .collect();
        snapshot.insert(key, value.expose());
        // 仅在密文成功原子落盘后再更新内存，避免写盘失败造成状态分叉
        self.persist_snapshot(&snapshot)?;
        drop(snapshot);

        guard.insert(key.to_owned(), value.clone());
        Ok(())
    }

    fn get_secret(&self, key: &str) -> RtermResult<Option<SecretString>> {
        Ok(self
            .entries
            .lock()
            .map_err(|_| RtermError::Keyring("本地凭据库锁已损坏".to_owned()))?
            .get(key)
            .cloned())
    }

    fn has_secret(&self, key: &str) -> RtermResult<bool> {
        Ok(self
            .entries
            .lock()
            .map_err(|_| RtermError::Keyring("本地凭据库锁已损坏".to_owned()))?
            .contains_key(key))
    }

    fn delete_secret(&self, key: &str) -> RtermResult<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| RtermError::Keyring("本地凭据库锁已损坏".to_owned()))?;
        if !guard.contains_key(key) {
            return Ok(());
        }

        let snapshot: BTreeMap<&str, &str> = guard
            .iter()
            .filter(|(k, _)| k.as_str() != key)
            .map(|(k, v)| (k.as_str(), v.expose()))
            .collect();
        self.persist_snapshot(&snapshot)?;
        drop(snapshot);

        guard.remove(key);
        Ok(())
    }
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

    fn has_secret(&self, key: &str) -> RtermResult<bool> {
        Ok(self
            .map
            .lock()
            .map_err(|_| RtermError::Keyring("内存凭据锁已损坏".to_owned()))?
            .contains_key(key))
    }

    fn delete_secret(&self, key: &str) -> RtermResult<()> {
        self.map
            .lock()
            .map_err(|_| RtermError::Keyring("内存凭据锁已损坏".to_owned()))?
            .remove(key);
        Ok(())
    }
}
