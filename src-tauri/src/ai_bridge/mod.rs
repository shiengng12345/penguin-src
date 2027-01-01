//! AI bridge: the one door through which an AI client (Penguin's MCP server,
//! or any MCP client that loads it) reaches the running app.
//!
//! - Every capability is a `(module, op)` pair with a default permission
//!   (`capability!`). A module exposes an MCP tool with `register_tool`; the
//!   tool's handler calls the same Rust function as the module's UI command.
//! - `authorize` is the single check point: the sign-in and terms gates, the
//!   network check of the service's own address (`sase_gate::refusal`), the `ai_permissions`
//!   table (site x env override, then site, then the global row, then the
//!   capability's default), the confirm dialog for "Ask", and one
//!   `ai_audit_log` row without secret values. Anything unclear is a refusal.
//! - The AI can read its permissions (`ai_permissions_read`); no bridge tool
//!   writes them. Only the app's own Settings UI does (Tauri commands below).
//! - Transport: `server` (Unix socket, 0600, peer uid, per-launch token).
//!
//! Threat model: the boundary is the OS user. Other users are kept out (socket mode, peer uid, private
//! directory). A process of the same user can read the bridge token and call tools under any client name,
//! exactly as an MCP client does: it gets what the permission table allows, through the same checks and audit.
//! It cannot raise its own permissions by writing the SQLite file: permission rows and the network check config carry
//! an HMAC keyed from the keychain (`integrity`), and an unsigned row refuses. Accepted risks: Vault, Argo CD and
//! Jenkins credentials go over plain http inside the company network (the owner's decision; Settings marks such an
//! address "not encrypted"); a same-user process that the keychain lets read Penguin's items can forge rows.

pub(crate) mod ai_calls;
pub(crate) mod audit;
pub(crate) mod builtin;
pub(crate) mod cache;
pub(crate) mod catalog;
pub(crate) mod client_tools;
pub(crate) mod confirm;
pub(crate) mod envelope;
pub(crate) mod integrity;
pub(crate) mod open_link;
pub(crate) mod permissions;
pub mod readable;
pub(crate) mod redact;
pub(crate) mod registry;
pub(crate) mod schema;
#[cfg(unix)]
pub(crate) mod server;
pub(crate) mod sites_tools;
pub(crate) mod store;
pub(crate) mod streams;
// -- mcp-tools: Client, REST and Broker tools --
pub(crate) mod tools;

#[cfg(test)]
mod contract_tests;
#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use registry::{register_tool, FnTool, ToolFuture, ToolHandler};

/// One of the three choices of the AI permission table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Perm {
    Deny,
    Ask,
    Allow,
}

impl Perm {
    pub fn as_str(self) -> &'static str {
        match self {
            Perm::Deny => "deny",
            Perm::Ask => "ask",
            Perm::Allow => "allow",
        }
    }

    /// Unknown text is never a permission (fail closed at the caller).
    pub fn parse(text: &str) -> Option<Perm> {
        match text {
            "deny" => Some(Perm::Deny),
            "ask" => Some(Perm::Ask),
            "allow" => Some(Perm::Allow),
            _ => None,
        }
    }
}

/// One row of the AI permission table: what an operation is and its default.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Capability {
    pub module: &'static str,
    pub op: &'static str,
    pub default: Perm,
    /// The operation targets one site (and usually one environment); calls
    /// without a site are refused, and site / site x env overrides apply.
    pub needs_site: bool,
}

impl Capability {
    pub fn id(&self) -> String {
        format!("{}.{}", self.module, self.op)
    }
}

/// `capability!(vault, read_value, Deny)` or, for an operation on one site,
/// `capability!(vault, read_value, Deny, site)`.
#[macro_export]
macro_rules! capability {
    ($module:ident, $op:ident, $default:ident) => {
        $crate::ai_bridge::Capability {
            module: stringify!($module),
            op: stringify!($op),
            default: $crate::ai_bridge::Perm::$default,
            needs_site: false,
        }
    };
    ($module:ident, $op:ident, $default:ident, site) => {
        $crate::ai_bridge::Capability {
            module: stringify!($module),
            op: stringify!($op),
            default: $crate::ai_bridge::Perm::$default,
            needs_site: true,
        }
    };
}

/// What the owner sees in the confirm dialog. Shown in full there; the audit
/// log keeps only a redacted shape of `payload_preview` and never the diff.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmSummary {
    pub title: String,
    pub target: String,
    pub operation: String,
    pub payload_preview: String,
    /// (current, proposed): shown side by side.
    pub diff: Option<(String, String)>,
    pub ai_reason: Option<String>,
    /// This call always shows its dialog and never offers "don't ask again for 1 hour": what it does is not in
    /// the target (a signing key replacing a saved one), so an earlier approval of the same target is not one for it.
    #[serde(skip)]
    pub never_remember: bool,
    /// The same call in plain words for the dialog (`readable`); absent for a summary built without one, and for
    /// older builds. Never in the audit log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readable: Option<readable::Readable>,
    /// The dialog's first screen (环境 / 服务·对象 / 动作 and what the call is), worked out by `readable::facts` from the
    /// cleaned summary in `authorize`. Never in the audit log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facts: Option<readable::Facts>,
}

