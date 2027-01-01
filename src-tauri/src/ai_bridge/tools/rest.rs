//! REST: send a request; read the projects / collections / requests and the history the REST page
//! keeps (`rest_store`, the same rows the page reads), the masked state of a stored secret and the
//! per-collection cookies; create and change projects, collections and saved requests, and
//! import a cURL command. Secret values never leave the app: a stored secret is only ever injected by
//! Rust (`secretRefs`), a cURL's credential goes straight to the keychain, and every read is redacted.
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use super::{add, blocking, described as d, object, page, paging, parse, redact_secrets, str_arg, summary, text, to_json, Spec};
use crate::ai_bridge::{authorize, readable as rd, redact, BridgeError, Capability};
use crate::rest::commands as cmd;
use crate::rest::RestError;
use crate::rest_store;

pub(crate) const SEND: Capability = crate::capability!(rest, send, Allow);
/// A request that carries one of the owner's stored secrets goes where the AI says: asked each time.
pub(crate) const SEND_WITH_SECRETS: Capability = crate::capability!(rest, send_with_secrets, Ask);
pub(crate) const READ: Capability = crate::capability!(rest, read, Allow);
pub(crate) const COOKIES: Capability = crate::capability!(rest, cookies, Ask);
/// Create and change projects, collections and saved requests.
pub(crate) const EDIT: Capability = crate::capability!(rest, edit, Ask);
/// A cURL becomes a saved request; its credential, if any, goes to the keychain.
pub(crate) const IMPORT_CURL: Capability = crate::capability!(rest, import_curl, Ask);

const METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

fn rest_failed(error: RestError) -> BridgeError {
    BridgeError::failed(format!("{}: {}", error.kind, error.message))
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_else(|| url.chars().take(200).collect())
}

fn payload(args: &Value) -> Result<cmd::SendRequestPayload, BridgeError> {
    let url = args["request"]["url"].as_str().unwrap_or_default();
    match reqwest::Url::parse(url) {
        Ok(u) if matches!(u.scheme(), "http" | "https") && u.host_str().is_some() => {}
        _ => return Err(BridgeError::invalid("request.url must be an http(s) address")),
    }
    parse(json!({
        "req": args["request"],
        "secretRefs": args.get("secretRefs").cloned().unwrap_or(json!([])),
        "collectionId": args.get("collectionId").cloned().unwrap_or(Value::Null),
    }))
}

/// A REST send in words: method and address, query, headers, the body laid out, and which stored credentials go with
/// it (by name; Penguin adds their values).
fn send_readable(request: &cmd::SendRequestPayload) -> rd::Readable {
    use crate::rest::RestBody;
    use rd::{code, list, row, t, Level};
    let req = &request.req;
    let method = req.method.to_uppercase();
    let host = host_of(&req.url);
    let mut what = vec![
        row(t("方法", "Method"), Some("method"), rd::text(&method)),
        row(t("地址", "URL"), Some("url"), rd::ReadableValue::Link { url: req.url.clone(), text: None }),
    ];
    let query: Vec<String> = req.query_params.iter().filter(|q| q.enabled).map(|q| format!("{}={}", q.key, q.value)).collect();
    if !query.is_empty() {
        what.push(row(t("查询参数", "Query"), Some("queryParams"), list(query)));
    }
    let headers = req.headers.iter().filter(|h| h.enabled).map(|h| row(t(h.key.clone(), h.key.clone()), Some("headers"), rd::text(&h.value))).collect();
    let pretty = |content: &str| serde_json::from_str::<Value>(content).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()).unwrap_or_else(|| content.to_owned());
    let fields = |f: &[crate::rest::RestHeader]| list(f.iter().filter(|h| h.enabled).map(|h| format!("{}={}", h.key, h.value)));
    let body = match &req.body {
        Some(RestBody::Json { content }) => vec![row(t("JSON", "JSON"), Some("body"), code(pretty(content)))],
        Some(RestBody::Raw { content }) => vec![row(t("文本", "Text"), Some("body"), code(content))],
        Some(RestBody::FormUrlencoded { fields: f }) => vec![row(t("表单", "Form"), Some("body"), fields(f))],
        Some(RestBody::Multipart { fields: f }) => vec![row(t("表单（multipart）", "Multipart form"), Some("body"), fields(f))],
        Some(RestBody::Binary { content, encoding }) => vec![row(t(format!("二进制（{encoding}）"), format!("Binary ({encoding})")), Some("body"), code(content))],
        Some(RestBody::None) | None => Vec::new(),
    };
    let mut carried: Vec<String> = request.secret_refs.iter().map(|r| r.path.clone()).collect();
    if let Some(collection) = &request.collection_id {
        carried.push(format!("集合 {collection} 里保存的 cookie"));
    }
    let credentials = if carried.is_empty() { Vec::new() } else { vec![row(t("Penguin 会带上", "Penguin adds"), Some("secretRefs"), list(carried))] };
    let mut readable = rd::Readable::new(t(format!("发 {method} 请求到 {host}"), format!("Send a {method} request to {host}")))
        .section(t("请求", "Request"), what)
        .section(t("请求头", "Headers"), headers)
        .section(t("请求体", "Body"), body)
        .section(t("保存的凭据（只列名字）", "Stored credentials (names only)"), credentials);
    if !matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS") {
        readable = readable.warn(Level::Warn, t(format!("{method} 请求可能会改数据"), format!("A {method} request may change data")));
    }
    readable
}

