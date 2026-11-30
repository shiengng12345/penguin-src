//! The owner's Tauri commands. `bot_list`, `bot_history` and `bot_send` run the same `tools::run` as the AI tools
//! (their `args` are the AI's arguments); every other command is the owner's alone and refuses inside an AI call.
//! Commands that reach Lark pass the SASE gate first, as Ops' do.
use serde_json::Value;

use std::sync::Arc;

use super::chat::{self, Command, CommandDetail};
use super::listen::{self, LarkConnector, Status};
use super::{tools, BotDetail, ChatPage, Ctx, Draft, MemberPage, Profile, SendResult, Target, Template, TemplateDraft, TestResult};
use crate::ai_bridge::BridgeError;
use crate::ops::commands::owner_only;

async fn gate() -> Result<(), BridgeError> {
    crate::sase_gate::ensure_open().await.map_err(|_| BridgeError::gate_blocked())
}

#[tauri::command]
pub async fn bot_list(args: Option<Value>) -> Result<Value, BridgeError> {
    tools::run("bot_list", args.unwrap_or_else(|| serde_json::json!({})), &Ctx::app()).await
}

#[tauri::command]
pub async fn bot_history(args: Option<Value>) -> Result<Value, BridgeError> {
    tools::run("bot_history", args.unwrap_or_else(|| serde_json::json!({})), &Ctx::app()).await
}

/// `retry`: the owner sends a line again with 重试 (its history line says so).
#[tauri::command]
pub async fn bot_send(args: Value, retry: Option<bool>) -> Result<Value, BridgeError> {
    gate().await?;
    let source = if retry == Some(true) { super::Source::Retry } else { super::Source::Owner };
    tools::send_from(args, &Ctx::app(), source).await
}

/// The message bot_send would send, rendered and checked, nothing sent.
#[tauri::command]
pub async fn bot_preview(args: Value) -> Result<Value, BridgeError> {
    tools::run("bot_preview", args, &Ctx::app()).await
}

/// 卡片积木's live preview: the card filled, compiled, measured and warned (the AI's bot_card_preview).
#[tauri::command]
pub async fn bot_card_preview(args: Value) -> Result<Value, BridgeError> {
    tools::run("bot_card_preview", args, &Ctx::app()).await
}

/// The four starter templates (nothing saved).
#[tauri::command]
pub fn bot_card_starters() -> Result<Vec<Template>, BridgeError> {
    owner_only()?;
    Ok(super::blocks::starter_templates())
}

/// 再用这张: a sent card line back as blocks (its variables and values); null for a text line.
#[tauri::command]
pub async fn bot_card_from_history(history_id: i64) -> Result<Value, BridgeError> {
    tools::run("bot_card_from_history", serde_json::json!({ "history_id": history_id }), &Ctx::app()).await
}

/// One template as blocks (the AI's bot_card_template_read).
#[tauri::command]
pub async fn bot_card_template_read(args: Value) -> Result<Value, BridgeError> {
    tools::run("bot_card_template_read", args, &Ctx::app()).await
}

/// The owner saving a 卡片积木 template the AI's way (the page uses bot_template_save); asks nothing: it is the owner.
#[tauri::command]
pub async fn bot_card_template_save(args: Value) -> Result<Value, BridgeError> {
    owner_only()?;
    tools::run("bot_card_template_save", args, &Ctx::app()).await
}

/// An old card (or a raw card JSON) as blocks, with how many parts blocks cannot hold; a text: none.
#[tauri::command]
pub fn bot_card_convert(message: super::Message) -> Result<Option<Value>, BridgeError> {
    owner_only()?;
    Ok(super::blocks::from_message(&message).map(|(doc, dropped)| serde_json::json!({ "doc": doc, "dropped": dropped })))
}

#[tauri::command]
pub async fn bot_list_chats(args: Value) -> Result<Value, BridgeError> {
    gate().await?;
    tools::run("bot_list_chats", args, &Ctx::app()).await
}

#[tauri::command]
pub async fn bot_list_templates(args: Option<Value>) -> Result<Value, BridgeError> {
    tools::run("bot_list_templates", args.unwrap_or_else(|| serde_json::json!({})), &Ctx::app()).await
}

/// A bot in full, its credentials included (the owner's page shows them).
#[tauri::command]
pub fn bot_get(id: String) -> Result<BotDetail, BridgeError> {
    owner_only()?;
    super::get(&Ctx::app(), &id)
}

