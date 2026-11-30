//! Client: saved requests, call history, gRPC-Web / Connect calls through the
//! app's HTTP proxy, and registry versions. Signed native calls and package
//! installs are in `ai_bridge::client_tools`.
use serde_json::{json, Value};

use super::{add, blocking, described as d, object, page, paging, parse, redact_secrets, str_arg, summary, text, to_json, Spec};
use crate::ai_bridge::{authorize, BridgeError};

pub(crate) const READ: crate::ai_bridge::Capability = crate::capability!(client, read, Allow);
pub(crate) const SAVE: crate::ai_bridge::Capability = crate::capability!(client, save_requests, Allow);
pub(crate) const CALL: crate::ai_bridge::Capability = crate::capability!(client, call, Allow);

const ID: usize = 200;

fn http_url(url: &str) -> Result<(), BridgeError> {
    match reqwest::Url::parse(url) {
        Ok(u) if matches!(u.scheme(), "http" | "https") && u.host_str().is_some() && u.username().is_empty() && u.password().is_none() => Ok(()),
        _ => Err(BridgeError::invalid("url must be an http(s) address without user or password")),
    }
}

async fn saved_list(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("读取 Client 保存的请求".into(), "Client".into(), "list saved requests", args.to_string())).await?;
    let query = str_arg(&args, "query").map(str::to_lowercase);
    let mut items = blocking(crate::db::db_list_saved_requests).await?;
    if let Some(q) = query {
        items.retain(|e| ["name", "methodFullName", "serviceName", "packageName", "url"].iter().any(|k| e[*k].as_str().is_some_and(|v| v.to_lowercase().contains(&q))));
    }
    items.iter_mut().for_each(redact_secrets);
    Ok(page(items, &args))
}

async fn saved_save(args: Value) -> Result<Value, BridgeError> {
    let entry = args["entry"].clone();
    let id = str_arg(&entry, "id").ok_or_else(|| BridgeError::invalid("entry.id is required"))?.to_string();
    let name = str_arg(&entry, "name").ok_or_else(|| BridgeError::invalid("entry.name is required"))?.to_string();
    if entry.to_string().len() > 1024 * 1024 {
        return Err(BridgeError::invalid("entry is larger than 1 MiB"));
    }
    authorize(&SAVE, None, None, summary(format!("保存 Client 请求 {name}"), format!("saved request {id}"), "save request", entry.to_string())).await?;
    blocking(move || crate::db::db_upsert_saved_request(entry)).await?;
    Ok(json!({ "saved": id }))
}

async fn saved_rename(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "id").unwrap_or_default().to_string();
    let name = str_arg(&args, "name").unwrap_or_default().to_string();
    authorize(&SAVE, None, None, summary(format!("重命名 Client 请求为 {name}"), format!("saved request {id}"), "rename saved request", String::new())).await?;
    let (i, n) = (id.clone(), name.clone());
    blocking(move || crate::db::db_rename_saved_request(i, n)).await?;
    Ok(json!({ "renamed": id, "name": name }))
}

async fn history_list(args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("读取 Client 调用历史".into(), "Client".into(), "list history", args.to_string())).await?;
    let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(50).clamp(1, 500);
    let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0);
    let query = str_arg(&args, "query").map(str::to_owned);
    // total: what the filter matches, so an empty page never shows the whole history's count.
    let (mut items, total) = blocking(move || Ok((crate::db::db_list_history(limit, offset, query.clone())?, crate::db::db_count_history_matching(query)?))).await?;
    items.iter_mut().for_each(redact_secrets);
    Ok(json!({ "items": items, "total": total, "limit": limit, "offset": offset }))
}

async fn history_count(_: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("统计 Client 调用历史".into(), "Client".into(), "count history", String::new())).await?;
    Ok(json!({ "total": blocking(crate::db::db_count_history).await? }))
}

async fn http_call(args: Value) -> Result<Value, BridgeError> {
    let req: crate::proxy::HttpProxyRequest = parse(json!({
        "url": args["url"],
        "method": args["method"],
        "headers": args.get("headers").cloned().unwrap_or(json!({})),
        "body": args.get("body").cloned().unwrap_or(Value::Null),
        "body_base64": args.get("bodyBase64").cloned().unwrap_or(Value::Null),
        "request_id": args.get("requestId").cloned().unwrap_or(Value::Null),
    }))?;
    http_url(&req.url)?;
    let preview = req.body.clone().unwrap_or_default();
    authorize(&CALL, None, None, summary(format!("Client 调用 {} {}", req.method, req.url), req.url.clone(), "gRPC-Web / Connect call through the app", preview)).await?;
    to_json(crate::proxy::http_proxy(req).await)
}