async fn send(args: Value, with_secrets: bool) -> Result<Value, BridgeError> {
    let request = payload(&args)?;
    // The owner's stored cookies (collectionId) are a credential like secretRefs: asked the same way.
    let carries_credentials = !request.secret_refs.is_empty() || request.collection_id.is_some();
    if with_secrets != carries_credentials {
        return Err(BridgeError::invalid(if with_secrets {
            "neither secretRefs nor collectionId is given: use rest_send"
        } else {
            "a request with secretRefs or a collection's cookies (collectionId) goes through rest_send_with_secrets"
        }));
    }
    let target = format!("{} {}", request.req.method.to_uppercase(), request.req.url);
    let mut ask = summary(format!("REST 发送到 {}", host_of(&request.req.url)), target, "send a REST request", args["request"].to_string());
    if with_secrets {
        let mut carried: Vec<String> = request.secret_refs.iter().map(|r| r.path.clone()).collect();
        if let Some(collection) = &request.collection_id {
            carried.push(format!("the stored cookies of collection {collection}"));
        }
        ask.operation = format!("send a REST request with {}", carried.join(", "));
    }
    ask.readable = Some(send_readable(&request));
    authorize(if with_secrets { &SEND_WITH_SECRETS } else { &SEND }, None, None, ask).await?;
    // The owner can open this send in Penguin: the request as the REST page holds it (a stored secret by its
    // reference) and the whole answer.
    let mut kept = json!({ "request": args["request"], "secretRefs": args.get("secretRefs").cloned().unwrap_or(json!([])), "collectionId": args.get("collectionId").cloned().unwrap_or(Value::Null) });
    if !with_secrets {
        let result = cmd::rest_send_request(request).await;
        kept["response"] = match &result {
            Ok(answer) => to_json(answer).unwrap_or(Value::Null),
            Err(error) => json!({ "error": { "kind": error.kind, "message": error.message } }),
        };
        crate::ai_bridge::ai_calls::record("rest", kept);
        return to_json(result.map_err(rest_failed)?);
    }
    // What the app adds (stored secrets, the collection's cookies before and after Set-Cookie) never comes back to
    // the AI, even when the target echoes it.
    let handles: Vec<String> = request.secret_refs.iter().map(|r| r.handle_id.clone()).collect();
    let collection = request.collection_id.clone();
    let mut injected = carried_values(&handles, collection.as_deref()).await;
    let result = cmd::rest_send_request(request).await;
    kept["response"] = match &result {
        Ok(answer) => to_json(answer).unwrap_or(Value::Null),
        Err(error) => json!({ "error": { "kind": error.kind, "message": error.message } }),
    };
    crate::ai_bridge::ai_calls::record("rest", kept);
    injected.extend(carried_values(&[], collection.as_deref()).await);
    let secrets = redact::known_secrets(injected.iter().map(String::as_str));
    let mut out = to_json(result.map_err(|e| redact::remove_known_error(rest_failed(e), &secrets))?)?;
    redact::remove_known(&mut out, &secrets);
    Ok(out)
}

/// The plaintext of stored secrets and of a collection's cookies (read in the app, only to hide them from an answer).
async fn carried_values(handles: &[String], collection: Option<&str>) -> Vec<String> {
    let (handles, collection) = (handles.to_vec(), collection.map(str::to_owned));
    blocking(move || {
        let keychain = crate::rest::keychain::active_adapter();
        let mut values: Vec<String> = handles.iter().filter_map(|h| keychain.get(cmd::KEYCHAIN_SERVICE, h).ok().flatten()).collect();
        if let Some(collection) = collection {
            values.extend(crate::rest::cookie_store::list_cookies(&collection).unwrap_or_default().into_iter().map(|c| c.value));
        }
        Ok(values)
    })
    .await
    .unwrap_or_default()
}

/// A store call off the async runtime.
async fn store<T: Send + 'static>(f: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static) -> Result<T, BridgeError> {
    blocking(move || f(&mut rest_store::open()?)).await
}

/// A change the AI asked for: what the store refuses (a missing item, a bad name) is the AI's to fix.
async fn change<T: Send + 'static>(f: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static) -> Result<T, BridgeError> {
    blocking(move || Ok(f(&mut rest_store::open()?))).await?.map_err(store_failed)
}

