use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use rterm_core::{
    RtermError, RtermResult, SerialDataBits, SerialFlowControl, SerialParity, SerialProfile,
    SerialSessionInfo, SerialStopBits, SessionEvent,
};
use serialport::{DataBits, FlowControl, Parity, SerialPort, StopBits};
use tokio::sync::RwLock;
use uuid::Uuid;

const READ_TIMEOUT: Duration = Duration::from_millis(15);
const FLUSH_INTERVAL: Duration = Duration::from_millis(8);
const FLUSH_THRESHOLD_BYTES: usize = 16 * 1024;
const MIN_BREAK_MS: u64 = 50;
const MAX_BREAK_MS: u64 = 2000;

/// 单个活跃串口会话的运行态句柄。
struct ActiveSerialSession {
    info: Mutex<SerialSessionInfo>,
    /// 使用 `Option` 包装，断开时显式置 `None` 以立即释放操作系统端口句柄。
    writer: Arc<Mutex<Option<Box<dyn SerialPort>>>>,
    stop: Arc<AtomicBool>,
    reader_handle: Mutex<Option<JoinHandle<()>>>,
}

/// 跨平台串口会话管理器，支持微批读取、实时参数调节与安全释放。
pub struct SerialManager {
    sessions: Arc<RwLock<HashMap<String, Arc<ActiveSerialSession>>>>,
}

impl Default for SerialManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SerialManager {
    /// 创建空的串口会话管理器。
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 打开指定串口并启动后台微批读取线程。
    pub async fn open_port<F, P>(
        &self,
        config: SerialProfile,
        profile_id: Option<String>,
        on_event: F,
        on_output: P,
    ) -> RtermResult<SerialSessionInfo>
    where
        F: Fn(SessionEvent) + Send + Sync + 'static,
        P: Fn(String, Vec<u8>) + Send + Sync + 'static,
    {
        let port_name = config.port_name.trim().to_owned();
        if port_name.is_empty() {
            return Err(RtermError::InvalidInput("串口设备路径不能为空".to_owned()));
        }
        if config.baud_rate == 0 {
            return Err(RtermError::InvalidInput("波特率必须大于 0".to_owned()));
        }

        let open_name = port_name.clone();
        let baud_rate = config.baud_rate;
        let data_bits = to_serial_data_bits(config.data_bits);
        let parity = to_serial_parity(config.parity);
        let stop_bits = to_serial_stop_bits(config.stop_bits);
        let flow_control = to_serial_flow_control(config.flow_control);
        let init_dtr = config.dtr;
        let init_rts = config.rts;

        let (reader, writer) = tokio::task::spawn_blocking(move || -> RtermResult<_> {
            let build = |rate: u32| {
                serialport::new(&open_name, rate)
                    .data_bits(data_bits)
                    .parity(parity)
                    .stop_bits(stop_bits)
                    .flow_control(flow_control)
                    .timeout(READ_TIMEOUT)
                    .open()
            };
            let mut port = match build(baud_rate) {
                Ok(p) => p,
                // macOS 伪终端（如 socat / posix_openpt 生成的 /dev/ttys*）不支持 IOSSIOSPEED ioctl，需以 baud_rate=0 跳过
                #[cfg(any(target_os = "macos", target_os = "ios"))]
                Err(e) if e.description.contains("Not a typewriter") => {
                    tracing::debug!(
                        "目标串口不支持 IOSSIOSPEED（可能为伪终端），回退以 baud_rate=0 打开 ({open_name})"
                    );
                    build(0).map_err(|e2| format_open_error(&open_name, e2))?
                }
                Err(e) => return Err(format_open_error(&open_name, e)),
            };

            // 虚拟串口、PTY 或部分蓝牙驱动不支持 modem 控制线，初始化失败时仅记录调试日志
            if let Err(e) = port.write_data_terminal_ready(init_dtr) {
                tracing::debug!("初始化 DTR 信号失败 ({open_name})：{e}");
            }
            if let Err(e) = port.write_request_to_send(init_rts) {
                tracing::debug!("初始化 RTS 信号失败 ({open_name})：{e}");
            }

            let reader = port
                .try_clone()
                .map_err(|e| RtermError::Serial(format!("克隆串口读取句柄失败 ({open_name})：{e}")))?;
            Ok((reader, port))
        })
        .await
        .map_err(|e| RtermError::Serial(format!("打开串口任务异常中止：{e}")))??;

        let session_id = Uuid::new_v4().to_string();
        let short_id: String = session_id.chars().take(8).collect();
        let display_name = if config.name.trim().is_empty() {
            port_name.clone()
        } else {
            config.name.trim().to_owned()
        };

        let info = SerialSessionInfo {
            session_id: session_id.clone(),
            profile_id,
            name: display_name,
            port_name: port_name.clone(),
            baud_rate: config.baud_rate,
            data_bits: config.data_bits,
            parity: config.parity,
            stop_bits: config.stop_bits,
            flow_control: config.flow_control,
            dtr: config.dtr,
            rts: config.rts,
            local_echo: config.local_echo,
            line_ending: config.line_ending,
            hex_display: config.hex_display,
        };

        let writer_arc = Arc::new(Mutex::new(Some(writer)));
        let stop = Arc::new(AtomicBool::new(false));
        let stop_rx = Arc::clone(&stop);
        let sessions_rx = Arc::clone(&self.sessions);
        let writer_rx = Arc::clone(&writer_arc);
        let sid_rx = session_id.clone();
        let rt_handle = tokio::runtime::Handle::try_current().ok();

        let reader_handle = thread::Builder::new()
            .name(format!("rterm-serial-rx-{short_id}"))
            .spawn(move || {
                let mut reader = reader;
                let mut buf = [0u8; 4096];
                let mut pending: Vec<u8> = Vec::with_capacity(FLUSH_THRESHOLD_BYTES);
                let mut last_flush = Instant::now();
                let mut disconnect_reason: Option<String> = None;

                while !stop_rx.load(Ordering::SeqCst) {
                    match reader.read(&mut buf) {
                        Ok(0) => {
                            flush_pending(&sid_rx, &mut pending, &mut last_flush, &on_output);
                            thread::sleep(Duration::from_millis(5));
                        }
                        Ok(n) => {
                            pending.extend_from_slice(&buf[..n]);
                            if pending.len() >= FLUSH_THRESHOLD_BYTES
                                || last_flush.elapsed() >= FLUSH_INTERVAL
                            {
                                flush_pending(&sid_rx, &mut pending, &mut last_flush, &on_output);
                            }
                        }
                        Err(e)
                            if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::Interrupted) =>
                        {
                            flush_pending(&sid_rx, &mut pending, &mut last_flush, &on_output);
                        }
                        Err(e) => {
                            flush_pending(&sid_rx, &mut pending, &mut last_flush, &on_output);
                            if !stop_rx.load(Ordering::SeqCst) {
                                disconnect_reason = Some(format!("串口读取中断：{e}"));
                            }
                            break;
                        }
                    }
                }

                flush_pending(&sid_rx, &mut pending, &mut last_flush, &on_output);
                drop(reader);

                if let Some(reason) = disconnect_reason {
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
            .map_err(|e| RtermError::Serial(format!("启动串口读取线程失败：{e}")))?;

        let session = Arc::new(ActiveSerialSession {
            info: Mutex::new(info.clone()),
            writer: writer_arc,
            stop,
            reader_handle: Mutex::new(Some(reader_handle)),
        });

        self.sessions.write().await.insert(session_id, session);
        Ok(info)
    }

    /// 向指定活跃串口写入原始字节并刷新缓冲区。
    pub async fn write(&self, session_id: &str, data: Vec<u8>) -> RtermResult<()> {
        if data.is_empty() {
            return Ok(());
        }
        let session = self.get_session(session_id).await?;
        let writer = Arc::clone(&session.writer);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let mut guard = writer
                .lock()
                .map_err(|_| RtermError::Serial("串口写入锁已损坏".to_owned()))?;
            let port = guard
                .as_mut()
                .ok_or_else(|| RtermError::Serial("串口连接已关闭".to_owned()))?;
            // serialport 底层无用户态缓冲，write_all 已直接写入驱动；不调用 flush/tcdrain 以避免硬件流控或伪终端场景下永久阻塞
            port.write_all(&data)
                .map_err(|e| RtermError::Serial(format!("写入串口失败：{e}")))?;
            Ok(())
        })
        .await
        .map_err(|e| RtermError::Serial(format!("串口写入任务异常中止：{e}")))?
    }

