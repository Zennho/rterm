pub mod history;
pub mod parser;
pub mod probe;

pub use history::MetricsHistory;
pub use parser::{CpuRaw, RawCounters, parse_probe_output, parse_probe_output_with_ts};
pub use probe::UNIVERSAL_PROBE_CMD;

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_1: &str = r#"===RTERM_SEC:UNAME===
Linux 6.8.0-49-generic x86_64
===RTERM_SEC:OS===
Ubuntu 24.04.1 LTS
===RTERM_SEC:UPTIME===
86400.5 10000.0
===RTERM_SEC:LOAD===
1.25 1.10 0.95 2/320 1234
===RTERM_SEC:STAT===
cpu  1000 0 200 800 0 0 0 0 0 0
cpu0 500 0 100 400 0 0 0 0 0 0
cpu1 500 0 100 400 0 0 0 0 0 0
===RTERM_SEC:MEM===
MemTotal:       1048576 kB
MemFree:         262144 kB
Buffers:          65536 kB
Cached:          131072 kB
SwapTotal:       524288 kB
SwapFree:        400000 kB
===RTERM_SEC:NET===
  lo: 9999 10 0 0 0 0 0 0 9999 10 0 0 0 0 0 0
eth0: 10000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0
===RTERM_SEC:DISKSTATS===
259 0 nvme0n1 100 0 0 0 50 0 0 0
===RTERM_SEC:DF===
/ 10485760 4194304 40%
===RTERM_SEC:PS===
1234 root 18.5 6.2 sshd
"#;

    const SAMPLE_2: &str = r#"===RTERM_SEC:UNAME===
Linux 6.8.0-49-generic x86_64
===RTERM_SEC:OS===
Ubuntu 24.04.1 LTS
===RTERM_SEC:UPTIME===
86402.5 10000.0
===RTERM_SEC:LOAD===
1.40 1.15 0.98 2/320 1234
===RTERM_SEC:STAT===
cpu  1100 0 220 880 0 0 0 0 0 0
cpu0 580 0 110 410 0 0 0 0 0 0
cpu1 520 0 110 470 0 0 0 0 0 0
===RTERM_SEC:MEM===
MemTotal:       1048576 kB
MemFree:         262144 kB
Buffers:          65536 kB
Cached:          131072 kB
SwapTotal:       524288 kB
SwapFree:        400000 kB
===RTERM_SEC:NET===
  lo: 19999 10 0 0 0 0 0 0 19999 10 0 0 0 0 0 0
