use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rterm_core::{RtermError, RtermResult, VaultKeyMeta};
use russh::keys::ssh_key::{Algorithm, Certificate, HashAlg, LineEnding, PrivateKey};
use russh::keys::key::safe_rng;
use uuid::Uuid;

/// OpenSSH 证书摘要信息。
#[derive(Debug, Clone)]
pub struct CertSummary {
    pub cert: Certificate,
    pub serial: u64,
    pub principals: Vec<String>,
    pub valid_after: u64,
    pub valid_before: u64,
    pub currently_valid: bool,
}

/// 展开路径开头的 `~` 为当前用户主目录。
pub fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/")
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(path)
}

/// 生成真实的 Ed25519 OpenSSH 密钥对并写入指定 Vault 目录。
///
/// 返回 `(元数据, 公钥 OpenSSH 文本)`。
pub fn generate_ed25519_keypair(
    vault_dir: &Path,
    name: &str,
    passphrase: Option<&str>,
) -> RtermResult<(VaultKeyMeta, String)> {
    let safe_name: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .collect();
    if safe_name.is_empty() {
        return Err(RtermError::InvalidInput("密钥名称不能为空且仅支持字母/数字/-/_".to_owned()));
    }

    fs::create_dir_all(vault_dir)?;
    let key_path = vault_dir.join(&safe_name);
    let pub_path = vault_dir.join(format!("{safe_name}.pub"));

    let mut priv_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519)
        .map_err(|e| RtermError::Auth(format!("生成 Ed25519 密钥失败：{e}")))?;

    if let Some(pass) = passphrase
        && !pass.is_empty()
    {
        priv_key = priv_key
            .encrypt(&mut safe_rng(), pass)
            .map_err(|e| RtermError::Auth(format!("加密私钥失败：{e}")))?;
    }

    let openssh_priv = priv_key
        .to_openssh(LineEnding::LF)
        .map_err(|e| RtermError::Auth(format!("编码 OpenSSH 私钥失败：{e}")))?;
    fs::write(&key_path, openssh_priv.as_bytes())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
    }

    let pub_key = priv_key.public_key();
    let pub_openssh = pub_key
        .to_openssh()
        .map_err(|e| RtermError::Auth(format!("编码 OpenSSH 公钥失败：{e}")))?;
    fs::write(&pub_path, format!("{pub_openssh}\n"))?;

    let meta = VaultKeyMeta {
        id: Uuid::new_v4().to_string(),
        name: safe_name,
        algorithm: "ED25519".to_owned(),
        fingerprint_sha256: pub_key.fingerprint(HashAlg::Sha256).to_string(),
        key_path: key_path.display().to_string(),
        pub_path: pub_path.display().to_string(),
        loaded_in_agent: false,
        source: "Encrypted Vault".to_owned(),
        created_at: Utc::now().format("%Y-%m-%d").to_string(),
    };
    Ok((meta, pub_openssh))
}

/// 加载并解析 OpenSSH 短期证书（`-cert.pub`）。
pub fn inspect_certificate(cert_path: &Path) -> RtermResult<CertSummary> {
    let text = fs::read_to_string(cert_path)
        .map_err(|e| RtermError::Auth(format!("读取 OpenSSH 证书失败 ({})：{e}", cert_path.display())))?;
    let cert = Certificate::from_openssh(text.trim())
        .map_err(|e| RtermError::Auth(format!("解析 OpenSSH 证书失败：{e}")))?;

    let now_secs = Utc::now().timestamp().max(0) as u64;
    let valid_after = cert.valid_after();
    let valid_before = cert.valid_before();
    let currently_valid = now_secs >= valid_after && now_secs <= valid_before;

    Ok(CertSummary {
        serial: cert.serial(),
        principals: cert.valid_principals().iter().map(|s| s.to_owned()).collect(),
        valid_after,
        valid_before,
        currently_valid,
        cert,
    })
}
