//! Reads a keys-only export: a folder or a .zip of `<SITE>/<NAMESPACE>/<service>.json` (or one site, or one
//! namespace). Never follows a link, never opens a dot-folder (`.git` included), never keeps a value: the JSON is
//! walked with a visitor that records key paths and stops on the first value that is not "" or []. A ZIP is read in
//! memory and never unpacked.

use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;
use std::path::{Component, Path};

pub(crate) const MAX_ENTRIES: usize = 20_000;
pub(crate) const MAX_FILES: usize = 2_000;
pub(crate) const MAX_FILE_BYTES: u64 = 5 << 20;
pub(crate) const MAX_TOTAL_BYTES: u64 = 50 << 20;
pub(crate) const MAX_DEPTH: usize = 64;
pub(crate) const MAX_KEYS: usize = 500_000;

/// What sits at a key path: "" (string), [] (list) or {} (object with no keys).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    String,
    List,
    Object,
}

/// Leaf key path → kind, for one service file.
pub type Keys = BTreeMap<Vec<String>, Kind>;
/// site → service → keys, for one namespace.
pub type Sites = BTreeMap<String, BTreeMap<String, Keys>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Layout {
    /// The folder holds `<SITE>/<NAMESPACE>/<service>.json`.
    Sites,
    /// The folder is one site: `<NAMESPACE>/<service>.json`.
    Site,
    /// The folder is one namespace of one site: `<service>.json`.
    Namespace,
}

pub struct Export {
    pub layout: Layout,
    /// namespace → site → service → keys. Sites are named after the caller's aliases.
    pub namespaces: BTreeMap<String, Sites>,
    /// Site folder names no alias renamed (for the "maybe renamed" hint).
    pub unaliased: BTreeSet<String>,
}

/// One thing found under the root: its path parts (folders, then the file name) and, for a .json, its keys.
struct Found {
    parts: Vec<String>,
    keys: Option<Keys>,
}

/// Running totals across one export.
struct Budget {
    entries: usize,
    files: usize,
    bytes: u64,
    keys: usize,
}

impl Budget {
    fn new() -> Self {
        Budget { entries: 0, files: 0, bytes: 0, keys: MAX_KEYS }
    }

    fn entry(&mut self) -> Result<(), String> {
        self.entries += 1;
        if self.entries > MAX_ENTRIES {
            return Err(format!("TOO_MANY_ENTRIES: more than {MAX_ENTRIES} files and folders; pick the export itself"));
        }
        Ok(())
    }

    /// Counts one .json of `len` bytes.
    fn file(&mut self, rel: &str, len: u64) -> Result<(), String> {
        self.files += 1;
        if self.files > MAX_FILES {
            return Err(format!("TOO_MANY_FILES: more than {MAX_FILES} .json files"));
        }
        if len > MAX_FILE_BYTES {
            return Err(format!("FILE_TOO_LARGE: {rel} is over {} MB", MAX_FILE_BYTES >> 20));
        }
        self.bytes += len;
        if self.bytes > MAX_TOTAL_BYTES {
            return Err(format!("TOO_LARGE: the .json files add up to over {} MB", MAX_TOTAL_BYTES >> 20));
        }
        Ok(())
    }

    fn parse(&mut self, rel: &str, bytes: &[u8]) -> Result<Keys, String> {
        parse_keys(bytes, &mut self.keys).map_err(|stop| stop.message(rel))
    }
}

/// Loads a folder or a .zip. `aliases` renames site folders (folder name → site), e.g. `A` → `AP`.
pub fn load(root: &Path, aliases: &BTreeMap<String, String>) -> Result<Export, String> {
    check_root(root)?;
    let name = |p: Option<&Path>| p.and_then(Path::file_name).and_then(|n| n.to_str()).map(str::to_string);
    let is_zip = root.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    let (found, root_name, parent_name) = if is_zip {
        let stem = root.file_stem().and_then(|n| n.to_str()).map(str::to_string);
        let (found, wrapper) = read_zip(root)?;
        match wrapper {
            Some(w) => (found, Some(w), stem),
            None => (found, stem, None),
        }
    } else {
        (walk_dir(root)?, name(Some(root)), name(root.parent()))
    };
    assemble(found, root_name, parent_name, aliases)
}

