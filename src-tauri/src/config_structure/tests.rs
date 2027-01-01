//! Fake exports only, built here in a temp folder; no real export is ever read.
use super::analyze::{Gap, ServiceGap};
use super::load::{parse_keys, Kind, Stop, MAX_DEPTH};
use super::*;
use serde_json::{json, Value};
use std::io::Write as _;
use std::path::PathBuf;

/// A throwaway export folder under the temp dir, removed on drop.
struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("config-structure-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Fixture(dir)
    }
    fn put(&self, rel: &str, body: &Value) -> &Self {
        self.put_raw(rel, &serde_json::to_string(body).unwrap())
    }
    fn put_raw(&self, rel: &str, body: &str) -> &Self {
        let path = self.0.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
        self
    }
    fn path(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
    /// A .zip next to the folder holding `entries` (name, body); a name ending in / is a folder.
    fn zip(&self, name: &str, entries: &[(&str, &str)], method: zip::CompressionMethod) -> PathBuf {
        let path = self.0.join(name);
        let mut w = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let opts = zip::write::SimpleFileOptions::default().compression_method(method);
        for (entry, body) in entries {
            if entry.ends_with('/') {
                w.add_directory(*entry, opts).unwrap();
            } else {
                w.start_file(*entry, opts).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            }
        }
        w.finish().unwrap();
        path
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

const NS: &str = "NS-A";

fn req(path: &Path, base: Option<&str>) -> Request {
    Request { path: path.to_string_lossy().into_owned(), base: base.map(str::to_string), aliases: BTreeMap::new(), ignored: Vec::new() }
}

fn run(path: &Path, base: Option<&str>) -> Result<Report, String> {
    build(&req(path, base))
}

/// Three sites: CP (the base) has the most keys; AP lacks the `task` service and DB.USER.
fn three_sites() -> Fixture {
    let f = Fixture::new();
    let common = |extra: Value| {
        let mut base = json!({
            "DB": { "HOST": "", "PORT": "", "USER": "" },
            "REDIS": { "NODES": [], "PASSWORD": "" },
            "AWS": { "BUCKET_URL": { "50": "", "51": "" } },
            "LOG_LEVEL": ""
        });
        base.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        base
    };
    f.put(&format!("CP/{NS}/payment.json"), &common(json!({
        "FEATURE": { "A1": "", "B1": "", "C1": "" },
        "AWS": { "BUCKET_URL": { "50": "", "51": "", "52": "" } },
        "CP_ONLY": ""
    })));
    f.put(&format!("AP/{NS}/payment.json"), &common(json!({ "SHARED_ONLY": "", "DB": { "HOST": "", "PORT": "" } })));
    f.put(&format!("NP/{NS}/payment.json"), &common(json!({ "SHARED_ONLY": "", "NP_SOLO": { "X": "", "Y": "" } })));
    f.put(&format!("CP/{NS}/task.json"), &json!({ "QUEUE": "", "WORKERS": { "MAX": "", "MIN": "" } }));
    f.put(&format!("NP/{NS}/task.json"), &json!({ "QUEUE": "", "WORKERS": { "MAX": "", "MIN": "" } }));
    f
}

fn site<'a>(r: &'a Report, name: &str) -> &'a SiteReport {
    r.reports[0].site_reports.iter().find(|s| s.site == name).unwrap()
}

fn service<'a>(gaps: &'a [ServiceGap], name: &str) -> &'a ServiceGap {
    gaps.iter().find(|g| g.service == name).unwrap()
}

fn paths(gap: &ServiceGap) -> Vec<String> {
    gap.items.iter().map(|g| g.path.join(".")).collect()
}