eth0: 12000 12 0 0 0 0 0 0 6000 12 0 0 0 0 0 0
===RTERM_SEC:DISKSTATS===
259 0 nvme0n1 130 0 0 0 70 0 0 0
===RTERM_SEC:DF===
/ 10485760 4194304 40%
===RTERM_SEC:PS===
1234 root 18.5 6.2 sshd
"#;

    #[test]
    fn linux_delta_metrics_accurate() {
        let (_s1, c1) = parse_probe_output_with_ts("s1", SAMPLE_1, None, 12, 1_000).unwrap();
        let (s2, _c2) = parse_probe_output_with_ts("s1", SAMPLE_2, Some(&c1), 14, 3_000).unwrap();

        // total delta = 200 (user=100, sys=20, idle=80) -> user 50%, sys 10%, total 60%
        assert!((s2.cpu_user_pct - 50.0).abs() < 0.1);
        assert!((s2.cpu_sys_pct - 10.0).abs() < 0.1);
        assert!((s2.cpu_total_pct - 60.0).abs() < 0.1);
        assert_eq!(s2.cpu_cores.len(), 2);
        // eth0 2 秒增量：rx=2000 -> 1000 B/s, tx=1000 -> 500 B/s
        assert!((s2.net_rx_bps - 1000.0).abs() < 0.1);
        assert!((s2.net_tx_bps - 500.0).abs() < 0.1);
        // 内存总和严格一致
        assert!(s2.mem_used_bytes + s2.mem_cache_bytes + s2.mem_buf_bytes <= s2.mem_total_bytes);
        assert_eq!(s2.uptime_text, "1d 00h 00m");
        assert!(!s2.degraded);
    }

    #[test]
    fn degraded_macos_probe_parses() {
        let degraded = "===RTERM_SEC:UNAME===\nDarwin 27.2.0 arm64\n===RTERM_SEC:DEGRADED===\n===RTERM_SEC:OS===\nmacOS 27\n===RTERM_SEC:DF===\n/ 500000 100000 20%\n";
        let (snap, _) = parse_probe_output_with_ts("s2", degraded, None, 3, 5_000).unwrap();
        assert!(snap.degraded);
        assert_eq!(snap.os_name, "macOS 27");
        assert_eq!(snap.disks.len(), 1);
    }

    #[test]
    fn ring_buffer_evicts_oldest() {
        let mut h = MetricsHistory::new(2);
        let (s1, c1) = parse_probe_output_with_ts("s", SAMPLE_1, None, 10, 1000).unwrap();
        let (s2, c2) = parse_probe_output_with_ts("s", SAMPLE_2, Some(&c1), 10, 2000).unwrap();
        let (s3, _) = parse_probe_output_with_ts("s", SAMPLE_2, Some(&c2), 10, 3000).unwrap();
        h.push(s1);
        h.push(s2);
        h.push(s3);
        assert_eq!(h.len(), 2);
        assert_eq!(h.as_vec()[0].timestamp_ms, 2000);
        assert_eq!(h.as_vec()[1].timestamp_ms, 3000);
    }

    #[test]
    fn universal_probe_cmd_is_single_line_and_unescaped() {
        assert!(UNIVERSAL_PROBE_CMD.starts_with("/bin/sh -c '"));
        assert!(UNIVERSAL_PROBE_CMD.contains("/usr/bin:/sbin:/bin"));
        assert!(!UNIVERSAL_PROBE_CMD.contains('\n'));
        assert!(!UNIVERSAL_PROBE_CMD.contains('\r'));
        assert!(!UNIVERSAL_PROBE_CMD.contains("\\\""));
        assert!(!UNIVERSAL_PROBE_CMD.contains("\\$"));
    }

    #[test]
    fn raw_pretty_name_df_pk_and_ps_headers_parse_accurately() {
        let raw = r#"===RTERM_SEC:UNAME===
Linux 6.8.0-49-generic x86_64
===RTERM_SEC:OS===
PRETTY_NAME="Ubuntu 24.04.1 LTS"
===RTERM_SEC:UPTIME===
3600.0 100.0
===RTERM_SEC:LOAD===
0.12 0.34 0.56 1/200 99
===RTERM_SEC:DF===
Filesystem     1024-blocks      Used Available Capacity Mounted on
tmpfs              4000000     10000   3990000       1% /run
overlay           50000000  20000000  30000000      40% /var/lib/docker/overlay2/abc
/dev/vda2         72131000  46500000  22000000      65% /
/dev/vdb1        104857600  10485760  94371840      10% /data
===RTERM_SEC:PS===
  PID USER     %CPU %MEM COMMAND
 1234 root     12.5  3.1 sshd
 2001 ubuntu    0.4  1.2 bash
 3002 root busybox-sh
"#;
        let (snap, _) = parse_probe_output_with_ts("s-raw", raw, None, 42, 10_000).unwrap();
        assert_eq!(snap.os_name, "Ubuntu 24.04.1 LTS");
        assert!(!snap.degraded);
        assert_eq!(snap.disks.len(), 2);
        assert_eq!(snap.disks[0].mount, "/");
        assert_eq!(snap.disks[1].mount, "/data");
        assert_eq!(snap.processes.len(), 3);
        assert_eq!(snap.processes[0].pid, 1234);
        assert_eq!(snap.processes[2].command, "busybox-sh");
    }
}