async fn store_list(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("读取 REST 项目和集合".into(), "REST".into(), "list REST projects, collections and requests", args.to_string())).await?;
    let project = str_arg(&args, "projectId").map(str::to_owned);
    let mut all = store(|conn| rest_store::load_all(conn)).await?;
    let out = all.as_object_mut().ok_or_else(|| BridgeError::internal("REST store"))?;
    out.remove("history");
    out.remove("tabs"); // the page's open tabs: what the owner has open, not REST data
    if let Some(project) = project {
        let collections: Vec<String> = out["collections"].as_array().into_iter().flatten().filter(|c| c["projectId"] == project.as_str()).filter_map(|c| c["id"].as_str().map(str::to_owned)).collect();
        let envs: Vec<String> = out["environments"].as_array().into_iter().flatten().filter(|e| e["projectId"] == project.as_str()).filter_map(|e| e["id"].as_str().map(str::to_owned)).collect();
        let keep = |list: &mut Value, pass: &dyn Fn(&Value) -> bool| {
            if let Some(items) = list.as_array_mut() {
                items.retain(|item| pass(item));
            }
        };
        keep(out.get_mut("projects").unwrap(), &|p| p["id"] == project.as_str());
        keep(out.get_mut("environments").unwrap(), &|e| e["projectId"] == project.as_str());
        keep(out.get_mut("collections").unwrap(), &|c| c["projectId"] == project.as_str());
        keep(out.get_mut("requests").unwrap(), &|r| r["collectionId"].as_str().is_some_and(|c| collections.iter().any(|x| x == c)));
        keep(out.get_mut("variables").unwrap(), &|v| v["scopeId"].as_str().is_some_and(|s| collections.iter().chain(&envs).any(|x| x == s)));
    }
    redact_secrets(&mut all);
    Ok(all)
}

async fn history_list(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("读取 REST 历史".into(), "REST".into(), "list REST history", args.to_string())).await?;
    let collection = str_arg(&args, "collectionId").map(str::to_owned);
    let mut items = store(|conn| rest_store::list(conn, "history")).await?;
    if let Some(c) = collection {
        items.retain(|e| e["collectionId"] == c.as_str());
    }
    items.iter_mut().for_each(redact_secrets);
    Ok(page(items, &args))
}

/// What the AI gets back after a change: the item, redacted; the page is told to read the store again.
fn changed(mut item: Value) -> Value {
    rest_store::notify_changed();
    redact_secrets(&mut item);
    item
}

fn store_failed(error: String) -> BridgeError {
    if error.starts_with("no REST ") || error.contains("must be") || error.contains("cannot be set") || error.contains("another project") {
        BridgeError::invalid(error)
    } else {
        BridgeError::failed(error)
    }
}

/// The item, for the owner's confirm; a missing one shows as its id and the change then says it is not there
/// (the check comes first, so a refused AI learns nothing about what exists).
async fn existing(kind: &'static str, id: String) -> Result<Value, BridgeError> {
    let fallback = json!({ "id": id, "name": id });
    let found = store(move |c| rest_store::get(c, kind, &id)).await?;
    Ok(found.unwrap_or(fallback))
}

fn shown(value: &Value) -> String {
    let mut value = value.clone();
    redact_secrets(&mut value);
    serde_json::to_string_pretty(&value).unwrap_or_default()
}

fn name_of(item: &Value) -> String {
    item["name"].as_str().unwrap_or_default().to_owned()
}

async fn project_create(args: Value) -> Result<Value, BridgeError> {
    let name = str_arg(&args, "name").unwrap_or_default().to_owned();
    authorize(&EDIT, None, None, summary("新建 REST 项目".into(), name.clone(), "create a REST project", args.to_string())).await?;
    Ok(changed(change(move |c| rest_store::create_project(c, &name)).await?))
}

async fn project_update(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "id").unwrap_or_default().to_owned();
    let name = str_arg(&args, "name").unwrap_or_default().to_owned();
    let before = existing("projects", id.clone()).await?;
    let mut ask = summary("重命名 REST 项目".into(), name_of(&before), "rename a REST project", args.to_string());
    ask.diff = Some((name_of(&before), name.clone()));
    authorize(&EDIT, None, None, ask).await?;
    Ok(changed(change(move |c| rest_store::rename_project(c, &id, &name)).await?))
}

/// `envId` as given: absent leaves it, null takes the collection out of any environment.
fn env_arg(args: &Value) -> Option<Option<String>> {
    args.get("envId").map(|v| v.as_str().map(str::to_owned))
}

async fn collection_create(args: Value) -> Result<Value, BridgeError> {
    let project = str_arg(&args, "projectId").unwrap_or_default().to_owned();
    let name = str_arg(&args, "name").unwrap_or_default().to_owned();
    let env = env_arg(&args).flatten();
    let owner = existing("projects", project.clone()).await?;
    authorize(&EDIT, None, None, summary("新建 REST 集合".into(), format!("{} › {name}", name_of(&owner)), "create a REST collection", args.to_string())).await?;
    Ok(changed(change(move |c| rest_store::create_collection(c, &project, env.as_deref(), &name)).await?))
}

