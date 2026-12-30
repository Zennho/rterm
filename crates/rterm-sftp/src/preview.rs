use rterm_core::{FilePreviewKind, RemoteFilePreview, SftpEntry};

/// 可直接在线编辑的文本文件上限（2 MiB）。
pub const MAX_EDITABLE_TEXT_BYTES: u64 = 2 * 1024 * 1024;
/// 大文本文件首/尾预览切片大小（256 KiB）。
pub const LARGE_TEXT_SLICE_BYTES: u64 = 256 * 1024;
/// 图片在线预览上限（15 MiB）。
pub const MAX_IMAGE_PREVIEW_BYTES: u64 = 15 * 1024 * 1024;
/// PDF 在线预览上限（20 MiB）。
pub const MAX_PDF_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;
/// 音视频在线预览上限（25 MiB）。
pub const MAX_MEDIA_PREVIEW_BYTES: u64 = 25 * 1024 * 1024;
/// 未知二进制文件十六进制预览采样上限（4 KiB）。
pub const HEX_DUMP_BYTES: usize = 4 * 1024;

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// 零依赖标准 RFC 4648 Base64 编码器。
pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// 将字节切片格式化为带偏移量与 ASCII 对照的 16 字节/行 Hex Dump。
pub fn format_hex_dump(bytes: &[u8], base_offset: u64) -> String {
    let capped = &bytes[..bytes.len().min(HEX_DUMP_BYTES)];
    let mut out = String::new();
    for (row, chunk) in capped.chunks(16).enumerate() {
        let off = base_offset + (row as u64) * 16;
        out.push_str(&format!("{off:08x}  "));
        for i in 0..16 {
            if i < chunk.len() {
                out.push_str(&format!("{:02x} ", chunk[i]));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            let ch = if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push('|');
        if (row + 1) * 16 < capped.len() {
            out.push('\n');
        }
    }
    out
}

/// 根据文件名（含扩展名与常见无后缀配置名）判断预设预览类型、MIME 与大小上限。
pub fn classify_by_name(name: &str) -> (FilePreviewKind, &'static str, u64) {
    let lower = name.to_ascii_lowercase();
    let ext = lower
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map(|(_, e)| e)
        .unwrap_or("");

    match ext {
        // 图片
        "png" => (FilePreviewKind::Image, "image/png", MAX_IMAGE_PREVIEW_BYTES),
        "jpg" | "jpeg" => (FilePreviewKind::Image, "image/jpeg", MAX_IMAGE_PREVIEW_BYTES),
        "gif" => (FilePreviewKind::Image, "image/gif", MAX_IMAGE_PREVIEW_BYTES),
        "webp" => (FilePreviewKind::Image, "image/webp", MAX_IMAGE_PREVIEW_BYTES),
        "bmp" => (FilePreviewKind::Image, "image/bmp", MAX_IMAGE_PREVIEW_BYTES),
        "ico" => (FilePreviewKind::Image, "image/x-icon", MAX_IMAGE_PREVIEW_BYTES),
        "avif" => (FilePreviewKind::Image, "image/avif", MAX_IMAGE_PREVIEW_BYTES),
        // SVG 兼具文本可编辑性与图片预览能力，前端以 data URI 安全渲染并允许切换源码
        "svg" => (FilePreviewKind::Text, "image/svg+xml", MAX_EDITABLE_TEXT_BYTES),
        // PDF
        "pdf" => (FilePreviewKind::Pdf, "application/pdf", MAX_PDF_PREVIEW_BYTES),
        // 音频
        "mp3" => (FilePreviewKind::Audio, "audio/mpeg", MAX_MEDIA_PREVIEW_BYTES),
        "wav" => (FilePreviewKind::Audio, "audio/wav", MAX_MEDIA_PREVIEW_BYTES),
        "ogg" | "oga" => (FilePreviewKind::Audio, "audio/ogg", MAX_MEDIA_PREVIEW_BYTES),
        "flac" => (FilePreviewKind::Audio, "audio/flac", MAX_MEDIA_PREVIEW_BYTES),
        "m4a" | "aac" => (FilePreviewKind::Audio, "audio/mp4", MAX_MEDIA_PREVIEW_BYTES),
        "opus" => (FilePreviewKind::Audio, "audio/opus", MAX_MEDIA_PREVIEW_BYTES),
        // 视频
        "mp4" | "m4v" => (FilePreviewKind::Video, "video/mp4", MAX_MEDIA_PREVIEW_BYTES),
        "webm" => (FilePreviewKind::Video, "video/webm", MAX_MEDIA_PREVIEW_BYTES),
        "mov" => (FilePreviewKind::Video, "video/quicktime", MAX_MEDIA_PREVIEW_BYTES),
        // 常见文本 / 代码 / 配置 / 日志
        "md" | "markdown" => (FilePreviewKind::Text, "text/markdown", MAX_EDITABLE_TEXT_BYTES),
        "json" | "jsonl" | "ndjson" => (FilePreviewKind::Text, "application/json", MAX_EDITABLE_TEXT_BYTES),
        "html" | "htm" => (FilePreviewKind::Text, "text/html", MAX_EDITABLE_TEXT_BYTES),
        "csv" => (FilePreviewKind::Text, "text/csv", MAX_EDITABLE_TEXT_BYTES),
        "tsv" => (FilePreviewKind::Text, "text/tab-separated-values", MAX_EDITABLE_TEXT_BYTES),
        "xml" | "plist" => (FilePreviewKind::Text, "application/xml", MAX_EDITABLE_TEXT_BYTES),
        "yaml" | "yml" => (FilePreviewKind::Text, "text/yaml", MAX_EDITABLE_TEXT_BYTES),
        "toml" | "ini" | "cfg" | "conf" | "env" | "properties" | "service" | "socket"
        | "timer" | "target" | "nginx" | "htaccess" => {
            (FilePreviewKind::Text, "text/plain", MAX_EDITABLE_TEXT_BYTES)
        }
        "txt" | "log" | "out" | "err" | "pid" | "lock" | "css" | "scss" | "less" | "js"
        | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "py" | "rs" | "go" | "java" | "kt" | "c"
        | "h" | "cpp" | "hpp" | "cc" | "cs" | "php" | "rb" | "sh" | "bash" | "zsh" | "fish"
        | "ps1" | "bat" | "sql" | "graphql" | "proto" | "diff" | "patch" | "vue" | "svelte"
        | "lua" | "perl" | "pl" | "r" | "swift" | "zig" | "cmake" | "mk" | "tf" | "hcl" => {
            (FilePreviewKind::Text, "text/plain", MAX_EDITABLE_TEXT_BYTES)
        }
        // 明确已知的归档 / 可执行 / 数据库二进制格式
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "zst" | "exe" | "dll"
        | "so" | "dylib" | "bin" | "o" | "a" | "class" | "pyc" | "wasm" | "sqlite" | "db"
        | "deb" | "rpm" | "dmg" | "iso" | "img" | "whl" | "jar" | "apk" => {
            (FilePreviewKind::Binary, "application/octet-stream", HEX_DUMP_BYTES as u64)
        }
        _ => {
            // 无后缀或 dotfiles（Dockerfile, Makefile, .bashrc, hosts 等）按未知待探测处理
            (FilePreviewKind::Text, "text/plain", MAX_EDITABLE_TEXT_BYTES)
        }
    }
}

/// 根据文件魔数校验真实 MIME（避免扩展名错误导致预览异常）。
pub fn sniff_magic_mime(bytes: &[u8]) -> Option<(FilePreviewKind, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some((FilePreviewKind::Image, "image/png"));
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some((FilePreviewKind::Image, "image/jpeg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some((FilePreviewKind::Image, "image/gif"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some((FilePreviewKind::Image, "image/webp"));
    }
    if bytes.starts_with(b"%PDF-") {
        return Some((FilePreviewKind::Pdf, "application/pdf"));
    }
    None
}

/// 判断字节切片是否大概率为人类可读文本（允许 UTF-8 多字节字符与常见空白控制符）。
pub fn looks_like_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return false;
    }
    // 即使末尾因切片截断出现半个 UTF-8 字符，也仅统计合法主体部分
    let valid_len = match std::str::from_utf8(sample) {
        Ok(_) => sample.len(),
        Err(e) => {
            if e.error_len().is_some() {
                // 存在非法 UTF-8 字节，检查控制字符占比
                let ctrl = sample
                    .iter()
                    .filter(|&&b| b < 0x09 || (0x0e..0x20).contains(&b))
                    .count();
                return ctrl * 20 < sample.len();
            }
            e.valid_up_to()
        }
    };
    let text = &sample[..valid_len];
    let bad_ctrl = text
        .iter()
        .filter(|&&b| b < 0x09 || (0x0e..0x20).contains(&b))
        .count();
    bad_ctrl * 32 <= text.len().max(1)
}

/// 从已读取的远端字节构建结构化 `RemoteFilePreview`。
pub fn build_remote_preview(
    entry: &SftpEntry,
    bytes: &[u8],
    truncated: bool,
    from_tail: bool,
    base_offset: u64,
) -> RemoteFilePreview {
    let (mut kind, mut mime, _) = classify_by_name(&entry.name);

    // 若扩展名未明确指向音视频或二进制，结合魔数修正真实类型（截断切片不渲染损坏媒体）
    if !truncated
        && matches!(kind, FilePreviewKind::Text)
        && let Some((mk, mm)) = sniff_magic_mime(bytes)
    {
        kind = mk;
        mime = mm;
    }

    let is_svg = mime == "image/svg+xml";

    // 若按文本探测但实际包含大量 NUL / 二进制控制字节，则自动回退为二进制 Hex Dump 预览
    if kind == FilePreviewKind::Text && !looks_like_text(bytes) {
        kind = FilePreviewKind::Binary;
        mime = "application/octet-stream";
    }

    let (editable, text_content, binary_base64, hex_dump) = match kind {
        FilePreviewKind::Text => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            // SVG 允许切源码编辑；仅在完整读取且未超过编辑上限时允许直接保存回远端
            let can_edit = !truncated && !from_tail && entry.size <= MAX_EDITABLE_TEXT_BYTES;
            let b64 = if is_svg && !truncated {
                Some(encode_base64(bytes))
            } else {
                None
            };
            (can_edit, Some(text), b64, None)
        }
        FilePreviewKind::Image | FilePreviewKind::Pdf | FilePreviewKind::Audio | FilePreviewKind::Video => {
            (false, None, Some(encode_base64(bytes)), None)
        }
        FilePreviewKind::Binary => (
            false,
            None,
            None,
            Some(format_hex_dump(bytes, base_offset)),
        ),
        FilePreviewKind::TooLarge => (false, None, None, None),
    };

    RemoteFilePreview {
        path: entry.full_path.clone(),
        name: entry.name.clone(),
        size: entry.size,
        mode: entry.mode,
        perms_text: entry.perms_text.clone(),
        mtime_secs: entry.mtime_secs,
        mime: mime.to_owned(),
        kind,
        truncated,
        from_tail,
        editable,
        read_bytes: bytes.len() as u64,
        text_content,
        binary_base64,
        hex_dump,
    }
}