fn check_root(root: &Path) -> Result<(), String> {
    if !root.is_absolute() {
        return Err("BAD_PATH: the path must be absolute".into());
    }
    for part in root.components() {
        match part {
            Component::ParentDir => return Err("BAD_PATH: the path may not contain ..".into()),
            // macOS folders ignore case: .GIT is the same folder.
            Component::Normal(name) if name.to_str().is_some_and(|n| n.eq_ignore_ascii_case(".git")) => return Err("BAD_PATH: a .git folder is never read".into()),
            _ => {}
        }
    }
    let meta = std::fs::symlink_metadata(root).map_err(|e| format!("BAD_PATH: cannot open the path ({})", e.kind()))?;
    if meta.file_type().is_symlink() {
        return Err("SYMLINK: the path itself is a link; links are refused".into());
    }
    let is_zip = root.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    if !(meta.is_dir() || (meta.is_file() && is_zip)) {
        return Err("BAD_PATH: the path is neither a folder nor a .zip file".into());
    }
    Ok(())
}

/// Folders two levels down and .json files three levels down; deeper is never listed.
fn walk_dir(root: &Path) -> Result<Vec<Found>, String> {
    let mut budget = Budget::new();
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), Vec::<String>::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let rel = |path: &Path| path.strip_prefix(root).map(|r| r.display().to_string()).unwrap_or_else(|_| "?".into());
        let read = std::fs::read_dir(&dir).map_err(|e| format!("READ_FAILED: cannot open folder {} ({})", rel(&dir), e.kind()))?;
        for entry in read {
            let entry = entry.map_err(|e| format!("READ_FAILED: cannot list folder {} ({})", rel(&dir), e.kind()))?;
            budget.entry()?;
            let Ok(name) = entry.file_name().into_string() else {
                return Err(format!("BAD_NAME: a name under {} is not valid text", rel(&dir)));
            };
            // Hidden entries (.git, .DS_Store, ...) are never opened.
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("READ_FAILED: {} ({})", rel(&path), e.kind()))?;
            if meta.file_type().is_symlink() {
                return Err(format!("SYMLINK: {} is a link; links are refused", rel(&path)));
            }
            let mut parts = prefix.clone();
            parts.push(name.clone());
            if meta.is_dir() && parts.len() < 3 {
                found.push(Found { parts: parts.clone(), keys: None });
                stack.push((path, parts));
            } else if meta.is_file() && name.ends_with(".json") {
                let rel = rel(&path);
                let file = std::fs::File::open(&path).map_err(|e| format!("READ_FAILED: {rel} ({})", e.kind()))?;
                let bytes = read_capped(file, &rel)?;
                budget.file(&rel, bytes.len() as u64)?;
                found.push(Found { parts, keys: Some(budget.parse(&rel, &bytes)?) });
            }
        }
    }
    Ok(found)
}

/// The .json entries of a ZIP, read in memory. A single folder wrapping the whole export (`medusa/AP/NS/x.json`)
/// is stepped into and returned as the root's name.
fn read_zip(path: &Path) -> Result<(Vec<Found>, Option<String>), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("READ_FAILED: cannot open the .zip ({})", e.kind()))?;
    if meta.len() > MAX_TOTAL_BYTES {
        return Err(format!("TOO_LARGE: the .zip is over {} MB", MAX_TOTAL_BYTES >> 20));
    }
    let bytes = zeroize::Zeroizing::new(std::fs::read(path).map_err(|e| format!("READ_FAILED: cannot read the .zip ({})", e.kind()))?);
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&bytes[..])).map_err(|_| "BAD_ZIP: the file is not a readable .zip".to_string())?;
    let mut budget = Budget::new();
    // (index, parts, is a .json)
    let mut names = Vec::new();
    for i in 0..zip.len() {
        budget.entry()?;
        let Some(name) = zip.name_for_index(i) else { continue };
        let parts: Vec<String> = name.split(['/', '\\']).filter(|p| !p.is_empty()).map(str::to_string).collect();
        if parts.iter().any(|p| p == ".." || p.contains(':')) || name.starts_with('/') {
            return Err("BAD_ZIP: an entry's name points outside the archive".into());
        }
        // Hidden entries (.git, .DS_Store, ._x) and macOS's __MACOSX copies are never opened.
        if parts.is_empty() || parts.iter().any(|p| p.starts_with('.')) || parts[0] == "__MACOSX" {
            continue;
        }
        let dir = name.ends_with('/');
        let json = !dir && parts.last().is_some_and(|p| p.ends_with(".json"));
        names.push((i, parts, json, dir));
    }
    let jsons: Vec<&Vec<String>> = names.iter().filter(|(_, _, json, _)| *json).map(|(_, p, _, _)| p).collect();
    let first = jsons.first().map(|p| p[0].clone());
    let wrapped = jsons.iter().all(|p| p.len() >= 2 && Some(&p[0]) == first.as_ref()) && jsons.iter().any(|p| p.len() > 3);
    let wrapper = if wrapped { first } else { None };
    let skip = usize::from(wrapper.is_some());
    let mut found = Vec::new();
    for (i, parts, json, dir) in names {
        if wrapper.as_ref().is_some_and(|w| parts[0] != *w) {
            continue;
        }
        let parts = parts[skip..].to_vec();
        if !json {
            // The folders it sits in (a ZIP need not list folders on their own), never a file itself, as walk_dir.
            let folders = if dir { parts.len() } else { parts.len().saturating_sub(1) };
            found.extend((1..=folders.min(2)).map(|n| Found { parts: parts[..n].to_vec(), keys: None }));
            continue;
        }
        if parts.len() > 3 {
            continue;
        }
        let rel = parts.join("/");
        let file = zip.by_index(i).map_err(|_| format!("BAD_ZIP: {rel} cannot be read (encrypted, or an unsupported compression)"))?;
        let body = read_capped(file, &rel)?;
        budget.file(&rel, body.len() as u64)?;
        found.push(Found { parts, keys: Some(budget.parse(&rel, &body)?) });
    }
    Ok((found, wrapper))
}