async fn collection_update(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "id").unwrap_or_default().to_owned();
    let name = str_arg(&args, "name").map(str::to_owned);
    let env = env_arg(&args);
    let before = existing("collections", id.clone()).await?;
    let mut after = before.clone();
    if let Some(name) = &name {
        after["name"] = json!(name);
    }
    if let Some(env) = &env {
        after["envId"] = json!(env);
    }
    let mut ask = summary("修改 REST 集合".into(), name_of(&before), "change a REST collection", args.to_string());
    ask.diff = Some((shown(&before), shown(&after)));
    authorize(&EDIT, None, None, ask).await?;
    Ok(changed(change(move |c| rest_store::update_collection(c, &id, name.as_deref(), env.as_ref().map(|e| e.as_deref()))).await?))
}

fn request_fields(args: &Value) -> Result<Map<String, Value>, BridgeError> {
    let fields = args.get("request").and_then(Value::as_object).cloned().unwrap_or_default();
    // Every AI read is redacted: a value carrying the marker came back from a read and would overwrite a real secret.
    if Value::Object(fields.clone()).to_string().contains(crate::ai_bridge::redact::REDACTED) {
        return Err(BridgeError::invalid(format!(
            "request contains {}: that is a redacted value from a read, not the real one. Leave that field out to keep the stored value",
            crate::ai_bridge::redact::REDACTED
        )));
    }
    Ok(fields)
}

/// The values a read hides (credential-named rows, tokens inside strings), in order.
fn hidden_values(value: &Value) -> Vec<String> {
    fn walk(raw: &Value, shown: &Value, out: &mut Vec<String>) {
        match (raw, shown) {
            (Value::String(r), Value::String(s)) if r != s => out.push(r.clone()),
            (Value::Object(r), Value::Object(s)) => r.iter().for_each(|(k, v)| walk(v, s.get(k).unwrap_or(&Value::Null), out)),
            (Value::Array(r), Value::Array(s)) => r.iter().zip(s).for_each(|(v, w)| walk(v, w, out)),
            _ => {}
        }
    }
    let mut shown = value.clone();
    redact_secrets(&mut shown);
    let mut out = Vec::new();
    walk(value, &shown, &mut out);
    out
}

/// A saved request that points at a stored credential sends it wherever its URL says.
fn carries_credential(item: &Value) -> bool {
    item["auth"]["kind"].as_str().is_some_and(|kind| kind != "none")
}

async fn request_create(args: Value) -> Result<Value, BridgeError> {
    let collection = str_arg(&args, "collectionId").unwrap_or_default().to_owned();
    let fields = request_fields(&args)?;
    let owner = existing("collections", collection.clone()).await?;
    let target = format!("{} › {} {}", name_of(&owner), fields.get("method").and_then(Value::as_str).unwrap_or("GET"), fields.get("url").and_then(Value::as_str).unwrap_or(""));
    authorize(&EDIT, None, None, summary("新建 REST 请求".into(), target, "save a new REST request", shown(&args))).await?;
    Ok(changed(change(move |c| rest_store::create_request(c, &collection, &fields, None)).await?))
}

async fn request_update(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "id").unwrap_or_default().to_owned();
    let fields = request_fields(&args)?;
    let before = existing("requests", id.clone()).await?;
    let mut after = before.clone();
    for (key, value) in &fields {
        after[key.as_str()] = value.clone();
    }
    let mut operation = "change a saved REST request".to_string();
    if carries_credential(&before) && fields.contains_key("url") {
        operation.push_str(". It sends a stored credential: the new URL is where it will go");
    }
    if hidden_values(&before) != hidden_values(&after) {
        operation.push_str(". It also changes a credential value that the diff below hides");
    }
    let mut ask = summary("修改 REST 请求".into(), name_of(&before), &operation, shown(&args));
    ask.diff = Some((shown(&before), shown(&after)));
    authorize(&EDIT, None, None, ask).await?;
    let (_, item) = change(move |c| rest_store::update_request(c, &id, &fields)).await?;
    Ok(changed(item))
}

const API_KEY_HEADERS: [&str; 6] = ["x-api-key", "x-api-token", "api-key", "apikey", "x-auth-token", "x-access-token"];