async fn http_abort(args: Value) -> Result<Value, BridgeError> {
    let id = str_arg(&args, "requestId").unwrap_or_default().to_string();
    authorize(&CALL, None, None, summary("取消 Client 调用".into(), id.clone(), "abort a call", String::new())).await?;
    crate::proxy::http_proxy_abort(id.clone());
    Ok(json!({ "aborted": id }))
}

async fn package_versions(args: Value) -> Result<Value, BridgeError> {
    let name = str_arg(&args, "name").unwrap_or_default().to_string();
    if !crate::ai_bridge::client_tools::valid_package_name(&name) {
        return Err(BridgeError::invalid("name must be an @snsoft/*-(grpc-web|grpc) or @snsoft/js-sdk package"));
    }
    authorize(&READ, None, None, summary(format!("查询 {name} 的版本"), "registry".into(), "list package versions", String::new())).await?;
    to_json(crate::registry_search::registry_package_versions(name).await.map_err(BridgeError::failed)?)
}

async fn package_search(_args: Value) -> Result<Value, BridgeError> {
    authorize(&READ, None, None, summary("列出 registry 上的 Client 包".into(), "registry".into(), "search packages", String::new())).await?;
    to_json(crate::registry_search::search_packages(None).await.map_err(BridgeError::failed)?)
}

