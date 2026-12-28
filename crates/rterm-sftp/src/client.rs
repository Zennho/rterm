use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use rterm_core::{RtermError, RtermResult, SftpEntry};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileAttributes;
use tokio::io::{AsyncRead, AsyncWrite};

/// 将 Unix mode 位格式化为类似 `drwxr-xr-x` 的权限字符串。
pub fn format_mode(mode: u32, is_dir: bool, is_symlink: bool) -> String {
    let mut s = String::with_capacity(10);
    s.push(if is_symlink {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    });
    for shift in [6, 3, 0] {
        let bits = (mode >> shift) & 0o7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    s
}

/// 去除 Windows `canonicalize` 生成的 `\\?\` 扩展前缀（并还原 `\\?\UNC\` 为 `\\`）。
pub fn strip_windows_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        path.to_owned()
    }
}

/// 读取本地目录列表，统一映射为 `SftpEntry`。
pub fn list_local_dir(path: &Path) -> RtermResult<(String, Vec<SftpEntry>)> {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let mut entries = Vec::new();

    for item in fs::read_dir(&canonical)? {
        let item = item?;
        let name = item.file_name().to_string_lossy().into_owned();
        let full_path = strip_windows_verbatim(&item.path().display().to_string());
        let meta = match fs::symlink_metadata(item.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_symlink = meta.file_type().is_symlink();
        let is_dir = meta.is_dir();
        let size = if is_dir { 0 } else { meta.len() };
        let mtime_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o7777
        };
        #[cfg(not(unix))]
        let mode = if meta.permissions().readonly() {
            0o444
        } else {
            0o644
        };

        entries.push(SftpEntry {
            name,
            full_path,
            is_dir,
            is_symlink,
            size,
            mode,
            perms_text: format_mode(mode, is_dir, is_symlink),
            mtime_secs,
        });
    }

    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    let resolved = strip_windows_verbatim(&canonical.display().to_string());
    Ok((resolved, entries))
}

/// 封装 `russh_sftp::client::SftpSession` 的高级异步客户端。
#[derive(Clone)]
pub struct SftpClient {
    session: Arc<SftpSession>,
}

impl SftpClient {
    /// 基于已完成 `request_subsystem(true, "sftp")` 的通道流初始化 SFTP 会话。
    pub async fn new<S>(stream: S) -> RtermResult<Self>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let session = SftpSession::new(stream)
            .await
            .map_err(|e| RtermError::Sftp(format!("初始化 SFTP 子系统失败：{e}")))?;
        Ok(Self {
            session: Arc::new(session),
        })
    }

    /// 暴露底层 `SftpSession` 供传输引擎进行流式读写。
    pub fn raw(&self) -> Arc<SftpSession> {
        Arc::clone(&self.session)
    }

    /// 规范化远端路径。
    pub async fn canonicalize(&self, path: &str) -> RtermResult<String> {
        self.session
            .canonicalize(path)
            .await
            .map_err(|e| RtermError::Sftp(format!("解析远端路径失败 ({path})：{e}")))
    }

    /// 列举远端目录内容并按「目录优先 + 名称升序」排序。
    pub async fn list_dir(&self, path: &str) -> RtermResult<(String, Vec<SftpEntry>)> {
        let resolved = self.canonicalize(path).await.unwrap_or_else(|_| path.to_owned());
        let raw_entries = self
            .session
            .read_dir(&resolved)
            .await
            .map_err(|e| RtermError::Sftp(format!("读取远端目录失败 ({resolved})：{e}")))?;

        let mut entries = Vec::new();
        for entry in raw_entries {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let meta = entry.metadata();
            let is_dir = meta.is_dir();
            let is_symlink = meta.is_symlink();
            let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
            let full_path = if resolved.ends_with('/') {
                format!("{resolved}{name}")
            } else {
                format!("{resolved}/{name}")
            };

            entries.push(SftpEntry {
                name,
                full_path,
                is_dir,
                is_symlink,
                size: if is_dir { 0 } else { meta.size.unwrap_or(0) },
                mode,
                perms_text: format_mode(mode, is_dir, is_symlink),
                mtime_secs: meta.mtime.unwrap_or(0) as i64,
            });
        }

        entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        Ok((resolved, entries))
    }

    /// 创建远端目录。
    pub async fn create_dir(&self, path: &str) -> RtermResult<()> {
        self.session
            .create_dir(path)
            .await
            .map_err(|e| RtermError::Sftp(format!("创建远端目录失败 ({path})：{e}")))
    }

    /// 递归创建远端目录（已存在的上级或目标目录将被忽略）。
    pub async fn create_dir_all(&self, path: &str) -> RtermResult<()> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed == "/" || trimmed == "." {
            return Ok(());
        }
        let is_abs = trimmed.starts_with('/');
        let mut current = if is_abs {
            String::from("/")
        } else {
            String::new()
        };
        for seg in trimmed.split('/').filter(|s| !s.is_empty() && *s != ".") {
            if !current.is_empty() && !current.ends_with('/') {
                current.push('/');
            }
            current.push_str(seg);
            if self.session.metadata(&current).await.is_ok() {
                continue;
            }
            if let Err(err) = self.session.create_dir(&current).await {
                // 并发创建或服务端返回泛化 Failure 时二次检查目录是否已存在
                if self.session.metadata(&current).await.is_err() {
                    return Err(RtermError::Sftp(format!(
                        "递归创建远端目录失败 ({current})：{err}"
                    )));
                }
            }
        }
        Ok(())
    }

    /// 删除远端文件。
    pub async fn remove_file(&self, path: &str) -> RtermResult<()> {
        self.session
            .remove_file(path)
            .await
            .map_err(|e| RtermError::Sftp(format!("删除远端文件失败 ({path})：{e}")))
    }

    /// 删除远端空目录。
    pub async fn remove_dir(&self, path: &str) -> RtermResult<()> {
        self.session
            .remove_dir(path)
            .await
            .map_err(|e| RtermError::Sftp(format!("删除远端目录失败 ({path})：{e}")))
    }

    /// 重命名远端文件或目录。
    pub async fn rename(&self, from: &str, to: &str) -> RtermResult<()> {
        self.session
            .rename(from, to)
            .await
            .map_err(|e| RtermError::Sftp(format!("重命名远端条目失败 ({from} -> {to})：{e}")))
    }

    /// 修改远端文件或目录八进制权限（如 `0o755`）。
    pub async fn chmod(&self, path: &str, mode: u32) -> RtermResult<()> {
        let attrs = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..Default::default()
        };
        self.session
            .set_metadata(path, attrs)
            .await
            .map_err(|e| RtermError::Sftp(format!("修改远端权限失败 ({path})：{e}")))
    }
}
