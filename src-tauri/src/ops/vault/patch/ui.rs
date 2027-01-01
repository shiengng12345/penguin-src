//! The Vault page's 「按字段修改」: the owner previews a patch (Penguin reads and merges, nothing is written), checks
//! it, then applies exactly that plan. The same `plan` / `apply` / `readable` as the AI's `vault_patch`. Plans wait in
//! process memory only: 300 s, one use, at most 4 (the oldest goes first). The preview shows values in full (the
//! owner's page); it is never an AI tool (`aiForbiddenCommands`).
use std::collections::{BTreeSet, HashMap};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::super::Step;
use super::{apply as write_plan, describe, plan as make_plan, raw_at, text, PatchArgs, Plan, TargetPlan};
use crate::ai_bridge::{BridgeError, ConfirmSummary};
use crate::ops::{check_place, Places};
use crate::sites::Endpoint;

pub(crate) const TTL: Duration = Duration::from_secs(300);
pub(crate) const MAX_PENDING: usize = 4;

pub(crate) struct Held {
    at: Instant,
    site: String,
    env: String,
    plan: Plan,
}

/// Previews waiting for 保存, by id.
#[derive(Default)]
pub(crate) struct Pending(HashMap<String, Held>);

impl Pending {
    pub(crate) fn put(&mut self, now: Instant, site: String, env: String, plan: Plan) -> String {
        self.0.retain(|_, h| now.duration_since(h.at) < TTL);
        while self.0.len() >= MAX_PENDING {
            let Some(oldest) = self.0.iter().min_by_key(|(_, h)| h.at).map(|(id, _)| id.clone()) else { break };
            self.0.remove(&oldest);
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.0.insert(id.clone(), Held { at: now, site, env, plan });
        id
    }

    /// Removed whether or not it is still fresh: a plan is used once.
    pub(crate) fn take(&mut self, id: &str, now: Instant) -> Result<Held, BridgeError> {
        let held = self.0.remove(id).filter(|h| now.duration_since(h.at) < TTL);
        self.0.retain(|_, h| now.duration_since(h.at) < TTL);
        held.ok_or_else(|| {
            BridgeError::new(
                "PLAN_EXPIRED",
                "这次预览已过期或已经用过，没有写入。返回修改（或重新预览补写）会重新算一次",
                "This preview has expired or was already used; nothing was written. Going back (or previewing the repair again) works it out anew",
                false,
            )
        })
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
}

static PENDING: LazyLock<Mutex<Pending>> = LazyLock::new(Mutex::default);

fn lock(store: &Mutex<Pending>) -> std::sync::MutexGuard<'_, Pending> {
    store.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A field of a secret as the page shows it: JSON held as text opened and indented (its own spelling kept).
fn shown(doc: &str, key: &str, as_text: bool) -> Option<String> {
    let raw = raw_at(doc, &[Step::Name(key.to_owned())], false)?;
    let raw = if as_text { serde_json::from_str::<String>(&raw).ok()? } else { raw };
    Some(text::pretty(&raw).unwrap_or(raw))
}

fn target_view(tp: &TargetPlan) -> Value {
    let fields: BTreeSet<&str> = tp
        .merged
        .changes
        .iter()
        .filter(|c| c.op != "test")
        .filter_map(|c| match c.steps.first() {
            Some(Step::Name(k)) => Some(k.as_str()),
            _ => None,
        })
        .collect();
    let blocks: Vec<Value> = fields
        .iter()
        .map(|k| {
            let as_text = tp.merged.stored_as_text.contains(*k);
            json!({ "field": k, "asText": as_text, "before": shown(&tp.snapshot, k, as_text), "after": shown(&tp.merged.proposed, k, as_text) })
        })
        .collect();
    let changes: Vec<Value> = tp.merged.changes.iter().filter(|c| c.op != "test").map(|c| json!({ "op": c.op, "path": c.path, "from": c.from, "skipped": c.skipped })).collect();
    let rest = serde_json::from_str::<serde_json::Map<String, Value>>(&tp.snapshot).map_or(0, |m| m.keys().filter(|k| !fields.contains(k.as_str())).count());
    json!({ "mount": tp.mount, "path": tp.path, "baseVersion": tp.base_version, "writes": tp.merged.writes, "changes": changes, "blocks": blocks, "rest": rest, "scheduledDeletion": tp.scheduled_deletion })
}

/// What the page draws from a plan: the confirm dialog's rows and raw diff, each source's value, and per target the
/// fields it touches before and after (values in full: the owner's own page).
fn view(id: &str, plan: &Plan) -> Value {
    let mut summary = ConfirmSummary::default();
    describe(plan, &mut summary);
    let sources: Vec<Value> = plan.sources.iter().map(|m| json!({ "id": m.id, "value": m.value, "generated": m.generated, "origin": m.origin })).collect();
    let targets: Vec<Value> = plan.targets.iter().map(target_view).collect();
    json!({
        "planId": id,
        "readable": summary.readable,
        "diff": summary.diff.map(|(before, after)| json!({ "before": before, "after": after })),
        "unchanged": plan.unchanged(),
        "sources": sources,
        "targets": targets,
    })
}

pub(crate) async fn preview_in(store: &Mutex<Pending>, args: Value, places: &dyn Places, now: Instant) -> Result<Value, BridgeError> {
    let a: PatchArgs = crate::ops::tools::parse(args)?;
    let (site, env) = check_place(&a.site, &a.env)?;
    // A patch stays direct (the platform's is not verified): where only the platform is connected, that is said.
    crate::ops::platform::route::refusal(places, "vault_patch", &site, &env)?;
    let t = places.vault(&site, &env)?;
    let plan = make_plan(&t, a).await?;
    let mut held = lock(store);
    let id = held.put(now, site, env, plan);
    Ok(view(&id, &held.0[&id].plan))
}

/// Takes the plan (one use: a second call with the same id writes nothing) and writes it. Never retried here.
pub(crate) async fn apply_in(store: &Mutex<Pending>, plan_id: &str, places: &dyn Places, now: Instant) -> Result<Value, BridgeError> {
    let held = lock(store).take(plan_id, now)?;
    let t = places.vault(&held.site, &held.env)?;
    crate::ops::tools::recorded(places, &held.site, &held.env, Endpoint::Vault, write_plan(&t, &held.plan)).await
}

pub async fn preview(args: Value, places: &dyn Places) -> Result<Value, BridgeError> {
    preview_in(&PENDING, args, places, Instant::now()).await
}

pub async fn apply(plan_id: &str, places: &dyn Places) -> Result<Value, BridgeError> {
    apply_in(&PENDING, plan_id, places, Instant::now()).await
}
