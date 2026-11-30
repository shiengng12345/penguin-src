//! The terms gate's commands: the window only (aiForbiddenCommands; refused inside an AI call). An AI can never
//! accept the terms on the person's behalf.
use super::View;

fn owner_only() -> Result<(), String> {
    if crate::ai_bridge::CALL.try_with(|_| ()).is_ok() {
        return Err("the terms are accepted in the Penguin window only; an AI cannot accept them".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn terms_status() -> Result<View, String> {
    owner_only()?;
    Ok(super::view())
}

#[tauri::command]
pub(crate) fn terms_accept() -> Result<View, String> {
    owner_only()?;
    super::accept()
}