pub(crate) fn register() {
    add(Spec {
        name: "client_saved_requests_list",
        cap: READ,
        ui: "db_list_saved_requests",
        description: "List the Client's saved requests (newest first), optionally filtered by name, method, service, package or URL. Secret-looking header values are redacted.",
        schema: || object(&[], json!({
            "query": d(text(200), "Case-insensitive substring of name, methodFullName, serviceName, packageName or url"),
            "limit": d(paging(), "Items per page (default 50, clamped to 1-500)"),
            "offset": d(paging(), "Items to skip, for paging (default 0)"),
        })),
        example: || json!({ "limit": 10 }),
        seconds: 20,
        run: |a| Box::pin(saved_list(a)),
    });
    add(Spec {
        name: "client_saved_request_save",
        cap: SAVE,
        ui: "db_upsert_saved_request",
        description: "Save a Client request (create, or replace the one with the same id). entry is the saved-request object the Client stores: id, name, savedAt, protocol, methodFullName, serviceName, packageName, url, and the request.",
        schema: || object(&["entry"], json!({ "entry": {
            "type": "object",
            "required": ["id", "name"],
            "description": "The saved-request object the Client stores, as client_saved_requests_list returns items",
            "properties": {
                "id": d(text(ID), "Saved request id; an existing id replaces that request"),
                "name": d(text(200), "Name shown in the Client's saved list"),
                "savedAt": { "type": "integer", "minimum": 0, "description": "Save time, unix milliseconds" },
                "protocol": { "type": "string", "enum": ["grpc-web", "grpc", "sdk", "rest"], "description": "Client protocol tab the request belongs to" },
                "methodFullName": { "type": "string", "description": "Full method name, e.g. pkg.Service/Method" },
                "serviceName": { "type": "string", "description": "Fully qualified service name" },
                "packageName": { "type": "string", "description": "@snsoft package the method comes from" },
                "url": { "type": "string", "description": "Target server address of the call" },
                "metadata": { "type": "array", "description": "Request metadata/headers as {key, value, enabled} rows", "items": { "type": "object", "properties": {
                    "key": { "type": "string", "description": "Header or metadata name" },
                    "value": { "type": "string", "description": "Header or metadata value" },
                    "enabled": { "type": "boolean", "description": "Whether the row is sent" },
                } } },
                "requestBody": { "type": "string", "description": "Request body as JSON text" },
                "transport": { "type": "string", "enum": ["grpc-web", "connect"], "description": "grpc-web wire format; default grpc-web" },
                "response": { "type": ["object", "null"], "description": "Archived response the Client shows; usually null" },
                "selectedMethod": { "type": ["object", "null"], "description": "Proto method descriptor the Client selected; may be null" },
            } } })),
        example: || json!({ "entry": { "id": "ai-example", "name": "Example", "protocol": "grpc-web" } }),
        seconds: 20,
        run: |a| Box::pin(saved_save(a)),
    });
    add(Spec {
        name: "client_saved_request_rename",
        cap: SAVE,
        ui: "db_rename_saved_request",
        description: "Rename one of the Client's saved requests.",
        schema: || object(&["id", "name"], json!({ "id": d(text(ID), "Saved request id from client_saved_requests_list"), "name": d(text(200), "New name for the saved request") })),
        example: || json!({ "id": "ai-example", "name": "Renamed" }),
        seconds: 20,
        run: |a| Box::pin(saved_rename(a)),
    });
    add(Spec {
        name: "client_history_list",
        cap: READ,
        ui: "db_list_history",
        description: "Page through the Client's call history (newest first), optionally filtered by method, service, package or URL. Secret-looking values are redacted.",
        schema: || object(&[], json!({
            "query": d(text(200), "Substring filter on method, service, package or URL"),
            "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Calls per page, newest first (default 50, max 500)" },
            "offset": d(paging(), "Calls to skip, for paging (default 0)"),
        })),
        example: || json!({ "limit": 10 }),
        seconds: 20,
        run: |a| Box::pin(history_list(a)),
    });
    add(Spec {
        name: "client_history_count",
        cap: READ,
        ui: "db_count_history",
        description: "How many calls the Client's history holds.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        seconds: 20,
        run: |a| Box::pin(history_count(a)),
    });
    add(Spec {
        name: "client_http_call",
        cap: CALL,
        ui: "http_proxy",
        description: "Make one gRPC-Web or Connect HTTP call through the Penguin app, as the Client does (no browser CORS limits). Pass requestId to be able to cancel it with client_http_abort. bodyBase64 carries binary gRPC-Web frames.",
        schema: || {
            object(
                &["url", "method"],
                json!({
                    "url": d(text(4096), "Full http(s) URL, e.g. https://host/pkg.Service/Method; no user:password"),
                    "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"], "description": "HTTP method; gRPC-Web and Connect calls use POST" },
                    "headers": { "type": "object", "additionalProperties": { "type": "string", "maxLength": 16384 }, "description": "HTTP header name to value, e.g. content-type" },
                    "body": { "type": "string", "maxLength": 10_485_760, "description": "Text request body (e.g. Connect JSON); max 10 MiB" },
                    "bodyBase64": { "type": "string", "maxLength": 14_000_000, "description": "Binary body as base64 (gRPC-Web frames); use instead of body" },
                    "requestId": d(text(ID), "Your id for this call, so client_http_abort can cancel it")
                }),
            )
        },
        example: || json!({ "url": "http://127.0.0.1:9/a.B/C", "method": "POST", "body": "{}" }),
        seconds: 90,
        run: |a| Box::pin(http_call(a)),
    });
    add(Spec {
        name: "client_http_abort",
        cap: CALL,
        ui: "http_proxy_abort",
        description: "Cancel a client_http_call that is still running, by the requestId it was given.",
        schema: || object(&["requestId"], json!({ "requestId": d(text(ID), "The requestId given to the running client_http_call") })),
        example: || json!({ "requestId": "ai-call-1" }),
        seconds: 10,
        run: |a| Box::pin(http_abort(a)),
    });
    add(Spec {
        name: "client_package_versions",
        cap: READ,
        ui: "registry_package_versions",
        description: "The versions (newest first) and the latest tag of one @snsoft package on the configured registry.",
        schema: || object(&["name"], json!({ "name": d(text(200), "Package name, e.g. @snsoft/auth-grpc-web or @snsoft/js-sdk") })),
        example: || json!({ "name": "@snsoft/demo-grpc-web" }),
        seconds: 60,
        run: |a| Box::pin(package_versions(a)),
    });
    add(Spec {
        name: "client_packages_search",
        cap: READ,
        ui: "registry_search_packages",
        description: "Every Client package (@snsoft/*-grpc-web, *-grpc, js-sdk) on the configured registry, with its latest version, as the Client's package installer lists them.",
        schema: || object(&[], json!({})),
        example: || json!({}),
        seconds: 120,
        run: |a| Box::pin(package_search(a)),
    });
}
