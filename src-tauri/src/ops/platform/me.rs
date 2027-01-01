//! `GET /api/v1/me`: what the token is and which 平台环境 it reaches. Read tolerantly: only `token` and a valid
//! `token.expires_at` (RFC 3339) are required; a key Penguin does not know is ignored, a known one of the wrong type
//! reads as empty, and a 平台环境 without its site, project or env is left out. `user` (the person) is never read.
//! What the card shows is worked out from it by Penguin's own clock (`view`), never from `expires_in_days`, which is
//! frozen in the kept answer.
use chrono::{DateTime, Utc};
use serde::de::{DeserializeOwned, Deserializer};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai_bridge::BridgeError;

/// Fewer days than this left (or exactly this many): 快过期了 (PLAN D4).
const EXPIRING_WITHIN_DAYS: i64 = 7;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Me {
    pub token: Token,
    /// The 平台环境 the person can enter, in the platform's order.
    #[serde(default, deserialize_with = "entries")]
    pub scopes: Vec<Scope>,
    #[serde(default, deserialize_with = "loose")]
    pub limits: Limits,
    #[serde(default, deserialize_with = "loose")]
    pub quota: Quota,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Token {
    #[serde(default, deserialize_with = "loose")]
    pub name: String,
    pub expires_at: String,
    /// The platform's own count, as of the answer.
    #[serde(default, deserialize_with = "loose")]
    pub expires_in_days: Option<i64>,
    /// Made with "Allow changes".
    #[serde(default, deserialize_with = "loose")]
    pub can_write: bool,
    #[serde(default, deserialize_with = "loose")]
    pub all_scopes: bool,
    /// The systems it was made for: `argocd`, `vault`, ….
    #[serde(default, deserialize_with = "loose")]
    pub features: Vec<String>,
}

/// One 平台环境: the three values every other platform call takes, and what this token may use there now.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Scope {
    pub site: String,
    pub project: String,
    pub env: String,
    #[serde(default, deserialize_with = "loose")]
    pub features: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Limits {
    #[serde(default, deserialize_with = "loose")]
    pub per_minute: Option<u64>,
    #[serde(default, deserialize_with = "loose")]
    pub vault_per_hour: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Quota {
    #[serde(default, deserialize_with = "loose")]
    pub read_per_min_left: Option<u64>,
    #[serde(default, deserialize_with = "loose")]
    pub write_per_min_left: Option<u64>,
    #[serde(default, deserialize_with = "loose")]
    pub vault_per_hour_left: Option<u64>,
}

/// A value of the wrong type reads as its empty value, not as a broken answer.
fn loose<'de, D: Deserializer<'de>, T: DeserializeOwned + Default>(d: D) -> Result<T, D::Error> {
    Ok(serde_json::from_value(Value::deserialize(d)?).unwrap_or_default())
}

/// A list whose entries that do not read are left out, one by one.
fn entries<'de, D: Deserializer<'de>, T: DeserializeOwned>(d: D) -> Result<Vec<T>, D::Error> {
    let list: Vec<Value> = loose(d)?;
    Ok(list.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect())
}

/// `/me`'s answer (or a kept one) read, or BAD_RESPONSE naming what is missing.
pub fn parse(value: Value) -> Result<Me, BridgeError> {
    let me: Me = serde_json::from_value(value).map_err(|_| super::error::bad_response("token", "token"))?;
    if me.expires().is_none() {
        return Err(super::error::bad_response("token.expires_at", "token.expires_at"));
    }
    Ok(me)
}

impl Me {
    pub fn expires(&self) -> Option<DateTime<Utc>> {
        DateTime::parse_from_rfc3339(&self.token.expires_at).ok().map(|t| t.with_timezone(&Utc))
    }

    fn feature_anywhere(&self, names: &[&str]) -> bool {
        self.scopes.iter().any(|s| s.features.iter().any(|f| names.contains(&f.as_str())))
    }

    /// Whether the token may view or change a system anywhere (R2b §1.3): made for it, and some 平台环境 allows it.
    fn system(&self, system: &'static str, view: &[&str], change: &[&str]) -> SystemView {
        let made_for = self.token.features.iter().any(|f| f == system);
        SystemView { system, can_view: made_for && self.feature_anywhere(view), can_change: made_for && self.token.can_write && self.feature_anywhere(change) }
    }

    /// What the 平台 card shows, as of `now`.
    pub fn view(&self, now: DateTime<Utc>) -> MeView {
        let (state, days_left, hours_left) = expiry(self.expires().unwrap_or(now), now);
        MeView {
            token_name: self.token.name.clone(),
            expires_at: self.token.expires_at.clone(),
            days_left,
            hours_left,
            state,
            can_write: self.token.can_write,
            all_scopes: self.token.all_scopes,
            features: self.token.features.clone(),
            systems: vec![
                self.system("argocd", &["argocd_read"], &["argocd_restart", "argocd_sync", "argocd_pod_delete"]),
                self.system("vault", &["vault_read"], &["vault_edit"]),
            ],
            environments: self
                .scopes
                .iter()
                .map(|s| EnvironmentView { site: s.site.clone(), project: s.project.clone(), env: s.env.clone(), features: s.features.clone(), usable: !s.features.is_empty() })
                .collect(),
            quota: QuotaView {
                reads_per_minute: self.limits.per_minute,
                reads_left: self.quota.read_per_min_left,
                writes_left: self.quota.write_per_min_left,
                vault_reads_per_hour: self.limits.vault_per_hour,
                vault_reads_left: self.quota.vault_per_hour_left,
            },
        }
    }
}

/// The platform token's state (PLAN D4), decided here and nowhere else: the card's ring, the strip, the 要处理的 count,
/// the tools, `platform_status` and the refusal before a request all read it.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TokenState {
    /// No platform address, or no 平台令牌, saved.
    None,
    /// Saved, and no `/me` read with it yet (none answered, or it was entered for another address).
    Unread,
    /// 有效: more than 7 days left.
    Valid,
    /// 快过期了: 7 days or less left.
    Expiring,
    /// 已过期: its `expires_at` has come.
    Expired,
    /// 被拒: the platform refused it (401) before its `expires_at`.
    Rejected,
}

impl TokenState {
    /// By the clock alone: 已过期 from `expires_at` on, 快过期了 within the 7 days before it, else 有效.
    pub fn at(expires_at: DateTime<Utc>, now: DateTime<Utc>) -> TokenState {
        let left = expires_at - now;
        if left <= chrono::Duration::zero() {
            TokenState::Expired
        } else if left <= chrono::Duration::days(EXPIRING_WITHIN_DAYS) {
            TokenState::Expiring
        } else {
            TokenState::Valid
        }
    }

    /// Whether a token ending `expires_at` (none: not known yet) has 已过期 by `now`.
    pub fn ended(expires_at: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
        expires_at.is_some_and(|end| TokenState::at(end, now) == TokenState::Expired)
    }

    /// When the clock alone next changes what is shown of a token ending `expires_at`: a moment after 7 days are left
    /// (快过期了), a moment after each whole hour left while it runs out (the days left, and the hours on its last
    /// day, follow the hours: `expiry`), and its end (已过期); none once expired. A moment after, because the whole
    /// hours are counted down: one fewer only once that many are left.
    pub fn next_change(expires_at: DateTime<Utc>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let moment = chrono::Duration::milliseconds(1);
        match expiry(expires_at, now) {
            (TokenState::Valid, _, _) => Some(expires_at - chrono::Duration::days(EXPIRING_WITHIN_DAYS) + moment),
            (TokenState::Expiring, _, hours) => Some((expires_at - chrono::Duration::hours(hours) + moment).min(expires_at)),
            _ => None,
        }
    }

    /// The token no longer works: everything the platform would do stops until it is replaced (换令牌).
    pub fn stopped(self) -> bool {
        matches!(self, TokenState::Expired | TokenState::Rejected)
    }
}

/// `TokenState::at`, with the days left counted up (a day begun counts, so 8 is always 有效 and 7 快过期了) and the
/// whole hours left (0 in the last hour); both 0 once expired.
pub fn expiry(expires_at: DateTime<Utc>, now: DateTime<Utc>) -> (TokenState, i64, i64) {
    const DAY_MS: i64 = 24 * 60 * 60 * 1000;
    let left = expires_at - now;
    let ms = left.num_milliseconds().max(0);
    (TokenState::at(expires_at, now), (ms + DAY_MS - 1) / DAY_MS, left.num_hours().max(0))
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MeView {
    pub token_name: String,
    /// As the platform sent it (RFC 3339, UTC).
    pub expires_at: String,
    pub days_left: i64,
    pub hours_left: i64,
    /// `valid` | `expiring` | `expired`, by the clock alone (`TokenState::at`).
    pub state: TokenState,
    pub can_write: bool,
    pub all_scopes: bool,
    pub features: Vec<String>,
    /// Argo CD and Vault, in that order.
    pub systems: Vec<SystemView>,
    /// The 平台环境, in the platform's order.
    pub environments: Vec<EnvironmentView>,
    pub quota: QuotaView,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SystemView {
    /// `argocd` | `vault`.
    pub system: &'static str,
    pub can_view: bool,
    pub can_change: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentView {
    pub site: String,
    pub project: String,
    pub env: String,
    pub features: Vec<String>,
    /// The token may use something there (its features are not empty).
    pub usable: bool,
}

/// What the answer said was left, at the time it was read (it ages at once). None: the answer did not say.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaView {
    pub reads_per_minute: Option<u64>,
    pub reads_left: Option<u64>,
    pub writes_left: Option<u64>,
    pub vault_reads_per_hour: Option<u64>,
    pub vault_reads_left: Option<u64>,
}