#[test]
fn missing_keys_per_site_against_the_base() {
    let f = three_sites();
    let r = run(&f.0, Some("CP")).unwrap();
    assert_eq!(r.layout, Layout::Sites);
    assert_eq!((r.sites.clone(), r.namespaces.clone()), (vec!["AP".to_string(), "CP".into(), "NP".into()], vec![NS.to_string()]));
    assert!(r.base_chosen && r.base_note.is_none() && r.rename_hints.is_empty());
    let n = &r.reports[0];
    assert!(n.base_present);
    // The base has no report of its own.
    assert_eq!(n.site_reports.iter().map(|s| s.site.as_str()).collect::<Vec<_>>(), ["AP", "NP"]);

    let ap = site(&r, "AP");
    // payment: DB.USER, the FEATURE block (3 keys, folded), CP_ONLY; the numeric-id key 52 is kept apart.
    let payment = service(&ap.missing, "payment");
    assert!(!payment.whole_service);
    assert_eq!(payment.items, [
        Gap { path: vec!["CP_ONLY".into()], whole_block: false, key_count: 1 },
        Gap { path: vec!["DB".into(), "USER".into()], whole_block: false, key_count: 1 },
        Gap { path: vec!["FEATURE".into()], whole_block: true, key_count: 3 },
    ]);
    assert_eq!(payment.key_count, 5);
    // task: the whole service is missing on AP, its WORKERS block folded.
    let task = service(&ap.missing, "task");
    assert!(task.whole_service);
    assert_eq!((task.key_count, paths(task)), (3, vec!["QUEUE".to_string(), "WORKERS".into()]));
    // Biggest service first; counts in leaf keys.
    assert_eq!(ap.missing.iter().map(|g| g.service.as_str()).collect::<Vec<_>>(), ["payment", "task"]);
    assert_eq!(ap.missing_total, 8);
    // Id-keyed, apart: CP's 52 is missing on AP.
    assert_eq!(ap.id_keyed.len(), 1);
    assert_eq!((ap.id_keyed[0].path.join("."), ap.id_keyed[0].base_has), ("AWS.BUCKET_URL.52".to_string(), true));

    // The other way: AP has SHARED_ONLY, CP does not.
    assert_eq!(ap.extra_total, 1);
    assert_eq!(paths(service(&ap.extra, "payment")), ["SHARED_ONLY"]);
    assert_eq!(service(&ap.extra, "payment").fill, Value::Null);
    // NP_SOLO is a whole block only NP has.
    let np = site(&r, "NP");
    assert_eq!(service(&np.extra, "payment").items, [
        Gap { path: vec!["NP_SOLO".into()], whole_block: true, key_count: 2 },
        Gap { path: vec!["SHARED_ONLY".into()], whole_block: false, key_count: 1 },
    ]);
    assert_eq!(np.missing_total, 4);

    // Counts per service and site.
    let pay = n.key_counts.iter().find(|c| c.service == "payment").unwrap();
    assert_eq!(pay.counts["CP"], Some(13));
    assert_eq!(n.key_counts.iter().find(|c| c.service == "task").unwrap().counts["AP"], None);
    assert_eq!(n.totals["CP"], 16);
}

#[test]
fn the_fill_tree_holds_only_missing_keys_with_empty_values() {
    let f = three_sites();
    f.put(&format!("CP/{NS}/payment.json"), &json!({ "DB": { "HOST": "", "USER": "" }, "LIST": [], "EMPTY": {}, "LOG_LEVEL": "" }));
    f.put(&format!("AP/{NS}/payment.json"), &json!({ "DB": { "HOST": "" }, "LOG_LEVEL": "" }));
    let r = run(&f.0, Some("CP")).unwrap();
    let ap = site(&r, "AP");
    assert_eq!(service(&ap.missing, "payment").fill, json!({ "DB": { "USER": "" }, "LIST": [], "EMPTY": {} }));
    assert_eq!(service(&ap.missing, "task").fill, json!({ "QUEUE": "", "WORKERS": { "MAX": "", "MIN": "" } }));
    let files = fill_files(ap);
    assert_eq!(files.keys().collect::<Vec<_>>(), ["payment", "task"]);
    assert_eq!(files["task"], "{\n  \"QUEUE\": \"\",\n  \"WORKERS\": {\n    \"MAX\": \"\",\n    \"MIN\": \"\"\n  }\n}");
    // Each file is valid, keys-only JSON again.
    for body in files.values() {
        let mut budget = 1000;
        parse_keys(body.as_bytes(), &mut budget).unwrap();
    }
}

#[test]
fn switching_the_base_turns_the_report_around() {
    let f = three_sites();
    let r = run(&f.0, Some("AP")).unwrap();
    let cp = site(&r, "CP");
    assert_eq!(paths(service(&cp.missing, "payment")), ["SHARED_ONLY"]);
    assert!(service(&cp.extra, "task").whole_service);
    assert!(service(&cp.extra, "payment").items.iter().any(|g| g.path == ["FEATURE"] && g.whole_block));
}

#[test]
fn no_base_falls_back_to_the_first_site_and_says_so() {
    let f = three_sites();
    let r = run(&f.0, None).unwrap();
    assert_eq!(r.base, "AP");
    assert!(!r.base_chosen);
    assert!(r.base_note.as_deref().unwrap().contains("No base site chosen"));
    assert!(run(&f.0, Some("XX")).unwrap_err().starts_with("UNKNOWN_BASE"));
}