/// The page's `promoteAuthHeaders`: the first Authorization (Bearer / Basic) or API-key header goes to
/// the keychain and becomes the request's auth; a header the keychain refuses stays a header.
async fn promote_auth(headers: Vec<(String, String)>, collection: &str) -> (Vec<Value>, Option<Value>) {
    let mut kept = Vec::new();
    let mut auth: Option<Value> = None;
    for (key, value) in headers {
        let lower = key.to_ascii_lowercase();
        let scheme = value.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
        let kind = match () {
            _ if auth.is_some() => None,
            _ if lower == "authorization" && scheme == "bearer" => Some("bearer"),
            _ if lower == "authorization" && scheme == "basic" => Some("basic"),
            _ if API_KEY_HEADERS.contains(&lower.as_str()) => Some("api-key"),
            _ => None,
        };
        if let Some(kind) = kind {
            let plaintext = if kind == "api-key" { value.clone() } else { value.trim().to_owned() };
            let saved = cmd::rest_save_secret(cmd::SaveSecretPayload { collection_id: collection.into(), key: format!("rest:imported:{}:auth:{kind}", rest_store::now_ms()), plaintext }).await;
            if let Ok(handle) = saved {
                auth = Some(match kind {
                    "bearer" => json!({ "kind": "bearer", "tokenHandleId": handle.id }),
                    "basic" => json!({ "kind": "basic", "username": basic_user(&value), "passwordHandleId": handle.id }),
                    _ => json!({ "kind": "api-key", "in": "header", "name": key, "valueHandleId": handle.id }),
                });
                continue;
            }
        }
        kept.push(json!({ "key": key, "value": value, "enabled": true }));
    }
    (kept, auth)
}

fn basic_user(header: &str) -> String {
    use base64::Engine;
    let encoded = header.split_whitespace().nth(1).unwrap_or_default();
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|text| text.split_once(':').map(|(user, _)| user.to_owned()))
        .filter(|user| !user.is_empty())
        .unwrap_or_else(|| "(from curl)".into())
}

async fn import_curl(args: Value) -> Result<Value, BridgeError> {
    let collection = str_arg(&args, "collectionId").unwrap_or_default().to_owned();
    let curl = args["curl"].as_str().unwrap_or_default();
    let parsed = rest_store::curl::parse(curl).ok_or_else(|| BridgeError::invalid("curl must be a curl command with an http(s) URL"))?;
    if !METHODS.contains(&parsed.method.as_str()) {
        return Err(BridgeError::invalid(format!("unsupported method {}", parsed.method)));
    }
    let owner = existing("collections", collection.clone()).await?;
    let target = format!("{} › {} {}", name_of(&owner), parsed.method, host_of(&parsed.url));
    let preview = crate::ai_bridge::redact::scrub_all(curl);
    authorize(&IMPORT_CURL, None, None, summary("从 cURL 导入 REST 请求".into(), target, "save a cURL command as a REST request; a credential in it is kept by Penguin, not shown", preview)).await?;
    // Checked before the keychain write, so a missing collection leaves no orphaned secret.
    let id = collection.clone();
    if store(move |c| rest_store::get(c, "collections", &id)).await?.is_none() {
        return Err(BridgeError::invalid(format!("no REST collection with id {collection}")));
    }
    let (headers, auth) = promote_auth(parsed.headers.clone(), &collection).await;
    let content_type = parsed.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.to_ascii_lowercase()).unwrap_or_default();
    let body = if parsed.body.is_empty() {
        Value::Null
    } else if parsed.hex {
        json!({ "mode": "binary", "content": parsed.body, "encoding": "hex" })
    } else if content_type.contains("application/json") || serde_json::from_str::<Value>(&parsed.body).is_ok_and(|v| v.is_object()) {
        json!({ "mode": "json", "content": parsed.body })
    } else {
        json!({ "mode": "raw", "content": parsed.body })
    };
    let name = str_arg(&args, "name").map(str::to_owned).unwrap_or_else(|| format!("{} {}", parsed.method, host_of(&parsed.url)));
    let fields: Map<String, Value> = json!({ "name": name.chars().take(200).collect::<String>(), "method": parsed.method, "url": parsed.url, "headers": headers, "queryParams": [], "body": body })
        .as_object()
        .cloned()
        .unwrap_or_default();
    let promoted = auth.is_some();
    let item = change(move |c| rest_store::create_request(c, &collection, &fields, auth)).await?;
    Ok(json!({ "request": changed(item), "credentialToKeychain": promoted }))
}

async fn secret_status(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "id").unwrap_or_default().to_string();
    authorize(&READ, None, None, summary("查看 REST 凭据状态".into(), id.clone(), "masked secret status", String::new())).await?;
    let handle = cmd::rest_resolve_secret_masked(cmd::ResolveSecretMaskedPayload { id }).await.map_err(rest_failed)?;
    // Said outright, not only inside the masked text (UAT 1.16.0).
    let exists = handle.masked != "(missing)";
    let mut out = to_json(handle)?;
    out["exists"] = json!(exists);
    Ok(out)
}

