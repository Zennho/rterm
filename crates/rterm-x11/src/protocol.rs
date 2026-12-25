use rterm_core::{RtermError, RtermResult};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::cookie::constant_time_eq;

/// X11 Setup 报文最大允许长度（防御恶意大报文内存放大）。
pub const MAX_X11_SETUP_BYTES: usize = 4096;

/// 计算 4 字节对齐填充后的长度。
#[inline]
fn pad4(len: usize) -> usize {
    (len + 3) & !3
}

/// 根据字节序读取 16 位无符号整数。
#[inline]
fn read_u16(order: u8, b: &[u8]) -> RtermResult<u16> {
    let arr: [u8; 2] = b
        .try_into()
        .map_err(|_| RtermError::X11("X11 Setup 报文截断".to_owned()))?;
    match order {
        b'B' => Ok(u16::from_be_bytes(arr)),
        b'l' => Ok(u16::from_le_bytes(arr)),
        _ => Err(RtermError::X11(format!("不支持的 X11 字节序标志：0x{order:02x}"))),
    }
}

/// 根据字节序写入 16 位无符号整数。
#[inline]
fn write_u16(order: u8, val: u16) -> [u8; 2] {
    if order == b'B' {
        val.to_be_bytes()
    } else {
        val.to_le_bytes()
    }
}

/// 从异步流精确读取完整的 X11 Connection Setup 报文。
pub async fn read_x11_setup_packet<R: AsyncRead + Unpin>(reader: &mut R) -> RtermResult<Vec<u8>> {
    let mut header = [0u8; 12];
    reader
        .read_exact(&mut header)
        .await
        .map_err(|e| RtermError::X11(format!("读取 X11 Setup 头失败：{e}")))?;

    let order = header[0];
    let proto_name_len = read_u16(order, &header[6..8])? as usize;
    let proto_data_len = read_u16(order, &header[8..10])? as usize;
    let body_len = pad4(proto_name_len) + pad4(proto_data_len);
    let total_len = 12 + body_len;

    if total_len > MAX_X11_SETUP_BYTES {
        return Err(RtermError::X11(format!(
            "X11 Setup 报文过大（{total_len} > {MAX_X11_SETUP_BYTES}）"
        )));
    }

    let mut packet = vec![0u8; total_len];
    packet[..12].copy_from_slice(&header);
    if body_len > 0 {
        reader
            .read_exact(&mut packet[12..])
            .await
            .map_err(|e| RtermError::X11(format!("读取 X11 Setup 载荷失败：{e}")))?;
    }
    Ok(packet)
}

/// 校验首个 X11 Connection Setup 报文中的欺骗 Cookie，并替换为本机真实 Cookie。
///
/// 若报文末尾附带额外的后续 X11 请求字节，会原样保留在输出缓冲区尾部。
pub fn rewrite_x11_setup_packet(
    raw: &[u8],
    expected_fake_cookie: &[u8],
    real_cookie: Option<&[u8]>,
) -> RtermResult<Vec<u8>> {
    if raw.len() < 12 {
        return Err(RtermError::X11("X11 Setup 报文长度不足 12 字节".to_owned()));
    }

    let order = raw[0];
    let proto_name_len = read_u16(order, &raw[6..8])? as usize;
    let proto_data_len = read_u16(order, &raw[8..10])? as usize;
    let padded_name = pad4(proto_name_len);
    let padded_data = pad4(proto_data_len);
    let setup_end = 12 + padded_name + padded_data;

    if raw.len() < setup_end {
        return Err(RtermError::X11("X11 Setup 报文认证字段不完整".to_owned()));
    }

    let proto_name = &raw[12..12 + proto_name_len];
    let proto_data_start = 12 + padded_name;
    let proto_data = &raw[proto_data_start..proto_data_start + proto_data_len];

    if proto_name != b"MIT-MAGIC-COOKIE-1" || !constant_time_eq(proto_data, expected_fake_cookie) {
        return Err(RtermError::X11(
            "X11 欺骗 Cookie 校验失败，已拒绝非授权连接".to_owned(),
        ));
    }

    let (new_name, new_data): (&[u8], &[u8]) = match real_cookie {
        Some(cookie) if !cookie.is_empty() => (b"MIT-MAGIC-COOKIE-1", cookie),
        _ => (&[], &[]),
    };

    let new_padded_name = pad4(new_name.len());
    let new_padded_data = pad4(new_data.len());
    let tail = &raw[setup_end..];

    let mut out = Vec::with_capacity(12 + new_padded_name + new_padded_data + tail.len());
    out.extend_from_slice(&raw[..6]);
    out.extend_from_slice(&write_u16(order, new_name.len() as u16));
    out.extend_from_slice(&write_u16(order, new_data.len() as u16));
    out.extend_from_slice(&raw[10..12]);

    out.extend_from_slice(new_name);
    out.resize(out.len() + (new_padded_name - new_name.len()), 0);

    out.extend_from_slice(new_data);
    out.resize(out.len() + (new_padded_data - new_data.len()), 0);

    out.extend_from_slice(tail);
    Ok(out)
}