impl ConfirmSummary {
    /// What the dialog and the audit may show: no control, bidi or zero-width characters (text that reads
    /// differently from what it is), and each field bounded. Most of a summary comes from AI arguments.
    pub(crate) fn cleaned(&self) -> ConfirmSummary {
        ConfirmSummary {
            title: clean_text(&self.title, 200, false),
            target: clean_text(&self.target, 400, false),
            operation: clean_text(&self.operation, 200, false),
            payload_preview: clean_text(&self.payload_preview, 64 * 1024, true),
            diff: self.diff.as_ref().map(|(a, b)| (clean_text(a, 1024 * 1024, true), clean_text(b, 1024 * 1024, true))),
            ai_reason: self.ai_reason.as_ref().map(|r| clean_prose(r, 500)),
            never_remember: self.never_remember,
            readable: self.readable.as_ref().map(readable::Readable::cleaned),
            // Worked out again from the cleaned fields (`authorize`), never carried over.
            facts: None,
        }
    }
}

/// Drops control characters (keeping newlines and tabs where `multiline`), bidi overrides and isolates, and
/// zero-width characters; then at most `max` characters, a cut marked with "…".
pub(crate) fn clean_text(text: &str, max: usize, multiline: bool) -> String {
    clean(text, max, multiline, false)
}

/// `clean_text` of prose a person or the AI wrote (a reason), lines kept, and the zero-width joiners too (U+200C,
/// U+200D): they are part of how an emoji sequence or a script such as Persian is written, and reorder nothing.
pub(crate) fn clean_prose(text: &str, max: usize) -> String {
    clean(text, max, true, true)
}

fn clean(text: &str, max: usize, multiline: bool, joiners: bool) -> String {
    let hidden = |c: char| {
        matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}' | '\u{00AD}')
            && !(joiners && matches!(c, '\u{200C}' | '\u{200D}'))
    };
    let mut out = String::with_capacity(text.len().min(max));
    let mut count = 0;
    for c in text.chars() {
        if hidden(c) || (c.is_control() && !(multiline && matches!(c, '\n' | '\t'))) {
            continue;
        }
        if count == max {
            out.push('…');
            break;
        }
        out.push(c);
        count += 1;
    }
    out
}

/// The one error shape every bridge answer uses.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct BridgeError {
    pub code: String,
    pub message_zh: String,
    pub message_en: String,
    pub retryable: bool,
    /// What to do next, for an AI: `{ candidates: [...], fix: "<one sentence>", retry: {<ready arguments>} }`. Each
    /// candidate may carry `set` (the arguments that pick it); `fill_retry` turns that into the candidate's own
    /// `retry` (the call's arguments with `set` applied), and into the top-level `retry` when there is one candidate.
    /// Boxed: a BridgeError sits in every tool future's Result, so it stays small (deep futures run on the stack).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
}

/// Arguments larger than this get no ready `retry` copies (a candidate's `set` still says what to change).
const MAX_RETRY_ARGS: usize = 16 * 1024;