async fn cookies_list(args: Value) -> Result<Value, BridgeError> {
    let collection_id = str_arg(&args, "collectionId").unwrap_or_default().to_string();
    authorize(&READ, None, None, summary("查看 REST cookies".into(), format!("collection {collection_id}"), "list cookies (values masked)", String::new())).await?;
    let mut cookies = cmd::rest_get_cookies(cmd::CookiesScopePayload { collection_id }).await.map_err(rest_failed)?;
    for cookie in &mut cookies {
        cookie.value = cmd::mask_secret(&cookie.value);
    }
    to_json(cookies)
}

async fn cookie_save(args: Value) -> Result<Value, BridgeError> {
    let request: cmd::SaveCookiePayload = parse(args.clone())?;
    let target = format!("{} @ {} (collection {})", request.cookie.name, request.cookie.domain, request.collection_id);
    authorize(&COOKIES, None, None, summary("保存 REST cookie".into(), target, "add or change a cookie", String::new())).await?;
    cmd::rest_save_cookie(request).await.map_err(rest_failed)?;
    Ok(json!({ "saved": true }))
}

fn send_schema() -> Value {
    object(
        &["request"],
        json!({
            "request": {
                "type": "object",
                "required": ["method", "url"],
                "description": "The REST request as the REST page sends it: method, url, headers [{key,value,enabled}], queryParams [{key,value,enabled}], body {mode: json|raw|form-urlencoded|multipart|binary|none, ...}, timeoutMs, followRedirects.",
                "properties": {
                    "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get", "post", "put", "patch", "delete", "head", "options"], "description": "HTTP method" },
                    "url": d(text(8192), "Full http(s) URL, query string allowed"),
                    "headers": send_rows("Request headers as {key, value, enabled} rows; disabled rows are not sent"),
                    "queryParams": send_rows("Query parameters as {key, value, enabled} rows, appended to url"),
                    "body": body_schema(),
                    "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 600_000, "description": "Request timeout in milliseconds (max 600000)" },
                    "followRedirects": { "type": "boolean", "description": "Follow HTTP redirects (default true)" }
                }
            },
            "secretRefs": {
                "type": "array",
                "maxItems": 50,
                "description": "Stored secrets Rust injects: [{path: \"headers.Authorization\" | \"query.<name>\" | \"body.<field>\", handleId}]. The value is never shown to the AI.",
                "items": { "type": "object", "required": ["path", "handleId"], "properties": { "path": d(text(300), "Where to inject: headers.<Name>, query.<name> or body.<field>"), "handleId": d(text(300), "Secret handle id, e.g. a saved request's auth tokenHandleId from rest_collections_list") }, "additionalProperties": false }
            },
            "collectionId": d(text(200), "Collection id from rest_collections_list: sends its stored cookies and saves Set-Cookie into it")
        }),
    )
}

/// `{key, value, enabled}` rows of a request being sent (`RestHeader`).
fn send_rows(description: &str) -> Value {
    json!({
        "type": "array",
        "maxItems": 200,
        "description": description,
        "items": { "type": "object", "required": ["key", "value", "enabled"], "properties": {
            "key": { "type": "string", "description": "Header or parameter name" },
            "value": { "type": "string", "description": "Header or parameter value" },
            "enabled": { "type": "boolean", "description": "Whether this row is sent" }
        } }
    })
}

/// `RestBody`, tagged by `mode`.
fn body_schema() -> Value {
    json!({
        "type": ["object", "null"],
        "description": "Request body, tagged by mode; null or mode none for no body",
        "properties": {
            "mode": { "type": "string", "enum": ["json", "raw", "form-urlencoded", "multipart", "binary", "none"], "description": "Body kind; json/raw/binary use content, form-urlencoded/multipart use fields" },
            "content": { "type": "string", "description": "Body text for json, raw or binary (binary: decoded per encoding)" },
            "encoding": { "type": "string", "description": "binary only: how content is encoded, utf8, hex or base64 (default utf8)" },
            "fields": send_rows("form-urlencoded or multipart fields as {key, value, enabled} rows")
        }
    })
}

fn cookie_schema() -> Value {
    object(
        &["collectionId", "cookie"],
        json!({
            "collectionId": d(text(200), "Collection id from rest_collections_list whose cookie jar to write"),
            "cookie": {
                "type": "object",
                "required": ["domain", "name", "value"],
                "additionalProperties": false,
                "description": "The cookie; same domain and name replaces the stored one",
                "properties": {
                    "domain": d(text(255), "Cookie domain, e.g. api.example.com"),
                    "name": d(text(255), "Cookie name"),
                    "value": { "type": "string", "maxLength": 8192, "description": "Cookie value (stored; reads show it masked)" },
                    "path": { "type": ["string", "null"], "maxLength": 1024, "description": "Cookie path, e.g. /; null for any path" },
                    "expiresAt": { "type": ["integer", "null"], "minimum": 0, "description": "Expiry, unix milliseconds; null for a session cookie" }
                }
            }
        }),
    )
}

