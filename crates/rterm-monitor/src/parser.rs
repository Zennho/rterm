use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use rterm_core::{
    CpuCoreMetric, DiskMetric, HostMetricsSnapshot, ProcessMetric, RtermError, RtermResult,
};

/// 单次 CPU jiffies 原始计数。
#[derive(Debug, Clone, Copy, Default)]
pub struct CpuRaw {
    pub user: u64,
    pub nice: u64,
    pub system: u64,
    pub idle: u64,
    pub iowait: u64,
    pub irq: u64,
    pub softirq: u64,
}

impl CpuRaw {
    pub fn total(&self) -> u64 {
        self.user + self.nice + self.system + self.idle + self.iowait + self.irq + self.softirq
    }

    pub fn user_part(&self) -> u64 {
        self.user + self.nice
    }

    pub fn sys_part(&self) -> u64 {
        self.system + self.irq + self.softirq
    }
}

/// 上一次采样的累计计数器，用于增量差分计算速率与利用率。
#[derive(Debug, Clone)]
pub struct RawCounters {
    pub timestamp_ms: i64,
    pub cpu_total: CpuRaw,
    pub cpu_cores: Vec<CpuRaw>,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub disk_io_total: u64,
}

/// 将探针输出切分为按 `===RTERM_SEC:<NAME>===` 索引的段落。
fn split_sections(output: &str) -> HashMap<&str, String> {
    let mut map: HashMap<&str, String> = HashMap::new();
    let mut current: Option<&str> = None;

    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("===RTERM_SEC:")
            && let Some(name) = rest.strip_suffix("===")
        {
            current = Some(name);
            map.entry(name).or_default();
            continue;
        }
        if let Some(sec) = current
            && let Some(buf) = map.get_mut(sec)
        {
            buf.push_str(line);
            buf.push('\n');
        }
    }

    map
}

fn parse_cpu_line(line: &str) -> Option<CpuRaw> {
    let mut parts = line.split_whitespace();
    let _label = parts.next()?;
    let nums: Vec<u64> = parts.take(7).filter_map(|p| p.parse().ok()).collect();
    if nums.len() < 4 {
        return None;
    }
    Some(CpuRaw {
        user: nums[0],
        nice: nums[1],
        system: nums[2],
        idle: nums[3],
        iowait: *nums.get(4).unwrap_or(&0),
        irq: *nums.get(5).unwrap_or(&0),
        softirq: *nums.get(6).unwrap_or(&0),
    })
}

fn diff_pct(cur: u64, prev: u64, tot_delta: u64) -> f32 {
    if tot_delta == 0 {
        return 0.0;
    }
    ((cur.saturating_sub(prev) as f64 / tot_delta as f64) * 100.0).clamp(0.0, 100.0) as f32
}

