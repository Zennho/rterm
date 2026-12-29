use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use rterm_core::{
    ConflictPolicy, DirTransferSummary, RtermError, RtermResult, TransferDirection,
    TransferProgress, TransferStatus,
};
use russh_sftp::protocol::OpenFlags;
use tokio::fs::{File as LocalFile, OpenOptions as LocalOpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex, Notify, Semaphore};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::client::SftpClient;

/// 单次异步分片大小（64 KiB）。
const CHUNK_SIZE: usize = 64 * 1024;
/// 断点续传尾部哈希校验窗口（64 KiB）。
const RESUME_HASH_WINDOW: u64 = 64 * 1024;

struct TaskHandle {
    progress: Arc<Mutex<TransferProgress>>,
    paused: Arc<AtomicBool>,
    resume_notify: Arc<Notify>,
    cancel: CancellationToken,
}

/// 并发 SFTP 文件传输管理器：支持信号量限流、BLAKE3 尾部校验断点续传、速率上限与 100ms 节流回调。
pub struct TransferManager {
    concurrency: Arc<AtomicUsize>,
    semaphore: Arc<Mutex<Arc<Semaphore>>>,
    speed_limit_bps: Arc<AtomicU64>,
    tasks: Arc<Mutex<HashMap<String, TaskHandle>>>,
    order: Arc<Mutex<Vec<String>>>,
}

impl TransferManager {
    /// 创建指定默认并发数与速率上限（`0` 表示不限速）的传输管理器。
    pub fn new(concurrency: usize, speed_limit_bps: u64) -> Self {
        let cap = concurrency.max(1);
        Self {
            concurrency: Arc::new(AtomicUsize::new(cap)),
            semaphore: Arc::new(Mutex::new(Arc::new(Semaphore::new(cap)))),
            speed_limit_bps: Arc::new(AtomicU64::new(speed_limit_bps)),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            order: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 运行时更新默认并发度（对后续新任务生效）。
    pub async fn set_concurrency(&self, concurrency: usize) {
        let cap = concurrency.clamp(1, 8);
        self.concurrency.store(cap, Ordering::Relaxed);
        *self.semaphore.lock().await = Arc::new(Semaphore::new(cap));
    }

    /// 运行时更新全局限速（字节/秒，0 表示不限速）。
    pub fn set_speed_limit(&self, bps: u64) {
        self.speed_limit_bps.store(bps, Ordering::Relaxed);
    }

    /// 查询全部传输任务快照（最新在前）。
    pub async fn list_transfers(&self) -> Vec<TransferProgress> {
        let ids = self.order.lock().await.clone();
        let map = self.tasks.lock().await;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids.into_iter().rev() {
            if let Some(h) = map.get(&id) {
                out.push(h.progress.lock().await.clone());
            }
        }
        out
    }

    /// 取消指定任务。
    pub async fn cancel(&self, transfer_id: &str) {
        if let Some(h) = self.tasks.lock().await.get(transfer_id) {
            h.cancel.cancel();
            h.resume_notify.notify_waiters();
        }
    }

    /// 切换指定任务的暂停/恢复状态。
    pub async fn toggle_pause(&self, transfer_id: &str) -> RtermResult<bool> {
        let map = self.tasks.lock().await;
        let h = map
            .get(transfer_id)
            .ok_or_else(|| RtermError::NotFound(format!("未找到传输任务：{transfer_id}")))?;
        let now_paused = !h.paused.load(Ordering::Relaxed);
        h.paused.store(now_paused, Ordering::Relaxed);
        let mut p = h.progress.lock().await;
        if p.status == TransferStatus::Running && now_paused {
            p.status = TransferStatus::Paused;
            p.speed_bps = 0.0;
        } else if p.status == TransferStatus::Paused && !now_paused {
            p.status = TransferStatus::Running;
            h.resume_notify.notify_waiters();
        }
        Ok(now_paused)
    }

    /// 清理已完成、已取消或已失败的历史任务。
    pub async fn clear_finished(&self) {
        let mut map = self.tasks.lock().await;
        let mut order = self.order.lock().await;
        let mut keep = Vec::new();
        for id in order.drain(..) {
            let remove = if let Some(h) = map.get(&id) {
                matches!(
                    h.progress.lock().await.status,
                    TransferStatus::Completed | TransferStatus::Cancelled | TransferStatus::Failed
                )
            } else {
                true
            };
            if remove {
                map.remove(&id);
            } else {
                keep.push(id);
            }
        }
        *order = keep;
    }

    /// 将本地文件上传任务加入队列。
    pub async fn enqueue_upload<F>(
        &self,
        session_id: String,
        client: SftpClient,
        local_path: PathBuf,
        remote_path: String,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<TransferProgress>
    where
        F: Fn(TransferProgress) + Send + Sync + 'static,
    {
        let total_bytes = tokio::fs::metadata(&local_path)
            .await
            .map_err(|e| RtermError::Sftp(format!("无法读取本地文件 ({})：{e}", local_path.display())))?
            .len();
        let file_name = local_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| remote_path.clone());

        let id = Uuid::new_v4().to_string();
        let init = TransferProgress {
            id: id.clone(),
            session_id,
            target_session_id: None,
            source_label: None,
            target_label: None,
            file_name,
            local_path: local_path.display().to_string(),
            remote_path: remote_path.clone(),
            direction: TransferDirection::Upload,
            status: TransferStatus::Pending,
            total_bytes,
            transferred_bytes: 0,
            speed_bps: 0.0,
            resumed_from_offset: 0,
            error: None,
        };

        let handle = TaskHandle {
            progress: Arc::new(Mutex::new(init.clone())),
            paused: Arc::new(AtomicBool::new(false)),
            resume_notify: Arc::new(Notify::new()),
            cancel: CancellationToken::new(),
        };
        let progress_arc = Arc::clone(&handle.progress);
        let paused_arc = Arc::clone(&handle.paused);
        let resume_arc = Arc::clone(&handle.resume_notify);
        let cancel = handle.cancel.clone();
        let sem = Arc::clone(&*self.semaphore.lock().await);
        let limit = Arc::clone(&self.speed_limit_bps);

        self.tasks.lock().await.insert(id.clone(), handle);
        self.order.lock().await.push(id);

        let cb = Arc::new(on_progress);
        cb(init.clone());

        tokio::spawn(async move {
            let _permit = tokio::select! {
                _ = cancel.cancelled() => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await;
                    return;
                }
                p = sem.acquire_owned() => match p {
                    Ok(p) => p,
                    Err(_) => return,
                }
            };

            let res = run_upload_task(
                client,
                &local_path,
                &remote_path,
                total_bytes,
                policy,
                &progress_arc,
                &paused_arc,
                &resume_arc,
                &cancel,
                &limit,
                &cb,
            )
            .await;

            match res {
                Ok(()) => update_terminal_state(&progress_arc, TransferStatus::Completed, None, &cb).await,
                Err(RtermError::Cancelled) => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await
                }
                Err(e) => {
                    update_terminal_state(&progress_arc, TransferStatus::Failed, Some(e.to_string()), &cb)
                        .await
                }
            }
        });

        Ok(init)
    }

