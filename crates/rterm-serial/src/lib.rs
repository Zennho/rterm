pub mod discovery;
pub mod manager;

pub use discovery::list_serial_ports;
pub use manager::SerialManager;

#[cfg(test)]
mod tests {
    use super::*;
    use discovery::normalize_and_sort_ports;
    use rterm_core::{
        RtermError, SerialDataBits, SerialFlowControl, SerialLineEnding, SerialParity,
        SerialPortInfo, SerialProfile, SerialStopBits,
    };

    fn make_port(name: &str, port_type: &str) -> SerialPortInfo {
        SerialPortInfo {
            port_name: name.to_owned(),
            port_type: port_type.to_owned(),
            manufacturer: None,
            product: None,
            serial_number: None,
            vid: None,
            pid: None,
            display_label: port_type.to_owned(),
        }
    }

    fn make_profile(port_name: &str, baud_rate: u32) -> SerialProfile {
        SerialProfile {
            id: "test-serial".to_owned(),
            name: "测试串口".to_owned(),
            group: "串口设备".to_owned(),
            port_name: port_name.to_owned(),
            baud_rate,
            data_bits: SerialDataBits::Eight,
            parity: SerialParity::None,
            stop_bits: SerialStopBits::One,
            flow_control: SerialFlowControl::None,
            dtr: true,
            rts: false,
            local_echo: false,
            line_ending: SerialLineEnding::Cr,
            hex_display: false,
        }
    }

    #[test]
    fn normalize_ports_dedupes_macos_tty_and_prioritizes_usb() {
        let input = vec![
            make_port("/dev/cu.Bluetooth-Incoming-Port", "bluetooth"),
            make_port("/dev/tty.Bluetooth-Incoming-Port", "bluetooth"),
            make_port("/dev/cu.debug-console", "unknown"),
            make_port("/dev/tty.usbserial-1410", "usb"),
            make_port("/dev/cu.usbserial-1410", "usb"),
            make_port("/dev/tty.only", "unknown"),
            make_port("/dev/ttyS0", "pci"),
        ];

        let sorted = normalize_and_sort_ports(input);
        let names: Vec<&str> = sorted.iter().map(|p| p.port_name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "/dev/cu.usbserial-1410",
                "/dev/tty.only",
                "/dev/ttyS0",
                "/dev/cu.Bluetooth-Incoming-Port",
                "/dev/cu.debug-console",
            ]
        );
    }

    #[tokio::test]
    async fn open_port_validates_inputs_and_missing_device() {
        let manager = SerialManager::new();

        let empty_err = manager
            .open_port(make_profile("   ", 115200), None, |_| {}, |_, _| {})
            .await
            .unwrap_err();
        assert!(matches!(empty_err, RtermError::InvalidInput(_)));

        let zero_baud_err = manager
            .open_port(
                make_profile("/dev/rterm-nonexistent-serial-999", 0),
                None,
                |_| {},
                |_, _| {},
            )
            .await
            .unwrap_err();
        assert!(matches!(zero_baud_err, RtermError::InvalidInput(_)));

        let missing_err = manager
            .open_port(
                make_profile("/dev/rterm-nonexistent-serial-999", 115200),
                None,
                |_| {},
                |_, _| {},
            )
            .await
            .unwrap_err();
        assert!(matches!(missing_err, RtermError::Serial(_)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_pty_roundtrip_read_write_and_clean_disconnect() {
        use std::ffi::CStr;
        use std::fs::File;
        use std::io::{Read, Write};
        use std::os::fd::FromRawFd;
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        let (master_fd, slave_path) = unsafe {
            let mfd = libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY);
            assert!(mfd >= 0, "posix_openpt 失败");
            assert_eq!(libc::grantpt(mfd), 0, "grantpt 失败");
            assert_eq!(libc::unlockpt(mfd), 0, "unlockpt 失败");
            let name_ptr = libc::ptsname(mfd);
            assert!(!name_ptr.is_null(), "ptsname 失败");
            let path = CStr::from_ptr(name_ptr).to_string_lossy().into_owned();

            // 将 master 端设为 raw 模式，避免行规程回显或换行转换干扰字节校验
            let mut termios: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(mfd, &mut termios) == 0 {
                libc::cfmakeraw(&mut termios);
                let _ = libc::tcsetattr(mfd, libc::TCSANOW, &termios);
            }
            (mfd, path)
        };

        let mut master = unsafe { File::from_raw_fd(master_fd) };
        let received = Arc::new(Mutex::new(Vec::<u8>::new()));
        let recv_cb = Arc::clone(&received);

        let manager = SerialManager::new();
        let info = manager
            .open_port(
                make_profile(&slave_path, 115200),
                Some("test-serial".to_owned()),
                |_| {},
                move |_sid, chunk| {
                    recv_cb.lock().unwrap().extend_from_slice(&chunk);
                },
            )
            .await
            .expect("打开 PTY 虚拟串口应成功");
        assert_eq!(info.port_name, slave_path);

        // 方向 1：master -> SerialManager 读取回调
        master.write_all(b"hello-serial\r\n").unwrap();
        master.flush().unwrap();

        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if received.lock().unwrap().starts_with(b"hello-serial\r\n") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "1 秒内未收到预期串口字节，实际：{:?}",
                String::from_utf8_lossy(&received.lock().unwrap())
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // 方向 2：先并发启动 master 读取，再调用 SerialManager::write 并施加 2 秒超时保护
        let read_task = tokio::task::spawn_blocking(move || {
            let mut buf = [0u8; 4];
            master.read_exact(&mut buf).unwrap();
            buf
        });

        manager
            .write(&info.session_id, b"AT\r\n".to_vec())
            .await
            .unwrap();

        let from_master = tokio::time::timeout(Duration::from_secs(2), read_task)
            .await
            .expect("2 秒内应从 PTY master 读回写入字节")
            .unwrap();
        assert_eq!(&from_master, b"AT\r\n");

        // 断开连接应干净回收读线程与句柄
        manager.disconnect(&info.session_id).await.unwrap();
        assert!(
            manager.write(&info.session_id, b"after-close".to_vec()).await.is_err(),
            "断开后写入应返回错误"
        );
    }
}
