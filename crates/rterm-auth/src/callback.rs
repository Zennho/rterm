use async_trait::async_trait;
use rterm_core::{AuthChallenge, ChallengeAnswer, HostKeyVerdict, RtermResult};

/// 认证与 HostKey 交互回调接口，将协议状态机与具体 UI/测试解耦。
#[async_trait]
pub trait AuthCallback: Send + Sync {
    /// 推进握手阶段提示。
    async fn on_stage(&self, stage: &str, detail: &str);

    /// 当服务器 HostKey 未信任或发生指纹变更时挂起等待用户决策。
    async fn on_host_key(&self, host: &str, port: u16, verdict: HostKeyVerdict) -> RtermResult<bool>;

    /// 向用户发起密码、口令、2FA PAM 或 FIDO2 触摸质询。
    async fn on_challenge(&self, challenge: AuthChallenge) -> RtermResult<ChallengeAnswer>;
}

/// 仅用于单元/自动化测试的默认静默回调（拒绝未知质询，但可按需允许首次信任）。
pub struct AutoAcceptHostKeyCallback {
    pub trust_unknown: bool,
    pub password: Option<String>,
    pub otp_responses: Vec<String>,
}

#[async_trait]
impl AuthCallback for AutoAcceptHostKeyCallback {
    async fn on_stage(&self, _stage: &str, _detail: &str) {}

    async fn on_host_key(
        &self,
        _host: &str,
        _port: u16,
        verdict: HostKeyVerdict,
    ) -> RtermResult<bool> {
        match verdict {
            HostKeyVerdict::Trusted => Ok(true),
            HostKeyVerdict::Unknown { .. } => Ok(self.trust_unknown),
            HostKeyVerdict::Mismatch { .. } => Ok(false),
        }
    }

    async fn on_challenge(&self, challenge: AuthChallenge) -> RtermResult<ChallengeAnswer> {
        match challenge {
            AuthChallenge::PasswordPrompt { .. } => {
                if let Some(pwd) = &self.password {
                    Ok(ChallengeAnswer::Password {
                        password: pwd.clone(),
                        save: false,
                    })
                } else {
                    Ok(ChallengeAnswer::Cancel)
                }
            }
            AuthChallenge::KeyboardPrompt { prompts, .. } => {
                if prompts.is_empty() {
                    Ok(ChallengeAnswer::KeyboardResponses { responses: vec![] })
                } else {
                    let responses = prompts
                        .iter()
                        .enumerate()
                        .map(|(i, _)| {
                            self.otp_responses
                                .get(i)
                                .cloned()
                                .unwrap_or_default()
                        })
                        .collect();
                    Ok(ChallengeAnswer::KeyboardResponses { responses })
                }
            }
            _ => Ok(ChallengeAnswer::Cancel),
        }
    }
}
