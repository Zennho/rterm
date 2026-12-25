use std::collections::HashSet;

use rterm_core::{RtermError, RtermResult, SerialPortInfo};
use serialport::SerialPortType;

/// 枚举本机可用串口设备，执行 macOS `/dev/tty.*` 去重与实用排序。
pub fn list_serial_ports() -> RtermResult<Vec<SerialPortInfo>> {
    let raw_ports = serialport::available_ports()
        .map_err(|e| RtermError::Serial(format!("扫描本机串口设备失败：{e}")))?;

    let mapped = raw_ports
        .into_iter()
        .map(|port| {
            let (port_type, manufacturer, product, serial_number, vid, pid, display_label) =
                match port.port_type {
                    SerialPortType::UsbPort(info) => {
                        let mfg = info.manufacturer.filter(|s| !s.trim().is_empty());
                        let prod = info.product.filter(|s| !s.trim().is_empty());
                        let sn = info.serial_number.filter(|s| !s.trim().is_empty());
                        let mut parts = Vec::new();
                        if let Some(m) = mfg.as_deref() {
                            parts.push(m);
                        }
                        if let Some(p) = prod.as_deref() {
                            parts.push(p);
                        }
                        let base = if parts.is_empty() {
                            "USB 串口".to_owned()
                        } else {
                            parts.join(" ")
                        };
                        let label = format!("{base} ({:04X}:{:04X})", info.vid, info.pid);
                        (
                            "usb".to_owned(),
                            mfg,
                            prod,
                            sn,
                            Some(info.vid),
                            Some(info.pid),
                            label,
                        )
                    }
                    SerialPortType::BluetoothPort => (
                        "bluetooth".to_owned(),
                        None,
                        None,
                        None,
                        None,
                        None,
                        "蓝牙串口".to_owned(),
                    ),
                    SerialPortType::PciPort => (
                        "pci".to_owned(),
                        None,
                        None,
                        None,
                        None,
                        None,
                        "PCI 串口".to_owned(),
                    ),
                    SerialPortType::Unknown => {
                        let label = if port.port_name.contains("debug-console") {
                            "系统调试控制台".to_owned()
                        } else if port.port_name.contains("Bluetooth") {
                            "蓝牙串口".to_owned()
                        } else {
                            "串口设备".to_owned()
                        };
                        ("unknown".to_owned(), None, None, None, None, None, label)
                    }
                };

            SerialPortInfo {
                port_name: port.port_name,
                port_type,
                manufacturer,
                product,
                serial_number,
                vid,
                pid,
                display_label,
            }
        })
        .collect();

    Ok(normalize_and_sort_ports(mapped))
}

/// 过滤 macOS 重复的 `/dev/tty.*` 节点，并按 USB > 常规串口 > 蓝牙/调试口 排序。
pub(crate) fn normalize_and_sort_ports(ports: Vec<SerialPortInfo>) -> Vec<SerialPortInfo> {
    let cu_suffixes: HashSet<String> = ports
        .iter()
        .filter_map(|p| p.port_name.strip_prefix("/dev/cu.").map(ToOwned::to_owned))
        .collect();

    let mut filtered: Vec<SerialPortInfo> = ports
        .into_iter()
        .filter(|p| match p.port_name.strip_prefix("/dev/tty.") {
            Some(suffix) => !cu_suffixes.contains(suffix),
            None => true,
        })
        .collect();

    filtered.sort_by(|a, b| {
        let ra = port_sort_rank(a);
        let rb = port_sort_rank(b);
        ra.cmp(&rb).then_with(|| a.port_name.cmp(&b.port_name))
    });
    filtered
}

fn port_sort_rank(port: &SerialPortInfo) -> u8 {
    if port.port_type == "usb" {
        return 0;
    }
    let is_bt_or_debug = port.port_type == "bluetooth"
        || port.port_name.contains("Bluetooth")
        || port.port_name.contains("debug-console");
    if is_bt_or_debug { 2 } else { 1 }
}
