//! rterm-ssh 端到端真协议集成测试。
//!
//! 在本机 `127.0.0.1:0` 上启动真实 `russh::server`（支持密码、Ed25519 公钥、2FA
//! Keyboard-Interactive、Direct-TCPIP ProxyJump、X11 反向通道、SFTP 子系统与 exec 探针），
//! 全面验证客户端所有核心协议链路。

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use rterm_auth::{AuthCallback, AutoAcceptHostKeyCallback, verify_host_key};
use rterm_core::{
    AuthChallenge, AuthFallbackChain, AuthMethod, ChallengeAnswer, ConflictPolicy,
    FilePreviewKind, FilePreviewMode, FileSecretStore, HostConfig, HostKeyVerdict,
    MemorySecretStore, MonitorConfig, RtermResult, TransferDirection, TransferStatus, TunnelRule,
    TunnelType, X11ForwardConfig,
};
use rterm_sftp::TransferManager;
use rterm_ssh::SessionManager;
use rterm_x11::{LocalX11Endpoint, SpoofedCookie, X11ProxyContext};
use russh::keys::key::safe_rng;
use russh::keys::ssh_key::{Algorithm, PrivateKey};
use russh::server::{Auth, ChannelOpenHandle, Msg, Response, Server as _, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{
    Data, FileAttributes, Handle as SftpProtoHandle, OpenFlags, Status, StatusCode, Version,
    Attrs, SftpHandle, SftpString, Name, File,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct TestServer {
    allowed_pubkey: russh::keys::PublicKey,
    x11_trigger_addr: Option<SocketAddr>,
    x11_send_bad_cookie: Arc<AtomicBool>,
    last_x11_cookie: Arc<Mutex<Option<String>>>,
}

impl russh::server::Server for TestServer {
    type Handler = TestServerHandler;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        TestServerHandler {
            allowed_pubkey: self.allowed_pubkey.clone(),
            x11_trigger_addr: self.x11_trigger_addr,
            x11_send_bad_cookie: Arc::clone(&self.x11_send_bad_cookie),
            last_x11_cookie: Arc::clone(&self.last_x11_cookie),
            channels: Arc::new(Mutex::new(HashMap::new())),
            shell_channels: HashSet::new(),
            remote_listeners: Arc::new(Mutex::new(HashMap::new())),
            ki_round: 0,
        }
    }
}

struct TestServerHandler {
    allowed_pubkey: russh::keys::PublicKey,
    x11_trigger_addr: Option<SocketAddr>,
    x11_send_bad_cookie: Arc<AtomicBool>,
    last_x11_cookie: Arc<Mutex<Option<String>>>,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<Msg>>>>,
    shell_channels: HashSet<ChannelId>,
    remote_listeners: Arc<Mutex<HashMap<u32, CancellationToken>>>,
    ki_round: usize,
}

impl russh::server::Handler for TestServerHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == "ops" && password == "rterm-pass" {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if key.public_key.key_data() == self.allowed_pubkey.key_data() {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        user: &str,
        _submethods: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        if user != "mfa" {
            return Ok(Auth::reject());
        }
        if self.ki_round == 0 || response.is_none() {
            self.ki_round += 1;
            return Ok(Auth::Partial {
                name: "2FA".into(),
                instructions: "请输入演示动态码".into(),
                prompts: vec![("Verification code: ".into(), true)].into(),
            });
        }
        let resp = response.unwrap();
        let answers: Vec<_> = resp.collect();
        if answers.first().map(|b| b.as_ref()) == Some(b"482916".as_slice()) {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().await.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let _ = reply.accept().await;
        let addr = format!("{host_to_connect}:{port_to_connect}");
        tokio::spawn(async move {
            if let Ok(mut target) = tokio::net::TcpStream::connect(&addr).await {
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut target).await;
            }
        });
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        let bind_addr = if address.is_empty() { "127.0.0.1" } else { address };
        let Ok(listener) = TcpListener::bind((bind_addr, *port as u16)).await else {
            return Ok(false);
        };
        let bound_port = listener.local_addr().map(|a| a.port() as u32).unwrap_or(*port);
        *port = bound_port;

        let cancel = CancellationToken::new();
        self.remote_listeners
            .lock()
            .await
            .insert(bound_port, cancel.clone());
        let handle = session.handle();
        let bind_owned = bind_addr.to_owned();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = listener.accept() => {
                        let Ok((mut tcp, peer)) = res else { break };
                        let h = handle.clone();
                        let b = bind_owned.clone();
                        let c = cancel.clone();
                        tokio::spawn(async move {
                            if let Ok(ch) = h
                                .channel_open_forwarded_tcpip(
                                    b,
                                    bound_port,
                                    peer.ip().to_string(),
                                    peer.port() as u32,
                                )
                                .await
                            {
                                let mut stream = ch.into_stream();
                                tokio::select! {
                                    _ = c.cancelled() => {}
                                    _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream) => {}
                                }
                            }
                        });
                    }
                }
            }
        });
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _address: &str,
        port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        if let Some(cancel) = self.remote_listeners.lock().await.remove(&port) {
            cancel.cancel();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _col: u32,
        _row: u32,
        _pw: u32,
        _ph: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        Ok(())
    }

    async fn x11_request(
        &mut self,
        channel: ChannelId,
        _single: bool,
        _proto: &str,
        cookie: &str,
        _screen: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        *self.last_x11_cookie.lock().await = Some(cookie.to_owned());
        session.channel_success(channel)?;

        // 模拟远端 X11 应用（如 xclock）立即反向连接
        if self.x11_trigger_addr.is_some() {
            let cookie_hex = if self.x11_send_bad_cookie.load(Ordering::Relaxed) {
                "00".repeat(16)
            } else {
                cookie.to_owned()
            };
            let handle = session.handle();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(60)).await;
                if let Ok(ch) = handle.channel_open_x11("127.0.0.1", 50000).await {
                    let mut stream = ch.into_stream();
                    let raw_cookie = hex::decode(&cookie_hex).unwrap();
                    let setup = build_x11_setup(&raw_cookie);
                    let _ = stream.write_all(&setup).await;
                    let mut ack = [0u8; 6];
                    let _ = stream.read_exact(&mut ack).await;
                }
            });
        }
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.shell_channels.insert(channel);
        session.channel_success(channel)?;
        session.data(channel, "SHELL_READY\n".as_bytes().to_vec())?;
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        // 仅对交互式 Shell 通道回显，避免污染 SFTP / ProxyJump 二进制数据流
        if self.shell_channels.contains(&channel) {
            let mut echoed = b"ECHO:".to_vec();
            echoed.extend_from_slice(data);
            session.data(channel, echoed)?;
        }
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        session.data(channel, b"===RTERM_SEC:UNAME===\nLinux 6.8.0 x86_64\n===RTERM_SEC:OS===\nUbuntu Test\n".to_vec())?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name == "sftp"
            && let Some(ch) = self.channels.lock().await.remove(&channel_id)
        {
            session.channel_success(channel_id)?;
            let sftp = MemSftp::default();
            tokio::spawn(async move {
                russh_sftp::server::run(ch.into_stream(), sftp).await;
            });
        } else {
            session.channel_failure(channel_id)?;
        }
        Ok(())
    }
}

