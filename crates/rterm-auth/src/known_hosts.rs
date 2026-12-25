use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use rterm_core::{HostKeyVerdict, KnownHostRecord, RtermError, RtermResult};
use russh::keys::known_hosts::{
    check_known_hosts_path, known_host_keys_path, learn_known_hosts_path,
};
use russh::keys::ssh_key::{HashAlg, PublicKey};

/// 默认 OpenSSH `known_hosts` 路径（`~/.ssh/known_hosts`）。
pub fn default_known_hosts_path() -> RtermResult<PathBuf> {
    dirs::home_dir()
        .map(|h| h.join(".ssh").join("known_hosts"))
        .ok_or_else(|| RtermError::HostKey("无法定位用户主目录".to_owned()))
}

/// 格式化公钥 SHA256 指纹。
pub fn fingerprint_sha256(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

/// 校验远端服务器公钥是否受 `known_hosts` 信任。
pub fn verify_host_key(
    host: &str,
    port: u16,
    pubkey: &PublicKey,
    known_hosts_path: &Path,
) -> HostKeyVerdict {
    let actual_fp = fingerprint_sha256(pubkey);
    let alg = pubkey.algorithm().to_string();

    if !known_hosts_path.exists() {
        return HostKeyVerdict::Unknown {
            fingerprint_sha256: actual_fp,
            algorithm: alg,
        };
    }

    match check_known_hosts_path(host, port, pubkey, known_hosts_path) {
        Ok(true) => HostKeyVerdict::Trusted,
        Ok(false) => HostKeyVerdict::Unknown {
            fingerprint_sha256: actual_fp,
            algorithm: alg,
        },
        Err(russh::keys::Error::KeyChanged { line }) => {
            let expected_fp = known_host_keys_path(host, port, known_hosts_path)
                .ok()
                .and_then(|keys| {
                    keys.into_iter()
                        .find(|(l, k)| *l == line || k.algorithm() == pubkey.algorithm())
                })
                .map(|(_, k)| fingerprint_sha256(&k))
                .unwrap_or_else(|| "未知原指纹".to_owned());

            HostKeyVerdict::Mismatch {
                expected_sha256: expected_fp,
                actual_sha256: actual_fp,
                algorithm: alg,
                known_hosts_line: Some(line),
            }
        }
        Err(_) => HostKeyVerdict::Unknown {
            fingerprint_sha256: actual_fp,
            algorithm: alg,
        },
    }
}

/// 将用户确认信任的服务器公钥写入指定 `known_hosts` 文件。
pub fn trust_host_key(
    host: &str,
    port: u16,
    pubkey: &PublicKey,
    known_hosts_path: &Path,
) -> RtermResult<()> {
    learn_known_hosts_path(host, port, pubkey, known_hosts_path)
        .map_err(|e| RtermError::HostKey(format!("写入 known_hosts 失败：{e}")))
}

/// 读取 `known_hosts` 记录列表（用于 Vault 信任管理视图）。
pub fn list_known_hosts(known_hosts_path: &Path) -> RtermResult<Vec<KnownHostRecord>> {
    if !known_hosts_path.exists() {
        return Ok(vec![]);
    }
    let file = File::open(known_hosts_path)?;
    let reader = BufReader::new(file);
    let mut records = Vec::new();

    for (idx, line_res) in reader.lines().enumerate() {
        let line_no = idx + 1;
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(host_pattern) = parts.next() else {
            continue;
        };
        let Some(algo) = parts.next() else {
            continue;
        };
        let Some(b64) = parts.next() else {
            continue;
        };
        let fp = russh::keys::parse_public_key_base64(b64)
            .map(|k| fingerprint_sha256(&k))
            .unwrap_or_else(|_| "无法解析".to_owned());

        records.push(KnownHostRecord {
            line: line_no,
            host_pattern: host_pattern.to_owned(),
            algorithm: algo.to_owned(),
            fingerprint_sha256: fp,
            hashed: host_pattern.starts_with("|1|"),
        });
    }

    Ok(records)
}

/// 按行号移除指定的 `known_hosts` 条目。
pub fn remove_known_host_line(line_to_remove: usize, known_hosts_path: &Path) -> RtermResult<()> {
    if !known_hosts_path.exists() {
        return Ok(());
    }
    let content = fs::read_to_string(known_hosts_path)?;
    let kept: Vec<&str> = content
        .lines()
        .enumerate()
        .filter_map(|(i, l)| if i + 1 == line_to_remove { None } else { Some(l) })
        .collect();
    let mut out = kept.join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    let tmp = known_hosts_path.with_extension("rterm.tmp");
    fs::write(&tmp, out)?;
    fs::rename(&tmp, known_hosts_path)?;
    Ok(())
}