/// Works out the layout from where the .json files sit, and names sites (aliases applied).
fn assemble(found: Vec<Found>, root_name: Option<String>, parent_name: Option<String>, aliases: &BTreeMap<String, String>) -> Result<Export, String> {
    let at = |depth: usize| found.iter().any(|f| f.keys.is_some() && f.parts.len() == depth);
    let layout = match (at(1), at(2), at(3)) {
        (true, false, false) => Layout::Namespace,
        (false, true, false) => Layout::Site,
        (false, false, true) => Layout::Sites,
        (false, false, false) => {
            return Err("NO_EXPORT: no .json files found; expected <SITE>/<NAMESPACE>/<service>.json, or one site or one namespace folder".into());
        }
        _ => {
            return Err("LAYOUT_AMBIGUOUS: .json files sit at different folder depths; expected <SITE>/<NAMESPACE>/<service>.json, or one site or one namespace folder".into());
        }
    };
    let service = |file: &str| file.trim_end_matches(".json").to_string();
    // (namespace, site folder, a service file and its keys); a row without a file still counts the site's folder.
    type Row = (String, String, Option<(String, Keys)>);
    let mut rows: Vec<Row> = Vec::new();
    match layout {
        Layout::Namespace => {
            let (Some(ns), Some(folder)) = (root_name, parent_name) else {
                return Err("BAD_PATH: a single namespace folder needs a site folder above it".into());
            };
            rows.push((ns.clone(), folder.clone(), None));
            for f in found {
                if let (Some(keys), [file]) = (f.keys, &f.parts[..]) {
                    rows.push((ns.clone(), folder.clone(), Some((service(file), keys))));
                }
            }
        }
        Layout::Site => {
            let Some(folder) = root_name else {
                return Err("BAD_PATH: the folder has no name to use as the site".into());
            };
            for f in found {
                if let (Some(keys), [ns, file]) = (f.keys, &f.parts[..]) {
                    rows.push((ns.clone(), folder.clone(), Some((service(file), keys))));
                }
            }
        }
        Layout::Sites => {
            // A namespace counts when some site holds a .json in it; a site's folder for it counts even when empty.
            let counted: BTreeSet<String> = found.iter().filter(|f| f.keys.is_some() && f.parts.len() == 3).map(|f| f.parts[1].clone()).collect();
            for f in found {
                match (f.keys, &f.parts[..]) {
                    (None, [folder, ns]) if counted.contains(ns) => rows.push((ns.clone(), folder.clone(), None)),
                    (Some(keys), [folder, ns, file]) => rows.push((ns.clone(), folder.clone(), Some((service(file), keys)))),
                    _ => {}
                }
            }
        }
    }
    let mut unaliased = BTreeSet::new();
    // site → the folder it came from, so two folders aliased to one site are caught (in any namespaces).
    let mut origin: BTreeMap<String, String> = BTreeMap::new();
    let mut namespaces: BTreeMap<String, Sites> = BTreeMap::new();
    for (ns, folder, file) in rows {
        let site = match aliases.get(&folder) {
            Some(site) => site.clone(),
            None => {
                unaliased.insert(folder.clone());
                folder.clone()
            }
        };
        let from = origin.entry(site.clone()).or_insert_with(|| folder.clone());
        if *from != folder {
            return Err(format!("ALIAS_CONFLICT: folders {from} and {folder} are both site {site}; change the site aliases"));
        }
        let services = namespaces.entry(ns).or_default().entry(site).or_default();
        if let Some((svc, keys)) = file {
            services.insert(svc, keys);
        }
    }
    Ok(Export { layout, namespaces, unaliased })
}