    /// 将远端文件下载任务加入队列。
    pub async fn enqueue_download<F>(
        &self,
        session_id: String,
        client: SftpClient,
        remote_path: String,
        local_path: PathBuf,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<TransferProgress>
    where
        F: Fn(TransferProgress) + Send + Sync + 'static,
    {
        let meta = client
            .raw()
            .metadata(&remote_path)
            .await
            .map_err(|e| RtermError::Sftp(format!("无法读取远端文件 ({remote_path})：{e}")))?;
        let total_bytes = meta.size.unwrap_or(0);
        let file_name = Path::new(&remote_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| remote_path.clone());

        let id = Uuid::new_v4().to_string();
        let init = TransferProgress {
            id: id.clone(),
            session_id,
            target_session_id: None,
            source_label: None,
            target_label: None,
            file_name,
            local_path: local_path.display().to_string(),
            remote_path: remote_path.clone(),
            direction: TransferDirection::Download,
            status: TransferStatus::Pending,
            total_bytes,
            transferred_bytes: 0,
            speed_bps: 0.0,
            resumed_from_offset: 0,
            error: None,
        };

        let handle = TaskHandle {
            progress: Arc::new(Mutex::new(init.clone())),
            paused: Arc::new(AtomicBool::new(false)),
            resume_notify: Arc::new(Notify::new()),
            cancel: CancellationToken::new(),
        };
        let progress_arc = Arc::clone(&handle.progress);
        let paused_arc = Arc::clone(&handle.paused);
        let resume_arc = Arc::clone(&handle.resume_notify);
        let cancel = handle.cancel.clone();
        let sem = Arc::clone(&*self.semaphore.lock().await);
        let limit = Arc::clone(&self.speed_limit_bps);

        self.tasks.lock().await.insert(id.clone(), handle);
        self.order.lock().await.push(id);

        let cb = Arc::new(on_progress);
        cb(init.clone());

        tokio::spawn(async move {
            let _permit = tokio::select! {
                _ = cancel.cancelled() => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await;
                    return;
                }
                p = sem.acquire_owned() => match p {
                    Ok(p) => p,
                    Err(_) => return,
                }
            };

            let res = run_download_task(
                client,
                &remote_path,
                &local_path,
                total_bytes,
                policy,
                &progress_arc,
                &paused_arc,
                &resume_arc,
                &cancel,
                &limit,
                &cb,
            )
            .await;

            match res {
                Ok(()) => update_terminal_state(&progress_arc, TransferStatus::Completed, None, &cb).await,
                Err(RtermError::Cancelled) => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await
                }
                Err(e) => {
                    update_terminal_state(&progress_arc, TransferStatus::Failed, Some(e.to_string()), &cb)
                        .await
                }
            }
        });

