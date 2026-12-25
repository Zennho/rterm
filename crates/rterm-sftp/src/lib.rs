pub mod client;
pub mod transfer;

pub use client::{SftpClient, format_mode, list_local_dir};
pub use transfer::TransferManager;

#[cfg(test)]
mod tests {
    use super::*;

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
}