/// At most one byte over the per-file limit, so `Budget::file` can refuse it without reading the rest.
fn read_capped(reader: impl std::io::Read, rel: &str) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    let mut body = zeroize::Zeroizing::new(Vec::new());
    std::io::Read::read_to_end(&mut reader.take(MAX_FILE_BYTES + 1), &mut body).map_err(|e| format!("READ_FAILED: {rel} ({})", e.kind()))?;
    Ok(body)
}

/// Why reading one file stopped. Never carries a value, only what kind of problem it was.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Stop {
    NotKeysOnly,
    NotObject,
    TooDeep,
    TooManyKeys,
    DuplicateKey,
    BadJson { line: usize, column: usize },
}

impl Stop {
    fn message(&self, file: &str) -> String {
        match self {
            Stop::NotKeysOnly => format!("NOT_KEYS_ONLY: {file} holds a value, not only key names (every value must be \"\" or []); stopped without showing it. Ask SRE for a keys-only export"),
            Stop::NotObject => format!("NOT_OBJECT: {file} is not a JSON object of keys"),
            Stop::TooDeep => format!("TOO_DEEP: {file} nests keys more than {MAX_DEPTH} levels deep"),
            Stop::TooManyKeys => format!("TOO_MANY_KEYS: the export has more than {MAX_KEYS} keys"),
            Stop::DuplicateKey => format!("DUPLICATE_KEY: {file} names the same key twice in one object"),
            Stop::BadJson { line, column } => format!("BAD_JSON: {file} is not valid JSON (line {line}, column {column})"),
        }
    }
}

/// Key paths of one JSON document. `budget` is the keys still allowed across the whole export.
pub(crate) fn parse_keys(bytes: &[u8], budget: &mut usize) -> Result<Keys, Stop> {
    let mut out = Keys::new();
    let mut stop = None;
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let node = Node { prefix: Vec::new(), out: &mut out, stop: &mut stop, budget };
    match node.deserialize(&mut de).and_then(|()| de.end()) {
        Ok(()) => Ok(out),
        // serde_json's own message can quote a value, so only its position is kept.
        Err(error) => Err(stop.unwrap_or(Stop::BadJson { line: error.line(), column: error.column() })),
    }
}

struct Node<'a> {
    prefix: Vec<String>,
    out: &'a mut Keys,
    stop: &'a mut Option<Stop>,
    budget: &'a mut usize,
}

impl Node<'_> {
    fn fail<E: de::Error>(self, stop: Stop) -> E {
        *self.stop = Some(stop);
        E::custom("stopped")
    }

    fn leaf<E: de::Error>(self, kind: Kind) -> Result<(), E> {
        if self.prefix.is_empty() {
            return Err(self.fail(Stop::NotObject));
        }
        if *self.budget == 0 {
            return Err(self.fail(Stop::TooManyKeys));
        }
        *self.budget -= 1;
        self.out.insert(self.prefix, kind);
        Ok(())
    }
}

impl<'de> DeserializeSeed<'de> for Node<'_> {
    type Value = ();
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Node<'_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("an object of keys whose values are \"\" or []")
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<(), E> {
        if value.is_empty() { self.leaf(Kind::String) } else { Err(self.fail(Stop::NotKeysOnly)) }
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Err(self.fail(Stop::NotKeysOnly))
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Err(self.fail(Stop::NotKeysOnly))
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Err(self.fail(Stop::NotKeysOnly))
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Err(self.fail(Stop::NotKeysOnly))
    }
    // null is a value too (the prototype refused it the same way).
    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Err(self.fail(Stop::NotKeysOnly))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        // The first item is parsed into nothing and dropped; the list is refused either way.
        if seq.next_element::<IgnoredAny>()?.is_some() {
            return Err(self.fail(Stop::NotKeysOnly));
        }
        self.leaf(Kind::List)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        if self.prefix.len() >= MAX_DEPTH {
            return Err(self.fail(Stop::TooDeep));
        }
        let mut seen = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if !seen.insert(key.clone()) {
                return Err(self.fail(Stop::DuplicateKey));
            }
            let mut prefix = self.prefix.clone();
            prefix.push(key);
            map.next_value_seed(Node { prefix, out: &mut *self.out, stop: &mut *self.stop, budget: &mut *self.budget })?;
        }
        if seen.is_empty() && !self.prefix.is_empty() {
            return self.leaf(Kind::Object);
        }
        Ok(())
    }
}