    /// 动态切换串口 DTR / RTS 控制信号，并返回最新状态。
    pub async fn set_signals(
        &self,
        session_id: &str,
        dtr: Option<bool>,
        rts: Option<bool>,
    ) -> RtermResult<(bool, bool)> {
        let session = self.get_session(session_id).await?;
        let writer = Arc::clone(&session.writer);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let mut guard = writer
                .lock()
                .map_err(|_| RtermError::Serial("串口写入锁已损坏".to_owned()))?;
            let port = guard
                .as_mut()
                .ok_or_else(|| RtermError::Serial("串口连接已关闭".to_owned()))?;
            if let Some(level) = dtr {
                port.write_data_terminal_ready(level)
                    .map_err(|e| RtermError::Serial(format!("设置 DTR 信号失败：{e}")))?;
            }
            if let Some(level) = rts {
                port.write_request_to_send(level)
                    .map_err(|e| RtermError::Serial(format!("设置 RTS 信号失败：{e}")))?;
            }
            Ok(())
        })
        .await
        .map_err(|e| RtermError::Serial(format!("设置串口信号任务异常中止：{e}")))??;

        let mut info = session
            .info
            .lock()
            .map_err(|_| RtermError::Serial("串口状态锁已损坏".to_owned()))?;
        if let Some(level) = dtr {
            info.dtr = level;
        }
        if let Some(level) = rts {
            info.rts = level;
        }
        Ok((info.dtr, info.rts))
    }

    /// 向串口发送持续指定毫秒数的 Break 中断信号（限幅 `50..=2000ms`）。
    pub async fn send_break(&self, session_id: &str, duration_ms: u64) -> RtermResult<()> {
        let clamped_ms = duration_ms.clamp(MIN_BREAK_MS, MAX_BREAK_MS);
        let session = self.get_session(session_id).await?;
        let writer = Arc::clone(&session.writer);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let mut guard = writer
                .lock()
                .map_err(|_| RtermError::Serial("串口写入锁已损坏".to_owned()))?;
            let port = guard
                .as_mut()
                .ok_or_else(|| RtermError::Serial("串口连接已关闭".to_owned()))?;
            port.set_break()
                .map_err(|e| RtermError::Serial(format!("拉起 Break 信号失败：{e}")))?;
            thread::sleep(Duration::from_millis(clamped_ms));
            port.clear_break()
                .map_err(|e| RtermError::Serial(format!("释放 Break 信号失败：{e}")))?;
            Ok(())
        })
        .await
        .map_err(|e| RtermError::Serial(format!("发送 Break 信号任务异常中止：{e}")))?
    }

    /// 在不断开会话的情况下热切换波特率。
    pub async fn set_baud_rate(&self, session_id: &str, baud_rate: u32) -> RtermResult<()> {
        if baud_rate == 0 {
            return Err(RtermError::InvalidInput("波特率必须大于 0".to_owned()));
        }
        let session = self.get_session(session_id).await?;
        let writer = Arc::clone(&session.writer);
        tokio::task::spawn_blocking(move || -> RtermResult<()> {
            let mut guard = writer
                .lock()
                .map_err(|_| RtermError::Serial("串口写入锁已损坏".to_owned()))?;
            let port = guard
                .as_mut()
                .ok_or_else(|| RtermError::Serial("串口连接已关闭".to_owned()))?;
            port.set_baud_rate(baud_rate)
                .map_err(|e| RtermError::Serial(format!("切换波特率失败：{e}")))?;
            Ok(())
        })
        .await
        .map_err(|e| RtermError::Serial(format!("切换波特率任务异常中止：{e}")))??;

        let mut info = session
            .info
            .lock()
            .map_err(|_| RtermError::Serial("串口状态锁已损坏".to_owned()))?;
        info.baud_rate = baud_rate;
        Ok(())
    }

    /// 断开串口连接、等待读取线程退出并彻底释放操作系统句柄。
    pub async fn disconnect(&self, session_id: &str) -> RtermResult<()> {
        let Some(session) = self.sessions.write().await.remove(session_id) else {
            return Ok(());
        };
        session.stop.store(true, Ordering::SeqCst);

        tokio::task::spawn_blocking(move || {
            let handle = session
                .reader_handle
                .lock()
                .ok()
                .and_then(|mut g| g.take());
            if let Some(h) = handle {
                let _ = h.join();
            }
            if let Ok(mut w) = session.writer.lock() {
                *w = None;
            }
        })
        .await
        .map_err(|e| RtermError::Serial(format!("关闭串口任务异常中止：{e}")))?;
        Ok(())
    }

    async fn get_session(&self, session_id: &str) -> RtermResult<Arc<ActiveSerialSession>> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| RtermError::NotFound(format!("未找到活跃串口会话：{session_id}")))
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

