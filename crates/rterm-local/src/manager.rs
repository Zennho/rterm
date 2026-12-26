use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rterm_core::{LocalSessionInfo, RtermError, RtermResult, SessionEvent};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::shells::resolve_shell;

const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
const FLUSH_THRESHOLD_BYTES: usize = 16 * 1024;

/// 单个活跃本地 PTY 会话句柄。
struct ActiveLocalSession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    stop: Arc<AtomicBool>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
}

/// 跨平台本地终端 PTY 管理器（支持 macOS/Linux openpty 与 Windows ConPTY）。
pub struct LocalPtyManager {
    sessions: Arc<RwLock<HashMap<String, Arc<ActiveLocalSession>>>>,
}

impl Default for LocalPtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalPtyManager {
    /// 创建空的本地终端管理器。
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 打开本地 Shell PTY 会话并启动微批读取线程。
    pub async fn open_shell<F, P>(
        &self,
        shell_path: Option<String>,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        on_event: F,
        on_output: P,
    ) -> RtermResult<LocalSessionInfo>
    where
        F: Fn(SessionEvent) + Send + Sync + 'static,
        P: Fn(String, Vec<u8>) + Send + Sync + 'static,
    {
        let (resolved_shell, shell_name) = resolve_shell(shell_path.as_deref());
        let resolved_cwd = cwd
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && PathBuf::from(s).is_dir())
            .or_else(|| dirs::home_dir().map(|p| p.display().to_string()))
            .unwrap_or_else(|| ".".to_owned());
        let init_cols = cols.max(20);
        let init_rows = rows.max(5);

        let shell_for_spawn = resolved_shell.clone();
        let cwd_for_spawn = resolved_cwd.clone();

        let (master, writer, reader, child) = tokio::task::spawn_blocking(move || -> RtermResult<_> {
            let pty_system = native_pty_system();
            let pair = pty_system
                .openpty(PtySize {
                    rows: init_rows,
                    cols: init_cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| RtermError::LocalPty(format!("创建本地 PTY 失败：{e}")))?;

            let mut cmd = CommandBuilder::new(&shell_for_spawn);
            #[cfg(unix)]
            {
                let base = std::path::Path::new(&shell_for_spawn)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                // 对交互式 Unix Shell 传入 -l 以便正确加载用户的 PATH 与环境配置
                if matches!(base.as_str(), "zsh" | "bash" | "fish") {
                    cmd.arg("-l");
                }
            }
            cmd.cwd(&cwd_for_spawn);
            cmd.env("TERM", "xterm-256color");
            cmd.env("COLORTERM", "truecolor");
            cmd.env("RTERM_LOCAL", "1");

            let child = pair
                .slave
                .spawn_command(cmd)
                .map_err(|e| RtermError::LocalPty(format!("启动本地 Shell ({shell_for_spawn}) 失败：{e}")))?;
            // 释放主进程持有的 slave 端，确保子进程退出时 master 读取端能及时收到 EOF/EIO
            drop(pair.slave);

            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|e| RtermError::LocalPty(format!("克隆本地 PTY 读取端失败：{e}")))?;
            let writer = pair
                .master
                .take_writer()
                .map_err(|e| RtermError::LocalPty(format!("获取本地 PTY 写入端失败：{e}")))?;

            Ok((pair.master, writer, reader, child))
        })
        .await
        .map_err(|e| RtermError::LocalPty(format!("启动本地终端任务异常中止：{e}")))??;

        let session_id = Uuid::new_v4().to_string();
        let short_id: String = session_id.chars().take(8).collect();
        let info = LocalSessionInfo {
            session_id: session_id.clone(),
            shell_name,
            shell_path: resolved_shell,
            cwd: resolved_cwd,
            cols: init_cols,
            rows: init_rows,
        };

        let writer_arc = Arc::new(Mutex::new(Some(writer)));
        let stop = Arc::new(AtomicBool::new(false));
        let stop_rx = Arc::clone(&stop);
        let sessions_rx = Arc::clone(&self.sessions);
        let writer_rx = Arc::clone(&writer_arc);
        let sid_rx = session_id.clone();
        let rt_handle = tokio::runtime::Handle::try_current().ok();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let sid_flush = session_id.clone();

