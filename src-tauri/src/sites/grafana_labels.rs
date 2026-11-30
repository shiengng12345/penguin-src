//! Grafana (Settings › 站点与环境 › <site> › <env>): the `label = value` pairs that mean this place in Grafana's data,
//! all of which must hold (owner 2026-11-29: exact values only, no "contains" or regex). Empty until the owner fills it:
//! where it is empty Penguin never guesses whether a data source covers the place.
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::{sql, stored_place};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrafanaLabel {
    pub name: String,
    pub value: String,
}

/// The labels one environment holds, at most.
pub const MAX_GRAFANA_LABELS: usize = 10;

fn checked(one: &GrafanaLabel) -> Result<GrafanaLabel, String> {
    let (name, value) = (one.name.trim(), one.value.trim());
    // A Prometheus / Loki label name.
    let good_name = !name.is_empty()
        && name.len() <= 128
        && name.chars().enumerate().all(|(i, c)| c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()));
    if !good_name {
        return Err(format!("Grafana label name {name:?}: letters, digits and _, not starting with a digit"));
    }
    if value.is_empty() || value.chars().count() > 256 || value.chars().any(char::is_control) {
        return Err(format!("The value of Grafana label {name}: 1 to 256 characters on one line"));
    }
    Ok(GrafanaLabel { name: name.to_owned(), value: value.to_owned() })
}

/// A whole list as stored: each label checked, no name twice, at most `MAX_GRAFANA_LABELS`.
pub fn checked_grafana_labels(items: &[GrafanaLabel]) -> Result<Vec<GrafanaLabel>, String> {
    let items = items.iter().map(checked).collect::<Result<Vec<_>, _>>()?;
    for (i, one) in items.iter().enumerate() {
        if items[..i].iter().any(|o| o.name == one.name) {
            return Err(format!("Grafana label {} is named twice", one.name));
        }
    }
    if items.len() > MAX_GRAFANA_LABELS {
        return Err(format!("An environment holds at most {MAX_GRAFANA_LABELS} Grafana labels"));
    }
    Ok(items)
}

/// A site × environment's labels in the owner's order (stored names; none set: empty).
pub fn grafana_labels(conn: &Connection, site: &str, env: &str) -> Result<Vec<GrafanaLabel>, String> {
    let mut stmt = conn.prepare("SELECT label, value FROM site_env_grafana WHERE site_key = ?1 AND env = ?2 ORDER BY position").map_err(sql)?;
    let rows = stmt.query_map([site, env], |r| Ok(GrafanaLabel { name: r.get(0)?, value: r.get(1)? })).map_err(sql)?;
    rows.collect::<rusqlite::Result<_>>().map_err(sql)
}

pub(crate) fn write_grafana(tx: &Connection, site: &str, env: &str, list: &[GrafanaLabel]) -> Result<(), String> {
    tx.execute("DELETE FROM site_env_grafana WHERE site_key = ?1 AND env = ?2", [site, env]).map_err(sql)?;
    for (i, one) in list.iter().enumerate() {
        tx.execute("INSERT INTO site_env_grafana(site_key, env, position, label, value) VALUES (?1, ?2, ?3, ?4, ?5)", params![site, env, i as i64 + 1, one.name, one.value]).map_err(sql)?;
    }
    Ok(())
}

/// The owner's whole list for a site × environment (the card's 保存): replaces what is there; empty clears it. Not an AI tool.
pub fn set_grafana_labels(conn: &mut Connection, site: &str, env: &str, items: &[GrafanaLabel]) -> Result<(), String> {
    let items = checked_grafana_labels(items)?;
    let tx = conn.transaction().map_err(sql)?;
    let (site, env) = stored_place(&tx, site, env)?;
    write_grafana(&tx, &site, &env, &items)?;
    tx.commit().map_err(sql)
}

/// The AI's `site_env_grafana_add`: labels added at the end; one already there with the same value is not added again,
/// and one there with another value is refused (changing or removing is the owner's, on the page). Returns how many
/// were added.
pub fn add_grafana_labels(conn: &mut Connection, site: &str, env: &str, items: &[GrafanaLabel]) -> Result<usize, String> {
    if items.is_empty() {
        return Err("Name at least one Grafana label to add".into());
    }
    let items = items.iter().map(checked).collect::<Result<Vec<_>, _>>()?;
    let tx = conn.transaction().map_err(sql)?;
    let (site, env) = stored_place(&tx, site, env)?;
    let mut list = grafana_labels(&tx, &site, &env)?;
    let before = list.len();
    for one in items {
        match list.iter().find(|have| have.name == one.name) {
            Some(have) if have.value == one.value => {}
            Some(have) => return Err(format!("{site} {env} already has Grafana label {} = {}; the owner changes it in Settings", have.name, have.value)),
            None => list.push(one),
        }
    }
    let list = checked_grafana_labels(&list)?;
    write_grafana(&tx, &site, &env, &list)?;
    tx.commit().map_err(sql)?;
    Ok(list.len() - before)
}