fn rows(description: &str) -> Value {
    json!({
        "type": "array",
        "maxItems": 200,
        "description": description,
        "items": { "type": "object", "required": ["key", "value"], "additionalProperties": false, "properties": {
            "key": { "type": "string", "maxLength": 1024, "description": "Header or parameter name" },
            "value": { "type": "string", "maxLength": 65536, "description": "Header or parameter value" },
            "enabled": { "type": "boolean", "description": "Whether this row is sent (default true)" }
        } }
    })
}

/// The saved-request fields the AI may set (never `auth`: that points at the owner's keychain).
fn request_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "description": "Saved REST request fields, as the REST page keeps them. body: {mode: json|raw|form-urlencoded|multipart|binary|none, content?, fields?, encoding?}. A field set to null is removed.",
        "properties": {
            "name": d(text(200), "Name shown in the REST page's request list; default on create: the URL's path"),
            "method": { "type": "string", "enum": METHODS, "description": "HTTP method" },
            "url": { "type": "string", "maxLength": 8192, "description": "Request URL; may use {{variables}} of the collection or environment" },
            "headers": rows("Request headers as {key, value, enabled} rows"),
            "queryParams": rows("Query parameters as {key, value, enabled} rows"),
            "body": { "type": ["object", "null"], "description": "Body {mode, content?, fields?, encoding?}; null removes it", "properties": {
                "mode": { "type": "string", "enum": ["json", "raw", "key-value", "form-urlencoded", "multipart", "binary", "none"], "description": "Body kind; json/raw/binary use content, form kinds use fields" },
                "content": { "type": "string", "description": "Body text for json, raw or binary" },
                "fields": { "type": "array", "description": "Form fields as {key, value, enabled} rows" },
                "encoding": { "type": "string", "description": "binary only: utf8, hex or base64" }
            } },
            "timeoutMs": { "type": ["integer", "null"], "minimum": 1, "maximum": 600_000, "description": "Timeout in milliseconds; null removes it" },
            "followRedirects": { "type": "boolean", "description": "Follow HTTP redirects" },
            "favorite": { "type": ["boolean", "null"], "description": "Starred: listed under 收藏 on the REST page; null removes it" }
        }
    })
}