        // 独立聚合线程：通过 recv_timeout 确保交互式短输出最多 8ms 必达，同时在大流量输出时合并为 16KB 帧
        let flush_handle = thread::Builder::new()
            .name(format!("rterm-local-tx-{short_id}"))
            .spawn(move || {
                let mut pending: Vec<u8> = Vec::with_capacity(FLUSH_THRESHOLD_BYTES);
                let mut last_flush = Instant::now();
                loop {
                    let wait = if pending.is_empty() {
                        None
                    } else {
                        Some(FLUSH_INTERVAL.saturating_sub(last_flush.elapsed()))
                    };
                    let msg = match wait {
                        None => rx.recv().map(Some).unwrap_or(None),
                        Some(timeout) => match rx.recv_timeout(timeout) {
                            Ok(chunk) => Some(chunk),
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                flush_pending(&sid_flush, &mut pending, &mut last_flush, &on_output);
                                continue;
                            }
                            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => None,
                        },
                    };
                    match msg {
                        Some(chunk) => {
                            if pending.is_empty() {
                                last_flush = Instant::now();
                            }
                            pending.extend_from_slice(&chunk);
                            if pending.len() >= FLUSH_THRESHOLD_BYTES
                                || last_flush.elapsed() >= FLUSH_INTERVAL
                            {
                                flush_pending(&sid_flush, &mut pending, &mut last_flush, &on_output);
                            }
                        }
                        None => {
                            flush_pending(&sid_flush, &mut pending, &mut last_flush, &on_output);
                            break;
                        }
                    }
                }
            })
            .map_err(|e| RtermError::LocalPty(format!("启动本地 PTY 聚合线程失败：{e}")))?;

        let reader_handle = thread::Builder::new()
            .name(format!("rterm-local-rx-{short_id}"))
            .spawn(move || {
                let mut reader = reader;
                let mut buf = [0u8; 4096];
                let mut exit_reason: Option<String> = None;

                while !stop_rx.load(Ordering::SeqCst) {
                    match reader.read(&mut buf) {
                        Ok(0) => {
                            if !stop_rx.load(Ordering::SeqCst) {
                                exit_reason = Some("本地 Shell 已退出".to_owned());
                            }
                            break;
                        }
                        Ok(n) => {
                            if tx.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                        Err(e) => {
                            if !stop_rx.load(Ordering::SeqCst) {
                                // Linux 上 slave 端关闭时通常返回 EIO (raw_os_error = 5)，按正常退出提示
                                let is_eof_io = e.raw_os_error() == Some(5);
                                exit_reason = Some(if is_eof_io {
                                    "本地 Shell 已退出".to_owned()
                                } else {
                                    format!("本地终端读取结束：{e}")
                                });
                            }
                            break;
                        }
                    }
                }

                drop(reader);
                drop(tx);
                let _ = flush_handle.join();

                if let Some(reason) = exit_reason {
                    if let Ok(mut guard) = writer_rx.lock() {
                        *guard = None;
                    }
                    if let Some(handle) = rt_handle {
                        let sid_rm = sid_rx.clone();
                        handle.spawn(async move {
                            sessions_rx.write().await.remove(&sid_rm);
                        });
                    }
                    on_event(SessionEvent::Disconnected {
                        session_id: sid_rx,
                        reason,
                    });
                }
            })
            .map_err(|e| RtermError::LocalPty(format!("启动本地 PTY 读取线程失败：{e}")))?;

        let session = Arc::new(ActiveLocalSession {
            master: Mutex::new(master),
            writer: writer_arc,
            child: Mutex::new(child),
            stop,
            reader_handle: Mutex::new(Some(reader_handle)),
        });

        self.sessions.write().await.insert(session_id, session);
        Ok(info)
    }

    /// 向本地 PTY 写入原始输入字节。
    pub async fn write(&self, session_id: &str, data: Vec<u8>) -> RtermResult<()> {
        if data.is_empty() {
            return Ok(());
        }
        let session = self.get_session(session_id).await?;
        let writer = Arc::clone(&session.writer);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let mut guard = writer
                .lock()
                .map_err(|_| RtermError::LocalPty("本地 PTY 写入锁已损坏".to_owned()))?;
            let w = guard
                .as_mut()
                .ok_or_else(|| RtermError::LocalPty("本地终端会话已关闭".to_owned()))?;
            w.write_all(&data)
                .map_err(|e| RtermError::LocalPty(format!("写入本地终端失败：{e}")))?;
            w.flush()
                .map_err(|e| RtermError::LocalPty(format!("刷新本地终端失败：{e}")))?;
            Ok(())
        })
        .await
        .map_err(|e| RtermError::LocalPty(format!("本地终端写入任务异常中止：{e}")))?
    }

    /// 调整本地 PTY 窗口行列尺寸。
    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) -> RtermResult<()> {
        let session = self.get_session(session_id).await?;
        let next_cols = cols.max(20);
        let next_rows = rows.max(5);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let guard = session
                .master
                .lock()
                .map_err(|_| RtermError::LocalPty("本地 PTY 句柄锁已损坏".to_owned()))?;
            guard
                .resize(PtySize {
                    rows: next_rows,
                    cols: next_cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| RtermError::LocalPty(format!("调整本地终端尺寸失败：{e}")))?;
            Ok(())
        })
        .await
        .map_err(|e| RtermError::LocalPty(format!("调整本地终端尺寸任务异常中止：{e}")))?
    }

    /// 关闭本地终端会话，终止子进程并回收读取线程。
    pub async fn close(&self, session_id: &str) -> RtermResult<()> {
        let Some(session) = self.sessions.write().await.remove(session_id) else {
            return Ok(());
        };
        session.stop.store(true, Ordering::SeqCst);

        tokio::task::spawn_blocking(move || {
            if let Ok(mut w) = session.writer.lock() {
                *w = None;
            }
            if let Ok(mut child) = session.child.lock() {
                let _ = child.kill();
                let _ = child.wait();
            }
            let handle = session
                .reader_handle
                .lock()
                .ok()
                .and_then(|mut g| g.take());
            if let Some(h) = handle {
                let _ = h.join();
            }
        })
        .await
        .map_err(|e| RtermError::LocalPty(format!("关闭本地终端任务异常中止：{e}")))?;
        Ok(())
    }

    async fn get_session(&self, session_id: &str) -> RtermResult<Arc<ActiveLocalSession>> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| RtermError::NotFound(format!("未找到活跃本地终端会话：{session_id}")))
    }
}

fn flush_pending<P>(
    session_id: &str,
    pending: &mut Vec<u8>,
    last_flush: &mut Instant,
    on_output: &P,
) where
    P: Fn(String, Vec<u8>) + Send + Sync + 'static,
{
    if !pending.is_empty() {
        let chunk = std::mem::take(pending);
        on_output(session_id.to_owned(), chunk);
        *last_flush = Instant::now();
    }
}