#[tauri::command]
pub fn bot_create(draft: Draft) -> Result<BotDetail, BridgeError> {
    owner_only()?;
    super::create(&Ctx::app(), &draft)
}

#[tauri::command]
pub fn bot_update(id: String, revision: i64, draft: Draft) -> Result<BotDetail, BridgeError> {
    owner_only()?;
    let ctx = Ctx::app();
    let before = super::get(&ctx, &id)?.config;
    let after = super::update(&ctx, &id, revision, &draft)?;
    if after.config != before {
        // No settings backup may keep the old credential.
        crate::settings_transfer::credentials_changed();
        // A listener reconnects with the new credentials.
        if listen::is_running(&id) {
            listen::stop(&id);
            listen::start(Arc::new(ctx), &id, Arc::new(LarkConnector), Arc::new(chat::AppRunner))?;
        }
    }
    Ok(after)
}

#[tauri::command]
pub fn bot_delete(id: String, revision: i64) -> Result<(), BridgeError> {
    owner_only()?;
    super::delete(&Ctx::app(), &id, revision)?;
    crate::settings_transfer::credentials_changed();
    Ok(())
}

#[tauri::command]
pub async fn bot_test(id: String) -> Result<TestResult, BridgeError> {
    owner_only()?;
    gate().await?;
    super::test(&Ctx::app(), &id).await
}

#[tauri::command]
pub async fn bot_test_send(id: String, target: Option<Target>, text: String) -> Result<SendResult, BridgeError> {
    owner_only()?;
    gate().await?;
    super::test_send(&Ctx::app(), &id, target, text).await
}

#[tauri::command]
pub async fn bot_profile(id: String) -> Result<Profile, BridgeError> {
    owner_only()?;
    gate().await?;
    super::profile(&Ctx::app(), &id).await
}

#[tauri::command]
/// `fresh`: 刷新, read from Lark even when a page was read in the last 5 minutes.
pub async fn bot_chats(id: String, page_token: Option<String>, fresh: Option<bool>) -> Result<ChatPage, BridgeError> {
    owner_only()?;
    gate().await?;
    super::chats(&Ctx::app(), &id, page_token.as_deref(), fresh.unwrap_or(false)).await
}

#[tauri::command]
pub fn bot_templates_list() -> Result<Vec<Template>, BridgeError> {
    owner_only()?;
    super::store::templates(&Ctx::app().conn()?)
}

#[tauri::command]
pub fn bot_template_save(template: TemplateDraft) -> Result<Template, BridgeError> {
    owner_only()?;
    super::template_save(&Ctx::app(), &template)
}

#[tauri::command]
pub fn bot_template_delete(id: String) -> Result<(), BridgeError> {
    owner_only()?;
    super::template_delete(&Ctx::app(), &id)
}

#[tauri::command]
pub async fn bot_chat_members(id: String, chat_id: String, page_token: Option<String>) -> Result<MemberPage, BridgeError> {
    owner_only()?;
    gate().await?;
    super::members(&Ctx::app(), &id, &chat_id, page_token.as_deref()).await
}

// --- 命令 and 听 @ 命令: standing authority to act on Lark's word, the owner's alone (no AI tool) ---

#[tauri::command]
pub fn bot_commands_list(bot_id: String) -> Result<Vec<CommandDetail>, BridgeError> {
    owner_only()?;
    chat::list(&Ctx::app(), &bot_id)
}

#[tauri::command]
pub fn bot_command_save(bot_id: String, id: Option<String>, revision: Option<i64>, command: Command) -> Result<CommandDetail, BridgeError> {
    owner_only()?;
    chat::save(&Ctx::app(), &bot_id, id.as_deref(), revision, &command)
}

#[tauri::command]
pub fn bot_command_delete(id: String, revision: i64) -> Result<(), BridgeError> {
    owner_only()?;
    chat::delete(&Ctx::app(), &id, revision)
}

#[tauri::command]
pub async fn bot_listen_set(id: String, revision: i64, on: bool) -> Result<BotDetail, BridgeError> {
    owner_only()?;
    listen::set_listen(Arc::new(Ctx::app()), &id, revision, on, Arc::new(LarkConnector), Arc::new(chat::AppRunner))
}

#[tauri::command]
pub fn bot_listen_status(id: String) -> Result<Status, BridgeError> {
    owner_only()?;
    listen::status(&Ctx::app(), &id)
}
