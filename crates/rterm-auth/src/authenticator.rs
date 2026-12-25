use std::sync::Arc;

use rterm_core::{
    AuthChallenge, AuthMethod, ChallengeAnswer, HostConfig, KeyboardPromptItem, RtermError,
    RtermResult, SecretStore, SecretString, passphrase_credential_key, password_credential_key,
};
use russh::client::{AuthResult, Handle, Handler, KeyboardInteractiveAuthResponse};
use russh::keys::{PrivateKeyWithHashAlg, load_secret_key};
use uuid::Uuid;

use crate::agent::connect_ssh_agent;
use crate::callback::AuthCallback;
use crate::vault::{expand_tilde, inspect_certificate};

/// 按 `HostConfig.auth_chain` 优先级依次执行多认证回退链。
///
/// 返回最终成功使用的认证方法名称（如 `"SSH Agent"` / `"PublicKey"` / `"Password"`）。
pub async fn authenticate_session<H: Handler>(
    handle: &mut Handle<H>,
    host: &HostConfig,
    secret_store: &dyn SecretStore,
    callback: &dyn AuthCallback,
) -> RtermResult<String> {
    let mut errors: Vec<String> = Vec::new();
    let best_rsa = handle.best_supported_rsa_hash().await.ok().flatten().flatten();

    for method in &host.auth_chain.methods {
        callback
            .on_stage("auth", &format!("正在尝试 {} 认证…", method.display_name()))
            .await;

        let res = match method {
            AuthMethod::SshAgent {
                socket_override, ..
            } => try_agent_auth(handle, &host.username, socket_override.as_deref(), best_rsa).await,

            AuthMethod::PublicKey { key_path, .. } => {
                try_publickey_auth(handle, &host.username, key_path, best_rsa, secret_store, callback)
                    .await
            }

            AuthMethod::OpenSshCertificate {
                private_key_path,
                certificate_path,
                ..
            } => {
                try_cert_auth(
                    handle,
                    &host.username,
                    private_key_path,
                    certificate_path,
                    best_rsa,
                    secret_store,
                    callback,
                )
                .await
            }

            AuthMethod::HardwareKeyFido2 { handle_path, .. } => {
                try_fido2_auth(handle, &host.username, handle_path, callback).await
            }

            AuthMethod::KeyboardInteractive { label, .. } => {
                try_keyboard_interactive(handle, &host.username, label, callback).await
            }

            AuthMethod::Password {
                credential_ref,
                save_to_keyring,
            } => {
                try_password_auth(
                    handle,
                    host,
                    credential_ref.as_deref(),
                    *save_to_keyring,
                    secret_store,
                    callback,
                )
                .await
            }
        };

        match res {
            Ok(true) => return Ok(method.display_name().to_owned()),
            Ok(false) => {
                errors.push(format!("{}: 服务器未接受", method.short_label()));
            }
            Err(RtermError::Cancelled) if host.auth_chain.stop_on_cancel => {
                return Err(RtermError::Cancelled);
            }
            Err(e) => {
                errors.push(format!("{}: {e}", method.short_label()));
            }
        }
    }

    Err(RtermError::Auth(if errors.is_empty() {
        "未配置可用认证方式".to_owned()
    } else {
        format!("全部认证方式均未通过：{}", errors.join("；"))
    }))
}