impl BridgeError {
    pub fn new(code: &str, zh: impl Into<String>, en: impl Into<String>, retryable: bool) -> Self {
        Self {
            code: code.into(),
            message_zh: redact::scrub_text(&zh.into()),
            message_en: redact::scrub_text(&en.into()),
            retryable,
            details: None,
        }
    }
    /// The same error with what an AI can do next: the `candidates` to pick from and the `fix`, one sentence.
    pub fn with_details(mut self, candidates: Vec<Value>, fix: impl AsRef<str>) -> Self {
        self.details = Some(Box::new(serde_json::json!({ "candidates": candidates, "fix": redact::scrub_text(fix.as_ref()) })));
        self
    }
    /// Each candidate's `set` applied to the call's `args` (a null removes that argument) as its `retry`; with one
    /// candidate that is also the top-level `retry`. Nothing when the error has no candidates or `args` is large.
    pub(crate) fn fill_retry(&mut self, args: &Value) {
        let Some(details) = self.details.as_deref_mut() else { return };
        let (Some(base), true) = (args.as_object(), args.to_string().len() <= MAX_RETRY_ARGS) else { return };
        let mut ready = Vec::new();
        for candidate in details.get_mut("candidates").and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(set) = candidate.get("set").and_then(Value::as_object) else { continue };
            let mut retry = base.clone();
            for (key, value) in set {
                if value.is_null() {
                    retry.remove(key);
                } else {
                    retry.insert(key.clone(), value.clone());
                }
            }
            candidate["retry"] = Value::Object(retry.clone());
            ready.push(retry);
        }
        if let [only] = ready.as_slice() {
            details["retry"] = Value::Object(only.clone());
        }
    }
    pub fn invalid(detail: impl AsRef<str>) -> Self {
        let detail = detail.as_ref();
        Self::new("INVALID_ARGS", format!("参数不对：{detail}"), format!("invalid arguments: {detail}"), false)
    }
    pub fn denied(cap: &Capability) -> Self {
        Self::new(
            "PERMISSION_DENIED",
            format!("AI 权限里禁止了这项操作（{}）。只有负责人能在 Penguin 设置 › AI 权限里修改。", cap.id()),
            format!("This operation ({}) is set to Deny in AI permissions. Only the owner can change it in Penguin Settings > AI permissions.", cap.id()),
            false,
        )
    }
    pub fn gate_blocked() -> Self {
        // The app gate: the Lark sign-in first, then 使用须知.
        if !crate::lark_login::lets_in() {
            Self::login_required()
        } else if !crate::terms::accepted() {
            Self::terms_required()
        } else {
            // Only when the gate opened between the check and this answer.
            Self::login_required()
        }
    }
    /// A newer Penguin is out and this one must be updated first, in its window (an AI cannot update it).
    pub fn update_required() -> Self {
        Self::new(
            "UPDATE_REQUIRED",
            "Penguin 有新版本，需要先在 Penguin 窗口里更新（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）；更新后 AI 工具自动恢复（AI 不能代你更新）",
            "A newer Penguin is out and must be installed first, in the Penguin window (menu bar Penguin icon › 打开 Penguin 窗口); AI tools resume after the update (an AI cannot update it)",
            true,
        )
    }
    /// The signed-in person has not accepted the terms of use in the window (an AI cannot accept them).
    pub fn terms_required() -> Self {
        Self::new(
            "TERMS_REQUIRED",
            "请先在 Penguin 窗口里阅读并同意使用须知（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）",
            "Read and accept Penguin's terms of use in the Penguin window first (menu bar Penguin icon › 打开 Penguin 窗口; an AI cannot accept them for you)",
            true,
        )
    }
    /// Penguin is locked until someone signs in with Lark in its window (an AI cannot).
    pub fn login_required() -> Self {
        if crate::lark_login::checking() {
            return Self::new("LOGIN_CHECKING", "Penguin 正在确认登录，请几秒后重试", "Penguin is checking the sign-in; retry in a few seconds", true);
        }
        Self::new(
            "LOGIN_REQUIRED",
            "Penguin 需要先用 Lark 登录：点菜单栏的 Penguin 图标 › 打开 Penguin 窗口，在窗口里登录（AI 不能代你登录）",
            "Penguin needs a Lark sign-in first: click the Penguin icon in the menu bar › 打开 Penguin 窗口 (Open Penguin window) and sign in there (an AI cannot sign in for you)",
            true,
        )
    }
    /// A connection serving an Agent 任务 run called a tool outside the read-only list.
    pub fn agent_read_only(tool: &str) -> Self {
        Self::new(
            "AGENT_READ_ONLY",
            format!("Agent 任务只能用只读工具，{tool} 没有开放；什么都没做"),
            format!("An Agent task may use read-only tools only; {tool} is not open to it. Nothing was done."),
            false,
        )
    }
    pub fn rejected() -> Self {
        Self::new("CONFIRM_REJECTED", "负责人在 Penguin 里拒绝了这次操作", "The owner rejected this operation in Penguin", false)
    }
    pub fn confirm_timeout() -> Self {
        Self::new("CONFIRM_TIMEOUT", "300 秒内没有人确认，按拒绝处理", "Nobody confirmed within 300 s; treated as rejected", true)
    }
    pub fn confirm_unavailable() -> Self {
        Self::new(
            "CONFIRM_UNAVAILABLE",
            "Penguin 的窗口还没准备好显示确认，按拒绝处理",
            "Penguin's window cannot show the confirmation yet; treated as rejected",
            true,
        )
    }
    pub fn settings_importing() -> Self {
        Self::new(
            "SETTINGS_IMPORTING",
            "Penguin 正在导入设置（或撤销导入），这次操作没有执行。导入完成后再试。",
            "Penguin is importing settings (or undoing an import); nothing was done. Try again once it has finished.",
            true,
        )
    }
    pub fn cancelled() -> Self {
        Self::new("CANCELLED", "调用已取消", "The call was cancelled", false)
    }
    pub fn timeout(seconds: u64) -> Self {
        Self::new("TIMEOUT", format!("{seconds} 秒内没有完成"), format!("Did not finish within {seconds} s"), true)
    }
    /// A time-out of a call whose reads a pace held back: why, too (`mark_paced`).
    pub fn timeout_paced(seconds: u64, zh: &str, en: &str) -> Self {
        Self::new("TIMEOUT", format!("{seconds} 秒内没有完成。{zh}"), format!("Did not finish within {seconds} s. {en}"), true)
    }
    pub fn internal(detail: impl AsRef<str>) -> Self {
        let detail = detail.as_ref();
        Self::new("INTERNAL", format!("Penguin 内部错误：{detail}"), format!("Penguin internal error: {detail}"), false)
    }
    /// A module's own `Result<_, String>` error, scrubbed.
    pub fn failed(detail: impl AsRef<str>) -> Self {
        let detail = detail.as_ref();
        Self::new("FAILED", format!("操作失败：{detail}"), format!("Operation failed: {detail}"), false)
    }
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message_en)
    }
}

// --- the call in progress ----------------------------------------------------------------

/// Who is calling and why, for the duration of one tool call.
pub(crate) struct CallContext {
    pub client: String,
    pub tool: &'static str,
    pub reason: Option<String>,
    pub authorized: AtomicBool,
    pub audit_id: Mutex<Option<i64>>,
    /// What the call was allowed as: a stream it opens is re-checked against this on every read.
    pub granted: Mutex<Option<Grant>>,
    /// Confirm dialogs shown so far: the call's time limit allows one confirm window for each.
    pub dialogs: AtomicU32,
    /// The change was sent to the window: the call is no longer cut by its time limit (the apply has its own).
    pub committing: AtomicBool,
    /// Held from the moment the call is allowed until it ends: no settings import runs meanwhile
    /// (`settings_transfer::hold_off_import`).
    pub import_held: Mutex<Option<tokio::sync::RwLockReadGuard<'static, ()>>>,
}

