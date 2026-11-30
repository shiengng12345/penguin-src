//! Settings › 连接与凭据 › 阿里云账号（IDaaS）. Owner only: each refuses inside an AI call, each is in the manifest's
//! `aiForbiddenCommands` and in scripts/ai-capability-exemptions.json `uiOnly`. None is an MCP tool: the AI never
//! signs in or out, picks a role, changes the domain or the SLS auth mode; the SLS tools just use what the owner set.
use super::{AuthMode, LoginView, Role, Status};
use crate::ai_bridge::BridgeError;
use crate::ops::commands::owner_only;

#[cfg(test)]
pub(crate) const COMMANDS: [&str; 9] = [
    "aliyun_idaas_status",
    "aliyun_idaas_start_login",
    "aliyun_idaas_open_login_link",
    "aliyun_idaas_cancel_login",
    "aliyun_idaas_list_roles",
    "aliyun_idaas_select_role",
    "aliyun_idaas_set_domain",
    "aliyun_idaas_sign_out",
    "sls_set_auth_mode",
];

#[tauri::command]
pub(crate) fn aliyun_idaas_status() -> Result<Status, BridgeError> {
    owner_only()?;
    Ok(super::status())
}

/// 用浏览器登录 (`open_browser: true`) or 复制登录链接 (`false`): the link and code come back either way.
#[tauri::command]
pub(crate) async fn aliyun_idaas_start_login(open_browser: bool) -> Result<LoginView, BridgeError> {
    owner_only()?;
    super::start_login(open_browser).await
}

/// 再打开一次: the waiting link in the browser again (same host check); the login object back.
#[tauri::command]
pub(crate) fn aliyun_idaas_open_login_link() -> Result<LoginView, BridgeError> {
    owner_only()?;
    super::open_login_link()
}

#[tauri::command]
pub(crate) fn aliyun_idaas_cancel_login() -> Result<Status, BridgeError> {
    owner_only()?;
    Ok(super::cancel_login())
}

#[tauri::command]
pub(crate) async fn aliyun_idaas_list_roles() -> Result<Vec<Role>, BridgeError> {
    owner_only()?;
    let roles = super::list_roles().await;
    super::changed();
    roles
}

#[tauri::command]
pub(crate) async fn aliyun_idaas_select_role(arn: String) -> Result<Status, BridgeError> {
    owner_only()?;
    super::select_role(arn.trim()).await
}

#[tauri::command]
pub(crate) fn aliyun_idaas_set_domain(domain: String) -> Result<Status, BridgeError> {
    owner_only()?;
    super::set_domain(&domain)
}

#[tauri::command]
pub(crate) fn aliyun_idaas_sign_out() -> Result<Status, BridgeError> {
    owner_only()?;
    Ok(super::sign_out())
}

/// SLS signs with the IDaaS role's STS (`idaas`) or the stored AccessKey (`access_key`). Never switched on its own.
#[tauri::command]
pub(crate) fn sls_set_auth_mode(mode: AuthMode) -> Result<Status, BridgeError> {
    owner_only()?;
    super::set_sls_auth_mode(mode)
}
