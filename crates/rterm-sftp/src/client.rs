use std::fs;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use rterm_core::{
    FilePreviewKind, FilePreviewMode, RemoteFilePreview, RtermError, RtermResult, SftpEntry,
};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};

use crate::preview::{
    HEX_DUMP_BYTES, LARGE_TEXT_SLICE_BYTES, build_remote_preview, classify_by_name,
};
use crate::transfer::{join_remote_path, normalize_remote_path};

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

    /// 获取单个远端文件或目录的元数据并映射为 `SftpEntry`。
    pub async fn stat_entry(&self, path: &str) -> RtermResult<SftpEntry> {
        let meta = self
            .session
            .symlink_metadata(path)
            .await
            .map_err(|e| RtermError::Sftp(format!("获取远端文件信息失败 ({path})：{e}")))?;
        let is_symlink = meta.is_symlink();
        let is_dir = meta.is_dir();
        let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
        let name = Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_owned());
        Ok(SftpEntry {
            name,
            full_path: path.to_owned(),
            is_dir,
            is_symlink,
            size: if is_dir { 0 } else { meta.size.unwrap_or(0) },
            mode,
            perms_text: format_mode(mode, is_dir, is_symlink),
            mtime_secs: meta.mtime.unwrap_or(0) as i64,
        })
    }

    /// 创建空远端文件（若已存在则返回错误避免意外清空）。
    pub async fn create_file(&self, path: &str) -> RtermResult<()> {
        let mut f = self
            .session
            .open_with_flags(
                path,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| RtermError::Sftp(format!("创建远端文件失败 ({path})：{e}")))?;
        f.shutdown()
            .await
            .map_err(|e| RtermError::Sftp(format!("关闭新建文件句柄失败 ({path})：{e}")))?;
        Ok(())
    }

    /// 将 UTF-8 文本保存写入远端文件（保留原有 Unix 权限）。
    pub async fn write_text_file(
        &self,
        path: &str,
        content: &str,
        mode_hint: Option<u32>,
    ) -> RtermResult<SftpEntry> {
        let existing_mode = match mode_hint {
            Some(m) => Some(m & 0o7777),
            None => self
                .session
                .metadata(path)
                .await
                .ok()
                .and_then(|m| m.permissions)
                .map(|m| m & 0o7777),
        };

        let mut f = self
            .session
            .open_with_flags(
                path,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| RtermError::Sftp(format!("打开远端文件写入失败 ({path})：{e}")))?;
        f.write_all(content.as_bytes())
            .await
            .map_err(|e| RtermError::Sftp(format!("写入远端文件内容失败 ({path})：{e}")))?;
        f.flush()
            .await
            .map_err(|e| RtermError::Sftp(format!("刷新远端文件失败 ({path})：{e}")))?;
        f.shutdown()
            .await
            .map_err(|e| RtermError::Sftp(format!("关闭远端文件失败 ({path})：{e}")))?;

        if let Some(mode) = existing_mode {
            let _ = self.chmod(path, mode).await;
        }
        self.stat_entry(path).await
    }

    /// 读取远端文件并生成结构化预览（支持文本/代码/Markdown/JSON/CSV/HTML/SVG、图片、PDF、音视频、Hex Dump 及大文件首尾切片）。
    pub async fn read_file_preview(
        &self,
        path: &str,
        mode: FilePreviewMode,
    ) -> RtermResult<RemoteFilePreview> {
        let entry = self.stat_entry(path).await?;
        if entry.is_dir {
            return Err(RtermError::InvalidInput(format!(
                "目录无法预览：{path}"
            )));
        }

        let (preset_kind, preset_mime, max_bytes) = classify_by_name(&entry.name);

        // 超过二进制媒体预览上限时直接返回 TooLarge 提示（避免把几百 MB 视频读入内存）
        if matches!(
            preset_kind,
            FilePreviewKind::Image | FilePreviewKind::Pdf | FilePreviewKind::Audio | FilePreviewKind::Video
        ) && entry.size > max_bytes
        {
            return Ok(RemoteFilePreview {
                path: entry.full_path,
                name: entry.name,
                size: entry.size,
                mode: entry.mode,
                perms_text: entry.perms_text,
                mtime_secs: entry.mtime_secs,
                mime: preset_mime.to_owned(),
                kind: FilePreviewKind::TooLarge,
                truncated: true,
                from_tail: false,
                editable: false,
                read_bytes: 0,
                text_content: None,
                binary_base64: None,
                hex_dump: None,
            });
        }

        let (read_limit, from_tail) = match preset_kind {
            FilePreviewKind::Text => match mode {
                FilePreviewMode::Tail if entry.size > LARGE_TEXT_SLICE_BYTES => {
                    (LARGE_TEXT_SLICE_BYTES, true)
                }
                FilePreviewMode::Head if entry.size > LARGE_TEXT_SLICE_BYTES => {
                    (LARGE_TEXT_SLICE_BYTES, false)
                }
                _ if entry.size > max_bytes => (LARGE_TEXT_SLICE_BYTES, false),
                _ => (entry.size, false),
            },
            FilePreviewKind::Binary => (entry.size.min(HEX_DUMP_BYTES as u64), false),
            FilePreviewKind::Image
            | FilePreviewKind::Pdf
            | FilePreviewKind::Audio
            | FilePreviewKind::Video => (entry.size, false),
            FilePreviewKind::TooLarge => (0, false),
        };

        let start_offset = if from_tail {
            entry.size.saturating_sub(read_limit)
        } else {
            0
        };
        let truncated = entry.size > read_limit;

        let mut rf = self
            .session
            .open_with_flags(path, OpenFlags::READ)
            .await
            .map_err(|e| RtermError::Sftp(format!("打开远端文件预览失败 ({path})：{e}")))?;

        if start_offset > 0 {
            rf.seek(SeekFrom::Start(start_offset))
                .await
                .map_err(|e| RtermError::Sftp(format!("定位远端文件末尾失败 ({path})：{e}")))?;
        }

        let mut buf = Vec::with_capacity(read_limit.min(1024 * 1024) as usize);
        let mut chunk = vec![0u8; 64 * 1024];
        while (buf.len() as u64) < read_limit {
            let need = (read_limit - buf.len() as u64).min(chunk.len() as u64) as usize;
            let n = rf
                .read(&mut chunk[..need])
                .await
                .map_err(|e| RtermError::Sftp(format!("读取远端预览分片失败 ({path})：{e}")))?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let _ = rf.shutdown().await;

        Ok(build_remote_preview(
            &entry,
            &buf,
            truncated,
            from_tail,
            start_offset,
        ))
    }

    /// 递归删除远端非空目录（拒绝删除 `/` 或 `.`，不跟随符号链接以防误删外部目标）。
    pub async fn remove_dir_all(&self, path: &str) -> RtermResult<usize> {
        let norm = normalize_remote_path(path);
        if norm == "/" || norm == "." || norm.is_empty() {
            return Err(RtermError::InvalidInput(format!(
                "安全保护：拒绝递归删除目录 ({norm})"
            )));
        }

        // 若目标本身是符号链接，仅解除链接本身，绝不穿透删除外部目录
        if let Ok(entry) = self.stat_entry(&norm).await
            && (entry.is_symlink || !entry.is_dir)
        {
            self.remove_file(&norm).await?;
            return Ok(1);
        }

        // 先使用 DFS 后序收集所有子目录与文件
        let mut visit_stack = vec![norm.clone()];
        let mut dirs_postorder = Vec::new();
        let mut files = Vec::new();

        while let Some(dir) = visit_stack.pop() {
            dirs_postorder.push(dir.clone());
            let raw_entries = self
                .session
                .read_dir(&dir)
                .await
                .map_err(|e| RtermError::Sftp(format!("扫描待删除远端目录失败 ({dir})：{e}")))?;
            for entry in raw_entries {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let child = join_remote_path(&dir, &name);
                let meta = entry.metadata();
                if meta.is_symlink() || !meta.is_dir() {
                    files.push(child);
                } else {
                    visit_stack.push(child);
                }
            }
        }

        let mut removed = 0usize;
        for f in files {
            self.remove_file(&f).await?;
            removed += 1;
        }
        for d in dirs_postorder.into_iter().rev() {
            self.remove_dir(&d).await?;
            removed += 1;
        }
        Ok(removed)
    }
}