        Ok(init)
    }

    /// 递归上传本地目录到远端目标目录，复用信号量并发队列与 BLAKE3 断点续传。
    pub async fn enqueue_upload_dir<F>(
        &self,
        session_id: String,
        client: SftpClient,
        local_dir: PathBuf,
        remote_dir: String,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<DirTransferSummary>
    where
        F: Fn(TransferProgress) + Send + Sync + Clone + 'static,
    {
        if !local_dir.is_dir() {
            return Err(RtermError::InvalidInput(format!(
                "源路径不是本地目录：{}",
                local_dir.display()
            )));
        }

        let local_root = local_dir.clone();
        let remote_root = remote_dir.clone();
        let (dirs_to_create, files, skipped) =
            tokio::task::spawn_blocking(move || collect_local_tree(&local_root, &remote_root))
                .await
                .map_err(|e| RtermError::Sftp(format!("扫描本地目录失败：{e}")))??;

        let mut created_dirs = 0usize;
        for dir in &dirs_to_create {
            client.create_dir_all(dir).await?;
            created_dirs += 1;
        }

        let mut queued_files = 0usize;
        for (local_file, remote_file) in files {
            self.enqueue_upload(
                session_id.clone(),
                client.clone(),
                local_file,
                remote_file,
                policy,
                on_progress.clone(),
            )
            .await?;
            queued_files += 1;
        }

        Ok(DirTransferSummary {
            queued_files,
            created_dirs,
            skipped,
        })
    }

    /// 递归下载远端目录到本地目标目录，复用信号量并发队列与 BLAKE3 断点续传。
    pub async fn enqueue_download_dir<F>(
        &self,
        session_id: String,
        client: SftpClient,
        remote_dir: String,
        local_dir: PathBuf,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<DirTransferSummary>
    where
        F: Fn(TransferProgress) + Send + Sync + Clone + 'static,
    {
        let mut stack = vec![(remote_dir.clone(), local_dir.clone())];
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        let mut created_dirs = 0usize;
        let mut skipped = 0usize;

        while let Some((cur_remote, cur_local)) = stack.pop() {
            tokio::fs::create_dir_all(&cur_local).await?;
            created_dirs += 1;

            let (_resolved, entries) = client.list_dir(&cur_remote).await?;
            for entry in entries {
                if entry.is_symlink {
                    skipped += 1;
                    continue;
                }
                let target_local = cur_local.join(&entry.name);
                if entry.is_dir {
                    stack.push((entry.full_path, target_local));
                } else {
                    files.push((entry.full_path, target_local));
                }
            }
        }

        let mut queued_files = 0usize;
        for (remote_file, local_file) in files {
            self.enqueue_download(
                session_id.clone(),
                client.clone(),
                remote_file,
                local_file,
                policy,
                on_progress.clone(),
            )
            .await?;
            queued_files += 1;
        }

        Ok(DirTransferSummary {
            queued_files,
            created_dirs,
            skipped,
        })
    }

    /// 将源服务器上的单个文件直接流式传输到目标服务器（零本地临时文件，支持 BLAKE3 断点续传与限速）。
    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_remote_to_remote<F>(
        &self,
        source_session_id: String,
        target_session_id: String,
        source_label: Option<String>,
        target_label: Option<String>,
        source_client: SftpClient,
        target_client: SftpClient,
        source_path: String,
        target_path: String,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<TransferProgress>
    where
        F: Fn(TransferProgress) + Send + Sync + 'static,
    {
        let meta = source_client
            .raw()
            .metadata(&source_path)
            .await
            .map_err(|e| RtermError::Sftp(format!("无法读取源服务器文件 ({source_path})：{e}")))?;
        if meta.is_dir() {
            return Err(RtermError::InvalidInput(format!(
                "源路径是目录，请使用目录跨服传输接口：{source_path}"
            )));
        }

        if source_session_id == target_session_id {
            let src_norm = resolve_remote_for_compare(&source_client, &source_path).await;
            let dst_norm = resolve_remote_for_compare(&target_client, &target_path).await;
            if src_norm == dst_norm {
                return Err(RtermError::InvalidInput(
                    "源路径与目标路径相同，无法覆盖自身".to_owned(),
                ));
            }
        }

        let total_bytes = meta.size.unwrap_or(0);
        let source_mode = meta.permissions.map(|m| m & 0o7777);
        let file_name = Path::new(&source_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| source_path.clone());

        let id = Uuid::new_v4().to_string();
        let init = TransferProgress {
            id: id.clone(),
            session_id: source_session_id,
            target_session_id: Some(target_session_id),
            source_label,
            target_label,
            file_name,
            local_path: source_path.clone(),
            remote_path: target_path.clone(),
            direction: TransferDirection::RemoteToRemote,
            status: TransferStatus::Pending,
            total_bytes,
            transferred_bytes: 0,
            speed_bps: 0.0,
            resumed_from_offset: 0,
            error: None,
        };

        let handle = TaskHandle {
            progress: Arc::new(Mutex::new(init.clone())),
            paused: Arc::new(AtomicBool::new(false)),
            resume_notify: Arc::new(Notify::new()),
            cancel: CancellationToken::new(),
        };
        let progress_arc = Arc::clone(&handle.progress);
        let paused_arc = Arc::clone(&handle.paused);
        let resume_arc = Arc::clone(&handle.resume_notify);
        let cancel = handle.cancel.clone();
        let sem = Arc::clone(&*self.semaphore.lock().await);
        let limit = Arc::clone(&self.speed_limit_bps);

        self.tasks.lock().await.insert(id.clone(), handle);
        self.order.lock().await.push(id);

        let cb = Arc::new(on_progress);
        cb(init.clone());

        tokio::spawn(async move {
            let _permit = tokio::select! {
                _ = cancel.cancelled() => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await;
                    return;
                }
                p = sem.acquire_owned() => match p {
                    Ok(p) => p,
                    Err(_) => return,
                }
            };

            let res = run_remote_to_remote_task(
                source_client,
                target_client,
                &source_path,
                &target_path,
                total_bytes,
                source_mode,
                policy,
                &progress_arc,
                &paused_arc,
                &resume_arc,
                &cancel,
                &limit,
                &cb,
            )
            .await;

            match res {
                Ok(()) => {
                    update_terminal_state(&progress_arc, TransferStatus::Completed, None, &cb).await
                }
                Err(RtermError::Cancelled) => {
                    update_terminal_state(&progress_arc, TransferStatus::Cancelled, None, &cb).await
                }
                Err(e) => {
                    update_terminal_state(
                        &progress_arc,
                        TransferStatus::Failed,
                        Some(e.to_string()),
                        &cb,
                    )
                    .await
                }
            }
        });

        Ok(init)
    }

    /// 递归将源服务器目录直接传输到目标服务器目标目录，自动跳过符号链接以防循环。
    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_remote_to_remote_dir<F>(
        &self,
        source_session_id: String,
        target_session_id: String,
        source_label: Option<String>,
        target_label: Option<String>,
        source_client: SftpClient,
        target_client: SftpClient,
        source_dir: String,
        target_dir: String,
        policy: ConflictPolicy,
        on_progress: F,
    ) -> RtermResult<DirTransferSummary>
    where
        F: Fn(TransferProgress) + Send + Sync + Clone + 'static,
    {
        let meta = source_client
            .raw()
            .metadata(&source_dir)
            .await
            .map_err(|e| RtermError::Sftp(format!("无法读取源服务器目录 ({source_dir})：{e}")))?;
        if !meta.is_dir() {
            return Err(RtermError::InvalidInput(format!(
                "源路径不是远端目录：{source_dir}"
            )));
        }

        if source_session_id == target_session_id {
            let src_norm = resolve_remote_for_compare(&source_client, &source_dir).await;
            let dst_norm = resolve_remote_for_compare(&target_client, &target_dir).await;
            if is_remote_subpath(&src_norm, &dst_norm) {
                return Err(RtermError::InvalidInput(
                    "无法将目录传输到自身或其子目录中".to_owned(),
                ));
            }
        }

        let mut stack = vec![(source_dir.clone(), target_dir.clone())];
        let mut dirs_to_create: Vec<String> = Vec::new();
        let mut files: Vec<(String, String)> = Vec::new();
        let mut skipped = 0usize;

        while let Some((cur_src, cur_dst)) = stack.pop() {
            dirs_to_create.push(cur_dst.clone());
            let (_resolved, entries) = source_client.list_dir(&cur_src).await?;
            for entry in entries {
                if entry.is_symlink {
                    skipped += 1;
                    continue;
                }
                let next_dst = join_remote_path(&cur_dst, &entry.name);
                if entry.is_dir {
                    stack.push((entry.full_path, next_dst));
                } else {
                    files.push((entry.full_path, next_dst));
                }
            }
        }

        let mut created_dirs = 0usize;
        for dir in &dirs_to_create {
            target_client.create_dir_all(dir).await?;
            created_dirs += 1;
        }

        let mut queued_files = 0usize;
        for (src_file, dst_file) in files {
            self.enqueue_remote_to_remote(
                source_session_id.clone(),
                target_session_id.clone(),
                source_label.clone(),
                target_label.clone(),
                source_client.clone(),
                target_client.clone(),
                src_file,
                dst_file,
                policy,
                on_progress.clone(),
            )
            .await?;
            queued_files += 1;
        }

        Ok(DirTransferSummary {
            queued_files,
            created_dirs,
            skipped,
        })
    }
}

/// 规范化远端 POSIX 路径（处理重复斜杠、`.` 与 `..`）。
pub fn normalize_remote_path(path: &str) -> String {
    let is_abs = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(&last) = parts.last() {
                    if last != ".." {
                        parts.pop();
                    } else if !is_abs {
                        parts.push("..");
                    }
                } else if !is_abs {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    if is_abs {
        if parts.is_empty() {
            "/".to_owned()
        } else {
            format!("/{}", parts.join("/"))
        }
    } else if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    }
}

/// 判断 `child` 是否等于 `parent` 或位于 `parent` 目录之下（基于规范化 POSIX 路径）。
pub fn is_remote_subpath(parent: &str, child: &str) -> bool {
    let p = normalize_remote_path(parent);
    let c = normalize_remote_path(child);
    if p == c {
        return true;
    }
    if p == "/" {
        return c.starts_with('/');
    }
    c.strip_prefix(&p).is_some_and(|rest| rest.starts_with('/'))
}

/// 提取远端 POSIX 路径的父目录（若为根目录或无父目录则返回 `None`）。
pub fn remote_parent_dir(path: &str) -> Option<String> {
    let norm = normalize_remote_path(path);
    if norm == "/" || norm == "." {
        return None;
    }
    match norm.rfind('/') {
        Some(0) => Some("/".to_owned()),
        Some(idx) => Some(norm[..idx].to_owned()),
        None => None,
    }
}

async fn resolve_remote_for_compare(client: &SftpClient, path: &str) -> String {
    if let Ok(canon) = client.canonicalize(path).await {
        return normalize_remote_path(&canon);
    }
    if let Some(parent) = remote_parent_dir(path)
        && let Ok(parent_canon) = client.canonicalize(&parent).await
        && let Some(name) = Path::new(path).file_name().and_then(|n| n.to_str())
    {
        return normalize_remote_path(&join_remote_path(&parent_canon, name));
    }
    normalize_remote_path(path)
}

/// 拼接远端 POSIX 路径，确保斜杠唯一。
pub fn join_remote_path(dir: &str, name: &str) -> String {
    let d = dir.trim_end_matches('/');
    let n = name.trim_start_matches('/');
    if d.is_empty() {
        format!("/{n}")
    } else {
        format!("{d}/{n}")
    }
}

/// 递归扫描本地目录树并生成远端待创建目录与文件映射（自动跳过符号链接以防循环）。
pub fn collect_local_tree(
    local_root: &Path,
    remote_root: &str,
) -> RtermResult<(Vec<String>, Vec<(PathBuf, String)>, usize)> {
    let mut stack = vec![(local_root.to_path_buf(), remote_root.to_owned())];
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut skipped = 0usize;

    while let Some((cur_local, cur_remote)) = stack.pop() {
        dirs.push(cur_remote.clone());
        let read_dir = std::fs::read_dir(&cur_local).map_err(|e| {
            RtermError::Sftp(format!("无法遍历本地目录 ({})：{e}", cur_local.display()))
        })?;
        let mut entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());

        for item in entries {
            let path = item.path();
            let meta = match std::fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            if meta.file_type().is_symlink() {
                skipped += 1;
                continue;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            let next_remote = join_remote_path(&cur_remote, &name);
            if meta.is_dir() {
                stack.push((path, next_remote));
            } else {
                files.push((path, next_remote));
            }
        }
    }

    Ok((dirs, files, skipped))
}

async fn update_terminal_state<F>(
    progress: &Arc<Mutex<TransferProgress>>,
    status: TransferStatus,
    error: Option<String>,
    cb: &Arc<F>,
) where
    F: Fn(TransferProgress) + Send + Sync + 'static,
{
    let snap = {
        let mut p = progress.lock().await;
        p.status = status;
        p.speed_bps = 0.0;
        p.error = error;
        if status == TransferStatus::Completed {
            p.transferred_bytes = p.total_bytes;
        }
        p.clone()
    };
    cb(snap);
}

async fn wait_if_paused(
    paused: &AtomicBool,
    resume_notify: &Notify,
    cancel: &CancellationToken,
) -> RtermResult<()> {
    while paused.load(Ordering::Relaxed) {
        tokio::select! {
            _ = cancel.cancelled() => return Err(RtermError::Cancelled),
            _ = resume_notify.notified() => {}
        }
    }
    if cancel.is_cancelled() {
        return Err(RtermError::Cancelled);
    }
    Ok(())
}

async fn throttle(limit_bps: &AtomicU64, chunk_len: usize, elapsed: Duration) {
    let limit = limit_bps.load(Ordering::Relaxed);
    if limit == 0 {
        return;
    }
    let expected = Duration::from_secs_f64(chunk_len as f64 / limit as f64);
    if expected > elapsed {
        tokio::time::sleep(expected - elapsed).await;
    }
}

async fn blake3_tail_local(file: &mut LocalFile, end_offset: u64) -> RtermResult<blake3::Hash> {
    let win = end_offset.min(RESUME_HASH_WINDOW);
    let start = end_offset - win;
    file.seek(SeekFrom::Start(start)).await?;
    let mut buf = vec![0u8; win as usize];
    file.read_exact(&mut buf).await?;
    Ok(blake3::hash(&buf))
}

async fn blake3_tail_remote<R>(file: &mut R, end_offset: u64) -> RtermResult<blake3::Hash>
where
    R: AsyncReadExt + AsyncSeekExt + Unpin,
{
    let win = end_offset.min(RESUME_HASH_WINDOW);
    let start = end_offset - win;
    file.seek(SeekFrom::Start(start))
        .await
        .map_err(|e| RtermError::Sftp(format!("远端断点 seek 失败：{e}")))?;
    let mut buf = vec![0u8; win as usize];
    file.read_exact(&mut buf)
        .await
        .map_err(|e| RtermError::Sftp(format!("读取远端校验窗口失败：{e}")))?;
    Ok(blake3::hash(&buf))
}

#[allow(clippy::too_many_arguments)]
async fn run_upload_task<F>(
    client: SftpClient,
    local_path: &Path,
    remote_path: &str,
    total_bytes: u64,
    policy: ConflictPolicy,
    progress: &Arc<Mutex<TransferProgress>>,
    paused: &AtomicBool,
    resume_notify: &Notify,
    cancel: &CancellationToken,
    limit_bps: &AtomicU64,
    cb: &Arc<F>,
) -> RtermResult<()>
where
    F: Fn(TransferProgress) + Send + Sync + 'static,
{
    let mut local = LocalFile::open(local_path).await?;
    let sftp = client.raw();
    let mut offset = 0u64;

    if policy == ConflictPolicy::ResumeOrOverwrite
        && let Ok(rmeta) = sftp.metadata(remote_path).await
    {
        let existing = rmeta.size.unwrap_or(0);
        if existing > 0 && existing < total_bytes {
            if let Ok(mut rf) = sftp.open_with_flags(remote_path, OpenFlags::READ).await {
                if let (Ok(lh), Ok(rh)) = (
                    blake3_tail_local(&mut local, existing).await,
                    blake3_tail_remote(&mut rf, existing).await,
                ) && lh == rh
                {
                    offset = existing;
                }
                let _ = rf.shutdown().await;
            }
        }
    }

    let mut remote = if offset > 0 {
        let mut f = sftp
            .open_with_flags(remote_path, OpenFlags::WRITE | OpenFlags::CREATE)
            .await
            .map_err(|e| RtermError::Sftp(format!("续传打开远端文件失败：{e}")))?;
        f.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| RtermError::Sftp(format!("续传定位远端偏移失败：{e}")))?;
        local.seek(SeekFrom::Start(offset)).await?;
        f
    } else {
        local.seek(SeekFrom::Start(0)).await?;
        sftp.open_with_flags(
            remote_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| RtermError::Sftp(format!("打开远端目标文件失败：{e}")))?
    };

    {
        let mut p = progress.lock().await;
        p.status = TransferStatus::Running;
        p.resumed_from_offset = offset;
        p.transferred_bytes = offset;
        cb(p.clone());
    }

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred = offset;
    let started = Instant::now();
    let mut last_emit = Instant::now();

    loop {
        wait_if_paused(paused, resume_notify, cancel).await?;
        let tick = Instant::now();
        let n = local.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        remote
            .write_all(&buf[..n])
            .await
            .map_err(|e| RtermError::Sftp(format!("写入远端分片失败：{e}")))?;
        transferred += n as u64;
        throttle(limit_bps, n, tick.elapsed()).await;

        if last_emit.elapsed() >= Duration::from_millis(100) || transferred == total_bytes {
            let secs = started.elapsed().as_secs_f64().max(0.001);
            let speed = (transferred - offset) as f64 / secs;
            let snap = {
                let mut p = progress.lock().await;
                p.transferred_bytes = transferred;
                p.speed_bps = speed;
                p.clone()
            };
            cb(snap);
            last_emit = Instant::now();
        }
    }

    remote
        .flush()
        .await
        .map_err(|e| RtermError::Sftp(format!("刷新远端文件失败：{e}")))?;
    remote
        .shutdown()
        .await
        .map_err(|e| RtermError::Sftp(format!("关闭远端文件句柄失败：{e}")))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_download_task<F>(
    client: SftpClient,
    remote_path: &str,
    local_path: &Path,
    total_bytes: u64,
    policy: ConflictPolicy,
    progress: &Arc<Mutex<TransferProgress>>,
    paused: &AtomicBool,
    resume_notify: &Notify,
    cancel: &CancellationToken,
    limit_bps: &AtomicU64,
    cb: &Arc<F>,
) -> RtermResult<()>
where
    F: Fn(TransferProgress) + Send + Sync + 'static,
{
    let sftp = client.raw();
    if let Some(parent) = local_path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }

    let mut remote = sftp
        .open_with_flags(remote_path, OpenFlags::READ)
        .await
        .map_err(|e| RtermError::Sftp(format!("打开远端源文件失败：{e}")))?;

    let mut offset = 0u64;
    if policy == ConflictPolicy::ResumeOrOverwrite
        && let Ok(lmeta) = tokio::fs::metadata(local_path).await
    {
        let existing = lmeta.len();
        if existing > 0 && existing < total_bytes {
            let mut lf = LocalFile::open(local_path).await?;
            if let (Ok(lh), Ok(rh)) = (
                blake3_tail_local(&mut lf, existing).await,
                blake3_tail_remote(&mut remote, existing).await,
            ) && lh == rh
            {
                offset = existing;
            }
        }
    }

    let mut local = if offset > 0 {
        let mut f = LocalOpenOptions::new()
            .write(true)
            .create(true)
            .open(local_path)
            .await?;
        f.seek(SeekFrom::Start(offset)).await?;
        remote
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| RtermError::Sftp(format!("远端下载续传 seek 失败：{e}")))?;
        f
    } else {
        remote
            .seek(SeekFrom::Start(0))
            .await
            .map_err(|e| RtermError::Sftp(format!("远端下载重置偏移失败：{e}")))?;
        LocalOpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(local_path)
            .await?
    };

    {
        let mut p = progress.lock().await;
        p.status = TransferStatus::Running;
        p.resumed_from_offset = offset;
        p.transferred_bytes = offset;
        cb(p.clone());
    }

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred = offset;
    let started = Instant::now();
    let mut last_emit = Instant::now();

    loop {
        wait_if_paused(paused, resume_notify, cancel).await?;
        let tick = Instant::now();
        let n = remote
            .read(&mut buf)
            .await
            .map_err(|e| RtermError::Sftp(format!("读取远端分片失败：{e}")))?;
        if n == 0 {
            break;
        }
        local.write_all(&buf[..n]).await?;
        transferred += n as u64;
        throttle(limit_bps, n, tick.elapsed()).await;

        if last_emit.elapsed() >= Duration::from_millis(100) || transferred == total_bytes {
            let secs = started.elapsed().as_secs_f64().max(0.001);
            let speed = (transferred - offset) as f64 / secs;
            let snap = {
                let mut p = progress.lock().await;
                p.transferred_bytes = transferred;
                p.speed_bps = speed;
                p.clone()
            };
            cb(snap);
            last_emit = Instant::now();
        }
    }

    local.flush().await?;
    let _ = remote.shutdown().await;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_remote_to_remote_task<F>(
    source_client: SftpClient,
    target_client: SftpClient,
    source_path: &str,
    target_path: &str,
    total_bytes: u64,
    source_mode: Option<u32>,
    policy: ConflictPolicy,
    progress: &Arc<Mutex<TransferProgress>>,
    paused: &AtomicBool,
    resume_notify: &Notify,
    cancel: &CancellationToken,
    limit_bps: &AtomicU64,
    cb: &Arc<F>,
) -> RtermResult<()>
where
    F: Fn(TransferProgress) + Send + Sync + 'static,
{
    if let Some(parent) = remote_parent_dir(target_path)
        && parent != "/"
    {
        target_client.create_dir_all(&parent).await?;
    }

    let src_sftp = source_client.raw();
    let dst_sftp = target_client.raw();

    let mut source = src_sftp
        .open_with_flags(source_path, OpenFlags::READ)
        .await
        .map_err(|e| RtermError::Sftp(format!("打开源服务器文件失败 ({source_path})：{e}")))?;

    let mut offset = 0u64;
    if policy == ConflictPolicy::ResumeOrOverwrite
        && let Ok(dst_meta) = dst_sftp.metadata(target_path).await
    {
        let existing = dst_meta.size.unwrap_or(0);
        if existing > 0 && existing < total_bytes {
            if let Ok(mut dst_read) = dst_sftp.open_with_flags(target_path, OpenFlags::READ).await {
                if let (Ok(sh), Ok(dh)) = (
                    blake3_tail_remote(&mut source, existing).await,
                    blake3_tail_remote(&mut dst_read, existing).await,
                ) && sh == dh
                {
                    offset = existing;
                }
                let _ = dst_read.shutdown().await;
            }
        }
    }

    let mut target = if offset > 0 {
        let mut f = dst_sftp
            .open_with_flags(target_path, OpenFlags::WRITE | OpenFlags::CREATE)
            .await
            .map_err(|e| RtermError::Sftp(format!("续传打开目标服务器文件失败 ({target_path})：{e}")))?;
        f.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| RtermError::Sftp(format!("续传定位目标服务器偏移失败：{e}")))?;
        source
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| RtermError::Sftp(format!("续传定位源服务器偏移失败：{e}")))?;
        f
    } else {
        source
            .seek(SeekFrom::Start(0))
            .await
            .map_err(|e| RtermError::Sftp(format!("重置源服务器读取偏移失败：{e}")))?;
        dst_sftp
            .open_with_flags(
                target_path,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| RtermError::Sftp(format!("打开目标服务器文件失败 ({target_path})：{e}")))?
    };

    {
        let mut p = progress.lock().await;
        p.status = TransferStatus::Running;
        p.resumed_from_offset = offset;
        p.transferred_bytes = offset;
        cb(p.clone());
    }

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred = offset;
    let started = Instant::now();
    let mut last_emit = Instant::now();

    loop {
        wait_if_paused(paused, resume_notify, cancel).await?;
        let tick = Instant::now();
        let n = source
            .read(&mut buf)
            .await
            .map_err(|e| RtermError::Sftp(format!("读取源服务器分片失败：{e}")))?;
        if n == 0 {
            break;
        }
        target
            .write_all(&buf[..n])
            .await
            .map_err(|e| RtermError::Sftp(format!("写入目标服务器分片失败：{e}")))?;
        transferred += n as u64;
        throttle(limit_bps, n, tick.elapsed()).await;

        if last_emit.elapsed() >= Duration::from_millis(100) || transferred == total_bytes {
            let secs = started.elapsed().as_secs_f64().max(0.001);
            let speed = (transferred - offset) as f64 / secs;
            let snap = {
                let mut p = progress.lock().await;
                p.transferred_bytes = transferred;
                p.speed_bps = speed;
                p.clone()
            };
            cb(snap);
            last_emit = Instant::now();
        }
    }

    target
        .flush()
        .await
        .map_err(|e| RtermError::Sftp(format!("刷新目标服务器文件失败：{e}")))?;
    target
        .shutdown()
        .await
        .map_err(|e| RtermError::Sftp(format!("关闭目标服务器文件句柄失败：{e}")))?;
    let _ = source.shutdown().await;

    if let Some(mode) = source_mode {
        let _ = target_client.chmod(target_path, mode).await;
    }

    Ok(())
}
