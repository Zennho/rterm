use rterm_core::{RtermError, RtermResult};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::ssh_key::HashAlg;

/// SSH Agent 密钥条目摘要。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentKeySummary {
    pub algorithm: String,
    pub fingerprint_sha256: String,
    pub comment: String,
}

/// 跨平台连接本机 SSH Agent。
///
/// - Unix（macOS / Linux）：优先 `socket_override`，随后 `SSH_AUTH_SOCK`，macOS 额外兜底扫描 launchd Listeners；
/// - Windows：优先 `\\.\pipe\openssh-ssh-agent`，随后回退至 Pageant。
pub async fn connect_ssh_agent(
    socket_override: Option<&str>,
) -> RtermResult<AgentClient<Box<dyn AgentStream + Send + Unpin + 'static>>> {
    #[cfg(unix)]
    {
        if let Some(p) = socket_override
            && !p.trim().is_empty()
        {
            let client = AgentClient::connect_uds(p.trim())
                .await
                .map_err(|e| RtermError::Auth(format!("连接指定 SSH Agent 失败：{e}")))?;
            return Ok(client.dynamic());
        }
        if let Ok(client) = AgentClient::connect_env().await {
            return Ok(client.dynamic());
        }
        #[cfg(target_os = "macos")]
        {
            if let Ok(entries) = std::fs::read_dir("/private/tmp") {
                for entry in entries.flatten() {
                    if entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("com.apple.launchd.")
                    {
                        let sock = entry.path().join("Listeners");
                        if sock.exists()
                            && let Ok(client) = AgentClient::connect_uds(&sock).await
                        {
                            return Ok(client.dynamic());
                        }
                    }
                }
            }
        }
        Err(RtermError::Auth("未检测到运行中的 SSH Agent（SSH_AUTH_SOCK）".to_owned()))
    }

    #[cfg(windows)]
    {
        let pipe = socket_override
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(r"\\.\pipe\openssh-ssh-agent");
        if let Ok(client) = AgentClient::connect_named_pipe(pipe).await {
            return Ok(client.dynamic());
        }
        if let Ok(client) = AgentClient::connect_pageant().await {
            return Ok(client.dynamic());
        }
        Err(RtermError::Auth("未检测到 OpenSSH Named Pipe 或 Pageant".to_owned()))
    }
}

/// 读取当前本机 SSH Agent 中已加载的密钥摘要列表。
pub async fn list_agent_identities(
    socket_override: Option<&str>,
) -> RtermResult<Vec<AgentKeySummary>> {
    let mut client = connect_ssh_agent(socket_override).await?;
    let identities: Vec<AgentIdentity> = client
        .request_identities()
        .await
        .map_err(|e| RtermError::Auth(format!("查询 SSH Agent 密钥列表失败：{e}")))?;
    Ok(identities
        .into_iter()
        .map(|id| {
            let pk = id.public_key();
            AgentKeySummary {
                algorithm: pk.algorithm().to_string(),
                fingerprint_sha256: pk.fingerprint(HashAlg::Sha256).to_string(),
                comment: pk.comment().to_string(),
            }
        })
        .collect())
}