fn format_uptime_secs(secs: f64) -> String {
    let total = secs as u64;
    let days = total / 86_400;
    let hours = (total % 86_400) / 3600;
    let mins = (total % 3600) / 60;
    if days > 0 {
        format!("{days}d {hours:02}h {mins:02}m")
    } else {
        format!("{hours:02}h {mins:02}m")
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 解析通用探针文本输出并与上次计数器差分，返回最新性能快照及更新后的计数器。
pub fn parse_probe_output(
    session_id: &str,
    output: &str,
    prev: Option<&RawCounters>,
    rtt_ms: u32,
) -> RtermResult<(HostMetricsSnapshot, RawCounters)> {
    let secs = split_sections(output);
    let ts_ms = now_ms();
    parse_probe_output_at(session_id, &secs, prev, rtt_ms, ts_ms)
}

/// 带显式时间戳的解析入口（便于确定性单元测试）。
pub fn parse_probe_output_with_ts(
    session_id: &str,
    output: &str,
    prev: Option<&RawCounters>,
    rtt_ms: u32,
    ts_ms: i64,
) -> RtermResult<(HostMetricsSnapshot, RawCounters)> {
    let secs = split_sections(output);
    parse_probe_output_at(session_id, &secs, prev, rtt_ms, ts_ms)
}

fn parse_probe_output_at(
    session_id: &str,
    secs: &HashMap<&str, String>,
    prev: Option<&RawCounters>,
    rtt_ms: u32,
    ts_ms: i64,
) -> RtermResult<(HostMetricsSnapshot, RawCounters)> {
    if secs.is_empty() {
        return Err(RtermError::Monitor("探针输出为空，无法解析性能数据".to_owned()));
    }

    let degraded = secs.contains_key("DEGRADED");
    let uname = secs.get("UNAME").map(|s| s.trim()).unwrap_or("unknown");
    let kernel = uname.split_whitespace().nth(1).unwrap_or(uname).to_owned();
    let os_name = secs
        .get("OS")
        .map(|s| {
            let joined = s
                .lines()
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            joined
                .strip_prefix("PRETTY_NAME=")
                .unwrap_or(&joined)
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .to_owned()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown OS".to_owned());

    // Uptime
    let uptime_text = if degraded {
        secs.get("UPTIME")
            .map(|s| s.trim().chars().take(28).collect())
            .unwrap_or_else(|| "-".to_owned())
    } else {
        secs.get("UPTIME")
            .and_then(|s| s.split_whitespace().next())
            .and_then(|v| v.parse::<f64>().ok())
            .map(format_uptime_secs)
            .unwrap_or_else(|| "-".to_owned())
    };

    // Load average
    let (load_1, load_5, load_15) = secs
        .get("LOAD")
        .map(|s| {
            let nums: Vec<f32> = s
                .split_whitespace()
                .take(3)
                .filter_map(|p| p.parse().ok())
                .collect();
            (
                *nums.first().unwrap_or(&0.0),
                *nums.get(1).unwrap_or(&0.0),
                *nums.get(2).unwrap_or(&0.0),
            )
        })
        .unwrap_or((0.0, 0.0, 0.0));

    // CPU
    let mut cpu_total_raw = CpuRaw::default();
    let mut cpu_cores_raw = Vec::new();
    if let Some(stat) = secs.get("STAT") {
        for line in stat.lines() {
            if line.starts_with("cpu ") {
                if let Some(c) = parse_cpu_line(line) {
                    cpu_total_raw = c;
                }
            } else if line.starts_with("cpu")
                && let Some(c) = parse_cpu_line(line)
            {
                cpu_cores_raw.push(c);
            }
        }
    }

    let (cpu_user_pct, cpu_sys_pct, cpu_total_pct, cpu_cores) = if let Some(p) = prev {
        let tot_d = cpu_total_raw.total().saturating_sub(p.cpu_total.total());
        let user_pct = diff_pct(cpu_total_raw.user_part(), p.cpu_total.user_part(), tot_d);
        let sys_pct = diff_pct(cpu_total_raw.sys_part(), p.cpu_total.sys_part(), tot_d);
        let idle_pct = diff_pct(cpu_total_raw.idle, p.cpu_total.idle, tot_d);
        let total_pct = (100.0 - idle_pct).clamp(0.0, 100.0);

        let cores = cpu_cores_raw
            .iter()
            .enumerate()
            .map(|(i, cur)| {
                let usage = p
                    .cpu_cores
                    .get(i)
                    .map(|old| {
                        let d = cur.total().saturating_sub(old.total());
                        (100.0 - diff_pct(cur.idle, old.idle, d)).clamp(0.0, 100.0)
                    })
                    .unwrap_or(0.0);
                CpuCoreMetric {
                    core: i,
                    usage_pct: usage,
                }
            })
            .collect();
        (user_pct, sys_pct, total_pct, cores)
    } else {
        (
            0.0,
            0.0,
            0.0,
            cpu_cores_raw
                .iter()
                .enumerate()
                .map(|(i, _)| CpuCoreMetric {
                    core: i,
                    usage_pct: 0.0,
                })
                .collect(),
        )
    };

    // 内存（KiB -> Bytes），保证 Used + Cache + Buffers <= Total
    let mut mem_kv: HashMap<&str, u64> = HashMap::new();
    if let Some(mem) = secs.get("MEM") {
        for line in mem.lines() {
            let mut parts = line.split_whitespace();
            if let (Some(k), Some(v)) = (parts.next(), parts.next())
                && let Ok(kb) = v.parse::<u64>()
            {
                mem_kv.insert(k.trim_end_matches(':'), kb.saturating_mul(1024));
            }
        }
    }
    let mem_total = *mem_kv.get("MemTotal").unwrap_or(&0);
    let mem_free = *mem_kv.get("MemFree").unwrap_or(&0);
    let mem_buf = *mem_kv.get("Buffers").unwrap_or(&0);
    let mem_cache = *mem_kv.get("Cached").unwrap_or(&0);
    let mem_used = mem_total
        .saturating_sub(mem_free)
        .saturating_sub(mem_buf)
        .saturating_sub(mem_cache);
    let swap_total = *mem_kv.get("SwapTotal").unwrap_or(&0);
    let swap_free = *mem_kv.get("SwapFree").unwrap_or(&0);
    let swap_used = swap_total.saturating_sub(swap_free);

    // 网络累计字节（过滤 lo）
    let mut rx_total = 0u64;
    let mut tx_total = 0u64;
    if let Some(net) = secs.get("NET") {
        for line in net.lines() {
            let Some((iface, rest)) = line.split_once(':') else {
                continue;
            };
            if iface.trim() == "lo" {
                continue;
            }
            let cols: Vec<u64> = rest.split_whitespace().filter_map(|p| p.parse().ok()).collect();
            if cols.len() >= 9 {
                rx_total = rx_total.saturating_add(cols[0]);
                tx_total = tx_total.saturating_add(cols[8]);
            }
        }
    }

    // 磁盘 IO 累计次数
    let mut disk_io_total = 0u64;
    if let Some(ds) = secs.get("DISKSTATS") {
        for line in ds.lines() {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() >= 8 {
                let reads = cols[3].parse::<u64>().unwrap_or(0);
                let writes = cols[7].parse::<u64>().unwrap_or(0);
                disk_io_total = disk_io_total.saturating_add(reads).saturating_add(writes);
            }
        }
    }

    let elapsed_secs = prev
        .map(|p| ((ts_ms - p.timestamp_ms).max(1)) as f64 / 1000.0)
        .unwrap_or(1.0);
    let (net_rx_bps, net_tx_bps, total_iops) = if let Some(p) = prev {
        (
            rx_total.saturating_sub(p.net_rx_bytes) as f64 / elapsed_secs,
            tx_total.saturating_sub(p.net_tx_bytes) as f64 / elapsed_secs,
            disk_io_total.saturating_sub(p.disk_io_total) as f64 / elapsed_secs,
        )
    } else {
        (0.0, 0.0, 0.0)
    };

    // 磁盘挂载（兼容原始 `df -Pk`/`df -Pkl` 多列输出与精简 4 列格式，自动过滤虚拟文件系统并去重）
    let mut disks = Vec::new();
    let mut seen_mounts = std::collections::HashSet::new();
    if let Some(df) = secs.get("DF") {
        for line in df.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let cols: Vec<&str> = trimmed.split_whitespace().collect();
            if cols.len() >= 6 {
                let fs = cols[0];
                if fs == "Filesystem" || is_virtual_fs(fs) {
                    continue;
                }
                let Ok(total_kb) = cols[1].parse::<u64>() else {
                    continue;
                };
                let Ok(used_kb) = cols[2].parse::<u64>() else {
                    continue;
                };
                let used_pct = cols[4].trim_end_matches('%').parse::<f32>().unwrap_or(0.0);
                let mount = cols[5..].join(" ");
                if seen_mounts.insert(mount.clone()) {
                    disks.push(DiskMetric {
                        mount,
                        total_bytes: total_kb.saturating_mul(1024),
                        used_bytes: used_kb.saturating_mul(1024),
                        used_pct,
                        iops: total_iops,
                    });
                }
            } else if cols.len() >= 4
                && let (Ok(total_kb), Ok(used_kb)) =
                    (cols[1].parse::<u64>(), cols[2].parse::<u64>())
            {
                let used_pct = cols[3].trim_end_matches('%').parse::<f32>().unwrap_or(0.0);
                let mount = cols[0].to_owned();
                if seen_mounts.insert(mount.clone()) {
                    disks.push(DiskMetric {
                        mount,
                        total_bytes: total_kb.saturating_mul(1024),
                        used_bytes: used_kb.saturating_mul(1024),
                        used_pct,
                        iops: total_iops,
                    });
                }
            }
            if disks.len() >= 6 {
                break;
            }
        }
    }

    // Top 进程（跳过表头，同时兼容 GNU/BSD 5 列与 BusyBox 3 列）
    let mut processes = Vec::new();
    if let Some(ps) = secs.get("PS") {
        for line in ps.lines() {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 3 {
                continue;
            }
            let Ok(pid) = cols[0].parse::<u32>() else {
                continue;
            };
            if cols.len() >= 5
                && let (Ok(cpu_pct), Ok(mem_pct)) =
                    (cols[2].parse::<f32>(), cols[3].parse::<f32>())
            {
                processes.push(ProcessMetric {
                    pid,
                    user: cols[1].to_owned(),
                    cpu_pct,
                    mem_pct,
                    command: cols[4..].join(" "),
                });
            } else {
                processes.push(ProcessMetric {
                    pid,
                    user: cols[1].to_owned(),
                    cpu_pct: 0.0,
                    mem_pct: 0.0,
                    command: cols[2..].join(" "),
                });
            }
        }
    }

    let counters = RawCounters {
        timestamp_ms: ts_ms,
        cpu_total: cpu_total_raw,
        cpu_cores: cpu_cores_raw,
        net_rx_bytes: rx_total,
        net_tx_bytes: tx_total,
        disk_io_total,
    };

    let snapshot = HostMetricsSnapshot {
        session_id: session_id.to_owned(),
        timestamp_ms: ts_ms,
        os_name,
        kernel,
        uptime_text,
        load_1,
        load_5,
        load_15,
        rtt_ms,
        cpu_total_pct,
        cpu_user_pct,
        cpu_sys_pct,
        cpu_cores,
        mem_total_bytes: mem_total,
        mem_used_bytes: mem_used,
        mem_cache_bytes: mem_cache,
        mem_buf_bytes: mem_buf,
        swap_total_bytes: swap_total,
        swap_used_bytes: swap_used,
        net_rx_bps,
        net_tx_bps,
        disks,
        processes,
        degraded,
    };

    Ok((snapshot, counters))
}

/// 判断是否为应从磁盘挂载视图过滤的虚拟/伪文件系统名称。
fn is_virtual_fs(fs: &str) -> bool {
    let lower = fs.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "tmpfs"
            | "devtmpfs"
            | "overlay"
            | "squashfs"
            | "udev"
            | "efivarfs"
            | "shm"
            | "cgmfs"
            | "run"
            | "devfs"
            | "map"
            | "nsfs"
            | "proc"
            | "sysfs"
            | "cgroup"
            | "cgroup2"
            | "fusectl"
            | "tracefs"
            | "debugfs"
            | "configfs"
            | "mqueue"
            | "hugetlbfs"
            | "pstore"
            | "bpf"
            | "securityfs"
            | "autofs"
    )
}