/// Called right before a change leaves for the window: from here the call runs to its answer, so the AI is never
/// told TIMEOUT for a change the window then makes.
pub(crate) fn committing() {
    let _ = CALL.try_with(|ctx| ctx.committing.store(true, Ordering::SeqCst));
}

#[derive(Clone, Debug)]
pub(crate) struct Grant {
    pub cap: Capability,
    pub site: Option<String>,
    pub env: Option<String>,
}

impl Grant {
    /// Still allowed (or asked and approved when opened) under the current permission table and gate.
    pub(crate) fn still_allowed(&self) -> Result<(), BridgeError> {
        if !crate::sase_gate::is_open() {
            return Err(BridgeError::gate_blocked());
        }
        match store::open().and_then(|conn| permissions::resolve(&conn, &self.cap, self.site.as_deref(), self.env.as_deref())) {
            Ok(Perm::Allow | Perm::Ask) => Ok(()),
            _ => Err(BridgeError::denied(&self.cap)),
        }
    }
}

tokio::task_local! {
    /// The Agent 任务 run a bridge connection serves (its hello's `run`): only read-only tools (`dispatch_run`).
    pub(crate) static AGENT_RUN: String;
    pub(crate) static CALL: Arc<CallContext>;
    /// Beside `CALL` for the same call: what the answer's `meta` and the audit row need.
    pub(crate) static TRACE: Arc<Trace>;
    /// The bridge request's id (the answer's meta.requestId), kept on the audit row so an error can be looked up.
    pub(crate) static REQUEST_ID: String;
}

/// Told `true` while a call waits for the owner's confirmation, `false` once the owner answered.
pub(crate) type Waiting = Arc<dyn Fn(bool) + Send + Sync>;

#[derive(Default)]
pub(crate) struct Trace {
    /// "hit" / "miss" when the call's upstream read went through `cache`.
    pub cache: Mutex<Option<&'static str>>,
    /// The arguments as the audit row keeps them (`redact::audit_args`).
    pub args: String,
    pub waiting: Option<Waiting>,
    /// The answer's "open in Penguin" link when the handler made one itself (a recorded call: `ai_calls::record`).
    pub open: Mutex<Option<String>>,
    /// "platform" when the call's last Vault or Argo CD operation went through the platform (`ops::platform::route`).
    pub via: Mutex<Option<&'static str>>,
    /// Why the call's reads were held back on purpose (zh, en): said with its time-out (`mark_paced`). A child call
    /// (`dispatch_child`) shares its parent's, so a composite's time-out says why too.
    pub paced: Arc<Mutex<Option<(&'static str, &'static str)>>>,
}

/// What an answer's `meta` carries besides the data's own shape: whether its read came from the cache, the link
/// that opens what the call looked at in Penguin (`open_link`), and the way it took when that is not the direct one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Extra {
    pub cache: Option<&'static str>,
    pub open: Option<String>,
    pub via: Option<&'static str>,
}

/// Sets the running call's "open in Penguin" link (no call running: nothing to set).
pub(crate) fn mark_open(link: &str) {
    let _ = TRACE.try_with(|t| *t.open.lock().unwrap_or_else(|e| e.into_inner()) = Some(link.to_owned()));
}

/// Records whether the running call's read came from `cache` (no call running: nothing to record).
pub(crate) fn mark_cache(word: &'static str) {
    let _ = TRACE.try_with(|t| *t.cache.lock().unwrap_or_else(|e| e.into_inner()) = Some(word));
}

/// Records the way the running call's last Vault or Argo CD operation took when it is not the direct one (none: it
/// was). No call running: nothing to record.
pub(crate) fn mark_via(word: Option<&'static str>) {
    let _ = TRACE.try_with(|t| *t.via.lock().unwrap_or_else(|e| e.into_inner()) = word);
}

/// Notes that a pace held the running call's reads back, and why (zh, en): a time-out then says so, so the AI asks
/// again later instead of at once (no call running: nothing to note).
pub(crate) fn mark_paced(zh: &'static str, en: &'static str) {
    let _ = TRACE.try_with(|t| *t.paced.lock().unwrap_or_else(|e| e.into_inner()) = Some((zh, en)));
}

/// Why a pace held the running call's reads back (`mark_paced`), if one did.
pub(crate) fn paced() -> Option<(&'static str, &'static str)> {
    TRACE.try_with(|t| *t.paced.lock().unwrap_or_else(|e| e.into_inner())).ok().flatten()
}