#[test]
fn whole_block_folds_only_when_the_top_key_is_absent() {
    let f = Fixture::new();
    f.put(&format!("B/{NS}/s.json"), &json!({ "BLOCK": { "X": "", "Y": "" }, "PART": { "X": "", "Y": "", "Z": "" }, "ONE": { "X": "" } }));
    f.put(&format!("O/{NS}/s.json"), &json!({ "PART": { "Z": "" } }));
    let r = run(&f.0, Some("B")).unwrap();
    let s = service(&site(&r, "O").missing, "s");
    assert_eq!(s.items, [
        Gap { path: vec!["BLOCK".into()], whole_block: true, key_count: 2 },
        Gap { path: vec!["ONE".into(), "X".into()], whole_block: false, key_count: 1 },
        Gap { path: vec!["PART".into(), "X".into()], whole_block: false, key_count: 1 },
        Gap { path: vec!["PART".into(), "Y".into()], whole_block: false, key_count: 1 },
    ]);
    assert_eq!(s.key_count, 5);
}

#[test]
fn near_duplicates_keep_typos_and_skip_numbered_series() {
    let f = Fixture::new();
    f.put(&format!("CP/{NS}/promo.json"), &json!({
        "TOKEN": "", "token": "", "DISABLE": "",
        "HOST1": "", "HOST2": "", "RANK_1": "", "RANK_2": "", "RANK_5": "", "LOGS": "", "LOGS2": "", "REDIS_HOST_CMS": "", "REDIS_HOST_CPMS": ""
    }));
    f.put(&format!("AP/{NS}/promo.json"), &json!({ "DISABLED": "", "TOKEN": "", "PAY_KEY": "", "PAYKEY": "" }));
    let n = run(&f.0, Some("CP")).unwrap().reports.remove(0);
    let pairs: Vec<Vec<String>> = n.near_duplicates.iter().map(|d| d.keys.iter().map(|k| k.path.join(".")).collect()).collect();
    assert_eq!(pairs, [vec!["PAYKEY", "PAY_KEY"], vec!["TOKEN", "token"], vec!["DISABLE", "DISABLED"], vec!["REDIS_HOST_CMS", "REDIS_HOST_CPMS"]]);
    assert_eq!(n.near_duplicates[1].keys[0].sites, ["AP", "CP"]);
}

#[test]
fn shape_differences_are_reported_per_site() {
    let f = Fixture::new();
    f.put(&format!("A/{NS}/s.json"), &json!({ "K": "", "L": {} }));
    f.put(&format!("B/{NS}/s.json"), &json!({ "K": [], "L": {} }));
    let n = run(&f.0, Some("A")).unwrap().reports.remove(0);
    assert_eq!(n.shape_differences.len(), 1);
    assert_eq!(n.shape_differences[0].path, ["K"]);
    assert_eq!((n.shape_differences[0].kinds["A"], n.shape_differences[0].kinds["B"]), (Kind::String, Kind::List));
    assert!(n.site_reports[0].missing.is_empty() && n.site_reports[0].extra.is_empty());
}

#[test]
fn values_are_never_checked_or_shown_only_keys_compared() {
    let (blank, filled) = (three_sites(), three_sites());
    blank.put(&format!("CP/{NS}/m.json"), &json!({ "A": { "B": "" }, "PORT": "", "ON": "", "X": "", "RATE": "", "NODES": [], "EMPTY": {} }));
    let body = json!({ "A": { "B": "*******" }, "PORT": 54321, "ON": true, "X": null, "RATE": 0.25, "NODES": [{ "host": "db-9.internal" }, "hunter2-secret"], "EMPTY": {} });
    filled.put(&format!("CP/{NS}/m.json"), &body);
    let json = |root: &Path| serde_json::to_value(run(root, Some("CP")).unwrap().reports).unwrap();
    assert_eq!(json(&filled.0), json(&blank.0));
    let text = json(&filled.0).to_string();
    assert!(text.contains("\"NODES\"") && text.contains("\"PORT\""), "the missing keys are listed");
    for value in ["54321", "db-9.internal", "hunter2-secret", "*******"] {
        assert!(!text.contains(value), "the report showed the value {value}");
    }
    // And through the ZIP path.
    let z = filled.zip("z.zip", &[(&format!("CP/{NS}/m.json"), &body.to_string())], zip::CompressionMethod::Deflated);
    assert!(!serde_json::to_string(&run(&z, None).unwrap()).unwrap().contains("hunter2-secret"));
}

