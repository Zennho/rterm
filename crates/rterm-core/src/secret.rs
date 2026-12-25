use std::fmt;
use zeroize::{Zeroize, ZeroizeOnDrop};

/// 敏感字符串容器：离开作用域自动擦除内存，并在 `Debug` 输出中强制脱敏。
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SecretString(String);

impl SecretString {
    /// 从普通字符串创建敏感容器。
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// 显式读取明文引用（仅在加密/鉴权瞬间调用，禁止写入日志）。
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// 判断内容是否为空。
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl From<String> for SecretString {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SecretString {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}