/// The single check point every AI-initiated operation passes before it acts.
pub async fn authorize(
    cap: &Capability,
    site: Option<&str>,
    env: Option<&str>,
    summary: ConfirmSummary,
) -> Result<(), BridgeError> {
    let Ok(ctx) = CALL.try_with(Arc::clone) else {
        return Err(BridgeError::internal("authorize was called outside an AI call"));
    };
    let site = site.map(str::trim).filter(|s| !s.is_empty());
    let env = env.map(str::trim).filter(|s| !s.is_empty());
    let whole = audit::WHOLE_OPERATION
        .contains(&cap.id().as_str())
        .then(|| (clean_text(&summary.operation, audit::WHOLE_OPERATION_CHARS, false), clean_text(&summary.target, audit::WHOLE_OPERATION_CHARS, false)));
    let mut summary = summary.cleaned();
    if let Some((operation, target)) = whole {
        (summary.operation, summary.target) = (operation, target);
    }
    summary.facts = Some(readable::facts(ctx.tool, site, env, &summary));
    let mut row = audit::Row::start(&ctx, cap, site, env, &summary);
    let mut decision = decide(cap, site, env, &summary, &ctx).await;
    if decision.is_ok() {
        // Taken only once allowed: a call waiting for the owner's answer never holds an import up.
        let mut held = ctx.import_held.lock().unwrap_or_else(|e| e.into_inner());
        if held.is_none() {
            match crate::settings_transfer::hold_off_import() {
                Some(guard) => *held = Some(guard),
                None => decision = Err(("importing", BridgeError::settings_importing())),
            }
        }
    }
    row.decision = match &decision {
        Ok(d) => d.label(),
        Err((label, _)) => label,
    };
    if let Err((_, error)) = &decision {
        row.error_code = Some(error.code.clone());
    }
    // A call that asks again (vault_compare_keys: both sides) stays one row: the second ask joins the first.
    let earlier = *ctx.audit_id.lock().unwrap_or_else(|e| e.into_inner());
    let written = match earlier {
        Some(id) => store::open().and_then(|conn| audit::also(&conn, id, &row)).map(|_| id),
        None => store::open().and_then(|conn| audit::insert(&conn, &row)),
    };
    match written {
        Ok(id) => *ctx.audit_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(id),
        // An action the log cannot record does not happen.
        Err(error) => {
            eprintln!("ai bridge: audit write failed: {}", redact::scrub_text(&error));
            return Err(BridgeError::internal("the AI audit log could not be written; nothing was done"));
        }
    }
    match decision {
        Ok(_) => {
            debug_assert!(
                registry::tool(ctx.tool).is_none_or(|t| t.cap.module == cap.module),
                "tool {} authorized a capability of another module ({})",
                ctx.tool,
                cap.id()
            );
            if registry::tool(ctx.tool).is_some_and(|t| t.cap.module != cap.module) {
                return Err(BridgeError::internal(format!("tool {} may not authorize {}", ctx.tool, cap.id())));
            }
            *ctx.granted.lock().unwrap_or_else(|e| e.into_inner()) = Some(Grant { cap: *cap, site: site.map(str::to_owned), env: env.map(str::to_owned) });
            ctx.authorized.store(true, Ordering::SeqCst);
            Ok(())
        }
        Err((_, error)) => Err(error),
    }
}

/// Whether `authorize` would refuse without asking (gate closed, the service down, Deny, an unreadable table). A
/// module asks this before it reads anything only for the confirm dialog; `authorize` still decides and records.
/// `tool`: the call's name, so the network row is the one `decide` reads for it (`sase_gate::refusal`); `None` judges
/// a place by its route.
pub(crate) fn refuses(tool: Option<&str>, cap: &Capability, site: Option<&str>, env: Option<&str>) -> bool {
    !crate::sase_gate::is_open()
        || crate::sase_gate::refusal(tool, cap.module, site, env).is_some()
        || !registry::is_known_capability(cap)
        || !matches!(store::open().and_then(|conn| permissions::resolve(&conn, cap, site, env)), Ok(Perm::Allow | Perm::Ask))
}

/// Whether the owner set Deny for this operation at this place (a row in the table, not the built-in default).
pub(crate) fn owner_denies(cap: &Capability, site: Option<&str>, env: Option<&str>) -> bool {
    let written = Capability { default: Perm::Allow, ..*cap };
    !matches!(store::open().and_then(|conn| permissions::resolve(&conn, &written, site, env)), Ok(Perm::Allow | Perm::Ask))
}

enum Decision {
    Allowed,
    Remembered,
    Approved,
}

impl Decision {
    fn label(&self) -> &'static str {
        match self {
            Decision::Allowed => "allowed",
            Decision::Remembered => "allowed_remembered",
            Decision::Approved => "approved",
        }
    }
}

