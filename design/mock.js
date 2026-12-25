/* rterm 本地仿真数据与协议模拟引擎
   挂载至 window.RTERM_MOCK，避免 file:// 下 ES Module 或 fetch() 的 CORS 限制 */

(function () {
  const AUTH_META = {
    password: { label: 'Password', short: '密码', desc: '使用系统密钥链托管密码或连接时输入' },
    publickey: { label: 'PublicKey', short: '公钥', desc: '本地私钥文件或加密 Vault 中的密钥对' },
    agent: { label: 'SSH Agent', short: 'Agent', desc: 'Unix SSH_AUTH_SOCK / Windows Named Pipe / Pageant' },
    keyboard: { label: '2FA / PAM', short: '2FA', desc: 'Keyboard-Interactive 动态码或 PAM 质询' },
    certificate: { label: 'OpenSSH Cert', short: '证书', desc: '短期 CA 签发证书 (-cert.pub) 与私钥配对' },
    fido2: { label: 'FIDO2 / SK', short: 'SK', desc: 'YubiKey 等硬件安全密钥 (sk-ssh-ed25519)' }
  };

  /* 5 台结构自洽的典型研发与运维主机 */
  const HOSTS = [
    {
      id: 'gpu-a100-node-04',
      name: 'gpu-a100-node-04',
      group: 'GPU 算力节点',
      host: '172.20.4.104',
      port: 22,
      user: 'mleng',
      authType: 'agent',
      authChain: ['agent', 'publickey'],
      proxyJump: 'bastion-sh-edge',
      status: 'online',
      os: 'Ubuntu 22.04.5 LTS',
      kernel: '5.15.0-124-generic',
      arch: 'x86_64',
      vcpu: 64,
      memTotalGiB: 512,
      uptime: '42d 07h 18m',
      load: '6.82 / 5.94 / 5.41',
      rttMs: 14,
      cipher: 'chacha20-poly1305',
      kex: 'curve25519-sha256',
      x11: { enabled: true, trusted: false, cookieProxy: true, display: 'localhost:10.0', screen: 0 },
      monitor: { enabled: true, intervalSec: 1 },
      remoteRoot: '/opt/ml-cluster/workspace',
      fingerprint: 'SHA256:7xK9mR3pQ8wN2vL5dH6cJ1bF4gT0yZ8eU2aW9kP3nX4',
      trustedHost: true,
      banner: [
        'Connected via bastion-sh-edge (ProxyJump) · russh 0.49.2',
        'KEX: curve25519-sha256  |  Cipher: chacha20-poly1305@openssh.com',
        'Auth: ssh-agent (id_ed25519_work) succeeded in 38ms',
        'X11: Untrusted forwarding ready -> DISPLAY=localhost:10.0 (FakeCookie replaced locally)',
        'Last login: Thu Dec 25 14:12:08 2026 from 10.24.0.9'
      ],
      disks: [
        { mount: '/', total: '500G', used: '164G', pct: 33, iops: '1.2k' },
        { mount: '/data/nvme0', total: '7.0T', used: '5.3T', pct: 76, iops: '18.4k' }
      ],
      processes: [
        { pid: 41820, user: 'mleng', cpu: 62.4, mem: 38.2, cmd: 'python3 train_v2' },
        { pid: 10942, user: 'root', cpu: 12.1, mem: 4.5, cmd: 'dcgm-exporter' },
        { pid: 8831, user: 'mleng', cpu: 8.6, mem: 2.8, cmd: 'tensorboard' },
        { pid: 2219, user: 'root', cpu: 3.4, mem: 1.9, cmd: 'containerd' },
        { pid: 41905, user: 'mleng', cpu: 2.1, mem: 0.7, cmd: 'nvidia-smi' },
        { pid: 1120, user: 'root', cpu: 0.8, mem: 0.4, cmd: 'sshd' }
      ]
    },
    {
      id: 'prod-k8s-master-01',
      name: 'prod-k8s-master-01',
      group: '生产集群',
      host: '10.24.18.11',
      port: 22,
      user: 'ops',
      authType: 'publickey',
      authChain: ['publickey', 'agent', 'password'],
      proxyJump: 'bastion-sh-edge',
      status: 'online',
      os: 'Ubuntu 24.04.1 LTS',
      kernel: '6.8.0-49-generic',
      arch: 'x86_64',
      vcpu: 8,
      memTotalGiB: 32,
      uptime: '128d 14h 05m',
      load: '1.42 / 1.56 / 1.38',
      rttMs: 11,
      cipher: 'aes256-gcm@openssh.com',
      kex: 'curve25519-sha256',
      x11: { enabled: false, trusted: false, cookieProxy: true, display: '-', screen: 0 },
      monitor: { enabled: true, intervalSec: 2 },
      remoteRoot: '/etc/kubernetes/manifests',
      fingerprint: 'SHA256:9fA2bC4dE6gH8jK0mN2pQ4rS6tU8vW0xY2zB4cD6eF8',
      trustedHost: true,
      banner: [
        'Connected via bastion-sh-edge (ProxyJump) · russh 0.49.2',
        'KEX: curve25519-sha256  |  Cipher: aes256-gcm@openssh.com',
        'Auth: publickey (ops_ed25519_prod) succeeded in 29ms',
        'Last login: Thu Dec 25 16:40:11 2026 from 10.24.0.9'
      ],
      disks: [
        { mount: '/', total: '120G', used: '48G', pct: 40, iops: '620' },
        { mount: '/var/lib/etcd', total: '200G', used: '62G', pct: 31, iops: '4.1k' }
      ],
      processes: [
        { pid: 1844, user: 'root', cpu: 18.2, mem: 14.6, cmd: 'kube-apiserver' },
        { pid: 1791, user: 'root', cpu: 11.4, mem: 12.1, cmd: 'etcd' },
        { pid: 2012, user: 'root', cpu: 5.3, mem: 6.2, cmd: 'kube-controller' },
        { pid: 2450, user: 'root', cpu: 4.1, mem: 3.4, cmd: 'kubelet' },
        { pid: 3108, user: 'ops', cpu: 1.9, mem: 0.9, cmd: 'cilium-agent' },
        { pid: 940, user: 'root', cpu: 0.5, mem: 0.3, cmd: 'sshd' }
      ]
    },
    {
      id: 'bastion-sh-edge',
      name: 'bastion-sh-edge',
      group: '跳板与边界',
      host: 'ssh.sh-prod.internal',
      port: 2222,
      user: 'secops',
      authType: 'fido2',
      authChain: ['fido2', 'keyboard'],
      proxyJump: '',
      status: 'online',
      os: 'Debian GNU/Linux 12',
      kernel: '6.1.0-28-amd64',
      arch: 'x86_64',
      vcpu: 4,
      memTotalGiB: 8,
      uptime: '94d 03h 51m',
      load: '0.38 / 0.44 / 0.39',
      rttMs: 8,
      cipher: 'chacha20-poly1305',
      kex: 'sntrup761x25519-sha512',
      x11: { enabled: false, trusted: false, cookieProxy: true, display: '-', screen: 0 },
      monitor: { enabled: true, intervalSec: 2 },
      remoteRoot: '/home/secops',
      fingerprint: 'SHA256:4zV8nB2mK6jH0gF4dS8aP2oI6uY0tR4eW8qA2sD6fG0',
      trustedHost: true,
      banner: [
        'Warning: Authorized SecOps access only. All sessions audited.',
        'KEX: sntrup761x25519-sha512 (Post-Quantum Hybrid)',
        'Auth: sk-ssh-ed25519@openssh.com (YubiKey 5C NFC) verified'
      ],
      disks: [
        { mount: '/', total: '64G', used: '17G', pct: 27, iops: '190' },
        { mount: '/var/log/audit', total: '120G', used: '54G', pct: 45, iops: '340' }
      ],
      processes: [
        { pid: 620, user: 'root', cpu: 3.1, mem: 4.2, cmd: 'sshd' },
        { pid: 902, user: 'root', cpu: 1.8, mem: 3.8, cmd: 'auditd' },
        { pid: 1412, user: 'secops', cpu: 1.2, mem: 2.1, cmd: 'envoy-proxy' },
        { pid: 1188, user: 'root', cpu: 0.9, mem: 1.5, cmd: 'node_exporter' },
        { pid: 780, user: 'root', cpu: 0.6, mem: 1.1, cmd: 'fail2ban-server' },
        { pid: 152, user: 'root', cpu: 0.2, mem: 0.5, cmd: 'systemd-journal' }
      ]
    },
    {
      id: 'staging-db-pg16',
      name: 'staging-db-pg16',
      group: '生产集群',
      host: '10.24.22.40',
      port: 22,
      user: 'dba',
      authType: 'certificate',
      authChain: ['certificate', 'publickey'],
      proxyJump: 'bastion-sh-edge',
      status: 'online',
      os: 'Rocky Linux 9.4',
      kernel: '5.14.0-427.el9',
      arch: 'x86_64',
      vcpu: 16,
      memTotalGiB: 64,
      uptime: '63d 19h 22m',
      load: '2.18 / 2.04 / 1.97',
      rttMs: 12,
      cipher: 'aes256-gcm@openssh.com',
      kex: 'curve25519-sha256',
      x11: { enabled: false, trusted: false, cookieProxy: true, display: '-', screen: 0 },
      monitor: { enabled: true, intervalSec: 2 },
      remoteRoot: '/var/lib/pgsql/16/data',
      fingerprint: 'SHA256:2mN4bV6cX8zL0kJ2hG4fD6sA8pO0iU2yT4rE6wQ8aS2',
      trustedHost: true,
      banner: [
        'Auth: OpenSSH CA Certificate valid until 2026-12-26 08:00 CST',
        'PostgreSQL 16.4 Streaming Replica (lag: 0.8ms)'
      ],
      disks: [
        { mount: '/', total: '100G', used: '28G', pct: 28, iops: '410' },
        { mount: '/pgdata', total: '2.0T', used: '1.1T', pct: 55, iops: '9.6k' }
      ],
      processes: [
        { pid: 3120, user: 'postgres', cpu: 24.5, mem: 42.8, cmd: 'postgres: wal' },
        { pid: 3188, user: 'postgres', cpu: 15.2, mem: 18.3, cmd: 'postgres: check' },
        { pid: 1409, user: 'root', cpu: 3.1, mem: 2.1, cmd: 'pgbouncer' },
        { pid: 1922, user: 'dba', cpu: 1.4, mem: 1.2, cmd: 'postgres_export' },
        { pid: 882, user: 'root', cpu: 0.6, mem: 0.4, cmd: 'sshd' },
        { pid: 412, user: 'root', cpu: 0.2, mem: 0.2, cmd: 'systemd' }
      ]
    },
    {
      id: 'arm-jetson-lab',
      name: 'arm-jetson-lab',
      group: '边缘实验室',
      host: '192.168.50.88',
      port: 22,
      user: 'jetson',
      authType: 'password',
      authChain: ['password', 'keyboard'],
      proxyJump: '',
      status: 'offline',
      os: 'Ubuntu 22.04 (JetPack 6.1)',
      kernel: '5.15.136-tegra',
      arch: 'aarch64',
      vcpu: 8,
      memTotalGiB: 16,
      uptime: '3d 04h 11m',
      load: '0.74 / 0.68 / 0.62',
      rttMs: 22,
      cipher: 'chacha20-poly1305',
      kex: 'curve25519-sha256',
      x11: { enabled: true, trusted: true, cookieProxy: true, display: 'localhost:10.0', screen: 0 },
      monitor: { enabled: true, intervalSec: 1 },
      remoteRoot: '/home/jetson/vision',
      fingerprint: 'SHA256:8pQ1wE3rT5yU7iO9pA2sD4fG6hJ8kL0zX2cV4bN6mQ8',
      trustedHost: false,
      banner: [
        'Jetson Orin NX DevKit · X11 Trusted mode enabled for GL preview',
        'Auth: Password + TOTP 2FA fallback ready'
      ],
      disks: [
        { mount: '/', total: '256G', used: '92G', pct: 36, iops: '1.8k' },
        { mount: '/mnt/usb-data', total: '512G', used: '204G', pct: 40, iops: '820' }
      ],
      processes: [
        { pid: 1892, user: 'jetson', cpu: 31.2, mem: 22.4, cmd: 'gst-launch-1.0' },
        { pid: 2104, user: 'jetson', cpu: 14.5, mem: 16.0, cmd: 'yolo-trt' },
        { pid: 760, user: 'root', cpu: 2.1, mem: 1.8, cmd: 'nvargus-daemon' },
        { pid: 540, user: 'root', cpu: 0.7, mem: 0.6, cmd: 'sshd' },
        { pid: 410, user: 'root', cpu: 0.3, mem: 0.4, cmd: 'systemd' },
        { pid: 1200, user: 'jetson', cpu: 0.2, mem: 0.3, cmd: 'tmux' }
      ]
    }
  ];

  /* 本地虚拟文件系统 */
  const LOCAL_FS = {
    '/Users/dev/projects/rterm': [
      { name: 'docs', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 17:27' },
      { name: 'design', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 17:29' },
      { name: 'crates', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 16:40' },
      { name: 'Cargo.toml', type: 'file', size: '2.4 KB', bytes: 2458, perms: '-rw-r--r--', mtime: '12-25 16:10' },
      { name: 'train_cfg_v2.yaml', type: 'file', size: '4.8 KB', bytes: 4915, perms: '-rw-r--r--', mtime: '12-25 15:02' },
      { name: 'dataset_shard_09.tar.zst', type: 'file', size: '482.0 MB', bytes: 505413632, perms: '-rw-r--r--', mtime: '12-24 22:18' },
      { name: 'bench_latency.py', type: 'file', size: '6.1 KB', bytes: 6246, perms: '-rwxr-xr-x', mtime: '12-24 19:45' }
    ],
    '/Users/dev/projects/rterm/docs': [
      { name: 'architecture.md', type: 'file', size: '18.6 KB', bytes: 19046, perms: '-rw-r--r--', mtime: '12-25 17:28' },
      { name: 'x11-security.md', type: 'file', size: '7.2 KB', bytes: 7372, perms: '-rw-r--r--', mtime: '12-24 11:20' }
    ],
    '/Users/dev/projects/rterm/design': [
      { name: 'index.html', type: 'file', size: '14.2 KB', bytes: 14540, perms: '-rw-r--r--', mtime: '12-25 17:30' },
      { name: 'tokens.css', type: 'file', size: '4.1 KB', bytes: 4198, perms: '-rw-r--r--', mtime: '12-25 17:29' },
      { name: 'app.css', type: 'file', size: '24.8 KB', bytes: 25395, perms: '-rw-r--r--', mtime: '12-25 17:29' }
    ],
    '/Users/dev/projects/rterm/crates': [
      { name: 'rterm-ssh', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 16:40' },
      { name: 'rterm-x11', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 16:40' },
      { name: 'rterm-sftp', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 16:40' }
    ]
  };

  /* 远端虚拟文件系统（按主机 ID 组织） */
  const REMOTE_FS = {
    'gpu-a100-node-04': {
      '/opt/ml-cluster/workspace': [
        { name: 'checkpoints', type: 'dir', size: '-', perms: 'drwxr-x---', mtime: '12-25 16:58' },
        { name: 'scripts', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 14:20' },
        { name: 'logs', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-25 17:22' },
        { name: 'train_v2.py', type: 'file', size: '18.4 KB', bytes: 18842, perms: '-rw-r--r--', mtime: '12-25 15:11' },
        { name: 'model_fp16.safetensors', type: 'file', size: '1.84 GB', bytes: 1975684956, perms: '-rw-r-----', mtime: '12-25 16:55' },
        { name: 'eval_metrics.json', type: 'file', size: '124.2 KB', bytes: 127180, perms: '-rw-r--r--', mtime: '12-25 17:19' },
        { name: 'run_x11_plot.sh', type: 'file', size: '1.2 KB', bytes: 1228, perms: '-rwxr-xr-x', mtime: '12-25 12:04' }
      ],
      '/opt/ml-cluster/workspace/checkpoints': [
        { name: 'step-40000.pt', type: 'file', size: '2.10 GB', bytes: 2254857830, perms: '-rw-r-----', mtime: '12-25 13:10' },
        { name: 'step-48000.pt', type: 'file', size: '2.10 GB', bytes: 2254857830, perms: '-rw-r-----', mtime: '12-25 16:55' }
      ],
      '/opt/ml-cluster/workspace/scripts': [
        { name: 'sync_dataset.sh', type: 'file', size: '2.1 KB', bytes: 2150, perms: '-rwxr-xr-x', mtime: '12-22 09:42' },
        { name: 'profile_cuda.py', type: 'file', size: '9.4 KB', bytes: 9625, perms: '-rw-r--r--', mtime: '12-23 18:11' }
      ],
      '/opt/ml-cluster/workspace/logs': [
        { name: 'train_20261225.log', type: 'file', size: '44.6 MB', bytes: 46766489, perms: '-rw-r--r--', mtime: '12-25 17:25' },
        { name: 'nccl_debug.log', type: 'file', size: '6.8 MB', bytes: 7130316, perms: '-rw-r--r--', mtime: '12-25 17:01' }
      ]
    },
    'prod-k8s-master-01': {
      '/etc/kubernetes/manifests': [
        { name: 'kube-apiserver.yaml', type: 'file', size: '4.1 KB', bytes: 4198, perms: '-rw-------', mtime: '12-10 04:12' },
        { name: 'etcd.yaml', type: 'file', size: '2.9 KB', bytes: 2969, perms: '-rw-------', mtime: '12-10 04:12' },
        { name: 'kube-scheduler.yaml', type: 'file', size: '1.8 KB', bytes: 1843, perms: '-rw-------', mtime: '12-10 04:12' },
        { name: 'kube-controller-manager.yaml', type: 'file', size: '3.6 KB', bytes: 3686, perms: '-rw-------', mtime: '12-10 04:12' }
      ]
    },
    'bastion-sh-edge': {
      '/home/secops': [
        { name: 'audit-reports', type: 'dir', size: '-', perms: 'drwx------', mtime: '12-25 08:00' },
        { name: 'sshd_config.d', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-19 14:22' },
        { name: 'authorized_principals', type: 'file', size: '842 B', bytes: 842, perms: '-rw-r--r--', mtime: '12-20 11:30' }
      ]
    },
    'staging-db-pg16': {
      '/var/lib/pgsql/16/data': [
        { name: 'pg_wal', type: 'dir', size: '-', perms: 'drwx------', mtime: '12-25 17:20' },
        { name: 'postgresql.conf', type: 'file', size: '29.4 KB', bytes: 30105, perms: '-rw-------', mtime: '12-18 15:40' },
        { name: 'pg_hba.conf', type: 'file', size: '5.1 KB', bytes: 5222, perms: '-rw-------', mtime: '12-21 10:12' }
      ]
    },
    'arm-jetson-lab': {
      '/home/jetson/vision': [
        { name: 'models', type: 'dir', size: '-', perms: 'drwxr-xr-x', mtime: '12-24 19:00' },
        { name: 'camera_preview.py', type: 'file', size: '4.6 KB', bytes: 4710, perms: '-rwxr-xr-x', mtime: '12-24 20:14' },
        { name: 'calib_intrinsics.yaml', type: 'file', size: '1.9 KB', bytes: 1945, perms: '-rw-r--r--', mtime: '12-23 13:28' }
      ]
    }
  };

  /* 初始 SFTP 传输队列 */
  const INITIAL_TRANSFERS = [
    { id: 'tf-101', name: 'model_fp16.safetensors', direction: 'download', sizeLabel: '1.84 GB', progress: 64, speedMB: 48.6, status: 'running' },
    { id: 'tf-102', name: 'dataset_shard_09.tar.zst', direction: 'upload', sizeLabel: '482.0 MB', progress: 100, speedMB: 0, status: 'done' }
  ];

  /* 密钥库 Vault 初始数据 */
  const VAULT_KEYS = [
    { id: 'k-1', name: 'id_ed25519_work', type: 'ED25519', fingerprint: 'SHA256:pL9kM2nB4vC6xZ8aS0dF2gH4jK6lQ8wE0rT2yU4iO6p', loadedInAgent: true, source: 'Keychain / Agent', created: '2026-04-12' },
    { id: 'k-2', name: 'ops_ed25519_prod', type: 'ED25519', fingerprint: 'SHA256:qW1eR3tY5uI7oP9aS1dF3gH5jK7lZ9xC1vB3nM5qW7e', loadedInAgent: true, source: 'Encrypted Vault', created: '2026-07-03' },
    { id: 'k-3', name: 'yubikey_5c_nfc_sk', type: 'ED25519-SK', fingerprint: 'SHA256:8xC2vB4nM6qW8eR0tY2uI4oP6aS8dF0gH2jK4lZ6xC8', loadedInAgent: false, source: 'FIDO2 Hardware', created: '2026-09-18' },
    { id: 'k-4', name: 'dba_ca_ephemeral-cert', type: 'SSH-CERT', fingerprint: 'SHA256:3dF5gH7jK9lZ1xC3vB5nM7qW9eR1tY3uI5oP7aS9dF1', loadedInAgent: true, source: 'OpenSSH CA (24h)', created: '2026-12-25' }
  ];

  /* 端口转发初始规则 */
  const INITIAL_TUNNELS = [
    { id: 'tn-1', name: 'TensorBoard 控制台', type: 'Local (-L)', hostId: 'gpu-a100-node-04', bind: '127.0.0.1:6006', target: 'localhost:6006', active: true, traffic: '18.4 MB' },
    { id: 'tn-2', name: 'Kubernetes API 安全通道', type: 'Local (-L)', hostId: 'prod-k8s-master-01', bind: '127.0.0.1:16443', target: '10.24.18.11:6443', active: true, traffic: '42.1 MB' },
    { id: 'tn-3', name: '内网动态 SOCKS5 代理', type: 'Dynamic (-D)', hostId: 'bastion-sh-edge', bind: '127.0.0.1:1080', target: '*:*', active: false, traffic: '0 B' },
    { id: 'tn-4', name: '远程回调调试端口', type: 'Remote (-R)', hostId: 'gpu-a100-node-04', bind: '0.0.0.0:9229', target: '127.0.0.1:9229', active: false, traffic: '0 B' }
  ];

  /* 本地 X Server 三平台诊断信息 */
  const X11_PLATFORMS = [
    {
      id: 'macos',
      name: 'macOS · XQuartz',
      status: '已就绪',
      ok: true,
      endpoint: '/private/tmp/com.apple.launchd.a8K2/org.xquartz:0',
      detail: 'XQuartz 2.8.5 运行中 · MIT-MAGIC-COOKIE-1 授权文件已验证'
    },
    {
      id: 'linux',
      name: 'Linux · X11 / XWayland',
      status: '兼容路径',
      ok: true,
      endpoint: '/tmp/.X11-unix/X0 (fallback: @/tmp/.X11-unix/X0)',
      detail: '优先使用 Unix Domain Socket 转发，自动探测 XWayland 与 xauth'
    },
    {
      id: 'windows',
      name: 'Windows · VcXsrv / WSLg',
      status: '待检测',
      ok: false,
      endpoint: '127.0.0.1:6000 (DISPLAY=127.0.0.1:0.0)',
      detail: '支持 VcXsrv / X410 / MobaXterm X Server / WSLg 回环端口自动探测'
    }
  ];

  /* 创建单台主机的初始 60 点遥测环形缓冲 */
  function createTelemetry(host) {
    const len = 60;
    const baseCpu = host.id === 'gpu-a100-node-04' ? 48 : host.id === 'prod-k8s-master-01' ? 28 : host.id === 'staging-db-pg16' ? 35 : 14;
    const cpuUser = [];
    const cpuSys = [];
    const netRx = [];
    const netTx = [];
    let u = baseCpu;
    let s = Math.max(4, Math.round(baseCpu * 0.22));
    for (let i = 0; i < len; i++) {
      u = clamp(u + (Math.random() - 0.48) * 6, 6, 86);
      s = clamp(s + (Math.random() - 0.5) * 2.5, 2, 18);
      cpuUser.push(Number(u.toFixed(1)));
      cpuSys.push(Number(s.toFixed(1)));
      netRx.push(Number((Math.random() * 14 + (host.id === 'gpu-a100-node-04' ? 18 : 3)).toFixed(1)));
      netTx.push(Number((Math.random() * 9 + (host.id === 'gpu-a100-node-04' ? 9 : 1.5)).toFixed(1)));
    }
    const coreCount = 8;
    const cores = Array.from({ length: coreCount }, (_, idx) => clamp(Math.round(u + s + (Math.random() - 0.5) * 34), 3, 98));
    const memUsedRatio = host.id === 'gpu-a100-node-04' ? 0.56 : host.id === 'staging-db-pg16' ? 0.61 : 0.42;
    const memCacheRatio = 0.2;
    const memBufRatio = 0.05;
    return {
      cpuUser,
      cpuSys,
      cores,
      netRx,
      netTx,
      memUsedGiB: Number((host.memTotalGiB * memUsedRatio).toFixed(1)),
      memCacheGiB: Number((host.memTotalGiB * memCacheRatio).toFixed(1)),
      memBufGiB: Number((host.memTotalGiB * memBufRatio).toFixed(1)),
      memTotalGiB: host.memTotalGiB,
      swapUsedGiB: Number((host.memTotalGiB * 0.02).toFixed(1)),
      swapTotalGiB: Math.max(4, Math.round(host.memTotalGiB * 0.06)),
      rttMs: host.rttMs
    };
  }

  /* 步进更新单台主机遥测数据（保证内存分量总和不超过物理内存） */
  function stepTelemetry(t, host) {
    const lastU = t.cpuUser[t.cpuUser.length - 1];
    const lastS = t.cpuSys[t.cpuSys.length - 1];
    const nextU = clamp(lastU + (Math.random() - 0.49) * 7.5, 4, 88);
    const nextS = clamp(lastS + (Math.random() - 0.5) * 2.4, 2, 18);
    t.cpuUser.shift();
    t.cpuUser.push(Number(nextU.toFixed(1)));
    t.cpuSys.shift();
    t.cpuSys.push(Number(nextS.toFixed(1)));
    t.cores = t.cores.map((c) => clamp(Math.round(c * 0.55 + (nextU + nextS) * 0.45 + (Math.random() - 0.5) * 26), 2, 99));

    const rxSpike = host.id === 'gpu-a100-node-04' ? 16 : 3.5;
    const txSpike = host.id === 'gpu-a100-node-04' ? 8.5 : 2.1;
    t.netRx.shift();
    t.netRx.push(Number(clamp(t.netRx[t.netRx.length - 1] * 0.5 + (Math.random() * 14 + rxSpike) * 0.5, 0.4, 98).toFixed(1)));
    t.netTx.shift();
    t.netTx.push(Number(clamp(t.netTx[t.netTx.length - 1] * 0.5 + (Math.random() * 8 + txSpike) * 0.5, 0.2, 68).toFixed(1)));

    t.memUsedGiB = Number(clamp(t.memUsedGiB + (Math.random() - 0.5) * 1.4, t.memTotalGiB * 0.2, t.memTotalGiB * 0.72).toFixed(1));
    t.rttMs = Math.max(4, Math.round(host.rttMs + (Math.random() - 0.5) * 4));
  }

  /* 内置模拟终端命令解释器 */
  function execCommand(cmdRaw, host, cwd) {
    const cmd = cmdRaw.trim();
    const parts = cmd.split(/\s+/);
    const bin = parts[0] || '';
    const arg = parts.slice(1).join(' ');

    if (!cmd) return { lines: [] };
    if (bin === 'clear') return { clear: true, lines: [] };

    if (bin === 'help') {
      return {
        lines: [
          { cls: 'cyan', text: '可用演示命令:' },
          { cls: '', text: '  xclock / xeyes / glxgears   触发 X11 图形转发并打开模拟远端窗口' },
          { cls: '', text: '  ls / ll / pwd / cd <dir>    浏览远端工作目录（与 SFTP 视图对应）' },
          { cls: '', text: '  nvidia-smi                  查看 GPU 节点显存与算力利用率' },
          { cls: '', text: '  uname -a / uptime / env     查看系统内核与 X11 环境变量' },
          { cls: '', text: '  df -h / free -h / ps        查看存储、内存与活跃进程' },
          { cls: '', text: '  clear                       清空当前终端输出' }
        ]
      };
    }

    if (bin === 'pwd') {
      return { lines: [{ cls: '', text: cwd }] };
    }

    if (bin === 'cd') {
      const hostFs = REMOTE_FS[host.id] || {};
      if (!arg || arg === '~') return { cwd: host.remoteRoot, lines: [] };
      if (arg === '..') {
        const segs = cwd.split('/').filter(Boolean);
        if (segs.length > 1) segs.pop();
        return { cwd: '/' + segs.join('/'), lines: [] };
      }
      const next = arg.startsWith('/') ? arg : `${cwd.replace(/\/$/, '')}/${arg}`;
      if (hostFs[next]) return { cwd: next, lines: [] };
      return { lines: [{ cls: 'red', text: `bash: cd: ${arg}: 没有那个文件或目录` }] };
    }

    if (bin === 'ls' || bin === 'll') {
      const hostFs = REMOTE_FS[host.id] || {};
      const entries = hostFs[cwd] || [];
      if (bin === 'll') {
        return {
          lines: entries.map((e) => ({
            cls: e.type === 'dir' ? 'blue' : e.perms.includes('x') ? 'green' : '',
            text: `${e.perms}  1 ${host.user.padEnd(6)} ${host.user.padEnd(6)} ${String(e.size).padStart(9)}  ${e.mtime}  ${e.name}${e.type === 'dir' ? '/' : ''}`
          }))
        };
      }
      return {
        lines: [{ cls: 'blue', text: entries.map((e) => (e.type === 'dir' ? e.name + '/' : e.name)).join('   ') || '(空目录)' }]
      };
    }

    if (bin === 'uname') {
      return { lines: [{ cls: '', text: `Linux ${host.name} ${host.kernel} #1 SMP PREEMPT_DYNAMIC ${host.arch} GNU/Linux` }] };
    }

    if (bin === 'uptime') {
      return { lines: [{ cls: '', text: ` 17:28:14 up ${host.uptime},  2 users,  load average: ${host.load}` }] };
    }

    if (bin === 'env') {
      return {
        lines: [
          { cls: '', text: `USER=${host.user}` },
          { cls: '', text: `PWD=${cwd}` },
          { cls: 'cyan', text: `SSH_CONNECTION=10.24.0.9 54812 ${host.host} ${host.port}` },
          { cls: host.x11.enabled ? 'amber' : 'dim', text: host.x11.enabled ? `DISPLAY=${host.x11.display}  # rterm-x11 (${host.x11.trusted ? 'Trusted' : 'Untrusted'})` : 'DISPLAY=(未开启 X11 转发)' },
          { cls: '', text: 'TERM=xterm-256color' }
        ]
      };
    }

    if (bin === 'df') {
      return {
        lines: [
          { cls: 'dim', text: 'Filesystem        Size  Used  Use%  Mounted on' },
          ...host.disks.map((d) => ({ cls: '', text: `/dev/nvme0n1p1    ${d.total.padEnd(5)} ${d.used.padEnd(5)} ${String(d.pct + '%').padEnd(5)} ${d.mount}` }))
        ]
      };
    }

    if (bin === 'free') {
      return {
        lines: [
          { cls: 'dim', text: '               total        used        free      buff/cache' },
          { cls: '', text: `Mem:        ${String(host.memTotalGiB + 'Gi').padEnd(11)} ${String(Math.round(host.memTotalGiB * 0.56) + 'Gi').padEnd(11)} ${String(Math.round(host.memTotalGiB * 0.19) + 'Gi').padEnd(11)} ${Math.round(host.memTotalGiB * 0.25)}Gi` }
        ]
      };
    }

    if (bin === 'ps') {
      return {
        lines: [
          { cls: 'dim', text: '  PID USER     %CPU  %MEM  COMMAND' },
          ...host.processes.map((p) => ({
            cls: '',
            text: `${String(p.pid).padStart(5)} ${p.user.padEnd(8)} ${p.cpu.toFixed(1).padStart(4)}  ${p.mem.toFixed(1).padStart(4)}  ${p.cmd}`
          }))
        ]
      };
    }

    if (bin === 'nvidia-smi') {
      if (host.id !== 'gpu-a100-node-04') {
        return { lines: [{ cls: 'dim', text: 'NVIDIA-SMI: 未在当前主机检测到 GPU 设备。' }] };
      }
      return {
        lines: [
          { cls: 'cyan', text: '+-------------------------------------------------------------------------+' },
          { cls: '', text: '| NVIDIA-SMI 550.90.07    Driver Version: 550.90.07    CUDA Version: 12.4 |' },
          { cls: '', text: '| 0  NVIDIA A100-SXM4-80GB   On  | 00000000:10:00.0 |  64210MiB / 81920MiB | 88% |' },
          { cls: '', text: '| 1  NVIDIA A100-SXM4-80GB   On  | 00000000:20:00.0 |  62890MiB / 81920MiB | 86% |' },
          { cls: '', text: '| 2  NVIDIA A100-SXM4-80GB   On  | 00000000:90:00.0 |  61104MiB / 81920MiB | 84% |' },
          { cls: '', text: '| 3  NVIDIA A100-SXM4-80GB   On  | 00000000:B0:00.0 |  63440MiB / 81920MiB | 90% |' },
          { cls: 'cyan', text: '+-------------------------------------------------------------------------+' }
        ]
      };
    }

    if (bin === 'xclock' || bin === 'xeyes' || bin === 'glxgears' || bin === 'matplotlib') {
      if (!host.x11.enabled) {
        return {
          lines: [
            { cls: 'amber', text: `Error: Can't open display: (当前主机未开启 X11 转发)` },
            { cls: 'dim', text: '提示：请在左侧悬停主机点击「编辑」开启 X11 转发，或切换至 gpu-a100-node-04。' }
          ]
        };
      }
      return {
        openX11App: bin,
        lines: [
          { cls: 'amber', text: `[rterm-x11] sshd opened reverse channel -> ${host.x11.display}` },
          { cls: 'green', text: `[rterm-x11] Spoofed MIT-MAGIC-COOKIE-1 verified & replaced with local Xauthority` },
          { cls: 'cyan', text: `[rterm-x11] Zero-copy forwarding active (${host.x11.trusted ? 'Trusted -Y' : 'Untrusted -X'}) -> launching ${bin}` }
        ]
      };
    }

    return {
      lines: [
        { cls: 'red', text: `bash: ${bin}: 未找到命令（原型内置模拟命令，输入 help 查看支持列表）` }
      ]
    };
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  window.RTERM_MOCK = {
    AUTH_META,
    HOSTS,
    LOCAL_FS,
    REMOTE_FS,
    INITIAL_TRANSFERS,
    VAULT_KEYS,
    INITIAL_TUNNELS,
    X11_PLATFORMS,
    createTelemetry,
    stepTelemetry,
    execCommand
  };
})();
