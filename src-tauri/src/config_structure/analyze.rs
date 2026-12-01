//! The report rules for one namespace: what each site lacks against the base (the 补齐 list), and the other
//! findings (keys only a site has, near-duplicate names, shape differences, numeric-id keys). Ported from the
//! owner-approved prototype (report.py, 2026-12-01), reshaped to the 补齐 list the owner picked the same evening.

use super::load::{Keys, Kind, Sites};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Bound::{Excluded, Unbounded};

type KeyPath = Vec<String>;

/// A 不用补 mark from the owner: the key (or with no path, the whole service) is not listed as missing again.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
// A misspelt `path` must be refused, not read as "the whole service".
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ignored {
    /// Only on this site (after aliases); none = every site.
    #[serde(default)]
    pub site: Option<String>,
    pub service: String,
    /// The key path, or a block above keys; none = the whole service.
    #[serde(default)]
    pub path: Option<KeyPath>,
}

impl Ignored {
    fn covers(&self, site: &str, svc: &str, path: &[String]) -> bool {
        self.service == svc && self.site.as_deref().is_none_or(|s| s == site) && self.path.as_deref().is_none_or(|p| path.starts_with(p))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamespaceReport {
    pub namespace: String,
    /// Every site in the export; one without a folder for this namespace counts as having none of its keys.
    pub sites: Vec<String>,
    /// False when the base site has no folder for this namespace (then every key of the others is "extra").
    pub base_present: bool,
    pub key_counts: Vec<ServiceCount>,
    /// Leaf keys per site, all services together.
    pub totals: BTreeMap<String, usize>,
    /// One per site other than the base: what it lacks (补齐) and what only it has.
    pub site_reports: Vec<SiteReport>,
    pub near_duplicates: Vec<NearDuplicate>,
    pub shape_differences: Vec<ShapeDifference>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceCount {
    pub service: String,
    /// Leaf keys per site; null where the site has no file for the service.
    pub counts: BTreeMap<String, Option<usize>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteReport {
    pub site: String,
    /// Leaf keys the base has and this site lacks (not counting 不用补 or numeric-id keys).
    pub missing_total: usize,
    /// By service, the most keys first; each carries its 补齐 tree (`fill`).
    pub missing: Vec<ServiceGap>,
    /// Missing keys left out by a 不用补 mark.
    pub ignored_total: usize,
    /// The other way round: leaf keys this site has and the base lacks.
    pub extra_total: usize,
    pub extra: Vec<ServiceGap>,
    /// Keys whose path holds a numeric id (a platform id), either way; usually different per site on purpose.
    pub id_keyed: Vec<IdKey>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceGap {
    pub service: String,
    /// The other side has no file for this service at all.
    pub whole_service: bool,
    /// Leaf keys, a whole block counting all its keys.
    pub key_count: usize,
    pub items: Vec<Gap>,
    /// Missing side only: the service's 补齐 JSON, only the missing keys, values empty ("" / [] / {}).
    #[serde(skip_serializing_if = "Value::is_null")]
    pub fill: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    pub path: KeyPath,
    /// The whole top-level key is absent on the other side: one item stands for `keyCount` keys under `path`.
    pub whole_block: bool,
    pub key_count: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdKey {
    pub service: String,
    pub path: KeyPath,
    /// True: the base has it, this site lacks it. False: only this site has it.
    pub base_has: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NearDuplicate {
    pub service: String,
    pub keys: Vec<SitedKey>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SitedKey {
    pub path: KeyPath,
    pub sites: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeDifference {
    pub service: String,
    pub path: KeyPath,
    /// Per site; `object` is a block there, with keys or `{}`.
    pub kinds: BTreeMap<String, Kind>,
}

pub fn analyze(namespace: &str, sites: &Sites, base: &str, ignored: &[Ignored]) -> NamespaceReport {
    let names: Vec<&str> = sites.keys().map(String::as_str).collect();
    let services: BTreeSet<&str> = sites.values().flat_map(|s| s.keys().map(String::as_str)).collect();
    let mut report = NamespaceReport {
        namespace: namespace.to_string(),
        sites: names.iter().map(|s| s.to_string()).collect(),
        base_present: sites.contains_key(base),
        key_counts: Vec::new(),
        totals: sites.iter().map(|(s, svcs)| (s.clone(), svcs.values().map(|k| k.len()).sum())).collect(),
        site_reports: Vec::new(),
        near_duplicates: Vec::new(),
        shape_differences: Vec::new(),
    };

    for &svc in &services {
        let have: Vec<&str> = names.iter().copied().filter(|s| sites[*s].contains_key(svc)).collect();
        let keys = |site: &str| &sites[site][svc];
        report.key_counts.push(ServiceCount {
            service: svc.to_string(),
            counts: names.iter().map(|s| (s.to_string(), sites[*s].get(svc).map(|k| k.len()))).collect(),
        });
        let all: BTreeSet<&KeyPath> = have.iter().flat_map(|s| keys(s).keys()).collect();
        for &path in &all {
            // A key that holds keys on a site is an object there (a string on one site, a block on another).
            let kinds: BTreeMap<String, Kind> = have.iter().filter_map(|s| keys(s).get(path).copied().or_else(|| has_under(keys(s), path).then_some(Kind::Object)).map(|k| (s.to_string(), k))).collect();
            if kinds.values().collect::<BTreeSet<_>>().len() > 1 {
                report.shape_differences.push(ShapeDifference { service: svc.to_string(), path: path.clone(), kinds });
            }
        }
        report.near_duplicates.extend(near_duplicates(svc, &have, &keys));
    }

    let empty = BTreeMap::new();
    let base_svcs = sites.get(base).unwrap_or(&empty);
    for (site, svcs) in sites.iter().filter(|(s, _)| s.as_str() != base) {
        report.site_reports.push(compare(site, base_svcs, svcs, ignored));
    }
    report
}

/// One site against the base, both ways.
fn compare(site: &str, base: &BTreeMap<String, Keys>, own: &BTreeMap<String, Keys>, ignored: &[Ignored]) -> SiteReport {
    let mut out = SiteReport { site: site.to_string(), missing_total: 0, missing: Vec::new(), ignored_total: 0, extra_total: 0, extra: Vec::new(), id_keyed: Vec::new() };
    let services: BTreeSet<&String> = base.keys().chain(own.keys()).collect();
    for svc in services {
        let (b, o) = (base.get(svc), own.get(svc));
        // Base keys this site lacks.
        if let Some(b) = b {
            let mut lacking = Vec::new();
            for (path, kind) in b.iter().filter(|(p, _)| !o.is_some_and(|o| o.contains_key(*p) || clashes(p, o))) {
                if ignored.iter().any(|m| m.covers(site, svc, path)) {
                    out.ignored_total += 1;
                } else if path.iter().any(|seg| all_digits(seg)) {
                    out.id_keyed.push(IdKey { service: svc.clone(), path: path.clone(), base_has: true });
                } else {
                    lacking.push((path, *kind));
                }
            }
            if let Some(mut gap) = gap(svc, o.is_none(), &lacking, o) {
                gap.fill = fill(&lacking);
                out.missing_total += gap.key_count;
                out.missing.push(gap);
            }
        }
        // Keys only this site has.
        if let Some(o) = o {
            let mut only = Vec::new();
            for (path, kind) in o.iter().filter(|(p, _)| !b.is_some_and(|b| b.contains_key(*p) || clashes(p, b))) {
                if path.iter().any(|seg| all_digits(seg)) {
                    out.id_keyed.push(IdKey { service: svc.clone(), path: path.clone(), base_has: false });
                } else {
                    only.push((path, *kind));
                }
            }
            if let Some(gap) = gap(svc, b.is_none(), &only, b) {
                out.extra_total += gap.key_count;
                out.extra.push(gap);
            }
        }
    }
    let biggest_first = |a: &ServiceGap, b: &ServiceGap| b.key_count.cmp(&a.key_count).then_with(|| a.service.cmp(&b.service));
    out.missing.sort_by(biggest_first);
    out.extra.sort_by(biggest_first);
    out
}

/// The other side holds keys under `path`, or has a key above it that is not an object: a shape difference (or
/// `{}` against a filled block), never a key to add; adding it would clash with what the other side has.
fn clashes(path: &[String], other: &Keys) -> bool {
    has_under(other, path) || (1..path.len()).any(|n| other.get(&path[..n]).is_some_and(|k| *k != Kind::Object))
}

/// Some key sits strictly under `path`.
fn has_under(keys: &Keys, path: &[String]) -> bool {
    keys.range::<[String], _>((Excluded(path), Unbounded)).next().is_some_and(|(k, _)| k.starts_with(path))
}

/// The keys one side lacks, a whole top-level block folded into one item when `other` has nothing under it.
fn gap(svc: &str, whole_service: bool, keys: &[(&KeyPath, Kind)], other: Option<&Keys>) -> Option<ServiceGap> {
    if keys.is_empty() {
        return None;
    }
    let mut groups: BTreeMap<&str, Vec<&KeyPath>> = BTreeMap::new();
    for (path, _) in keys {
        groups.entry(path[0].as_str()).or_default().push(path);
    }
    let mut items = Vec::new();
    for (top, paths) in groups {
        let absent = other.is_none_or(|o| !o.range(vec![top.to_string()]..).next().is_some_and(|(k, _)| k[0] == top));
        if absent && paths.len() > 1 {
            items.push(Gap { path: vec![top.to_string()], whole_block: true, key_count: paths.len() });
        } else {
            items.extend(paths.into_iter().map(|p| Gap { path: p.clone(), whole_block: false, key_count: 1 }));
        }
    }
    Some(ServiceGap { service: svc.to_string(), whole_service, key_count: keys.len(), items, fill: Value::Null })
}

/// The 补齐 tree: the keys as nested objects, each leaf empty in its own shape.
fn fill(keys: &[(&KeyPath, Kind)]) -> Value {
    let mut root = Map::new();
    for (path, kind) in keys {
        let mut node = &mut root;
        for seg in &path[..path.len() - 1] {
            node = node.entry(seg.clone()).or_insert_with(|| Value::Object(Map::new())).as_object_mut().expect("a key path never runs through a leaf");
        }
        let leaf = match kind {
            Kind::String => Value::String(String::new()),
            Kind::List => Value::Array(Vec::new()),
            Kind::Object => Value::Object(Map::new()),
        };
        node.insert(path[path.len() - 1].clone(), leaf);
    }
    Value::Object(root)
}

/// Same name up to case, `_` and `-`; or siblings one letter apart (names of 5+ letters). Numbered series
/// (HOST1 / HOST2, RANK_1 / RANK_2, LOGS / LOGS2) and numeric ids are not typos.
fn near_duplicates<'a>(svc: &str, have: &[&'a str], keys: &impl Fn(&str) -> &'a Keys) -> Vec<NearDuplicate> {
    let mut sites_of: BTreeMap<&KeyPath, Vec<String>> = BTreeMap::new();
    for &site in have {
        for path in keys(site).keys() {
            sites_of.entry(path).or_default().push(site.to_string());
        }
    }
    let entry = |paths: &[&KeyPath]| NearDuplicate {
        service: svc.to_string(),
        keys: paths.iter().map(|p| SitedKey { path: (*p).clone(), sites: sites_of[*p].clone() }).collect(),
    };
    let mut out = Vec::new();
    let mut groups: BTreeMap<Vec<String>, Vec<&KeyPath>> = BTreeMap::new();
    for &path in sites_of.keys() {
        groups.entry(path.iter().map(|s| norm(s)).collect()).or_default().push(path);
    }
    let mut seen = BTreeSet::new();
    for group in groups.values().filter(|g| g.len() > 1) {
        out.push(entry(group));
        seen.extend(group.iter().copied());
    }
    let mut by_parent: BTreeMap<&[String], Vec<&KeyPath>> = BTreeMap::new();
    for &path in sites_of.keys() {
        by_parent.entry(&path[..path.len() - 1]).or_default().push(path);
    }
    struct Name<'p> {
        path: &'p KeyPath,
        skip: bool,
        bare: String,
        bare_norm: String,
        norm: Vec<char>,
    }
    for kids in by_parent.values() {
        // Each name's forms once, not once per pair: a block can hold thousands of siblings.
        let names: Vec<Name> = kids
            .iter()
            .map(|&path| {
                let x = path.last().unwrap();
                let n = norm(x);
                // The prototype only checked the first name's length, which made the result depend on key order.
                Name { path, skip: seen.contains(path) || x.chars().count() < 5 || all_digits(x), bare: no_digits(x), bare_norm: no_digits(&n), norm: n.chars().collect() }
            })
            .collect();
        for (i, a) in names.iter().enumerate().filter(|(_, a)| !a.skip) {
            for b in names[i + 1..].iter().filter(|b| !b.skip) {
                if a.bare != b.bare && a.bare_norm != b.bare_norm && one_edit(&a.norm, &b.norm) {
                    out.push(entry(&[a.path, b.path]));
                }
            }
        }
    }
    out
}

fn norm(seg: &str) -> String {
    seg.to_lowercase().chars().filter(|c| *c != '_' && *c != '-').collect()
}

// shortcut: digits are ASCII only (Python's \d also takes other scripts' digits); export keys are ASCII.
fn no_digits(s: &str) -> String {
    s.chars().filter(|c| !c.is_ascii_digit()).collect()
}

fn all_digits(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

/// Exactly one substitution, insertion or deletion apart.
fn one_edit(a: &[char], b: &[char]) -> bool {
    if a == b || a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    if a.len() == b.len() {
        return a.iter().zip(b).filter(|(x, y)| x != y).count() == 1;
    }
    let (short, long) = if a.len() < b.len() { (a, b) } else { (b, a) };
    (0..long.len()).any(|i| long[..i].iter().chain(&long[i + 1..]).eq(short.iter()))
}

