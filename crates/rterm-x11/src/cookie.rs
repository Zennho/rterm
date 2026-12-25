use std::fs;
use std::path::PathBuf;

use rterm_core::{RtermError, RtermResult};
use zeroize::ZeroizeOnDrop;

/// 加密安全的欺骗 `MIT-MAGIC-COOKIE-1`（16 字节原始数据 + 32 字符小写十六进制）。
#[derive(Clone, ZeroizeOnDrop)]
pub struct SpoofedCookie {
    raw: [u8; 16],
    hex: String,
}

impl SpoofedCookie {
    /// 生成新的 128-bit 随机欺骗 Cookie。
    pub fn generate() -> RtermResult<Self> {
        let mut raw = [0u8; 16];
        getrandom::fill(&mut raw)
            .map_err(|e| RtermError::X11(format!("生成 X11 随机 Cookie 失败：{e}")))?;
        let hex = hex::encode(raw);
        Ok(Self { raw, hex })
    }

    /// 从已知原始字节构造（仅用于测试）。
    pub fn from_raw(raw: [u8; 16]) -> Self {
        Self {
            hex: hex::encode(raw),
            raw,
        }
    }

    /// 原始 16 字节 Cookie。
    pub fn raw(&self) -> &[u8; 16] {
        &self.raw
    }

    /// 用于 `x11-req` 协议字段的十六进制字符串。
    pub fn hex(&self) -> &str {
        &self.hex
    }
}

/// 恒定时间字节比较，避免时序侧信道泄露 Cookie。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// `.Xauthority` 文件单条记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XAuthEntry {
    pub family: u16,
    pub address: Vec<u8>,
    pub number: String,
    pub name: String,
    pub data: Vec<u8>,
}

/// 纯 Rust 解析 X11 `.Xauthority` 二进制格式（大端序长度前缀）。
pub fn parse_xauthority(bytes: &[u8], display_num: Option<&str>) -> Vec<XAuthEntry> {
    let mut pos = 0usize;
    let mut out = Vec::new();

    while pos + 2 <= bytes.len() {
        let family = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]);
        pos += 2;

        let Some(address) = read_xauth_counted(&bytes, &mut pos) else {
            break;
        };
        let Some(number_bytes) = read_xauth_counted(&bytes, &mut pos) else {
            break;
        };
        let Some(name_bytes) = read_xauth_counted(&bytes, &mut pos) else {
            break;
        };
        let Some(data) = read_xauth_counted(&bytes, &mut pos) else {
            break;
        };

        let number = String::from_utf8_lossy(&number_bytes).into_owned();
        let name = String::from_utf8_lossy(&name_bytes).into_owned();

        if let Some(target_num) = display_num
            && !number.is_empty()
            && number != target_num
        {
            continue;
        }

        out.push(XAuthEntry {
            family,
            address,
            number,
            name,
            data,
        });
    }

    out
}

fn read_xauth_counted(bytes: &[u8], pos: &mut usize) -> Option<Vec<u8>> {
    if *pos + 2 > bytes.len() {
        return None;
    }
    let len = u16::from_be_bytes([bytes[*pos], bytes[*pos + 1]]) as usize;
    *pos += 2;
    if *pos + len > bytes.len() {
        return None;
    }
    let slice = bytes[*pos..*pos + len].to_vec();
    *pos += len;
    Some(slice)
}

/// 读取本机 `~/.Xauthority`（或 `XAUTHORITY` 环境变量）中匹配的真实 `MIT-MAGIC-COOKIE-1`。
pub fn load_local_xauthority(display_num: Option<&str>) -> Option<Vec<u8>> {
    let path = std::env::var_os("XAUTHORITY")
        .map(PathBuf::from)
        .or_else(|| dirs_home_xauth())?;
    let bytes = fs::read(path).ok()?;
    let entries = parse_xauthority(&bytes, display_num);
    entries
        .into_iter()
        .find(|e| e.name == "MIT-MAGIC-COOKIE-1" && !e.data.is_empty())
        .map(|e| e.data)
}

fn dirs_home_xauth() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".Xauthority"))
}
