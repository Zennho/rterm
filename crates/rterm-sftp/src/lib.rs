pub mod client;
pub mod preview;
pub mod transfer;

pub use client::{SftpClient, format_mode, list_local_dir, strip_windows_verbatim};
pub use preview::{
    HEX_DUMP_BYTES, LARGE_TEXT_SLICE_BYTES, MAX_EDITABLE_TEXT_BYTES, MAX_IMAGE_PREVIEW_BYTES,
    MAX_MEDIA_PREVIEW_BYTES, MAX_PDF_PREVIEW_BYTES, build_remote_preview, classify_by_name,
    encode_base64, format_hex_dump, looks_like_text, sniff_magic_mime,
};
pub use transfer::{
    TransferManager, collect_local_tree, is_remote_subpath, join_remote_path,
    normalize_remote_path, remote_parent_dir,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_windows_verbatim_normalizes_prefixes() {
        assert_eq!(strip_windows_verbatim(r"\\?\C:\Users\demo"), r"C:\Users\demo");
        assert_eq!(strip_windows_verbatim(r"\\?\UNC\server\share\dir"), r"\\server\share\dir");
        assert_eq!(strip_windows_verbatim("/Users/demo"), "/Users/demo");
        assert_eq!(strip_windows_verbatim(r"D:\"), r"D:\");
    }

    #[test]
    fn format_mode_matches_unix_convention() {
        assert_eq!(format_mode(0o755, true, false), "drwxr-xr-x");
        assert_eq!(format_mode(0o640, false, false), "-rw-r-----");
        assert_eq!(format_mode(0o777, false, true), "lrwxrwxrwx");
    }

    #[test]
    fn list_local_dir_sorts_dirs_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("z_dir")).unwrap();
        std::fs::write(dir.path().join("a_file.txt"), b"hi").unwrap();
        let (_root, entries) = list_local_dir(dir.path()).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].name, "z_dir");
        assert_eq!(entries[1].name, "a_file.txt");
    }

    #[test]
    fn collect_local_tree_maps_nested_dirs_and_files() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("sub").join("deep");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(dir.path().join("root.txt"), b"1").unwrap();
        std::fs::write(sub.join("leaf.bin"), b"23").unwrap();

        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(dir.path().join("root.txt"), dir.path().join("link.txt"));
        }

        let (dirs, files, skipped) = collect_local_tree(dir.path(), "/remote/app").unwrap();
        assert!(dirs.contains(&"/remote/app".to_owned()));
        assert!(dirs.contains(&"/remote/app/sub".to_owned()));
        assert!(dirs.contains(&"/remote/app/sub/deep".to_owned()));
        assert_eq!(files.len(), 2);
        let remote_files: Vec<&str> = files.iter().map(|(_, r)| r.as_str()).collect();
        assert!(remote_files.contains(&"/remote/app/root.txt"));
        assert!(remote_files.contains(&"/remote/app/sub/deep/leaf.bin"));
        #[cfg(unix)]
        assert_eq!(skipped, 1);
    }

    #[test]
    fn join_remote_path_handles_slashes() {
        assert_eq!(join_remote_path("/tmp/", "a.txt"), "/tmp/a.txt");
        assert_eq!(join_remote_path("/tmp", "/a.txt"), "/tmp/a.txt");
        assert_eq!(join_remote_path("/", "a.txt"), "/a.txt");
    }

    #[test]
    fn remote_path_helpers_normalize_and_guard_subpaths() {
        assert_eq!(normalize_remote_path("/var/log//nginx/../app/./"), "/var/log/app");
        assert_eq!(normalize_remote_path("/"), "/");
        assert_eq!(normalize_remote_path("a/b/../c"), "a/c");

        assert!(is_remote_subpath("/var/app", "/var/app"));
        assert!(is_remote_subpath("/var/app", "/var/app/sub/file"));
        assert!(!is_remote_subpath("/var/app", "/var/app2/file"));
        assert!(is_remote_subpath("/", "/tmp/a"));

        assert_eq!(remote_parent_dir("/var/log/app.tar.gz"), Some("/var/log".to_owned()));
        assert_eq!(remote_parent_dir("/app.tar.gz"), Some("/".to_owned()));
        assert_eq!(remote_parent_dir("/"), None);
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn format_hex_dump_renders_offset_hex_and_ascii() {
        let dump = format_hex_dump(b"Hello\x00World!1234\x7f", 0x10);
        assert!(dump.starts_with("00000010  48 65 6c 6c 6f 00 57 6f  72 6c 64 21 31 32 33 34  |Hello.World!1234|"));
        assert!(dump.contains("00000020  7f"));
    }

    #[test]
    fn preview_builder_handles_text_svg_magic_and_binary_fallback() {
        use rterm_core::{FilePreviewKind, SftpEntry};
        let make_entry = |name: &str, size: u64| SftpEntry {
            name: name.to_owned(),
            full_path: format!("/tmp/{name}"),
            is_dir: false,
            is_symlink: false,
            size,
            mode: 0o644,
            perms_text: "-rw-r--r--".to_owned(),
            mtime_secs: 0,
        };

        // 1. 常见文本配置文件（无后缀）
        let hosts = b"127.0.0.1 localhost\n";
        let p_hosts = build_remote_preview(&make_entry("hosts", hosts.len() as u64), hosts, false, false, 0);
        assert_eq!(p_hosts.kind, FilePreviewKind::Text);
        assert!(p_hosts.editable);
        assert_eq!(p_hosts.text_content.as_deref(), Some("127.0.0.1 localhost\n"));

        // 2. SVG 兼具文本编辑与 base64 安全预览
        let svg = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>";
        let p_svg = build_remote_preview(&make_entry("logo.svg", svg.len() as u64), svg, false, false, 0);
        assert_eq!(p_svg.kind, FilePreviewKind::Text);
        assert_eq!(p_svg.mime, "image/svg+xml");
        assert!(p_svg.editable);
        assert!(p_svg.binary_base64.is_some());

        // 3. 无后缀 PNG 魔数识别（完整读取才作为图片，截断时回退 Hex Dump）
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let p_png = build_remote_preview(&make_entry("blob", png.len() as u64), png, false, false, 0);
        assert_eq!(p_png.kind, FilePreviewKind::Image);
        assert_eq!(p_png.mime, "image/png");
        assert!(!p_png.editable);
        assert!(p_png.binary_base64.is_some());

        let p_png_trunc = build_remote_preview(&make_entry("blob", 999999), png, true, false, 0);
        assert_eq!(p_png_trunc.kind, FilePreviewKind::Binary);
        assert!(p_png_trunc.hex_dump.is_some());

        // 4. 含 NUL 字节的伪 .txt 自动降级为 Hex Dump
        let fake_txt = b"abc\x00def\x00\x01\x02";
        let p_bin = build_remote_preview(&make_entry("fake.txt", fake_txt.len() as u64), fake_txt, false, false, 0);
        assert_eq!(p_bin.kind, FilePreviewKind::Binary);
        assert!(!p_bin.editable);
        assert!(p_bin.hex_dump.is_some());
    }
}
