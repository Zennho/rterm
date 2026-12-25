pub mod agent;
pub mod authenticator;
pub mod callback;
pub mod known_hosts;
pub mod vault;

pub use agent::{AgentKeySummary, connect_ssh_agent, list_agent_identities};
pub use authenticator::authenticate_session;
pub use callback::{AuthCallback, AutoAcceptHostKeyCallback};
pub use known_hosts::{
    default_known_hosts_path, fingerprint_sha256, list_known_hosts, remove_known_host_line,
    trust_host_key, verify_host_key,
};
pub use vault::{CertSummary, expand_tilde, generate_ed25519_keypair, inspect_certificate};

#[cfg(test)]
mod tests {
    use russh::keys::key::safe_rng;
    use russh::keys::ssh_key::{Algorithm, PrivateKey};

    use super::*;
    use rterm_core::HostKeyVerdict;

    #[test]
    fn known_hosts_verify_trust_mismatch_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let kh = dir.path().join("known_hosts");

        let k1 = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();
        let k2 = PrivateKey::random(&mut safe_rng(), Algorithm::Ed25519).unwrap();

        assert!(matches!(
            verify_host_key("demo.local", 22, k1.public_key(), &kh),
            HostKeyVerdict::Unknown { .. }
        ));

        trust_host_key("demo.local", 22, k1.public_key(), &kh).unwrap();
        assert_eq!(
            verify_host_key("demo.local", 22, k1.public_key(), &kh),
            HostKeyVerdict::Trusted
        );
        assert!(matches!(
            verify_host_key("demo.local", 22, k2.public_key(), &kh),
            HostKeyVerdict::Mismatch { .. }
        ));

        let records = list_known_hosts(&kh).unwrap();
        assert_eq!(records.len(), 1);
        remove_known_host_line(records[0].line, &kh).unwrap();
        assert!(list_known_hosts(&kh).unwrap().is_empty());
    }

    #[test]
    fn vault_generates_and_reloads_ed25519() {
        let dir = tempfile::tempdir().unwrap();
        let (meta, pub_str) =
            generate_ed25519_keypair(dir.path(), "rterm_test_key", Some("pass123")).unwrap();
        assert!(pub_str.starts_with("ssh-ed25519 "));
        assert!(meta.fingerprint_sha256.starts_with("SHA256:"));
        let loaded = russh::keys::load_secret_key(&meta.key_path, Some("pass123")).unwrap();
        assert_eq!(loaded.public_key().to_openssh().unwrap(), pub_str);
    }
}
