/// 单次通用远程性能探针命令（零 Agent 安装，复用 SSH exec 通道）。
///
/// Linux 目标直接合并读取 `/proc` 与 `df`/`ps`，非 Linux 目标（macOS / FreeBSD）自动优雅降级。
pub const UNIVERSAL_PROBE_CMD: &str = r#"sh -c '
OS_TYPE=$(uname -s 2>/dev/null || echo unknown)
echo "===RTERM_SEC:UNAME==="
uname -srm 2>/dev/null || echo "unknown"
if [ "$OS_TYPE" = "Linux" ] && [ -r /proc/stat ]; then
  echo "===RTERM_SEC:OS==="
  (grep "^PRETTY_NAME=" /etc/os-release 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d "\"") || echo "Linux"
  echo "===RTERM_SEC:UPTIME==="
  cat /proc/uptime 2>/dev/null || echo "0 0"
  echo "===RTERM_SEC:LOAD==="
  cat /proc/loadavg 2>/dev/null || echo "0 0 0"
  echo "===RTERM_SEC:STAT==="
  grep "^cpu" /proc/stat 2>/dev/null | head -n 17
  echo "===RTERM_SEC:MEM==="
  cat /proc/meminfo 2>/dev/null | head -n 20
  echo "===RTERM_SEC:NET==="
  cat /proc/net/dev 2>/dev/null
  echo "===RTERM_SEC:DISKSTATS==="
  cat /proc/diskstats 2>/dev/null
  echo "===RTERM_SEC:DF==="
  df -Pk 2>/dev/null | awk "NR>1 && \$1 !~ /^(tmpfs|devtmpfs|overlay|squashfs)/ {print \$6, \$2, \$3, \$5}" | head -n 6
  echo "===RTERM_SEC:PS==="
  ps -eo pid,user,pcpu,pmem,comm --sort=-pcpu 2>/dev/null | awk "NR>1" | head -n 8
else
  echo "===RTERM_SEC:DEGRADED==="
  echo "===RTERM_SEC:OS==="
  (sw_vers -productName 2>/dev/null && sw_vers -productVersion 2>/dev/null) | paste -sd" " - 2>/dev/null || echo "$OS_TYPE"
  echo "===RTERM_SEC:UPTIME==="
  uptime 2>/dev/null || echo ""
  echo "===RTERM_SEC:DF==="
  df -Pk 2>/dev/null | awk "NR>1 && \$1 ~ /^\// {print \$6, \$2, \$3, \$5}" | head -n 6
  echo "===RTERM_SEC:PS==="
  ps -eo pid,user,pcpu,pmem,comm 2>/dev/null | awk "NR>1" | head -n 8
fi
'"#;