pub(crate) fn register() {
    add(Spec {
        name: "rest_project_create",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Create a REST project (the top level of the REST page's sidebar).",
        schema: || object(&["name"], json!({ "name": d(text(200), "Name of the new REST project") })),
        example: || json!({ "name": "Payment API" }),
        seconds: 20,
        run: |a| Box::pin(project_create(a)),
    });
    add(Spec {
        name: "rest_project_update",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Rename a REST project.",
        schema: || object(&["id", "name"], json!({ "id": d(text(200), "Project id from rest_collections_list"), "name": d(text(200), "New project name") })),
        example: || json!({ "id": "proj_example", "name": "Payment API v2" }),
        seconds: 20,
        run: |a| Box::pin(project_update(a)),
    });
    add(Spec {
        name: "rest_collection_create",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Create a collection in a REST project, optionally in one of the project's environments (envId).",
        schema: || object(&["projectId", "name"], json!({
            "projectId": d(text(200), "Project id from rest_collections_list"),
            "name": d(text(200), "Name of the new collection"),
            "envId": { "type": ["string", "null"], "minLength": 1, "maxLength": 200, "description": "Environment id of the same project (rest_collections_list); omit or null for none" },
        })),
        example: || json!({ "projectId": "proj_example", "name": "orders" }),
        seconds: 20,
        run: |a| Box::pin(collection_create(a)),
    });
    add(Spec {
        name: "rest_collection_update",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Rename a REST collection and/or move it to another environment of its project (envId; null: no environment).",
        schema: || object(&["id"], json!({
            "id": d(text(200), "Collection id from rest_collections_list"),
            "name": d(text(200), "New collection name; omit to keep"),
            "envId": { "type": ["string", "null"], "minLength": 1, "maxLength": 200, "description": "Environment id to use; omit to keep, null to remove" },
        })),
        example: || json!({ "id": "col_example", "name": "orders v2" }),
        seconds: 20,
        run: |a| Box::pin(collection_update(a)),
    });
    add(Spec {
        name: "rest_request_create",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Save a new REST request in a collection. Authorization stays the page's: put a credential in with the REST page or rest_import_curl, never in a header here.",
        schema: || object(&["collectionId", "request"], json!({ "collectionId": d(text(200), "Collection id from rest_collections_list to add the request to"), "request": request_schema() })),
        example: || json!({ "collectionId": "col_example", "request": { "name": "List orders", "method": "GET", "url": "https://api.example.invalid/orders" } }),
        seconds: 20,
        run: |a| Box::pin(request_create(a)),
    });
    add(Spec {
        name: "rest_request_update",
        cap: EDIT,
        ui: "rest_store_apply",
        description: "Change fields of a saved REST request (only the fields given; null removes one). Its stored authorization is kept.",
        schema: || object(&["id", "request"], json!({ "id": d(text(200), "Saved request id from rest_collections_list"), "request": request_schema() })),
        example: || json!({ "id": "req_example", "request": { "url": "https://api.example.invalid/v2/orders" } }),
        seconds: 20,
        run: |a| Box::pin(request_update(a)),
    });
    add(Spec {
        name: "rest_import_curl",
        cap: IMPORT_CURL,
        ui: "rest_store_apply",
        description: "Save a cURL command as a new REST request in a collection, as the REST page's cURL import does. An Authorization (Bearer/Basic) or API-key header is kept by Penguin as a secret; the result never shows it.",
        schema: || object(&["collectionId", "curl"], json!({
            "collectionId": d(text(200), "Collection id from rest_collections_list to save into"),
            "curl": d(text(100_000), "A full curl command with an http(s) URL; its auth header goes to the keychain"),
            "name": d(text(200), "Name of the saved request; default: method and host"),
        })),
        example: || json!({ "collectionId": "col_example", "curl": "curl https://api.example.invalid/orders" }),
        seconds: 30,
        run: |a| Box::pin(import_curl(a)),
    });
    add(Spec {
        name: "rest_send",
        cap: SEND,
        ui: "rest_send_request",
        description: "Send one HTTP request through the Penguin app the way the REST page does. A request that needs a stored secret (secretRefs) or a collection's stored cookies (collectionId) goes through rest_send_with_secrets.",
        schema: send_schema,
        example: || json!({ "request": { "method": "GET", "url": "http://127.0.0.1:9/health" } }),
        seconds: 660,
        run: |a| Box::pin(send(a, false)),
    });
    add(Spec {
        name: "rest_send_with_secrets",
        cap: SEND_WITH_SECRETS,
        ui: "rest_send_request",
        description: "Send a REST request that carries stored secrets (secretRefs) and/or a collection's stored cookies (collectionId): the app adds them, the AI never sees them. The owner confirms the target each time unless AI permissions say otherwise.",
        schema: send_schema,
        example: || json!({ "request": { "method": "GET", "url": "http://127.0.0.1:9/me" }, "secretRefs": [{ "path": "headers.Authorization", "handleId": "rest:secret:example" }] }),
        seconds: 660,
        run: |a| Box::pin(send(a, true)),
    });
    add(Spec {
        name: "rest_collections_list",
        cap: READ,
        ui: "rest_store_load",
        description: "The REST page's projects, environments, collections, saved requests and variables (optionally one project's). Secret variables show only that they are secret.",
        schema: || object(&[], json!({ "projectId": d(text(200), "Only this project's collections, environments and requests; omit for all") })),
        example: || json!({}),
        seconds: 20,
        run: |a| Box::pin(store_list(a)),
    });
    add(Spec {
        name: "rest_history_list",
        cap: READ,
        ui: "rest_store_load",
        description: "Page through the REST page's request history (newest first), optionally one collection's. Secret-looking values are redacted.",
        schema: || object(&[], json!({
            "collectionId": d(text(200), "Only sends from this collection (id from rest_collections_list)"),
            "limit": d(paging(), "Entries per page (default 50, clamped to 1-500)"),
            "offset": d(paging(), "Entries to skip, for paging (default 0)"),
        })),
        example: || json!({ "limit": 10 }),
        seconds: 20,
        run: |a| Box::pin(history_list(a)),
    });
    add(Spec {
        name: "rest_secret_status",
        cap: READ,
        ui: "rest_resolve_secret_masked",
        description: "Whether a stored REST secret exists, and its masked form (last 4 characters). Never the value.",
        schema: || object(&["id"], json!({ "id": d(text(300), "Secret handle id (e.g. auth tokenHandleId from rest_collections_list)") })),
        example: || json!({ "id": "rest:secret:example" }),
        seconds: 20,
        run: |a| Box::pin(secret_status(a)),
    });
    add(Spec {
        name: "rest_cookies_list",
        cap: READ,
        ui: "rest_get_cookies",
        description: "The cookies a REST collection keeps (domain, name, path, expiry), values masked.",
        schema: || object(&["collectionId"], json!({ "collectionId": d(text(200), "Collection id from rest_collections_list") })),
        example: || json!({ "collectionId": "col_example" }),
        seconds: 20,
        run: |a| Box::pin(cookies_list(a)),
    });
    add(Spec {
        name: "rest_cookie_save",
        cap: COOKIES,
        ui: "rest_save_cookie",
        description: "Add or change one cookie of a REST collection.",
        schema: cookie_schema,
        example: || json!({ "collectionId": "col_example", "cookie": { "domain": "example.invalid", "name": "lang", "value": "en" } }),
        seconds: 20,
        run: |a| Box::pin(cookie_save(a)),
    });
}
