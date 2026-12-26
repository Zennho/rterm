use serde::Serialize;
use thiserror::Error;

/// rterm 全局统一错误类型，直接支持通过 Tauri IPC 序列化给前端。
#[derive(Debug, Error)]
pub enum RtermError {
    #[error("I/O 错误：{0}")]
    Io(#[from] std::io::Error),

    #[error("配置读写错误：{0}")]
    Config(String),

    #[error("凭据存储错误：{0}")]
    Keyring(String),

    #[error("服务器 HostKey 校验失败：{0}")]
    HostKey(String),

    #[error("SSH 认证失败：{0}")]
    Auth(String),

    #[error("SSH 会话错误：{0}")]
    Ssh(String),

    #[error("X11 转发错误：{0}")]
    X11(String),

    #[error("SFTP 传输错误：{0}")]
    Sftp(String),

    #[error("性能监控错误：{0}")]
    Monitor(String),

    #[error("端口转发错误：{0}")]
    Tunnel(String),

    #[error("串口错误：{0}")]
    Serial(String),

    #[error("本地终端错误：{0}")]
    LocalPty(String),

    #[error("操作已取消")]
    Cancelled,

    #[error("目标不存在：{0}")]
    NotFound(String),

    #[error("参数无效：{0}")]
    InvalidInput(String),
}

impl Serialize for RtermError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type RtermResult<T> = Result<T, RtermError>;