async fn decide(
    cap: &Capability,
    site: Option<&str>,
    env: Option<&str>,
    summary: &ConfirmSummary,
    ctx: &CallContext,
) -> Result<Decision, (&'static str, BridgeError)> {
    // 强制更新 comes before the sign-in and terms: nothing runs on a Penguin that must be updated.
    if crate::app_update::blocked() {
        return Err(("blocked_gate", BridgeError::update_required()));
    }
    if !crate::sase_gate::is_open() {
        return Err(("blocked_gate", BridgeError::gate_blocked()));
    }
    // A tool of a service that cannot be reached now: refused before any confirm dialog.
    if let Some(error) = crate::sase_gate::refusal(Some(ctx.tool), cap.module, site, env) {
        return Err(("blocked_gate", error));
    }
    if !registry::is_known_capability(cap) {
        return Err(("denied", BridgeError::denied(cap)));
    }
    if cap.needs_site && site.is_none() {
        return Err(("invalid", BridgeError::invalid("site is required for this operation")));
    }
    if env.is_some() && site.is_none() {
        return Err(("invalid", BridgeError::invalid("env needs a site")));
    }
    let perm = match store::open().and_then(|conn| permissions::resolve(&conn, cap, site, env)) {
        Ok(perm) => perm,
        Err(error) => {
            eprintln!("ai bridge: permission lookup failed, refusing: {}", redact::scrub_text(&error));
            Perm::Deny
        }
    };
    match perm {
        Perm::Deny => Err(("denied", BridgeError::denied(cap))),
        Perm::Allow if !confirm::always_asks(cap) => Ok(Decision::Allowed),
        // Ask, and Allow on an operation that always asks (`confirm::ALWAYS_ASK`).
        Perm::Allow | Perm::Ask => {
            let can_remember = confirm::can_remember(cap) && !summary.never_remember;
            if can_remember && confirm::remembered(cap, site, env, &summary.target) {
                return Ok(Decision::Remembered);
            }
            let target = summary.target.clone();
            let mut summary = summary.clone();
            if summary.ai_reason.is_none() {
                // Bounded as `ConfirmSummary::cleaned` bounds it: the call's reason is kept whole (`dispatch_run`).
                summary.ai_reason = ctx.reason.as_deref().map(|r| clean_prose(r, 500));
            }
            ctx.dialogs.fetch_add(1, Ordering::SeqCst);
            let waiting = TRACE.try_with(|t| t.waiting.clone()).ok().flatten();
            let request = confirm::Request {
                id: uuid::Uuid::new_v4().to_string(),
                client: ctx.client.clone(),
                tool: ctx.tool.to_string(),
                capability: cap.id(),
                site: site.map(str::to_owned),
                env: env.map(str::to_owned),
                summary,
                timeout_seconds: confirm::timeout().as_secs(),
                can_remember,
            };
            if let Some(waiting) = &waiting {
                waiting(true);
            }
            let answer = confirm::ask(request).await;
            if let Some(waiting) = &waiting {
                waiting(false);
            }
            match answer {
                confirm::Answer::Approved { remember_hour } => {
                    if remember_hour && can_remember {
                        confirm::remember(cap, site, env, &target);
                    }
                    Ok(Decision::Approved)
                }
                confirm::Answer::Rejected => Err(("rejected", BridgeError::rejected())),
                confirm::Answer::TimedOut => Err(("timed_out", BridgeError::confirm_timeout())),
                confirm::Answer::Unavailable => Err(("unavailable", BridgeError::confirm_unavailable())),
            }
        }
    }
}

// --- Tauri commands for the app's own UI (never bridge tools) ------------------------------

/// Settings > AI permissions: every capability with its rows. Shared with the
/// `ai_permissions_read` bridge tool (the AI may read, never write).
#[tauri::command]
pub(crate) fn ai_permissions_list() -> Result<Vec<permissions::CapabilityRows>, String> {
    registry::ensure_registered();
    let conn = store::open()?;
    permissions::list(&conn)
}

/// UI only. There is deliberately no bridge tool that reaches this.
#[tauri::command]
pub(crate) fn ai_permission_set(
    module: String,
    op: String,
    site: Option<String>,
    env: Option<String>,
    perm: Perm,
) -> Result<(), String> {
    registry::ensure_registered();
    if CALL.try_with(|_| ()).is_ok() {
        return Err("AI permissions cannot be changed from an AI call".into());
    }
    let cap = registry::capability(&module, &op).ok_or("unknown capability")?;
    if perm == Perm::Allow && confirm::always_asks(&cap) {
        // The permission page says this in its own words (`aiBridge.perm.always_asks`).
        return Err("ALWAYS_ASKS: this operation always asks you first; it cannot be set to Allow".into());
    }
    let conn = store::open()?;
    permissions::set(&conn, &cap, site.as_deref(), env.as_deref(), Some(perm))?;
    permissions_changed();
    Ok(())
}

/// A change in AI permissions ends every remembered approval and every open AI stream (re-opened under the new rule).
pub(crate) fn permissions_changed() {
    confirm::forget_all();
    streams::close_all();
}

/// UI only: drop an override (or the global row: back to the default).
#[tauri::command]
pub(crate) fn ai_permission_reset(module: String, op: String, site: Option<String>, env: Option<String>) -> Result<(), String> {
    registry::ensure_registered();
    if CALL.try_with(|_| ()).is_ok() {
        return Err("AI permissions cannot be changed from an AI call".into());
    }
    let cap = registry::capability(&module, &op).ok_or("unknown capability")?;
    let conn = store::open()?;
    permissions::set(&conn, &cap, site.as_deref(), env.as_deref(), None)?;
    permissions_changed();
    Ok(())
}

/// Settings > AI activity.
#[tauri::command]
pub(crate) fn ai_audit_list(query: audit::Query) -> Result<audit::Page, String> {
    let conn = store::open()?;
    audit::list(&conn, &query)
}

/// Settings > AI activity: the day's counts and calls per hour, from the owner's local midnight (`since`, ms).
#[tauri::command]
pub(crate) fn ai_audit_summary(since: i64) -> Result<audit::Summary, String> {
    let conn = store::open()?;
    audit::summary(&conn, since)
}

/// The confirm dialog is mounted and can answer (called on mount).
#[tauri::command]
pub(crate) fn ai_confirm_ready<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Vec<confirm::Request> {
    confirm::set_presenter(Some(Arc::new(confirm::TauriPresenter::new(app))));
    confirm::pending()
}