async fn try_agent_auth<H: Handler>(
    handle: &mut Handle<H>,
    user: &str,
    socket_override: Option<&str>,
    best_rsa: Option<russh::keys::HashAlg>,
) -> RtermResult<bool> {
    let mut agent = connect_ssh_agent(socket_override).await?;
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| RtermError::Auth(format!("读取 Agent 身份失败：{e}")))?;

    for id in identities {
        let pubkey = id.public_key().into_owned();
        let hash_alg = if pubkey.algorithm().is_rsa() {
            best_rsa
        } else {
            None
        };
        if let Ok(AuthResult::Success) = handle
            .authenticate_publickey_with(user, pubkey, hash_alg, &mut agent)
            .await
        {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn load_private_key_with_prompt(
    key_path: &str,
    secret_store: &dyn SecretStore,
    callback: &dyn AuthCallback,
) -> RtermResult<russh::keys::PrivateKey> {
    let expanded = expand_tilde(key_path);
    if let Ok(k) = load_secret_key(&expanded, None) {
        return Ok(k);
    }
    let kr_key = passphrase_credential_key(key_path);
    if let Ok(Some(saved)) = secret_store.get_secret(&kr_key)
        && let Ok(k) = load_secret_key(&expanded, Some(saved.expose()))
    {
        return Ok(k);
    }

    let answer = callback
        .on_challenge(AuthChallenge::PassphrasePrompt {
            challenge_id: Uuid::new_v4().to_string(),
            key_path: key_path.to_owned(),
        })
        .await?;

    match answer {
        ChallengeAnswer::Passphrase { passphrase } => {
            let secret = SecretString::new(passphrase);
            let k = load_secret_key(&expanded, Some(secret.expose()))
                .map_err(|e| RtermError::Auth(format!("解密私钥失败：{e}")))?;
            if let Err(e) = secret_store.set_secret(&kr_key, &secret) {
                tracing::warn!("保存私钥口令到本地凭据库失败：{e}");
            }
            Ok(k)
        }
        ChallengeAnswer::Cancel => Err(RtermError::Cancelled),
        _ => Err(RtermError::Auth("未收到有效的私钥口令".to_owned())),
    }
}

async fn try_publickey_auth<H: Handler>(
    handle: &mut Handle<H>,
    user: &str,
    key_path: &str,
    best_rsa: Option<russh::keys::HashAlg>,
    secret_store: &dyn SecretStore,
    callback: &dyn AuthCallback,
) -> RtermResult<bool> {
    let key = load_private_key_with_prompt(key_path, secret_store, callback).await?;
    let hash_alg = if key.algorithm().is_rsa() {
        best_rsa
    } else {
        None
    };
    let res = handle
        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg))
        .await
        .map_err(|e| RtermError::Auth(format!("公钥认证失败：{e}")))?;
    Ok(res.success())
}

async fn try_cert_auth<H: Handler>(
    handle: &mut Handle<H>,
    user: &str,
    private_key_path: &str,
    cert_path: &str,
    best_rsa: Option<russh::keys::HashAlg>,
    secret_store: &dyn SecretStore,
    callback: &dyn AuthCallback,
) -> RtermResult<bool> {
    let summary = inspect_certificate(&expand_tilde(cert_path))?;
    if !summary.currently_valid {
        return Err(RtermError::Auth("OpenSSH 证书已过期或尚未生效".to_owned()));
    }
    let key = load_private_key_with_prompt(private_key_path, secret_store, callback).await?;
    let hash_alg = if key.algorithm().is_rsa() {
        best_rsa
    } else {
        None
    };
    let res = handle
        .authenticate_openssh_cert(
            user,
            PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
            summary.cert,
        )
        .await
        .map_err(|e| RtermError::Auth(format!("OpenSSH 证书认证失败：{e}")))?;
    Ok(res.success())
}

async fn try_fido2_auth<H: Handler>(
    handle: &mut Handle<H>,
    user: &str,
    handle_path: &str,
    callback: &dyn AuthCallback,
) -> RtermResult<bool> {
    // 通知界面进入等待轻触硬件密钥状态，并通过 SSH Agent 代理完成 sk-* 签名
    let _ = callback
        .on_challenge(AuthChallenge::Fido2Touch {
            challenge_id: Uuid::new_v4().to_string(),
            device_hint: format!("请轻触 FIDO2 硬件密钥 ({handle_path})"),
            timeout_secs: 30,
        })
        .await?;
    try_agent_auth(handle, user, None, None).await
}

