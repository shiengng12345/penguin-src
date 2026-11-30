//! The `ai_permissions` table. One row per (capability, site, env); '' means
//! "all". Resolution, nearest first: site x env, site, global row, the
//! capability's default. A stored value that is not a permission, or a row
//! whose MAC does not verify (written outside Penguin), refuses.
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use super::{registry, Capability, Perm};

fn valid_scope_part(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Site and env are matched case-insensitively (sites are keys like "CP").
fn norm(text: Option<&str>) -> Result<String, String> {
    match text.map(str::trim).filter(|t| !t.is_empty()) {
        None => Ok(String::new()),
        Some(t) if valid_scope_part(t) => Ok(t.to_ascii_uppercase()),
        Some(_) => Err("site/env must be 1-64 letters, digits, '-', '_' or '.'".into()),
    }
}

pub(crate) const DOMAIN: &str = "ai_permissions";

fn signed(cap: &Capability, site: &str, env: &str, perm: &str, mac: &str) -> bool {
    super::integrity::verify(DOMAIN, &[cap.module, cap.op, site, env, perm], mac)
}

/// The stored text, or a marker that never parses when the row's MAC fails.
fn checked(cap: &Capability, site: &str, env: &str, perm: String, mac: String) -> String {
    if signed(cap, site, env, &perm, &mac) {
        perm
    } else {
        eprintln!("ai bridge: AI permission row {}.{} [{site}/{env}] was not written by Penguin; refusing", cap.module, cap.op);
        TAMPERED.into()
    }
}

const TAMPERED: &str = "<unsigned>";

fn row(conn: &Connection, cap: &Capability, site: &str, env: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT perm, mac FROM ai_permissions WHERE module = ?1 AND op = ?2 AND site = ?3 AND env = ?4",
        params![cap.module, cap.op, site, env],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )
    .optional()
    .map(|found| found.map(|(perm, mac)| checked(cap, site, env, perm, mac)))
    .map_err(|e| e.to_string())
}

/// The effective permission for one call. Errors mean "refuse" to the caller.
pub(crate) fn resolve(conn: &Connection, cap: &Capability, site: Option<&str>, env: Option<&str>) -> Result<Perm, String> {
    let site = norm(site)?;
    let env = norm(env)?;
    if !env.is_empty() && site.is_empty() {
        return Err("an environment needs a site".into());
    }
    let mut candidates: Vec<(String, String)> = Vec::new();
    if cap.needs_site {
        if !site.is_empty() && !env.is_empty() {
            candidates.push((site.clone(), env.clone()));
        }
        if !site.is_empty() {
            candidates.push((site.clone(), String::new()));
        }
    }
    candidates.push((String::new(), String::new()));
    for (s, e) in candidates {
        if let Some(text) = row(conn, cap, &s, &e)? {
            return Perm::parse(&text).ok_or_else(|| format!("stored permission {text:?} is not valid"));
        }
    }
    Ok(cap.default)
}