#[tauri::command]
pub(crate) fn ai_confirm_respond(id: String, approve: bool, remember_hour: bool) -> bool {
    confirm::respond(&id, approve, remember_hour)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BridgeStatus {
    pub listening: bool,
    pub socket_path: Option<String>,
    pub tools: usize,
    pub error: Option<String>,
}

/// Starts the bridge (idempotent) and reports where it listens.
#[tauri::command]
pub(crate) fn ai_bridge_status<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> BridgeStatus {
    start(app);
    registry::ensure_registered();
    #[cfg(unix)]
    {
        let (listening, socket_path, error) = server::status();
        BridgeStatus { listening, socket_path, tools: registry::tools().len(), error }
    }
    #[cfg(not(unix))]
    {
        BridgeStatus { listening: false, socket_path: None, tools: registry::tools().len(), error: Some("unix only".into()) }
    }
}

/// When this launch's bridge started.
static STARTED_AT: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
/// After a start in the background (the menu bar's login item, an AI client starting Penguin) the bridge listens
/// before the page has mounted the confirm dialog and the settings listener: a call needing them waits for the page
/// this long after the start, at most `WINDOW_WAIT` per call.
const WINDOW_LOAD_GRACE: std::time::Duration = std::time::Duration::from_secs(60);
const WINDOW_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Whether `ready` (the page's listener is there) holds, waiting for it shortly after a start.
pub(crate) async fn wait_for_window(ready: impl Fn() -> bool) -> bool {
    if ready() {
        return true;
    }
    match STARTED_AT.get() {
        Some(started) => wait_until(ready, (*started + WINDOW_LOAD_GRACE).min(std::time::Instant::now() + WINDOW_WAIT)).await,
        None => false,
    }
}

pub(crate) async fn wait_until(ready: impl Fn() -> bool, until: std::time::Instant) -> bool {
    while std::time::Instant::now() < until && !ready() {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    ready()
}

/// Starts the network check poller and the bridge server once per app launch.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let _ = STARTED_AT.set(std::time::Instant::now());
        registry::ensure_registered();
        crate::sase_gate::add_target_provider(sites_tools::gate_targets);
        crate::sase_gate::start(app.clone());
        #[cfg(unix)]
        server::start();
    });
}

/// Runs `tool` as an AI call. Gate, lookup, argument check, the handler
/// (which must `authorize`), then the audit row is completed.
#[cfg(test)]
pub(crate) async fn dispatch(client: &str, tool_name: &str, args: Value, reason: Option<String>) -> Result<Value, BridgeError> {
    dispatch_traced(client, tool_name, args, reason, None).await.0
}

/// `dispatch`, also telling `waiting` while the call waits for the owner, and returning what the answer's `meta`
/// needs: whether its read came from the cache, and its "open in Penguin" link (`open_link::for_result`, or the
/// one the handler marked).
pub(crate) async fn dispatch_traced(
    client: &str,
    tool_name: &str,
    args: Value,
    reason: Option<String>,
    waiting: Option<Waiting>,
) -> (Result<Value, BridgeError>, Extra) {
    registry::ensure_registered();
    let started = std::time::Instant::now();
    let Some(tool) = registry::tool(tool_name) else {
        return (Err(BridgeError::new("UNKNOWN_TOOL", format!("没有这个工具：{tool_name}"), format!("unknown tool: {tool_name}"), false)), Extra::default());
    };
    let trace = Arc::new(Trace { cache: Mutex::new(None), args: redact::audit_args(&args, catalog::access(&tool.cap) == "read"), waiting, open: Mutex::new(None), via: Mutex::new(None), paced: TRACE.try_with(|t| Arc::clone(&t.paced)).unwrap_or_default() });
    let link_args = args.clone();
    let mut result = dispatch_run(client, tool, args, reason, started, &trace).await;
    let cache = *trace.cache.lock().unwrap_or_else(|e| e.into_inner());
    let via = *trace.via.lock().unwrap_or_else(|e| e.into_inner());
    let marked = trace.open.lock().unwrap_or_else(|e| e.into_inner()).take();
    let open = match &mut result {
        Ok(data) => marked.or_else(|| open_link::for_result(tool_name, &link_args, data)),
        Err(error) => {
            // An error naming candidates says, for each, this call's arguments ready to send again.
            error.fill_retry(&link_args);
            None
        }
    };
    (result, Extra { cache, open, via })
}

