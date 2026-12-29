pub mod client;
pub mod transfer;

pub use client::{SftpClient, format_mode, list_local_dir, strip_windows_verbatim};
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
}
