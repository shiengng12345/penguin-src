//! 告警推送 with one of the owner's card templates (卡片积木, or an old card): the rule maps each of the template's
//! `{{variables}}` to a field of the alert. Without a template, or when it cannot be used any more (deleted, a
//! variable unmapped), the alert goes as the built-in card: an alert is never lost to a template.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{alert_card, grafana_link, lasted, local_time, parse_ms, sev_word, short, CardKind, Clock, Rule, Snap};
use crate::ai_bridge::BridgeError;
use crate::bots::{self, Ctx, Message};
use crate::ops::grafana::read::severity_of;

/// The alert's fields a template variable can take.
pub const FIELDS: [&str; 10] = ["title", "name", "severity", "status", "summary", "started", "lasted", "folder", "rule", "link"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuleCard {
    pub template_id: String,
    /// Variable name → one of `FIELDS`.
    #[serde(default)]
    pub vars: BTreeMap<String, String>,
}

fn invalid(zh: &str, en: &str) -> BridgeError {
    BridgeError::new("INVALID_ARGS", zh, en, false)
}

/// The alert's fields, as the built-in card says them.
pub fn fields(rule: &Rule, s: &Snap, kind: CardKind, base: &str, clock: &Clock) -> BTreeMap<&'static str, String> {
    let title = match alert_card(rule, s, kind, base, clock) {
        Message::Card { title, .. } => title,
        _ => String::new(),
    };
    let name = short(if s.name.is_empty() { "Grafana 告警" } else { &s.name }, 150);
    let started = parse_ms(&s.starts_at);
    let summary = s.summary.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(|t| short(t, 500)).unwrap_or_else(|| name.clone());
    let status = match kind {
        CardKind::New => "在响",
        CardKind::Remind => "还在响",
        CardKind::Resolved => "已恢复",
    };
    let values = [
        ("title", title),
        ("name", name),
        ("severity", sev_word(severity_of(s.severity.as_deref())).to_owned()),
        ("status", status.to_owned()),
        ("summary", summary),
        ("started", started.map(|t| local_time(t, clock)).unwrap_or_else(|| "不知道".into())),
        ("lasted", started.map(|t| lasted(clock.now_ms - t)).unwrap_or_default()),
        ("folder", s.folder.clone().unwrap_or_else(|| "无".into())),
        ("rule", rule.name.clone()),
        ("link", grafana_link(base, s.rule_uid.as_deref())),
    ];
    // An alert's words never open a `{{variable}}` or @ anyone of their own; an empty one says so (an empty value is missing).
    values.into_iter().map(|(k, v)| (k, if v.trim().is_empty() { "—".to_owned() } else { v.replace("{{", "{ {").replace('<', "＜") })).collect()
}

/// The rule's template, used: every variable it takes is mapped to a field.
pub fn check(ctx: &Ctx, rule: &Rule) -> Result<(), BridgeError> {
    let Some(choice) = &rule.card else { return Ok(()) };
    let template = bots::tools::find_template(ctx, &choice.template_id).map_err(|_| invalid("选的卡片模板不在了，请重新选", "The chosen card template is gone; choose another"))?;
    if template.kind == "text" {
        return Err(invalid("告警要用卡片模板，不能用文字模板", "Alerts need a card template, not a text one"));
    }
    if choice.vars.values().any(|f| !FIELDS.contains(&f.as_str())) {
        return Err(invalid("变量只能对应告警里有的内容", "A variable maps to one of the alert's fields"));
    }
    let wanted = bots::tools::template_vars(&template.body);
    let unmapped: Vec<&str> = wanted.iter().filter(|v| !choice.vars.contains_key(*v)).map(String::as_str).collect();
    if !unmapped.is_empty() {
        return Err(BridgeError::new("INVALID_ARGS", format!("这些变量还没选对应告警的哪一项：{}", unmapped.join("、")), format!("Map these variables to an alert field: {}", unmapped.join(", ")), false));
    }
    Ok(())
}

/// The card for one alert: the rule's template filled from the alert, or the built-in card.
pub fn card_for(ctx: &Ctx, rule: &Rule, s: &Snap, kind: CardKind, base: &str, clock: &Clock) -> Message {
    let built_in = || alert_card(rule, s, kind, base, clock);
    let Some(choice) = &rule.card else { return built_in() };
    let filled = (|| {
        let template = bots::tools::find_template(ctx, &choice.template_id)?;
        // A variable added to the template since the rule was saved: not mapped, so the built-in card.
        if bots::tools::template_vars(&template.body).iter().any(|v| !choice.vars.contains_key(v)) {
            return Err(BridgeError::invalid("unmapped"));
        }
        let values = fields(rule, s, kind, base, clock);
        let vars: BTreeMap<String, String> = bots::tools::template_vars(&template.body).into_iter().map(|v| {
            let value = choice.vars.get(&v).and_then(|f| values.get(f.as_str())).cloned().unwrap_or_default();
            (v, value)
        }).collect();
        let message = bots::tools::render(&template, &vars)?;
        message.check()?;
        // Penguin's three buttons may follow: room is kept for them under a group bot's 20 KB.
        if message.content().1.to_string().len() + 2_000 > bots::blocks::WEBHOOK_LIMIT {
            return Err(BridgeError::invalid("too large"));
        }
        Ok::<Message, BridgeError>(message)
    })();
    filled.unwrap_or_else(|_| built_in())
}