fn build_x11_setup(cookie: &[u8]) -> Vec<u8> {
    let name = b"MIT-MAGIC-COOKIE-1";
    let pad4 = |n: usize| (n + 3) & !3;
    let mut b = Vec::new();
    b.push(b'l');
    b.push(0);
    b.extend_from_slice(&11u16.to_le_bytes());
    b.extend_from_slice(&0u16.to_le_bytes());
    b.extend_from_slice(&(name.len() as u16).to_le_bytes());
    b.extend_from_slice(&(cookie.len() as u16).to_le_bytes());
    b.extend_from_slice(&[0, 0]);
    b.extend_from_slice(name);
    b.resize(b.len() + (pad4(name.len()) - name.len()), 0);
    b.extend_from_slice(cookie);
    b.resize(b.len() + (pad4(cookie.len()) - cookie.len()), 0);
    b
}

/// 内存态 SFTP 服务端（用于完整验证上传、下载、断点续传、目录、跨服直传与权限命令）。
#[derive(Default)]
struct MemSftp {
    files: HashMap<String, Vec<u8>>,
    dirs: HashSet<String>,
    modes: HashMap<String, u32>,
    handles: HashMap<String, String>,
    dir_handles: HashMap<String, (String, bool)>,
    next_id: u32,
}

impl MemSftp {
    fn norm_path(p: &str) -> String {
        let trimmed = p.trim_end_matches('/');
        if trimmed.is_empty() {
            "/".to_owned()
        } else {
            trimmed.to_owned()
        }
    }

    fn parent_of(p: &str) -> String {
        let n = Self::norm_path(p);
        if n == "/" {
            return "/".to_owned();
        }
        match n.rfind('/') {
            Some(0) => "/".to_owned(),
            Some(i) => n[..i].to_owned(),
            None => "/".to_owned(),
        }
    }

    fn basename_of(p: &str) -> String {
        let n = Self::norm_path(p);
        match n.rfind('/') {
            Some(i) => n[i + 1..].to_owned(),
            None => n,
        }
    }
}

impl russh_sftp::server::Handler for MemSftp {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        self.dirs.insert("/".to_owned());
        Ok(Version::new())
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        let key = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        self.handles.remove(&key);
        self.dir_handles.remove(&key);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn realpath(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        Ok(Name {
            id,
            files: vec![File::new(Self::norm_path(&path.to_string()), FileAttributes::dummy())],
        })
    }

    async fn mkdir(
        &mut self,
        id: u32,
        path: SftpString,
        _attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        let p = Self::norm_path(&path.to_string());
        self.dirs.insert(p);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<SftpProtoHandle, Self::Error> {
        let dir = Self::norm_path(&path.to_string());
        self.next_id += 1;
        let hid = format!("dir-{}", self.next_id);
        self.dir_handles.insert(hid.clone(), (dir, false));
        Ok(SftpProtoHandle {
            id,
            handle: SftpHandle::from(hid),
        })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        let hkey = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let (dir, sent) = self
            .dir_handles
            .get_mut(&hkey)
            .ok_or(StatusCode::Failure)?;
        if *sent {
            return Err(StatusCode::Eof);
        }
        *sent = true;
        let target_dir = dir.clone();

        let mut files = Vec::new();
        for d in &self.dirs {
            if d == "/" || d == &target_dir {
                continue;
            }
            if Self::parent_of(d) == target_dir {
                let mut attr = FileAttributes::dummy();
                attr.size = Some(0);
                attr.permissions = Some(0o040755);
                files.push(File::new(Self::basename_of(d), attr));
            }
        }
        for (k, v) in &self.files {
            if Self::parent_of(k) == target_dir {
                let mut attr = FileAttributes::dummy();
                attr.size = Some(v.len() as u64);
                attr.permissions = Some(0o100000 | (*self.modes.get(k).unwrap_or(&0o644) & 0o7777));
                files.push(File::new(Self::basename_of(k), attr));
            }
        }
        Ok(Name { id, files })
    }

    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let p = Self::norm_path(&path.to_string());
        if self.dirs.contains(&p) {
            let mut attrs = FileAttributes::empty();
            attrs.size = Some(0);
            attrs.permissions = Some(0o040755);
            return Ok(Attrs { id, attrs });
        }
        let data = self.files.get(&p).ok_or(StatusCode::NoSuchFile)?;
        let mut attrs = FileAttributes::empty();
        attrs.size = Some(data.len() as u64);
        attrs.permissions = Some(0o100000 | (*self.modes.get(&p).unwrap_or(&0o644) & 0o7777));
        Ok(Attrs { id, attrs })
    }

    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        self.stat(id, path).await
    }

    async fn remove(&mut self, id: u32, filename: SftpString) -> Result<Status, Self::Error> {
        let p = Self::norm_path(&filename.to_string());
        if self.files.remove(&p).is_none() {
            return Err(StatusCode::NoSuchFile);
        }
        self.modes.remove(&p);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn rmdir(&mut self, id: u32, path: SftpString) -> Result<Status, Self::Error> {
        let p = Self::norm_path(&path.to_string());
        let has_child = self
            .files
            .keys()
            .any(|k| Self::parent_of(k) == p)
            || self.dirs.iter().any(|d| d != &p && Self::parent_of(d) == p);
        if has_child {
            return Err(StatusCode::Failure);
        }
        if !self.dirs.remove(&p) {
            return Err(StatusCode::NoSuchFile);
        }
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn rename(
        &mut self,
        id: u32,
        oldpath: SftpString,
        newpath: SftpString,
    ) -> Result<Status, Self::Error> {
        let old = Self::norm_path(&oldpath.to_string());
        let new = Self::norm_path(&newpath.to_string());
        if let Some(data) = self.files.remove(&old) {
            self.files.insert(new.clone(), data);
            if let Some(m) = self.modes.remove(&old) {
                self.modes.insert(new, m);
            }
            return Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".into(),
                language_tag: "en-US".into(),
            });
        }
        Err(StatusCode::NoSuchFile)
    }

    async fn setstat(
        &mut self,
        id: u32,
        path: SftpString,
        attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        if let Some(m) = attrs.permissions {
            self.modes.insert(Self::norm_path(&path.to_string()), m & 0o7777);
        }
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<SftpProtoHandle, Self::Error> {
        let name = Self::norm_path(&filename.to_string());
        if pflags.contains(OpenFlags::TRUNCATE) || !self.files.contains_key(&name) {
            if pflags.contains(OpenFlags::CREATE) || pflags.contains(OpenFlags::TRUNCATE) {
                self.files.insert(name.clone(), Vec::new());
            } else {
                return Err(StatusCode::NoSuchFile);
            }
        }
        self.next_id += 1;
        let hid = format!("h-{}", self.next_id);
        self.handles.insert(hid.clone(), name);
        Ok(SftpProtoHandle {
            id,
            handle: SftpHandle::from(hid),
        })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let hkey = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let name = self
            .handles
            .get(&hkey)
            .cloned()
            .ok_or(StatusCode::Failure)?;
        let buf = self.files.entry(name).or_default();
        let off = offset as usize;
        if buf.len() < off + data.len() {
            buf.resize(off + data.len(), 0);
        }
        buf[off..off + data.len()].copy_from_slice(&data);
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        let hkey = String::from_utf8_lossy(handle.as_bytes()).into_owned();
        let name = self
            .handles
            .get(&hkey)
            .cloned()
            .ok_or(StatusCode::Failure)?;
        let buf = self.files.get(&name).ok_or(StatusCode::NoSuchFile)?;
        let off = offset as usize;
        if off >= buf.len() {
            return Err(StatusCode::Eof);
        }
        let end = (off + len as usize).min(buf.len());
        Ok(Data {
            id,
            data: buf[off..end].to_vec(),
        })
    }
}

