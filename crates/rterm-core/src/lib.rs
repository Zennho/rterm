pub mod error;
pub mod keyring;
pub mod model;
pub mod secret;
pub mod storage;

pub use error::{RtermError, RtermResult};
pub use keyring::{
    FileSecretStore, MemorySecretStore, OsKeyringStore, SecretStore,
    host_password_credential_key, passphrase_credential_key, password_credential_key,
};
pub use model::*;
pub use secret::SecretString;
pub use storage::{ConfigStore, PersistedState};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_string_debug_redacted() {
        let secret = SecretString::new("super-secret-password");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(secret.expose(), "super-secret-password");
    }

    #[test]
    fn memory_secret_store_crud() {
        let store = MemorySecretStore::new();
        assert!(store.get_secret("host-1").unwrap().is_none());
        store
            .set_secret("host-1", &SecretString::new("token-123"))
            .unwrap();
        assert_eq!(
            store.get_secret("host-1").unwrap().unwrap().expose(),
            "token-123"
        );
        store.delete_secret("host-1").unwrap();
        assert!(store.get_secret("host-1").unwrap().is_none());
    }

    #[test]
    fn config_store_atomic_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let store = ConfigStore::open_in_dir(dir.path()).unwrap();

        let host = HostConfig {
            id: "h-1".to_owned(),
            name: "测试节点".to_owned(),
            group: "实验".to_owned(),
            host: "127.0.0.1".to_owned(),
            port: 2222,
            username: "ops".to_owned(),
            auth_chain: AuthFallbackChain::default(),
            proxy_jump: None,
            x11: X11ForwardConfig::default(),
            monitor: MonitorConfig::default(),
            remote_root: Some("/home/ops".to_owned()),
            keepalive_secs: 30,
        };

        store.upsert_host(host.clone()).unwrap();
        let reopened = ConfigStore::open_in_dir(dir.path()).unwrap();
        let list = reopened.list_hosts().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "测试节点");
        assert_eq!(list[0].port, 2222);
    }

    #[test]
    fn auth_method_serde_camel_case() {
        let method = AuthMethod::OpenSshCertificate {
            private_key_path: "~/.ssh/id_ed25519".to_owned(),
            certificate_path: "~/.ssh/id_ed25519-cert.pub".to_owned(),
            expected_principals: vec!["dba".to_owned()],
        };
        let json = serde_json::to_string(&method).unwrap();
        assert!(json.contains("\"openSshCertificate\""));
        assert!(json.contains("\"privateKeyPath\""));
        assert!(json.contains("\"certificatePath\""));
        assert!(json.contains("\"expectedPrincipals\""));
        let decoded: AuthMethod = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, method);

        // 模拟前端传入的 Password camelCase JSON
        let pwd_json = r#"{"type":"password","credentialRef":null,"saveToKeyring":true}"#;
        let pwd: AuthMethod = serde_json::from_str(pwd_json).unwrap();
        assert_eq!(
            pwd,
            AuthMethod::Password {
                credential_ref: None,
                save_to_keyring: true
            }
        );
        let pwd_out = serde_json::to_string(&pwd).unwrap();
        assert!(pwd_out.contains("\"saveToKeyring\""));
        assert!(pwd_out.contains("\"credentialRef\""));

        // 校验其余带字段枚举的 camelCase 序列化
        let verdict_json = serde_json::to_string(&HostKeyVerdict::Unknown {
            fingerprint_sha256: "SHA256:abc".to_owned(),
            algorithm: "ssh-ed25519".to_owned(),
        })
        .unwrap();
        assert!(verdict_json.contains("\"fingerprintSha256\""));

        let ch_json = serde_json::to_string(&AuthChallenge::PasswordPrompt {
            challenge_id: "c-1".to_owned(),
            host: "demo".to_owned(),
            username: "ops".to_owned(),
            reason: "login".to_owned(),
        })
        .unwrap();
        assert!(ch_json.contains("\"challengeId\""));

        let evt_json = serde_json::to_string(&SessionEvent::HandshakeStage {
            session_id: "s-1".to_owned(),
            stage: "kex".to_owned(),
            detail: "ok".to_owned(),
        })
        .unwrap();
        assert!(evt_json.contains("\"sessionId\""));

        let mon_err_json = serde_json::to_string(&SessionEvent::MonitorError {
            session_id: "s-2".to_owned(),
            message: "exec failed".to_owned(),
        })
        .unwrap();
        assert!(mon_err_json.contains("\"monitorError\""));
        assert!(mon_err_json.contains("\"sessionId\""));
    }

    #[test]
    fn app_settings_deserializes_legacy_json_without_auto_update() {
        let legacy_json = r#"{
            "theme": "dark",
            "terminalFontSize": 13.0,
            "sftpConcurrency": 3,
            "sftpSpeedLimitBps": 0,
            "defaultX11Trusted": false,
            "strictHostKey": true,
            "agentForwardDefault": false,
            "keepaliveSecs": 30
        }"#;
        let settings: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert!(settings.auto_update);
        assert_eq!(settings.theme, "dark");
    }

    #[test]
    fn file_secret_store_roundtrip_and_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::open_in_dir(dir.path()).unwrap();
        let pwd_key = "password:ops@127.0.0.1:22";
        let pp_key = passphrase_credential_key("~/.ssh/id_ed25519");
        let pwd_val = "密码-s3cr3t!@#$%^&*()";
        let pp_val = "passphrase-中文口令-42";

        assert!(!store.has_secret(pwd_key).unwrap());
        assert!(store.get_secret(pwd_key).unwrap().is_none());

        store
            .set_secret(pwd_key, &SecretString::new(pwd_val))
            .unwrap();
        store
            .set_secret(&pp_key, &SecretString::new(pp_val))
            .unwrap();
        assert!(store.has_secret(pwd_key).unwrap());
        assert_eq!(store.get_secret(pwd_key).unwrap().unwrap().expose(), pwd_val);
        assert_eq!(store.get_secret(&pp_key).unwrap().unwrap().expose(), pp_val);

        // 确认密文文件中不包含明文凭据
        let raw_enc = std::fs::read(store.data_path()).unwrap();
        assert!(!raw_enc.windows(pwd_val.len()).any(|w| w == pwd_val.as_bytes()));
        assert!(!raw_enc.windows(pp_val.len()).any(|w| w == pp_val.as_bytes()));

        // 模拟重启应用重新打开
        let reopened = FileSecretStore::open_in_dir(dir.path()).unwrap();
        assert_eq!(
            reopened.get_secret(pwd_key).unwrap().unwrap().expose(),
            pwd_val
        );
        assert_eq!(
            reopened.get_secret(&pp_key).unwrap().unwrap().expose(),
            pp_val
        );

        // 覆盖更新
        reopened
            .set_secret(pwd_key, &SecretString::new("new-password-999"))
            .unwrap();
        let reopened2 = FileSecretStore::open_in_dir(dir.path()).unwrap();
        assert_eq!(
            reopened2.get_secret(pwd_key).unwrap().unwrap().expose(),
            "new-password-999"
        );

        // 删除后重新打开确认已清除
        reopened2.delete_secret(pwd_key).unwrap();
        let reopened3 = FileSecretStore::open_in_dir(dir.path()).unwrap();
        assert!(!reopened3.has_secret(pwd_key).unwrap());
        assert!(reopened3.get_secret(pwd_key).unwrap().is_none());
        assert_eq!(
            reopened3.get_secret(&pp_key).unwrap().unwrap().expose(),
            pp_val
        );
    }

    #[test]
    fn file_secret_store_detects_tampering_and_missing_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::open_in_dir(dir.path()).unwrap();
        store
            .set_secret("k1", &SecretString::new("secret-value"))
            .unwrap();
        let data_path = store.data_path().to_path_buf();
        let key_path = store.key_path().to_path_buf();
        drop(store);

        // 篡改密文字节应触发解密/校验错误
        let backup = std::fs::read(&data_path).unwrap();
        let mut tampered = backup.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0x5A;
        std::fs::write(&data_path, &tampered).unwrap();
        assert!(FileSecretStore::open_in_dir(dir.path()).is_err());

        // 恢复密文但删除主密钥文件应返回错误
        std::fs::write(&data_path, &backup).unwrap();
        std::fs::remove_file(&key_path).unwrap();
        assert!(FileSecretStore::open_in_dir(dir.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn file_secret_store_enforces_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::open_in_dir(dir.path()).unwrap();
        store
            .set_secret("k1", &SecretString::new("v1"))
            .unwrap();

        let key_mode = std::fs::metadata(store.key_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let data_mode = std::fs::metadata(store.data_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(key_mode, 0o600);
        assert_eq!(data_mode, 0o600);
    }

    #[test]
    fn serial_profile_persistence_and_serde_camel_case() {
        let dir = tempfile::tempdir().unwrap();
        // 兼容不含 serialProfiles 字段的历史 state.json
        let legacy_state = r#"{"hosts":[],"tunnels":[],"vaultKeys":[]}"#;
        std::fs::write(dir.path().join("state.json"), legacy_state).unwrap();

        let store = ConfigStore::open_in_dir(dir.path()).unwrap();
        assert!(store.list_serial_profiles().unwrap().is_empty());

        let profile = SerialProfile {
            id: "ser-1".to_owned(),
            name: "调试板 UART".to_owned(),
            group: "串口设备".to_owned(),
            port_name: "/dev/cu.usbserial-0001".to_owned(),
            baud_rate: 115200,
            data_bits: SerialDataBits::Eight,
            parity: SerialParity::None,
            stop_bits: SerialStopBits::One,
            flow_control: SerialFlowControl::Hardware,
            dtr: true,
            rts: false,
            local_echo: true,
            line_ending: SerialLineEnding::CrLf,
            hex_display: false,
        };

        let json = serde_json::to_string(&profile).unwrap();
        assert!(json.contains("\"portName\""));
        assert!(json.contains("\"baudRate\""));
        assert!(json.contains("\"dataBits\""));
        assert!(json.contains("\"stopBits\""));
        assert!(json.contains("\"flowControl\""));
        assert!(json.contains("\"localEcho\""));
        assert!(json.contains("\"lineEnding\""));
        assert!(json.contains("\"crLf\""));
        assert!(json.contains("\"hexDisplay\""));
        let decoded: SerialProfile = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, profile);

        store.upsert_serial_profile(profile.clone()).unwrap();
        let reopened = ConfigStore::open_in_dir(dir.path()).unwrap();
        let fetched = reopened.get_serial_profile("ser-1").unwrap().unwrap();
        assert_eq!(fetched, profile);

        let mut updated = profile.clone();
        updated.baud_rate = 921600;
        reopened.upsert_serial_profile(updated.clone()).unwrap();
        assert_eq!(
            reopened.list_serial_profiles().unwrap()[0].baud_rate,
            921600
        );

        reopened.delete_serial_profile("ser-1").unwrap();
        let reopened2 = ConfigStore::open_in_dir(dir.path()).unwrap();
        assert!(reopened2.list_serial_profiles().unwrap().is_empty());
    }

    #[test]
    fn tunnel_rule_deserializes_legacy_json_and_persists_auto_start() {
        let legacy = r#"{
            "id": "tn-legacy",
            "name": "legacy-forward",
            "tunnelType": "local",
            "hostId": "h-1",
            "bindHost": "127.0.0.1",
            "bindPort": 8080,
            "targetHost": "10.0.0.5",
            "targetPort": 3306,
            "active": false,
            "bytesForwarded": 0
        }"#;
        let decoded: TunnelRule = serde_json::from_str(legacy).unwrap();
        assert!(!decoded.auto_start);
        assert_eq!(decoded.active_connections, 0);
        assert_eq!(decoded.actual_bind_port, None);
        assert_eq!(decoded.session_id, None);

        let dir = tempfile::tempdir().unwrap();
        let store = ConfigStore::open_in_dir(dir.path()).unwrap();
        let mut with_auto = decoded.clone();
        with_auto.auto_start = true;
        store.upsert_tunnel(with_auto).unwrap();
        let reloaded = ConfigStore::open_in_dir(dir.path()).unwrap();
        let rules = reloaded.list_tunnels().unwrap();
        assert_eq!(rules.len(), 1);
        assert!(rules[0].auto_start);
    }
}