async fn dispatch_run(
    client: &str,
    tool: Arc<registry::RegisteredTool>,
    args: Value,
    reason: Option<String>,
    started: std::time::Instant,
    trace: &Arc<Trace>,
) -> Result<Value, BridgeError> {
    let tool_name = tool.name;
    // Not cut here: a change through the platform counts and sends the reason itself (`write::reason`), and what the
    // dialog and the audit show is bounded there (`ConfirmSummary::cleaned`, `redact::scrub_text`).
    let reason = reason.map(|r| clean_prose(&r, usize::MAX)).filter(|r| !r.trim().is_empty());
    let ctx = Arc::new(CallContext {
        // Self-reported by the MCP client: shown as given, but never as hidden or reversed text.
        client: clean_text(client, 120, false),
        tool: tool.name,
        reason,
        authorized: AtomicBool::new(false),
        audit_id: Mutex::new(None),
        granted: Mutex::new(None),
        dialogs: AtomicU32::new(0),
        committing: AtomicBool::new(false),
        import_held: Mutex::new(None),
    });
    let early = |decision: &'static str, error: BridgeError| {
        let mut row = audit::Row::start(&ctx, &tool.cap, None, None, &ConfirmSummary::default());
        row.args = trace.args.clone();
        row.decision = decision;
        row.error_code = Some(error.code.clone());
        row.duration_ms = started.elapsed().as_millis() as i64;
        if let Err(e) = store::open().and_then(|conn| audit::insert(&conn, &row)) {
            eprintln!("ai bridge: audit write failed: {}", redact::scrub_text(&e));
        }
        Err(error)
    };
    // Checked again for a child call (ops_investigate's): the whole run is read-only. The server notes the refusal.
    if AGENT_RUN.try_with(|_| ()).is_ok() && !crate::agent_tasks::readonly::allows(tool_name) {
        return early("denied", BridgeError::agent_read_only(tool_name));
    }
    if crate::app_update::blocked() {
        return early("blocked_gate", BridgeError::update_required());
    }
    // The app gate (sign-in, terms); the network is checked per service in `authorize`.
    if crate::sase_gate::ensure_open().await.is_err() {
        return early("blocked_gate", BridgeError::gate_blocked());
    }
    if let Err(detail) = schema::validate(&tool.handler.input_schema(), &args) {
        return early("invalid", BridgeError::invalid(detail));
    }
    // One confirm window for each dialog the call shows (a copy across two places asks twice).
    let deadline = || tool.handler.timeout() + confirm::timeout() * ctx.dialogs.load(Ordering::SeqCst).max(1);
    // A cancelled or dropped call still closes its audit row.
    let mut guard = FinishGuard { ctx: Arc::clone(&ctx), started, done: false };
    let mut run = std::pin::pin!(CALL.scope(Arc::clone(&ctx), TRACE.scope(Arc::clone(trace), tool.handler.call(args))));
    let result = loop {
        match tokio::time::timeout(deadline().saturating_sub(started.elapsed()), &mut run).await {
            Ok(result) => break result,
            Err(_) if ctx.committing.load(Ordering::SeqCst) => break run.await,
            Err(_) if deadline() > started.elapsed() => continue,
            Err(_) => break Err(match *trace.paced.lock().unwrap_or_else(|e| e.into_inner()) {
                Some((zh, en)) => BridgeError::timeout_paced(deadline().as_secs(), zh, en),
                None => BridgeError::timeout(deadline().as_secs()),
            }),
        }
    };
    let result = match result {
        Ok(_) if !ctx.authorized.load(Ordering::SeqCst) => {
            // A handler that skipped the check point returns nothing.
            Err(BridgeError::internal(format!("tool {tool_name} did not pass the permission check")))
        }
        other => other,
    };
    guard.done = true;
    let audit_id = *ctx.audit_id.lock().unwrap_or_else(|e| e.into_inner());
    match audit_id {
        Some(id) => {
            let outcome = match &result {
                Ok(_) => ("ok", None),
                Err(error) => ("error", Some(error.code.as_str())),
            };
            if let Err(e) = store::open().and_then(|conn| audit::finish(&conn, id, outcome.0, outcome.1, started.elapsed().as_millis() as i64)) {
                eprintln!("ai bridge: audit update failed: {}", redact::scrub_text(&e));
            }
        }
        None => {
            if let Err(error) = &result {
                // Refused before reaching the check point (validation inside the handler).
                let label = if error.code == "INVALID_ARGS" { "invalid" } else { "error" };
                return early(label, error.clone());
            }
        }
    }
    result
}

/// A tool calling another registered tool as part of its own work (`ops_investigate`): the child runs exactly as an
/// AI call of its own (`dispatch`): the gate, its argument check, its own capability check (Ask included), its own
/// audit row (client "<client> › <parent tool>"), its own time limit.
pub(crate) async fn dispatch_child(tool_name: &str, args: Value) -> Result<Value, BridgeError> {
    let Ok((client, parent, reason)) = CALL.try_with(|c| (c.client.clone(), c.tool, c.reason.clone())) else {
        return Err(BridgeError::internal("a child call outside an AI call"));
    };
    if !CALL.try_with(|c| c.authorized.load(Ordering::SeqCst)).unwrap_or(false) {
        return Err(BridgeError::internal(format!("tool {parent} called {tool_name} before passing its own check")));
    }
    // The child's confirmation is the parent's wait too.
    let waiting = TRACE.try_with(|t| t.waiting.clone()).ok().flatten();
    Box::pin(dispatch_traced(&format!("{client} › {parent}"), tool_name, args, reason, waiting)).await.0
}

struct FinishGuard {
    ctx: Arc<CallContext>,
    started: std::time::Instant,
    done: bool,
}

impl Drop for FinishGuard {
    fn drop(&mut self) {
        // The call is over (or cancelled): an import may run now, even if something keeps its context alive.
        self.ctx.import_held.lock().unwrap_or_else(|e| e.into_inner()).take();
        if self.done {
            return;
        }
        let id = *self.ctx.audit_id.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(id) = id {
            let elapsed = self.started.elapsed().as_millis() as i64;
            let _ = store::open().and_then(|conn| audit::finish(&conn, id, "cancelled", Some("CANCELLED"), elapsed));
        }
    }
}