async fn try_keyboard_interactive<H: Handler>(
    handle: &mut Handle<H>,
    user: &str,
    label: &str,
    callback: &dyn AuthCallback,
) -> RtermResult<bool> {
    let mut reply = handle
        .authenticate_keyboard_interactive_start(user, None::<String>)
        .await
        .map_err(|e| RtermError::Auth(format!("发起 Keyboard-Interactive 失败：{e}")))?;

    loop {
        match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let items = prompts
                    .into_iter()
                    .map(|p| KeyboardPromptItem {
                        prompt: p.prompt,
                        echo: p.echo,
                    })
                    .collect();
                let answer = callback
                    .on_challenge(AuthChallenge::KeyboardPrompt {
                        challenge_id: Uuid::new_v4().to_string(),
                        name: if name.is_empty() {
                            label.to_owned()
                        } else {
                            name
                        },
                        instructions,
                        prompts: items,
                    })
                    .await?;
                match answer {
                    ChallengeAnswer::KeyboardResponses { responses } => {
                        reply = handle
                            .authenticate_keyboard_interactive_respond(responses)
                            .await
                            .map_err(|e| {
                                RtermError::Auth(format!("提交 Keyboard-Interactive 应答失败：{e}"))
                            })?;
                    }
                    ChallengeAnswer::Cancel => return Err(RtermError::Cancelled),
                    _ => return Err(RtermError::Auth("未收到有效的 2FA/PAM 应答".to_owned())),
                }
            }
        }
    }
}

async fn try_password_auth<H: Handler>(
    handle: &mut Handle<H>,
    host: &HostConfig,
    credential_ref: Option<&str>,
    _save_to_keyring: bool,
    secret_store: &dyn SecretStore,
    callback: &dyn AuthCallback,
) -> RtermResult<bool> {
    let kr_key = password_credential_key(host, credential_ref);

    let mut had_stale_secret = false;
    match secret_store.get_secret(&kr_key) {
        Ok(Some(saved)) => {
            callback
                .on_stage("auth", "正在使用已保存的本地凭据登录…")
                .await;
            let res = handle
                .authenticate_password(&host.username, saved.expose())
                .await
                .map_err(|e| RtermError::Auth(format!("密码认证失败：{e}")))?;
            if res.success() {
                return Ok(true);
            }
            had_stale_secret = true;
        }
        Ok(None) => {}
        Err(e) => {
            tracing::warn!("读取本地凭据失败，将回退为交互输入：{e}");
        }
    }

    let reason = if had_stale_secret {
        "已保存的密码认证失败，请重新输入 SSH 登录密码"
    } else {
        "请输入 SSH 登录密码"
    };

    let answer = callback
        .on_challenge(AuthChallenge::PasswordPrompt {
            challenge_id: Uuid::new_v4().to_string(),
            host: host.name.clone(),
            username: host.username.clone(),
            reason: reason.to_owned(),
        })
        .await?;

    match answer {
        ChallengeAnswer::Password { password, save } => {
            let secret = SecretString::new(password);
            let res = handle
                .authenticate_password(&host.username, secret.expose())
                .await
                .map_err(|e| RtermError::Auth(format!("密码认证失败：{e}")))?;
            if res.success() {
                if save {
                    if let Err(e) = secret_store.set_secret(&kr_key, &secret) {
                        tracing::warn!("保存密码到本地凭据库失败：{e}");
                        callback
                            .on_stage("auth", &format!("登录成功，但保存本地密码失败：{e}"))
                            .await;
                    }
                } else if had_stale_secret {
                    let _ = secret_store.delete_secret(&kr_key);
                }
                return Ok(true);
            }
            Ok(false)
        }
        ChallengeAnswer::Cancel => Err(RtermError::Cancelled),
        _ => Err(RtermError::Auth("未收到有效密码输入".to_owned())),
    }
}