pub(crate) fn set(conn: &Connection, cap: &Capability, site: Option<&str>, env: Option<&str>, perm: Option<Perm>) -> Result<(), String> {
    let site = norm(site)?;
    let env = norm(env)?;
    if !env.is_empty() && site.is_empty() {
        return Err("an environment override needs a site".into());
    }
    if !site.is_empty() && !cap.needs_site {
        return Err("this operation is not tied to a site, so it has no per-site setting".into());
    }
    match perm {
        Some(perm) => {
            let mac = super::integrity::sign(DOMAIN, &[cap.module, cap.op, &site, &env, perm.as_str()])?;
            conn.execute(
                "INSERT INTO ai_permissions (module, op, site, env, perm, updated_at, mac) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(module, op, site, env) DO UPDATE SET perm = excluded.perm, updated_at = excluded.updated_at, mac = excluded.mac",
                params![cap.module, cap.op, site, env, perm.as_str(), super::store::now_ms(), mac],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        }
        None => conn
            .execute(
                "DELETE FROM ai_permissions WHERE module = ?1 AND op = ?2 AND site = ?3 AND env = ?4",
                params![cap.module, cap.op, site, env],
            )
            .map(|_| ())
            .map_err(|e| e.to_string()),
    }
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Override {
    pub site: String,
    pub env: Option<String>,
    pub perm: Perm,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CapabilityRows {
    pub module: &'static str,
    pub op: &'static str,
    pub default: Perm,
    pub needs_site: bool,
    /// The global choice (the default when no row is stored).
    pub perm: Perm,
    /// A stored row that is not a permission, or was not written by Penguin: calls are refused until it is set again.
    pub invalid: bool,
    pub overrides: Vec<Override>,
    pub tools: Vec<&'static str>,
}

/// What a stored choice means for `cap`: an operation that always asks reads as ask, whatever its row says
/// (`confirm::ALWAYS_ASK`).
pub(crate) fn effective(cap: &Capability, perm: Perm) -> Perm {
    if perm == Perm::Allow && super::confirm::always_asks(cap) {
        Perm::Ask
    } else {
        perm
    }
}

/// Every capability in registration order, with its stored rows.
pub(crate) fn list(conn: &Connection) -> Result<Vec<CapabilityRows>, String> {
    let mut out = Vec::new();
    for cap in registry::capabilities() {
        let effective = |perm: Perm| effective(&cap, perm);
        let global = row(conn, &cap, "", "")?;
        let (perm, invalid) = match global.as_deref() {
            None => (cap.default, false),
            Some(text) => match Perm::parse(text) {
                Some(p) => (effective(p), false),
                None => (Perm::Deny, true),
            },
        };
        let mut overrides = Vec::new();
        let mut invalid_override = false;
        if cap.needs_site {
            let mut stmt = conn
                .prepare("SELECT site, env, perm, mac FROM ai_permissions WHERE module = ?1 AND op = ?2 AND site <> '' ORDER BY site, env")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cap.module, cap.op], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
                .map_err(|e| e.to_string())?;
            for item in rows {
                let (site, env, text, mac) = item.map_err(|e| e.to_string())?;
                let text = checked(&cap, &site, &env, text, mac);
                let perm = Perm::parse(&text).unwrap_or_else(|| {
                    invalid_override = true;
                    Perm::Deny
                });
                overrides.push(Override { site, env: (!env.is_empty()).then_some(env), perm: effective(perm) });
            }
        }
        out.push(CapabilityRows {
            module: cap.module,
            op: cap.op,
            default: cap.default,
            needs_site: cap.needs_site,
            perm,
            invalid: invalid || invalid_override,
            overrides,
            tools: registry::tools_for(&cap),
        });
    }
    Ok(out)
}

/// One stored row: (module, op, site, env, perm).
pub(crate) type Row = (String, String, String, String, String);

/// 导出全部设置: every row Penguin signed. A row that does not verify is left out.
pub(crate) fn signed_rows(conn: &Connection) -> Result<Vec<Row>, String> {
    let rows: Vec<(Row, String)> = conn
        .prepare("SELECT module, op, site, env, perm, mac FROM ai_permissions ORDER BY module, op, site, env")
        .map_err(|e| e.to_string())?
        .query_map([], |r| Ok(((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?), r.get(5)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .filter(|((module, op, site, env, perm), mac)| super::integrity::verify(DOMAIN, &[module, op, site, env, perm], mac))
        .map(|(row, _)| row)
        .collect())
}

/// The overrides of a site (or of one environment of it, `env`) that was renamed to `to` or removed (`to` None):
/// they move with it, signed again, or go, so a site added later under the old key never inherits them. A row
/// that does not verify is never signed again: it goes. Runs in the caller's transaction (`crate::sites`).
pub(crate) fn follow_site(conn: &Connection, site: &str, env: Option<&str>, to: Option<&str>) -> Result<(), String> {
    let exists: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ai_permissions')", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if !exists {
        return Ok(());
    }
    let site = norm(Some(site))?;
    let env = env.map(|env| norm(Some(env))).transpose()?;
    let rows: Vec<(String, String, String, String, String)> = conn
        .prepare("SELECT module, op, env, perm, mac FROM ai_permissions WHERE site = ?1 AND (?2 IS NULL OR env = ?2)")
        .map_err(|e| e.to_string())?
        .query_map(params![site, env], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<_>>()
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM ai_permissions WHERE site = ?1 AND (?2 IS NULL OR env = ?2)", params![site, env])
        .map_err(|e| e.to_string())?;
    let Some(to) = to.map(|to| norm(Some(to))).transpose()? else { return Ok(()) };
    for (module, op, row_env, perm, mac) in rows {
        if !super::integrity::verify(DOMAIN, &[&module, &op, &site, &row_env, &perm], &mac) {
            continue;
        }
        let (new_site, new_env) = if env.is_some() { (site.clone(), to.clone()) } else { (to.clone(), row_env) };
        let mac = super::integrity::sign(DOMAIN, &[&module, &op, &new_site, &new_env, &perm])?;
        conn.execute(
            "INSERT INTO ai_permissions (module, op, site, env, perm, updated_at, mac) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(module, op, site, env) DO UPDATE SET perm = excluded.perm, updated_at = excluded.updated_at, mac = excluded.mac",
            params![module, op, new_site, new_env, perm, super::store::now_ms(), mac],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
