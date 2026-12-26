pub mod manager;
pub mod shells;

pub use manager::LocalPtyManager;
pub use shells::{detect_available_shells, resolve_shell, shell_display_name};

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[test]
    fn detects_at_least_one_shell_with_default() {
        let shells = detect_available_shells();
        assert!(!shells.is_empty(), "本机应至少探测到一个可用 Shell");
        assert!(
            shells.iter().any(|s| s.is_default),
            "探测列表中应标记一个默认 Shell"
        );
    }

    #[test]
    fn maps_shell_display_names() {
        assert_eq!(shell_display_name("/bin/zsh"), "Zsh");
        assert_eq!(shell_display_name("/usr/bin/bash"), "Bash");
        assert_eq!(shell_display_name("pwsh.exe"), "PowerShell");
        assert_eq!(shell_display_name("cmd.exe"), "Command Prompt");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_pty_roundtrip_read_write_resize_and_close() {
        let manager = LocalPtyManager::new();
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let output_cb = Arc::clone(&output);

        let info = manager
            .open_shell(
                Some("/bin/sh".to_owned()),
                None,
                80,
                24,
                |_| {},
                move |_sid, chunk| {
                    output_cb.lock().unwrap().extend_from_slice(&chunk);
                },
            )
            .await
            .expect("启动 /bin/sh PTY 应成功");
        assert_eq!(info.shell_path, "/bin/sh");

        manager
            .resize(&info.session_id, 120, 36)
            .await
            .expect("调整 PTY 尺寸应成功");

        manager
            .write(&info.session_id, b"echo RTERM_LOCAL_MARKER\n".to_vec())
            .await
            .expect("写入 PTY 应成功");

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
            if text.contains("RTERM_LOCAL_MARKER") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "3 秒内未在本地 PTY 输出中看到标记文本，实际：{text:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        manager.close(&info.session_id).await.unwrap();
        assert!(
            manager
                .write(&info.session_id, b"after-close\n".to_vec())
                .await
                .is_err(),
            "关闭后写入应返回错误"
        );
    }
}