async fn spawn_test_server(
    allowed_pubkey: russh::keys::PublicKey,
    x11_trigger_addr: Option<SocketAddr>,
    x11_send_bad_cookie: Arc<AtomicBool>,
) -> (SocketAddr, PrivateKey, Arc<Mutex<Option<String>>>) {
    let host_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let mut cfg = russh::server::Config::default();
    cfg.keys = vec![host_key.clone()];
    cfg.auth_rejection_time = Duration::from_millis(5);
    cfg.auth_rejection_time_initial = Some(Duration::from_millis(5));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let last_cookie = Arc::new(Mutex::new(None));
    let mut server = TestServer {
        allowed_pubkey,
        x11_trigger_addr,
        x11_send_bad_cookie,
        last_x11_cookie: Arc::clone(&last_cookie),
    };
    tokio::spawn(async move {
        let _ = server.run_on_socket(Arc::new(cfg), &listener).await;
    });
    (addr, host_key, last_cookie)
}

#[tokio::test]
async fn e2e_password_pubkey_2fa_proxyjump_sftp_x11_and_tunnels() {
    let tmp = tempfile::tempdir().unwrap();
    let kh_path = tmp.path().join("known_hosts");

    // 准备客户端 Ed25519 密钥
    let client_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let client_key_path = tmp.path().join("id_ed25519");
    std::fs::write(
        &client_key_path,
        client_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap()
            .as_bytes(),
    )
    .unwrap();

    // 启动模拟本地 X Server（验证收到了替换后的真实 Cookie）
    let mock_x_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_x_addr = mock_x_listener.local_addr().unwrap();
    let real_cookie = vec![0x77u8; 16];
    let real_cookie_c = real_cookie.clone();
    let x11_cookie_verified = Arc::new(AtomicBool::new(false));
    let x11_verified_c = Arc::clone(&x11_cookie_verified);
    tokio::spawn(async move {
        if let Ok((mut s, _)) = mock_x_listener.accept().await {
            let mut buf = vec![0u8; 64];
            if let Ok(n) = s.read(&mut buf).await
                && buf[..n].windows(16).any(|w| w == real_cookie_c.as_slice())
            {
                x11_verified_c.store(true, Ordering::Relaxed);
                let _ = s.write_all(b"X11-OK").await;
            }
        }
    });

    // 启动目标 Echo 服务（用于 Local / SOCKS5 转发测试）
    let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let echo_addr = echo_listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            if let Ok((mut s, _)) = echo_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 128];
                    if let Ok(n) = s.read(&mut buf).await
                        && n > 0
                    {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        }
    });

    // 启动真实 SSH 服务端
    let bad_cookie_flag = Arc::new(AtomicBool::new(false));
    let (ssh_addr, host_key, last_cookie) = spawn_test_server(
        client_key.public_key().clone(),
        Some(mock_x_addr),
        Arc::clone(&bad_cookie_flag),
    )
    .await;

    let manager = SessionManager::with_known_hosts(kh_path.clone());
    let secrets: Arc<dyn rterm_core::SecretStore> = Arc::new(MemorySecretStore::new());
    let pty_output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let pty_c = Arc::clone(&pty_output);

    // 1. 测试 Password + 首次 HostKey 确认 + X11 欺骗 Cookie 替换 + PTY 回显
    let fake_cookie = SpoofedCookie::from_raw([0xAA; 16]);
    let x11_ctx = X11ProxyContext::with_explicit(
        fake_cookie.clone(),
        Some(real_cookie.clone()),
        LocalX11Endpoint::Tcp("127.0.0.1".into(), mock_x_addr.port()),
        false,
    );

    let host_pwd = HostConfig {
        id: "h-pwd".into(),
        name: "test-pwd".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: true,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig {
            enabled: true,
            trusted: false,
            cookie_proxy: true,
            screen_number: 0,
            local_display_override: None,
            untrusted_timeout_secs: 600,
        },
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    let cb_pwd = Arc::new(AutoAcceptHostKeyCallback {
        trust_unknown: true,
        password: Some("rterm-pass".into()),
        otp_responses: vec![],
    });
    let info = manager
        .connect_host(
            host_pwd.clone(),
            std::slice::from_ref(&host_pwd),
            Arc::clone(&secrets),
            cb_pwd,
            |_| {},
            move |_sid, _pid, chunk| {
                let p = Arc::clone(&pty_c);
                tokio::spawn(async move { p.lock().await.extend_from_slice(&chunk) });
            },
            80,
            24,
            Some(x11_ctx),
        )
        .await
        .expect("Password 连接应成功");

    assert_eq!(info.auth_used, "Password");
    assert_eq!(
        verify_host_key("127.0.0.1", ssh_addr.port(), host_key.public_key(), &kh_path),
        HostKeyVerdict::Trusted
    );

    // 验证 X11 服务器收到的是欺骗 Cookie，但本机 X Server 收到的是真实 Cookie
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert_eq!(
        last_cookie.lock().await.as_deref(),
        Some(fake_cookie.hex())
    );
    assert!(x11_cookie_verified.load(Ordering::Relaxed));

    // 验证 PTY 写入与回显
    manager
        .write_terminal(&info.session_id, "main", b"ping")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    let out_str = String::from_utf8_lossy(&*pty_output.lock().await).into_owned();
    assert!(out_str.contains("SHELL_READY"));
    assert!(out_str.contains("ECHO:ping"));

    // 2. 验证 SFTP 上传、权限修改与下载
    let sftp = manager.get_or_open_sftp(&info.session_id).await.unwrap();
    let tm = TransferManager::new(2, 0);
    let src_file = tmp.path().join("upload.bin");
    let dst_file = tmp.path().join("download.bin");
    let payload = vec![0x42u8; 96 * 1024];
    std::fs::write(&src_file, &payload).unwrap();

    let up = tm
        .enqueue_upload(
            info.session_id.clone(),
            sftp.clone(),
            src_file,
            "/upload.bin".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;
    let list = tm.list_transfers().await;
    assert_eq!(
        list.iter().find(|t| t.id == up.id).unwrap().status,
        TransferStatus::Completed
    );

    sftp.chmod("/upload.bin", 0o755).await.unwrap();
    let (_root, entries) = sftp.list_dir("/").await.unwrap();
    assert!(entries.iter().any(|e| e.name == "upload.bin" && e.mode == 0o755));

    let dl = tm
        .enqueue_download(
            info.session_id.clone(),
            sftp,
            "/upload.bin".into(),
            dst_file.clone(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .iter()
            .find(|t| t.id == dl.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );
    assert_eq!(std::fs::read(&dst_file).unwrap(), payload);

    // 2.1 验证 SFTP BLAKE3 断点续传（预先截断保留前半段，确认续传偏移 > 0）
    let partial_dl = tmp.path().join("partial_resume.bin");
    std::fs::write(&partial_dl, &payload[..70 * 1024]).unwrap();
    let sftp_for_resume = manager.get_or_open_sftp(&info.session_id).await.unwrap();
    let resumed = tm
        .enqueue_download(
            info.session_id.clone(),
            sftp_for_resume,
            "/upload.bin".into(),
            partial_dl.clone(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;
    let resumed_snap = tm
        .list_transfers()
        .await
        .into_iter()
        .find(|t| t.id == resumed.id)
        .unwrap();
    assert_eq!(resumed_snap.status, TransferStatus::Completed);
    assert_eq!(resumed_snap.resumed_from_offset, (70 * 1024) as u64);
    assert_eq!(std::fs::read(&partial_dl).unwrap(), payload);

    // 3. 验证 Local (-L) 与 Dynamic SOCKS5 (-D) 转发
    let local_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let free_local_port = local_probe.local_addr().unwrap().port();
    drop(local_probe);

    let rule_l = TunnelRule {
        id: "t-local".into(),
        name: "local echo".into(),
        tunnel_type: TunnelType::Local,
        host_id: host_pwd.id.clone(),
        bind_host: "127.0.0.1".into(),
        bind_port: free_local_port,
        target_host: "127.0.0.1".into(),
        target_port: echo_addr.port(),
        auto_start: false,
        active: true,
        bytes_forwarded: 0,
        active_connections: 0,
        actual_bind_port: None,
        session_id: None,
    };
    manager.start_tunnel_rule(rule_l).await.unwrap();
    let mut lt = tokio::net::TcpStream::connect(("127.0.0.1", free_local_port))
        .await
        .unwrap();
    lt.write_all(b"tunnel-ok").await.unwrap();
    let mut rbuf = [0u8; 9];
    lt.read_exact(&mut rbuf).await.unwrap();
    assert_eq!(&rbuf, b"tunnel-ok");
    manager.stop_tunnel_rule("t-local").await;

    let socks_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let free_socks_port = socks_probe.local_addr().unwrap().port();
    drop(socks_probe);
    let rule_d = TunnelRule {
        id: "t-socks".into(),
        name: "socks5".into(),
        tunnel_type: TunnelType::Dynamic,
        host_id: host_pwd.id.clone(),
        bind_host: "127.0.0.1".into(),
        bind_port: free_socks_port,
        target_host: "*".into(),
        target_port: 0,
        auto_start: false,
        active: true,
        bytes_forwarded: 0,
        active_connections: 0,
        actual_bind_port: None,
        session_id: None,
    };
    manager.start_tunnel_rule(rule_d).await.unwrap();
    let mut sc = tokio::net::TcpStream::connect(("127.0.0.1", free_socks_port))
        .await
        .unwrap();
    sc.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
    let mut srep = [0u8; 2];
    sc.read_exact(&mut srep).await.unwrap();
    assert_eq!(srep, [0x05, 0x00]);
    let mut req = vec![0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1];
    req.extend_from_slice(&echo_addr.port().to_be_bytes());
    sc.write_all(&req).await.unwrap();
    let mut crep = [0u8; 10];
    sc.read_exact(&mut crep).await.unwrap();
    assert_eq!(crep[1], 0x00);
    sc.write_all(b"socks-ok").await.unwrap();
    let mut sbuf = [0u8; 8];
    sc.read_exact(&mut sbuf).await.unwrap();
    assert_eq!(&sbuf, b"socks-ok");
    manager.stop_tunnel_rule("t-socks").await;

    // 4. 测试 Ed25519 公钥 + ProxyJump 双跳连接
    let host_pk = HostConfig {
        id: "h-pk".into(),
        name: "test-pk-jump".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::PublicKey {
                key_id: None,
                key_path: client_key_path.display().to_string(),
                has_passphrase: false,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: Some("h-pwd".into()),
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };
    let info_pk = manager
        .connect_host(
            host_pk.clone(),
            &[host_pwd.clone(), host_pk],
            Arc::clone(&secrets),
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: Some("rterm-pass".into()),
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("ProxyJump + PublicKey 应成功");
    assert_eq!(info_pk.auth_used, "PublicKey");

    // 5. 测试 Keyboard-Interactive (2FA) 质询应答
    let host_ki = HostConfig {
        id: "h-ki".into(),
        name: "test-2fa".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "mfa".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::KeyboardInteractive {
                label: "2FA".into(),
                auto_otp_ref: None,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };
    let info_ki = manager
        .connect_host(
            host_ki.clone(),
            &[host_ki],
            secrets,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: None,
                otp_responses: vec!["482916".into()],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("2FA 质询应答认证应成功");
    assert_eq!(info_ki.auth_used, "2FA / PAM");

    manager.disconnect(&info.session_id).await.unwrap();
    manager.disconnect(&info_pk.session_id).await.unwrap();
    manager.disconnect(&info_ki.session_id).await.unwrap();
}

#[tokio::test]
async fn e2e_x11_rejects_bad_spoofed_cookie() {
    let tmp = tempfile::tempdir().unwrap();
    let kh_path = tmp.path().join("known_hosts");
    let dummy_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();

    // 模拟本地 X Server：一旦收到任何数据则置位（预期不会被触发）
    let mock_x_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_x_addr = mock_x_listener.local_addr().unwrap();
    let leaked_to_local = Arc::new(AtomicBool::new(false));
    let leaked_c = Arc::clone(&leaked_to_local);
    tokio::spawn(async move {
        if let Ok((mut s, _)) = mock_x_listener.accept().await {
            let mut buf = [0u8; 64];
            if let Ok(n) = s.read(&mut buf).await
                && n > 0
            {
                leaked_c.store(true, Ordering::Relaxed);
            }
        }
    });

    // 强制远端在反向 X11 通道中发送错误 Cookie
    let bad_cookie_flag = Arc::new(AtomicBool::new(true));
    let (ssh_addr, _hk, _lc) = spawn_test_server(
        dummy_key.public_key().clone(),
        Some(mock_x_addr),
        bad_cookie_flag,
    )
    .await;

    let manager = SessionManager::with_known_hosts(kh_path);
    let secrets: Arc<dyn rterm_core::SecretStore> = Arc::new(MemorySecretStore::new());
    let x11_ctx = X11ProxyContext::with_explicit(
        SpoofedCookie::from_raw([0xAA; 16]),
        Some(vec![0x77; 16]),
        LocalX11Endpoint::Tcp("127.0.0.1".into(), mock_x_addr.port()),
        false,
    );

    let host = HostConfig {
        id: "h-bad-x11".into(),
        name: "bad-x11".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: false,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig {
            enabled: true,
            trusted: false,
            cookie_proxy: true,
            screen_number: 0,
            local_display_override: None,
            untrusted_timeout_secs: 600,
        },
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    let info = manager
        .connect_host(
            host.clone(),
            &[host],
            secrets,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: Some("rterm-pass".into()),
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            Some(x11_ctx),
        )
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        !leaked_to_local.load(Ordering::Relaxed),
        "错误欺骗 Cookie 必须被 rterm-x11 拦截，不得转发到本地 X Server"
    );
    manager.disconnect(&info.session_id).await.unwrap();
}

struct SaveChoicePasswordCallback {
    password: String,
    save: bool,
}

#[async_trait]
impl AuthCallback for SaveChoicePasswordCallback {
    async fn on_stage(&self, _stage: &str, _detail: &str) {}

    async fn on_host_key(
        &self,
        _host: &str,
        _port: u16,
        verdict: HostKeyVerdict,
    ) -> RtermResult<bool> {
        Ok(!matches!(verdict, HostKeyVerdict::Mismatch { .. }))
    }

    async fn on_challenge(&self, challenge: AuthChallenge) -> RtermResult<ChallengeAnswer> {
        match challenge {
            AuthChallenge::PasswordPrompt { .. } => Ok(ChallengeAnswer::Password {
                password: self.password.clone(),
                save: self.save,
            }),
            _ => Ok(ChallengeAnswer::Cancel),
        }
    }
}

#[tokio::test]
async fn e2e_file_secret_store_remembers_password_across_restarts() {
    let dummy_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let (ssh_addr, _hk, _lc) = spawn_test_server(
        dummy_key.public_key().clone(),
        None,
        Arc::new(AtomicBool::new(false)),
    )
    .await;

    let make_host = || HostConfig {
        id: "h-remember".into(),
        name: "remember-host".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: true,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    // 场景 1：首次输入密码并勾选保存，重启后免密直连成功
    let tmp_save = tempfile::tempdir().unwrap();
    let kh_save = tmp_save.path().join("known_hosts");
    let manager = SessionManager::with_known_hosts(kh_save);
    let secrets1: Arc<dyn rterm_core::SecretStore> =
        Arc::new(FileSecretStore::open_in_dir(tmp_save.path()).unwrap());
    let host = make_host();

    let info1 = manager
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets1,
            Arc::new(SaveChoicePasswordCallback {
                password: "rterm-pass".into(),
                save: true,
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("首次输入密码应连接成功");
    assert_eq!(info1.auth_used, "Password");

    let enc_path = tmp_save.path().join("credentials.enc");
    let key_path = tmp_save.path().join("credentials.key");
    assert!(enc_path.exists(), "应生成本地加密凭据文件 credentials.enc");
    assert!(key_path.exists(), "应生成本地主密钥文件 credentials.key");
    let enc_bytes = std::fs::read(&enc_path).unwrap();
    assert!(
        !enc_bytes
            .windows(b"rterm-pass".len())
            .any(|w| w == b"rterm-pass"),
        "credentials.enc 不得包含明文密码"
    );

    manager.disconnect(&info1.session_id).await.unwrap();

    // 重新打开 FileSecretStore 模拟应用重启，并传入无密码回调验证免密直连
    let secrets2: Arc<dyn rterm_core::SecretStore> =
        Arc::new(FileSecretStore::open_in_dir(tmp_save.path()).unwrap());
    let info2 = manager
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets2,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: None,
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("重启后应直接复用本地加密密码免密登录");
    assert_eq!(info2.auth_used, "Password");
    manager.disconnect(&info2.session_id).await.unwrap();

    // 场景 2：首次不勾选保存时，重启后不应缓存密码
    let tmp_nosave = tempfile::tempdir().unwrap();
    let kh_nosave = tmp_nosave.path().join("known_hosts");
    let manager_ns = SessionManager::with_known_hosts(kh_nosave);
    let secrets_ns1: Arc<dyn rterm_core::SecretStore> =
        Arc::new(FileSecretStore::open_in_dir(tmp_nosave.path()).unwrap());

    let info_ns1 = manager_ns
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets_ns1,
            Arc::new(SaveChoicePasswordCallback {
                password: "rterm-pass".into(),
                save: false,
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("不保存密码时首次输入仍应连接成功");
    assert_eq!(info_ns1.auth_used, "Password");
    manager_ns.disconnect(&info_ns1.session_id).await.unwrap();

    let secrets_ns2: Arc<dyn rterm_core::SecretStore> =
        Arc::new(FileSecretStore::open_in_dir(tmp_nosave.path()).unwrap());
    let err_ns2 = manager_ns
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets_ns2,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: None,
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await;
    assert!(
        err_ns2.is_err(),
        "未勾选保存密码时，重启后无密码回调应触发认证取消/失败"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_cross_server_sftp_direct_transfer_resume_and_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let kh_path = tmp.path().join("known_hosts");

    let client_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let (addr_a, _hk_a, _) =
        spawn_test_server(client_key.public_key().clone(), None, Arc::new(AtomicBool::new(false)))
            .await;
    let (addr_b, _hk_b, _) =
        spawn_test_server(client_key.public_key().clone(), None, Arc::new(AtomicBool::new(false)))
            .await;

    let make_host = |id: &str, name: &str, port: u16| HostConfig {
        id: id.into(),
        name: name.into(),
        group: "cross-test".into(),
        host: "127.0.0.1".into(),
        port,
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: false,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    let host_a = make_host("host-a", "server-alpha", addr_a.port());
    let host_b = make_host("host-b", "server-beta", addr_b.port());
    let all_hosts = vec![host_a.clone(), host_b.clone()];

    let manager = SessionManager::with_known_hosts(kh_path);
    let secrets: Arc<dyn rterm_core::SecretStore> = Arc::new(MemorySecretStore::new());
    let cb = || {
        Arc::new(AutoAcceptHostKeyCallback {
            trust_unknown: true,
            password: Some("rterm-pass".into()),
            otp_responses: vec![],
        })
    };

    let info_a = manager
        .connect_host(host_a, &all_hosts, Arc::clone(&secrets), cb(), |_| {}, |_, _, _| {}, 80, 24, None)
        .await
        .expect("连接 server-alpha 应成功");
    let info_b = manager
        .connect_host(host_b, &all_hosts, Arc::clone(&secrets), cb(), |_| {}, |_, _, _| {}, 80, 24, None)
        .await
        .expect("连接 server-beta 应成功");

    let sftp_a = manager.get_or_open_sftp(&info_a.session_id).await.unwrap();
    let sftp_b = manager.get_or_open_sftp(&info_b.session_id).await.unwrap();
    let tm = TransferManager::new(3, 0);

    // 1. 先向 server-alpha 上传一个 220 KiB 测试文件并设置权限 0o750
    let payload: Vec<u8> = (0..(220 * 1024)).map(|i| ((i * 31 + 7) % 251) as u8).collect();
    let local_seed = tmp.path().join("seed.bin");
    std::fs::write(&local_seed, &payload).unwrap();
    let seed_up = tm
        .enqueue_upload(
            info_a.session_id.clone(),
            sftp_a.clone(),
            local_seed,
            "/release.bin".into(),
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .into_iter()
            .find(|t| t.id == seed_up.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );
    sftp_a.chmod("/release.bin", 0o750).await.unwrap();

    // 2. 跨服务器直传：server-alpha:/release.bin -> server-beta:/deploy/release.bin
    let cross = tm
        .enqueue_remote_to_remote(
            info_a.session_id.clone(),
            info_b.session_id.clone(),
            Some("server-alpha".into()),
            Some("server-beta".into()),
            sftp_a.clone(),
            sftp_b.clone(),
            "/release.bin".into(),
            "/deploy/release.bin".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(450)).await;

    let cross_snap = tm
        .list_transfers()
        .await
        .into_iter()
        .find(|t| t.id == cross.id)
        .unwrap();
    assert_eq!(cross_snap.direction, TransferDirection::RemoteToRemote);
    assert_eq!(cross_snap.status, TransferStatus::Completed);
    assert_eq!(cross_snap.target_session_id.as_deref(), Some(info_b.session_id.as_str()));
    assert_eq!(cross_snap.source_label.as_deref(), Some("server-alpha"));
    assert_eq!(cross_snap.target_label.as_deref(), Some("server-beta"));
    assert_eq!(cross_snap.transferred_bytes, payload.len() as u64);

    // 验证目标服务器权限保留与字节完全一致
    let (_root_b, deploy_entries) = sftp_b.list_dir("/deploy").await.unwrap();
    assert!(
        deploy_entries
            .iter()
            .any(|e| e.name == "release.bin" && e.mode == 0o750 && e.size == payload.len() as u64)
    );
    let verify_file = tmp.path().join("from_beta.bin");
    let dl_verify = tm
        .enqueue_download(
            info_b.session_id.clone(),
            sftp_b.clone(),
            "/deploy/release.bin".into(),
            verify_file.clone(),
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .into_iter()
            .find(|t| t.id == dl_verify.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );
    assert_eq!(std::fs::read(&verify_file).unwrap(), payload);

    // 3. 验证跨服务器 BLAKE3 尾部校验断点续传
    let partial_prefix = tmp.path().join("partial_prefix.bin");
    let resume_offset = 100 * 1024;
    std::fs::write(&partial_prefix, &payload[..resume_offset]).unwrap();
    let seed_partial = tm
        .enqueue_upload(
            info_b.session_id.clone(),
            sftp_b.clone(),
            partial_prefix,
            "/resume_target.bin".into(),
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .into_iter()
            .find(|t| t.id == seed_partial.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );

    let cross_resume = tm
        .enqueue_remote_to_remote(
            info_a.session_id.clone(),
            info_b.session_id.clone(),
            Some("server-alpha".into()),
            Some("server-beta".into()),
            sftp_a.clone(),
            sftp_b.clone(),
            "/release.bin".into(),
            "/resume_target.bin".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(450)).await;
    let resume_snap = tm
        .list_transfers()
        .await
        .into_iter()
        .find(|t| t.id == cross_resume.id)
        .unwrap();
    assert_eq!(resume_snap.status, TransferStatus::Completed);
    assert_eq!(resume_snap.resumed_from_offset, resume_offset as u64);

    let verify_resumed = tmp.path().join("from_beta_resumed.bin");
    let dl_resumed = tm
        .enqueue_download(
            info_b.session_id.clone(),
            sftp_b.clone(),
            "/resume_target.bin".into(),
            verify_resumed.clone(),
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .into_iter()
            .find(|t| t.id == dl_resumed.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );
    assert_eq!(std::fs::read(&verify_resumed).unwrap(), payload);

    // 4. 验证跨服务器递归目录直传：server-alpha:/pkg -> server-beta:/synced_pkg
    sftp_a.create_dir_all("/pkg/nested").await.unwrap();
    let f1 = tmp.path().join("f1.txt");
    let f2 = tmp.path().join("f2.txt");
    std::fs::write(&f1, b"alpha-root-config").unwrap();
    std::fs::write(&f2, b"alpha-nested-payload").unwrap();
    tm.enqueue_upload(
        info_a.session_id.clone(),
        sftp_a.clone(),
        f1,
        "/pkg/config.toml".into(),
        ConflictPolicy::Overwrite,
        |_| {},
    )
    .await
    .unwrap();
    tm.enqueue_upload(
        info_a.session_id.clone(),
        sftp_a.clone(),
        f2,
        "/pkg/nested/data.txt".into(),
        ConflictPolicy::Overwrite,
        |_| {},
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let summary = tm
        .enqueue_remote_to_remote_dir(
            info_a.session_id.clone(),
            info_b.session_id.clone(),
            Some("server-alpha".into()),
            Some("server-beta".into()),
            sftp_a.clone(),
            sftp_b.clone(),
            "/pkg".into(),
            "/synced_pkg".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await
        .unwrap();
    assert_eq!(summary.queued_files, 2);
    assert_eq!(summary.created_dirs, 2);
    assert_eq!(summary.skipped, 0);
    tokio::time::sleep(Duration::from_millis(450)).await;

    let (_, synced_root) = sftp_b.list_dir("/synced_pkg").await.unwrap();
    assert!(synced_root.iter().any(|e| e.name == "config.toml" && !e.is_dir));
    assert!(synced_root.iter().any(|e| e.name == "nested" && e.is_dir));
    let (_, synced_nested) = sftp_b.list_dir("/synced_pkg/nested").await.unwrap();
    assert!(synced_nested.iter().any(|e| e.name == "data.txt" && !e.is_dir));

    // 5. 验证同服务器防自覆盖与防目录自嵌套保护
    let self_file_err = tm
        .enqueue_remote_to_remote(
            info_a.session_id.clone(),
            info_a.session_id.clone(),
            None,
            None,
            sftp_a.clone(),
            sftp_a.clone(),
            "/release.bin".into(),
            "/release.bin".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await;
    assert!(self_file_err.is_err(), "同服务器同路径应拒绝自覆盖");

    let self_dir_err = tm
        .enqueue_remote_to_remote_dir(
            info_a.session_id.clone(),
            info_a.session_id.clone(),
            None,
            None,
            sftp_a.clone(),
            sftp_a.clone(),
            "/pkg".into(),
            "/pkg/nested/copy".into(),
            ConflictPolicy::ResumeOrOverwrite,
            |_| {},
        )
        .await;
    assert!(self_dir_err.is_err(), "同服务器目录嵌套自身子目录应被拒绝");

    manager.disconnect(&info_a.session_id).await.unwrap();
    manager.disconnect(&info_b.session_id).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_ssh_tunnels_local_remote_dynamic_realtime_stats_and_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let kh_path = tmp.path().join("known_hosts");

    // 启动本地 TCP Echo 目标服务（同时供 -L、-R、-D 隧道验证）
    let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let echo_addr = echo_listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = echo_listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if s.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });

    let client_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let (ssh_addr, _hk, _) =
        spawn_test_server(client_key.public_key().clone(), None, Arc::new(AtomicBool::new(false)))
            .await;

    let host = HostConfig {
        id: "h-tunnel".into(),
        name: "tunnel-bastion".into(),
        group: "tunnel-test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: false,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    let manager = SessionManager::with_known_hosts(kh_path);
    let secrets: Arc<dyn rterm_core::SecretStore> = Arc::new(MemorySecretStore::new());
    let info = manager
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: Some("rterm-pass".into()),
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .expect("连接隧道测试主机应成功");

    // 1. 验证 Local (-L) 自动分配端口、长连接实时流量与活跃连接计数
    let rule_l = TunnelRule {
        id: "tn-e2e-local".into(),
        name: "Local Ephemeral".into(),
        tunnel_type: TunnelType::Local,
        host_id: host.id.clone(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        target_host: "127.0.0.1".into(),
        target_port: echo_addr.port(),
        auto_start: true,
        active: false,
        bytes_forwarded: 0,
        active_connections: 0,
        actual_bind_port: None,
        session_id: None,
    };
    let started_l = manager.start_tunnel_rule(rule_l).await.unwrap();
    let local_port = started_l.actual_bind_port.expect("bind_port=0 应返回系统分配的真实端口");
    assert!(local_port > 0);
    assert_eq!(started_l.session_id.as_deref(), Some(info.session_id.as_str()));

    let mut lt = tokio::net::TcpStream::connect(("127.0.0.1", local_port))
        .await
        .unwrap();
    lt.write_all(b"realtime-bytes-check").await.unwrap();
    let mut rbuf = [0u8; 20];
    lt.read_exact(&mut rbuf).await.unwrap();
    assert_eq!(&rbuf, b"realtime-bytes-check");

    // 连接仍保持打开时即应观测到实时字节数 >= 40（去程 20 + 回程 20）且 active_connections == 1
    let live_snap = manager
        .active_tunnel_snapshots()
        .await
        .into_iter()
        .find(|t| t.id == "tn-e2e-local")
        .unwrap();
    assert_eq!(live_snap.active_connections, 1);
    assert!(
        live_snap.bytes_forwarded >= 40,
        "长连接未关闭前即应实时统计转发流量，当前为 {}",
        live_snap.bytes_forwarded
    );
    drop(lt);
    tokio::time::sleep(Duration::from_millis(80)).await;
    let after_close_snap = manager
        .active_tunnel_snapshots()
        .await
        .into_iter()
        .find(|t| t.id == "tn-e2e-local")
        .unwrap();
    assert_eq!(after_close_snap.active_connections, 0);

    // 2. 验证 Remote (-R) 反向端口转发与实时统计
    let rule_r = TunnelRule {
        id: "tn-e2e-remote".into(),
        name: "Remote Reverse".into(),
        tunnel_type: TunnelType::Remote,
        host_id: host.id.clone(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        target_host: "127.0.0.1".into(),
        target_port: echo_addr.port(),
        auto_start: false,
        active: false,
        bytes_forwarded: 0,
        active_connections: 0,
        actual_bind_port: None,
        session_id: None,
    };
    let started_r = manager.start_tunnel_rule(rule_r).await.unwrap();
    let remote_port = started_r
        .actual_bind_port
        .expect("Remote (-R) bind_port=0 应返回远端分配的真实监听端口");
    assert!(remote_port > 0);

    let mut rt = tokio::net::TcpStream::connect(("127.0.0.1", remote_port))
        .await
        .unwrap();
    rt.write_all(b"reverse-tunnel-ok").await.unwrap();
    let mut rev_buf = [0u8; 17];
    rt.read_exact(&mut rev_buf).await.unwrap();
    assert_eq!(&rev_buf, b"reverse-tunnel-ok");

    let remote_snap = manager
        .active_tunnel_snapshots()
        .await
        .into_iter()
        .find(|t| t.id == "tn-e2e-remote")
        .unwrap();
    assert_eq!(remote_snap.active_connections, 1);
    assert!(remote_snap.bytes_forwarded >= 34);
    drop(rt);

    // 3. 验证 Dynamic SOCKS5 (-D) 自动端口与实时流量
    let rule_d = TunnelRule {
        id: "tn-e2e-dynamic".into(),
        name: "Dynamic Socks5".into(),
        tunnel_type: TunnelType::Dynamic,
        host_id: host.id.clone(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        target_host: "*".into(),
        target_port: 0,
        auto_start: false,
        active: false,
        bytes_forwarded: 0,
        active_connections: 0,
        actual_bind_port: None,
        session_id: None,
    };
    let started_d = manager.start_tunnel_rule(rule_d).await.unwrap();
    let socks_port = started_d.actual_bind_port.unwrap();
    assert!(socks_port > 0);

    let mut sc = tokio::net::TcpStream::connect(("127.0.0.1", socks_port))
        .await
        .unwrap();
    sc.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
    let mut srep = [0u8; 2];
    sc.read_exact(&mut srep).await.unwrap();
    assert_eq!(srep, [0x05, 0x00]);
    let mut req = vec![0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1];
    req.extend_from_slice(&echo_addr.port().to_be_bytes());
    sc.write_all(&req).await.unwrap();
    let mut crep = [0u8; 10];
    sc.read_exact(&mut crep).await.unwrap();
    assert_eq!(crep[1], 0x00);
    sc.write_all(b"socks5-live").await.unwrap();
    let mut sbuf = [0u8; 11];
    sc.read_exact(&mut sbuf).await.unwrap();
    assert_eq!(&sbuf, b"socks5-live");
    drop(sc);

    let dyn_snap = manager
        .active_tunnel_snapshots()
        .await
        .into_iter()
        .find(|t| t.id == "tn-e2e-dynamic")
        .unwrap();
    assert!(dyn_snap.bytes_forwarded >= 22);

    // 4. 验证断开 SSH 会话后，自动级联停止并清理全部关联隧道与本地监听器
    assert_eq!(manager.active_tunnel_snapshots().await.len(), 3);
    manager.disconnect(&info.session_id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        manager.active_tunnel_snapshots().await.is_empty(),
        "断开 SSH 会话后应自动清理所有关联隧道"
    );
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", local_port))
            .await
            .is_err(),
        "断开 SSH 会话后本地隧道监听端口应已关闭"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_remote_file_management_and_preview() {
    let tmp = tempfile::tempdir().unwrap();
    let kh_path = tmp.path().join("known_hosts");

    let client_key = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
    let (ssh_addr, _hk, _) =
        spawn_test_server(client_key.public_key().clone(), None, Arc::new(AtomicBool::new(false)))
            .await;

    let host = HostConfig {
        id: "h-preview".into(),
        name: "preview-node".into(),
        group: "test".into(),
        host: "127.0.0.1".into(),
        port: ssh_addr.port(),
        username: "ops".into(),
        auth_chain: AuthFallbackChain {
            methods: vec![AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: false,
            }],
            stop_on_cancel: true,
        },
        proxy_jump: None,
        x11: X11ForwardConfig::default(),
        monitor: MonitorConfig {
            enabled: false,
            interval_secs: 5,
        },
        remote_root: Some("/".into()),
        keepalive_secs: 30,
    };

    let manager = SessionManager::with_known_hosts(kh_path);
    let secrets: Arc<dyn rterm_core::SecretStore> = Arc::new(MemorySecretStore::new());
    let info = manager
        .connect_host(
            host.clone(),
            std::slice::from_ref(&host),
            secrets,
            Arc::new(AutoAcceptHostKeyCallback {
                trust_unknown: true,
                password: Some("rterm-pass".into()),
                otp_responses: vec![],
            }),
            |_| {},
            |_, _, _| {},
            80,
            24,
            None,
        )
        .await
        .unwrap();

    let sftp = manager.get_or_open_sftp(&info.session_id).await.unwrap();

    // 1. 新建空文件 + 在线写入并保留权限
    sftp.create_dir_all("/workspace/nested").await.unwrap();
    sftp.create_file("/workspace/app.conf").await.unwrap();
    sftp.chmod("/workspace/app.conf", 0o640).await.unwrap();
    let updated = sftp
        .write_text_file("/workspace/app.conf", "host=127.0.0.1\nport=8080\n", None)
        .await
        .unwrap();
    assert_eq!(updated.mode, 0o640);
    assert_eq!(updated.size, 25);

    // 2. 文本预览
    let preview = sftp
        .read_file_preview("/workspace/app.conf", FilePreviewMode::Auto)
        .await
        .unwrap();
    assert_eq!(preview.kind, FilePreviewKind::Text);
    assert!(preview.editable);
    assert!(!preview.truncated);
    assert_eq!(
        preview.text_content.as_deref(),
        Some("host=127.0.0.1\nport=8080\n")
    );

    // 3. 大文本文件首/尾切片预览
    let mut big_log = String::new();
    for i in 0..9000 {
        big_log.push_str(&format!("line-{i:05} payload-abcdefghijklmnopqrstuvwxyz\n"));
    }
    let big_bytes = big_log.len() as u64;
    assert!(big_bytes > 256 * 1024);
    let tm = TransferManager::new(2, 0);
    let local_log = tmp.path().join("server.log");
    std::fs::write(&local_log, &big_log).unwrap();
    let up = tm
        .enqueue_upload(
            info.session_id.clone(),
            sftp.clone(),
            local_log,
            "/workspace/server.log".into(),
            ConflictPolicy::Overwrite,
            |_| {},
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(
        tm.list_transfers()
            .await
            .into_iter()
            .find(|t| t.id == up.id)
            .unwrap()
            .status,
        TransferStatus::Completed
    );

    let tail_preview = sftp
        .read_file_preview("/workspace/server.log", FilePreviewMode::Tail)
        .await
        .unwrap();
    assert_eq!(tail_preview.kind, FilePreviewKind::Text);
    assert!(tail_preview.truncated);
    assert!(tail_preview.from_tail);
    assert!(!tail_preview.editable);
    assert!(tail_preview.text_content.unwrap().contains("line-08999"));

    // 4. 图片 PNG 预览与二进制 Hex Dump 预览
    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01";
    let local_png = tmp.path().join("tiny.png");
    std::fs::write(&local_png, png_bytes).unwrap();
    tm.enqueue_upload(
        info.session_id.clone(),
        sftp.clone(),
        local_png,
        "/workspace/tiny.png".into(),
        ConflictPolicy::Overwrite,
        |_| {},
    )
    .await
    .unwrap();
    let local_bin = tmp.path().join("fw.bin");
    std::fs::write(&local_bin, b"\x7fELF\x02\x01\x01\x00demo-firmware").unwrap();
    tm.enqueue_upload(
        info.session_id.clone(),
        sftp.clone(),
        local_bin,
        "/workspace/nested/fw.bin".into(),
        ConflictPolicy::Overwrite,
        |_| {},
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let img_preview = sftp
        .read_file_preview("/workspace/tiny.png", FilePreviewMode::Auto)
        .await
        .unwrap();
    assert_eq!(img_preview.kind, FilePreviewKind::Image);
    assert_eq!(img_preview.mime, "image/png");
    assert!(img_preview.binary_base64.is_some());

    let bin_preview = sftp
        .read_file_preview("/workspace/nested/fw.bin", FilePreviewMode::Auto)
        .await
        .unwrap();
    assert_eq!(bin_preview.kind, FilePreviewKind::Binary);
    assert!(bin_preview.hex_dump.unwrap().contains("7f 45 4c 46"));

    // 5. 重命名
    sftp.rename("/workspace/app.conf", "/workspace/app.ini")
        .await
        .unwrap();
    assert!(sftp.stat_entry("/workspace/app.ini").await.is_ok());

    // 6. 拒绝递归删除根目录，并验证非空目录递归删除成功
    assert!(sftp.remove_dir_all("/").await.is_err());
    let removed = sftp.remove_dir_all("/workspace").await.unwrap();
    assert!(removed >= 6);
    let (_, root_after) = sftp.list_dir("/").await.unwrap();
    assert!(!root_after.iter().any(|e| e.name == "workspace"));

    manager.disconnect(&info.session_id).await.unwrap();
}