#[test]
fn invalid_json_reports_a_position_not_the_text() {
    let f = three_sites();
    f.put_raw(&format!("NP/{NS}/bad.json"), r#"{"A": "secret-value" "B": ""}"#);
    assert!(!run(&f.0, None).unwrap_err().contains("secret-value"));
    let f = three_sites();
    f.put_raw(&format!("NP/{NS}/bad.json"), r#"{"A": "" "B": ""}"#);
    let err = run(&f.0, None).unwrap_err();
    assert!(err.starts_with("BAD_JSON:") && err.contains("line 1"), "{err}");
}

#[test]
fn aliases_rename_folders_and_a_short_name_is_only_hinted() {
    let f = three_sites();
    std::fs::rename(f.path("AP"), f.path("A")).unwrap();
    // No alias: A stays A, and the report only hints that it may be AP once AP is known.
    let r = run(&f.0, Some("CP")).unwrap();
    assert_eq!(r.sites, ["A", "CP", "NP"]);
    assert!(r.rename_hints.is_empty(), "no AP anywhere, nothing to hint");
    f.put(&format!("AP/{NS}/payment.json"), &json!({ "LOG_LEVEL": "" }));
    let r = run(&f.0, Some("CP")).unwrap();
    assert_eq!(r.rename_hints, [RenameHint { folder: "A".into(), maybe_site: "AP".into() }]);
    std::fs::remove_dir_all(f.path("AP")).unwrap();

    // With the alias A → AP: the site is AP, with A's keys, and no hint.
    let mut q = req(&f.0, Some("CP"));
    q.aliases.insert("A".into(), "AP".into());
    let r = build(&q).unwrap();
    assert_eq!(r.sites, ["AP", "CP", "NP"]);
    assert!(r.rename_hints.is_empty());
    assert_eq!(site(&r, "AP").missing_total, 8);
    // An alias target is a known site even before it appears.
    let mut q = req(&f.0, Some("CP"));
    q.aliases.insert("Z".into(), "AP".into());
    assert_eq!(build(&q).unwrap().rename_hints, [RenameHint { folder: "A".into(), maybe_site: "AP".into() }]);

    // Two folders aliased into one site are refused.
    f.put(&format!("AP/{NS}/payment.json"), &json!({ "LOG_LEVEL": "" }));
    let mut q = req(&f.0, Some("CP"));
    q.aliases.insert("A".into(), "AP".into());
    let err = build(&q).unwrap_err();
    assert!(err.starts_with("ALIAS_CONFLICT:") && err.contains("AP"), "{err}");
}

#[test]
fn ignored_marks_leave_keys_out_of_missing() {
    let f = three_sites();
    let mut q = req(&f.0, Some("CP"));
    q.ignored = vec![
        // The whole task service, on AP only.
        Ignored { site: Some("AP".into()), service: "task".into(), path: None },
        // A block, on every site.
        Ignored { site: None, service: "payment".into(), path: Some(vec!["FEATURE".into()]) },
        // One key on a site that is not in the export: no effect.
        Ignored { site: Some("XP".into()), service: "payment".into(), path: Some(vec!["CP_ONLY".into()]) },
    ];
    let r = build(&q).unwrap();
    let ap = site(&r, "AP");
    assert_eq!(ap.missing.iter().map(|g| g.service.as_str()).collect::<Vec<_>>(), ["payment"]);
    assert_eq!(paths(&ap.missing[0]), ["CP_ONLY", "DB.USER"]);
    assert_eq!(ap.missing[0].fill, json!({ "CP_ONLY": "", "DB": { "USER": "" } }));
    assert_eq!((ap.missing_total, ap.ignored_total), (2, 6));
    let np = site(&r, "NP");
    assert_eq!((np.missing_total, np.ignored_total), (1, 3));
    // The marks arrive camelCase from the UI and the AI.
    let parsed: Request = serde_json::from_value(json!({ "path": "/x", "ignored": [{ "service": "task", "path": ["A", "B"] }] })).unwrap();
    assert_eq!(parsed.ignored[0], Ignored { site: None, service: "task".into(), path: Some(vec!["A".into(), "B".into()]) });
}

#[test]
fn parse_limits() {
    let mut budget = 1;
    assert_eq!(parse_keys(br#"{"A":"","B":""}"#, &mut budget), Err(Stop::TooManyKeys));
    let mut budget = 100;
    assert_eq!(parse_keys(br#"{"A":"","A":""}"#, &mut budget), Err(Stop::DuplicateKey));
    assert_eq!(parse_keys(br#"[]"#, &mut budget), Err(Stop::NotObject));
    assert_eq!(parse_keys(br#""""#, &mut budget), Err(Stop::NotObject));
    let deep = format!("{}\"\"{}", "{\"k\":".repeat(MAX_DEPTH + 1), "}".repeat(MAX_DEPTH + 1));
    assert_eq!(parse_keys(deep.as_bytes(), &mut budget), Err(Stop::TooDeep));
    assert_eq!(parse_keys(b"{}", &mut budget).unwrap().len(), 0);
}

#[test]
fn file_count_and_size_limits() {
    let f = three_sites();
    let big = format!("{{\"A\":\"\"{}}}", " ".repeat(load::MAX_FILE_BYTES as usize));
    f.put_raw(&format!("CP/{NS}/big.json"), &big);
    assert!(run(&f.0, None).unwrap_err().starts_with("FILE_TOO_LARGE"));
    let z = f.zip("big.zip", &[(&format!("CP/{NS}/big.json"), &big)], zip::CompressionMethod::Deflated);
    assert!(run(&z, None).unwrap_err().starts_with("FILE_TOO_LARGE"));

    let f = Fixture::new();
    for i in 0..=load::MAX_FILES {
        f.put_raw(&format!("CP/{NS}/s{i}.json"), "{}");
    }
    assert!(run(&f.0, None).unwrap_err().starts_with("TOO_MANY_FILES"));
}

#[test]
fn dot_folders_are_never_read() {
    let f = three_sites();
    // A .git folder full of real-looking values: it must not be opened at all.
    f.put_raw(".git/objects/ab/cd.json", r#"{"SECRET":"real-value"}"#);
    f.put_raw(&format!(".git/{NS}/x.json"), r#"{"SECRET":"real-value"}"#);
    f.put_raw(&format!("CP/{NS}/.hidden.json"), r#"{"SECRET":"real-value"}"#);
    f.put_raw(&format!("CP/.cache/{NS}.json"), r#"{"SECRET":"real-value"}"#);
    let r = run(&f.0, Some("CP")).unwrap();
    assert_eq!(r.sites, ["AP", "CP", "NP"]);
    assert!(run(&f.path(".git"), None).unwrap_err().starts_with("BAD_PATH"));
}

#[test]
fn a_zip_is_read_in_memory_like_the_folder() {
    let f = three_sites();
    let mut entries: Vec<(String, String)> = Vec::new();
    for s in ["AP", "CP", "NP"] {
        for svc in ["payment", "task"] {
            if let Ok(body) = std::fs::read_to_string(f.path(&format!("{s}/{NS}/{svc}.json"))) {
                entries.push((format!("medusa/{s}/{NS}/{svc}.json"), body));
            }
        }
    }
    // macOS adds __MACOSX copies; the SRE folder may carry .git with real values. Neither is read.
    entries.push((format!("medusa/.git/{NS}/x.json"), r#"{"SECRET":"real-value"}"#.into()));
    entries.push((format!("__MACOSX/medusa/CP/{NS}/._payment.json"), "binary junk".into()));
    entries.push(("medusa/".into(), String::new()));
    let list: Vec<(&str, &str)> = entries.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    let folder = serde_json::to_value(run(&f.0, Some("CP")).unwrap()).unwrap();
    for method in [zip::CompressionMethod::Stored, zip::CompressionMethod::Deflated] {
        let z = f.zip("export.zip", &list, method);
        let zipped = run(&z, Some("CP")).unwrap();
        assert_eq!(zipped.layout, Layout::Sites);
        // The wrapping folder is stepped into: the same report as the folder itself.
        assert_eq!(serde_json::to_value(&zipped).unwrap(), folder);
    }
    // A ZIP of one site's namespaces: the archive's name is the site.
    let z = f.zip("AP.zip", &[(&format!("{NS}/payment.json"), r#"{"A":""}"#)], zip::CompressionMethod::Stored);
    let r = run(&z, None).unwrap();
    assert_eq!((r.layout, r.sites.clone()), (Layout::Site, vec!["AP".to_string()]));
    // Not a ZIP, or a name that climbs out.
    std::fs::write(f.path("fake.zip"), "not a zip").unwrap();
    assert!(run(&f.path("fake.zip"), None).unwrap_err().starts_with("BAD_ZIP"));
    let z = f.zip("climb.zip", &[("../CP/NS/x.json", "{}")], zip::CompressionMethod::Stored);
    assert!(run(&z, None).unwrap_err().starts_with("BAD_ZIP"));
    // Any other file is refused.
    std::fs::write(f.path("notes.txt"), "x").unwrap();
    assert!(run(&f.path("notes.txt"), None).unwrap_err().starts_with("BAD_PATH"));
}

#[cfg(unix)]
#[test]
fn symlinks_are_refused() {
    let f = three_sites();
    let outside = Fixture::new();
    outside.put(&format!("{NS}/x.json"), &json!({ "A": "" }));
    std::fs::create_dir_all(f.path("ZZ")).unwrap();
    std::os::unix::fs::symlink(outside.path(NS), f.path(&format!("ZZ/{NS}"))).unwrap();
    let err = run(&f.0, Some("CP")).unwrap_err();
    assert!(err.starts_with("SYMLINK:") && err.contains("ZZ"), "{err}");

    let f = three_sites();
    std::os::unix::fs::symlink(outside.path(&format!("{NS}/x.json")), f.path(&format!("CP/{NS}/linked.json"))).unwrap();
    assert!(run(&f.0, Some("CP")).unwrap_err().starts_with("SYMLINK:"));

    let link = std::env::temp_dir().join(format!("config-structure-link-{}", uuid::Uuid::new_v4()));
    std::os::unix::fs::symlink(&outside.0, &link).unwrap();
    let err = run(&link, None).unwrap_err();
    let _ = std::fs::remove_file(&link);
    assert!(err.starts_with("SYMLINK:"), "{err}");
}

#[test]
fn one_site_or_one_namespace_folder_is_accepted() {
    let f = three_sites();
    let one = run(&f.path("CP"), None).unwrap();
    assert_eq!((one.layout, one.sites.clone(), one.namespaces.clone()), (Layout::Site, vec!["CP".to_string()], vec![NS.to_string()]));
    let ns = run(&f.path(&format!("CP/{NS}")), None).unwrap();
    assert_eq!((ns.layout, ns.sites.clone(), ns.namespaces.clone()), (Layout::Namespace, vec!["CP".to_string()], vec![NS.to_string()]));
    assert_eq!(ns.reports[0].key_counts.len(), 2);
    assert!(ns.reports[0].site_reports.is_empty());
}

#[test]
fn every_namespace_is_reported_and_an_empty_site_folder_lacks_everything() {
    let f = three_sites();
    f.put("CP/NS-B/x.json", &json!({ "A": "", "B": "" }));
    std::fs::create_dir_all(f.path("AP/NS-B")).unwrap();
    let r = run(&f.0, Some("CP")).unwrap();
    assert_eq!(r.namespaces, [NS, "NS-B"]);
    let b = &r.reports[1];
    assert_eq!(b.sites, ["AP", "CP", "NP"]);
    for name in ["AP", "NP"] {
        // AP has an empty NS-B folder, NP has none at all: both lack everything.
        let lacks = b.site_reports.iter().find(|s| s.site == name).unwrap();
        assert!(service(&lacks.missing, "x").whole_service);
        assert_eq!(lacks.missing_total, 2);
    }
}

#[test]
fn bad_layouts_and_paths_give_clear_errors() {
    let f = three_sites();
    f.put("CP/stray.json", &json!({ "A": "" }));
    assert!(run(&f.0, None).unwrap_err().starts_with("LAYOUT_AMBIGUOUS"));
    let empty = Fixture::new();
    empty.put_raw("README.md", "nothing here");
    assert!(run(&empty.0, None).unwrap_err().starts_with("NO_EXPORT"));
    assert!(run(Path::new("relative/dir"), None).unwrap_err().starts_with("BAD_PATH"));
    assert!(run(&f.0.join("CP/../AP"), None).unwrap_err().starts_with("BAD_PATH"));
    assert!(run(&f.path("missing"), None).unwrap_err().starts_with("BAD_PATH"));
}

#[test]
fn the_report_never_writes_into_the_folder() {
    let f = three_sites();
    let z = f.zip("e.zip", &[(&format!("CP/{NS}/a.json"), r#"{"A":""}"#)], zip::CompressionMethod::Deflated);
    let listing = |dir: &Path| {
        let mut all = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let e = e.unwrap();
                let meta = e.metadata().unwrap();
                all.push((e.path(), meta.len(), meta.modified().unwrap()));
                if meta.is_dir() {
                    stack.push(e.path());
                }
            }
        }
        all.sort();
        all
    };
    let before = listing(&f.0);
    run(&f.0, Some("CP")).unwrap();
    run(&z, None).unwrap();
    assert_eq!(before, listing(&f.0));
}

#[test]
fn same_input_gives_identical_camel_case_json() {
    let one = three_sites();
    let two = three_sites();
    let a = serde_json::to_string(&run(&one.0, Some("CP")).unwrap()).unwrap();
    let b = serde_json::to_string(&run(&one.0, Some("CP")).unwrap()).unwrap();
    let c = serde_json::to_string(&run(&two.0, Some("CP")).unwrap()).unwrap();
    assert_eq!(a, b);
    assert_eq!(a, c);
    let v: Value = serde_json::from_str(&a).unwrap();
    let s = &v["reports"][0]["siteReports"][0];
    assert!(v["baseChosen"].is_boolean() && v["renameHints"].is_array() && v["reports"][0]["keyCounts"].is_array());
    assert!(s["missingTotal"].is_number() && s["idKeyed"][0]["baseHas"].is_boolean() && s["missing"][0]["wholeService"].is_boolean());
    assert!(s["missing"][0]["items"][0]["wholeBlock"].is_boolean() && s["missing"][0]["fill"].is_object());
    // No history: nothing in the report identifies an earlier export.
    assert!(v.get("fingerprint").is_none());
}

#[test]
fn the_mcp_tool_answers_the_same_report() {
    let f = three_sites();
    let args = json!({ "path": f.0.to_string_lossy(), "base": "CP", "ignored": [{ "service": "task" }] });
    crate::ai_bridge::schema::validate(&schema(), &args).unwrap();
    let parsed: Request = serde_json::from_value(args).unwrap();
    let report = build(&parsed).unwrap();
    assert_eq!(site(&report, "AP").ignored_total, 3);
    // Unknown arguments are refused by the schema and by the parse.
    assert!(crate::ai_bridge::schema::validate(&schema(), &json!({ "path": "/x", "values": true })).is_err());
    assert!(serde_json::from_value::<Request>(json!({ "path": "/x", "values": true })).is_err());
    assert_eq!(Tool.ui_command(), "config_structure_report");
    crate::ai_bridge::schema::validate(&schema(), &Tool.example_args()).unwrap();
}

#[test]
fn a_git_folder_is_refused_in_any_case() {
    let f = Fixture::new();
    f.put(&format!(".GIT/CP/{NS}/x.json"), &json!({ "A": "" }));
    assert!(run(&f.path(".GIT"), None).unwrap_err().starts_with("BAD_PATH"));
}

#[test]
fn a_key_that_is_a_block_on_another_site_is_a_shape_difference_not_missing() {
    let f = Fixture::new();
    f.put(&format!("B/{NS}/s.json"), &json!({ "A": "", "C": { "D": "" }, "E": {}, "F": { "G": "" } }));
    f.put(&format!("O/{NS}/s.json"), &json!({ "A": { "X": "" }, "C": "", "E": { "Y": "" }, "F": {} }));
    let r = run(&f.0, Some("B")).unwrap();
    let n = &r.reports[0];
    let shapes: Vec<(String, Kind, Kind)> = n.shape_differences.iter().map(|d| (d.path.join("."), d.kinds["B"], d.kinds["O"])).collect();
    assert_eq!(shapes, [("A".to_string(), Kind::String, Kind::Object), ("C".to_string(), Kind::Object, Kind::String)]);
    // A 补齐 file never adds a key that clashes with the site's own shape; {} against a filled block is still a key to add.
    let o = site(&r, "O");
    assert_eq!(service(&o.missing, "s").fill, json!({ "F": { "G": "" } }));
    assert_eq!(paths(service(&o.extra, "s")), ["E.Y"]);
}

#[test]
fn two_folders_aliased_to_one_site_are_refused_in_any_namespace() {
    let f = Fixture::new();
    f.put("A/NS1/s.json", &json!({ "K": "" }));
    f.put("AP/NS2/s.json", &json!({ "K": "" }));
    let mut q = req(&f.0, None);
    q.aliases.insert("A".into(), "AP".into());
    assert!(build(&q).unwrap_err().starts_with("ALIAS_CONFLICT"));
}

#[test]
fn a_zip_finds_the_same_folders_as_the_folder() {
    // NP's namespace folder holds no .json, and the ZIP lists no folders on their own.
    let f = Fixture::new();
    f.put(&format!("CP/{NS}/a.json"), &json!({ "A": "" }));
    f.put_raw(&format!("NP/{NS}/readme.txt"), "x");
    let folder = run(&f.0, Some("CP")).unwrap();
    assert_eq!(folder.sites, ["CP", "NP"]);
    let z = f.zip("e.zip", &[(&format!("CP/{NS}/a.json"), r#"{"A":""}"#), (&format!("NP/{NS}/readme.txt"), "x")], zip::CompressionMethod::Stored);
    assert_eq!(serde_json::to_value(run(&z, Some("CP")).unwrap()).unwrap(), serde_json::to_value(&folder).unwrap());
    // A file named like a namespace is not a folder.
    let z = f.zip("f.zip", &[(&format!("CP/{NS}/a.json"), r#"{"A":""}"#), (&format!("NP/{NS}"), "x")], zip::CompressionMethod::Stored);
    assert_eq!(run(&z, Some("CP")).unwrap().sites, ["CP"]);
}

#[test]
fn thousands_of_sibling_keys_stay_fast() {
    let f = Fixture::new();
    let keys: serde_json::Map<String, Value> = (0..20_000).map(|i| (format!("KEY_NAME_{i:05}X{}", i % 7), json!(""))).collect();
    f.put(&format!("CP/{NS}/a.json"), &Value::Object(keys));
    let t = std::time::Instant::now();
    run(&f.0, Some("CP")).unwrap();
    // It took over two minutes when each pair rebuilt its names.
    assert!(t.elapsed() < std::time::Duration::from_secs(20), "{:?}", t.elapsed());
}

#[test]
fn an_unknown_field_in_a_mark_is_refused() {
    assert!(serde_json::from_value::<Ignored>(json!({ "service": "task", "paths": ["A"] })).is_err());
}

// --- saving (files.rs): the dialogs only wrap these -------------------------------------------------

/// Every file under `dir`, relative, with its body.
fn tree(dir: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else {
                out.insert(p.strip_prefix(dir).unwrap().to_string_lossy().into_owned(), std::fs::read_to_string(&p).unwrap());
            }
        }
    }
    out
}

#[test]
fn fill_files_land_in_site_namespace_service_folders_with_empty_values() {
    let f = three_sites();
    let r = run(&f.0, Some("CP")).unwrap();
    let out = Fixture::new();
    let dir = out.path("补齐文件-CP对AP");
    assert_eq!(write_fill(&dir, "AP", &r).unwrap(), 2);
    let files = tree(&dir);
    assert_eq!(files.keys().cloned().collect::<Vec<_>>(), [format!("AP/{NS}/payment.json"), format!("AP/{NS}/task.json")]);
    assert_eq!(files[&format!("AP/{NS}/task.json")], fill_files(site(&r, "AP"))["task"]);
    for body in files.values() {
        let mut budget = 1000;
        parse_keys(body.as_bytes(), &mut budget).unwrap();
    }
}

#[test]
fn fill_refuses_an_existing_folder_and_never_overwrites() {
    let f = three_sites();
    let r = run(&f.0, Some("CP")).unwrap();
    let out = Fixture::new();
    out.put_raw("taken/keep.txt", "mine");
    let err = write_fill(&out.path("taken"), "AP", &r).unwrap_err();
    assert!(err.starts_with("EXISTS:"), "{err}");
    assert_eq!(tree(&out.path("taken")).into_iter().collect::<Vec<_>>(), [("keep.txt".to_string(), "mine".to_string())]);
    // A site alias is the owner's text: one that is not a plain folder name is refused, nothing written outside.
    let mut bad = r.clone();
    for n in &mut bad.reports {
        for s in &mut n.site_reports {
            s.site = s.site.replace("AP", "../AP");
        }
    }
    assert!(write_fill(&out.path("new"), "../AP", &bad).unwrap_err().starts_with("BAD_NAME:"));
    assert!(!out.path("AP").exists());
}

#[test]
fn fill_for_the_base_or_an_unknown_site_is_refused() {
    let f = three_sites();
    let r = run(&f.0, Some("CP")).unwrap();
    assert!(fill_site_check(&r, "CP").unwrap_err().starts_with("UNKNOWN_SITE:"));
    assert!(fill_site_check(&r, "ZZ").unwrap_err().starts_with("UNKNOWN_SITE:"));
    fill_site_check(&r, "AP").unwrap();
    // A site that lacks nothing has no 补齐 files to save.
    let mut none = req(&f.0, Some("CP"));
    none.ignored = vec![Ignored { site: Some("AP".into()), service: "payment".into(), path: None }, Ignored { site: Some("AP".into()), service: "task".into(), path: None }];
    assert!(fill_site_check(&build(&none).unwrap(), "AP").unwrap_err().starts_with("NOTHING_MISSING:"));
}

#[test]
fn fill_leaves_out_ignored_keys() {
    let f = three_sites();
    let mut marked = req(&f.0, Some("CP"));
    marked.ignored = vec![Ignored { site: Some("AP".into()), service: "task".into(), path: None }, Ignored { site: Some("AP".into()), service: "payment".into(), path: Some(vec!["DB".into(), "USER".into()]) }];
    let r = build(&marked).unwrap();
    let out = Fixture::new();
    let dir = out.path("fill");
    write_fill(&dir, "AP", &r).unwrap();
    let files = tree(&dir);
    assert_eq!(files.keys().cloned().collect::<Vec<_>>(), [format!("AP/{NS}/payment.json")]);
    let payment: Value = serde_json::from_str(&files[&format!("AP/{NS}/payment.json")]).unwrap();
    assert!(payment.get("DB").is_none(), "{payment}");
    assert_eq!(payment["CP_ONLY"], json!(""));
}

#[test]
fn text_export_keeps_a_bare_file_name_and_adds_the_extension() {
    assert_eq!(suggested("补齐清单-以CP为准.md", "md"), "补齐清单-以CP为准.md");
    assert_eq!(suggested("/etc/x/report", "html"), "report.html");
    assert_eq!(suggested("../../a.HTML", "html"), "a.HTML");
    assert_eq!(suggested("  ", "md"), "补齐清单.md");
    assert_eq!(suggested("..", "md"), "补齐清单.md");
    assert_eq!(suggested("补齐文件-CP对AP", ""), "补齐文件-CP对AP");
    let out = Fixture::new();
    let path = out.path("r.md");
    write_text(&path, "old text that is longer").unwrap();
    write_text(&path, "new").unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
}