fn format_open_error(port_name: &str, err: serialport::Error) -> RtermError {
    let hint = match err.kind {
        serialport::ErrorKind::NoDevice => "（请检查设备是否已连接或路径是否正确）",
        serialport::ErrorKind::Io(ErrorKind::PermissionDenied) => {
            "（权限不足，Linux 请将用户加入 dialout/uucp 组）"
        }
        serialport::ErrorKind::Io(ErrorKind::AddrInUse) => "（端口可能已被其他程序占用）",
        _ => "",
    };
    RtermError::Serial(format!("打开串口 {port_name} 失败：{err}{hint}"))
}

fn to_serial_data_bits(v: SerialDataBits) -> DataBits {
    match v {
        SerialDataBits::Five => DataBits::Five,
        SerialDataBits::Six => DataBits::Six,
        SerialDataBits::Seven => DataBits::Seven,
        SerialDataBits::Eight => DataBits::Eight,
    }
}

fn to_serial_parity(v: SerialParity) -> Parity {
    match v {
        SerialParity::None => Parity::None,
        SerialParity::Odd => Parity::Odd,
        SerialParity::Even => Parity::Even,
    }
}

fn to_serial_stop_bits(v: SerialStopBits) -> StopBits {
    match v {
        SerialStopBits::One => StopBits::One,
        SerialStopBits::Two => StopBits::Two,
    }
}

fn to_serial_flow_control(v: SerialFlowControl) -> FlowControl {
    match v {
        SerialFlowControl::None => FlowControl::None,
        SerialFlowControl::Software => FlowControl::Software,
        SerialFlowControl::Hardware => FlowControl::Hardware,
    }
}
