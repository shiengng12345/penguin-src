//! The sign-in page's commands (design §6.5). Owner only: each refuses inside an AI call, each is in the manifest's
//! `aiForbiddenCommands` and in scripts/ai-capability-exemptions.json `uiOnly`. The AI never signs in or out and never
//! sees the sign-in link; it gets one read-only state through the MCP's own `penguin_login_status`.
use super::Status;

#[cfg(test)]
pub(crate) const COMMANDS: [&str; 6] = ["lark_login_status", "lark_login_begin", "lark_login_open_browser", "lark_login_cancel", "lark_login_recheck", "lark_login_sign_out"];

fn owner_only() -> Result<(), String> {
    if crate::ai_bridge::CALL.try_with(|_| ()).is_ok() {
        return Err("the Lark sign-in is used in the Penguin window only; an AI cannot sign in or out".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn lark_login_status() -> Result<Status, String> {
    owner_only()?;
    Ok(super::status())
}

/// 用浏览器登录 / 换一个新链接.
#[tauri::command]
pub(crate) async fn lark_login_begin() -> Result<Status, String> {
    owner_only()?;
    super::begin().await
}

/// 再打开浏览器.
#[tauri::command]
pub(crate) fn lark_login_open_browser() -> Result<(), String> {
    owner_only()?;
    super::reopen()
}

#[tauri::command]
pub(crate) fn lark_login_cancel() -> Result<Status, String> {
    owner_only()?;
    Ok(super::cancel())
}

/// 重试 / 现在确认一次.
#[tauri::command]
pub(crate) async fn lark_login_recheck() -> Result<Status, String> {
    owner_only()?;
    Ok(super::recheck().await)
}

/// 退出 Lark 登录.
#[tauri::command]
pub(crate) async fn lark_login_sign_out() -> Result<Status, String> {
    owner_only()?;
    Ok(super::sign_out().await)
}
