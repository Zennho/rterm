pub mod error;
pub mod keyring;
pub mod model;
pub mod secret;
pub mod storage;

pub use error::{RtermError, RtermResult};
pub use keyring::{MemorySecretStore, OsKeyringStore, SecretStore};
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
}
