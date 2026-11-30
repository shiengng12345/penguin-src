//! Tells the page an Argo CD app was just changed (a sync, rollback or restart, from the UI or an AI tool), so an
//! open Argo page for that site·env·app reads it again by itself.
use serde_json::{json, Value};
use std::sync::OnceLock;

pub const EVENT: &str = "argo-app-changed";

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Kept at setup.
pub(crate) fn set_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// `{site, env, app}` when `name` is an Argo CD write, else `None`.
pub fn changed(name: &str, args: &Value) -> Option<Value> {
    if !matches!(name, "argocd_sync" | "argocd_sync_resource" | "argocd_restart" | "argocd_restart_pod" | "argocd_rollback") {
        return None;
    }
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
    Some(json!({ "site": s("site")?, "env": s("env")?, "app": s("app")? }))
}

pub fn emit(payload: Value) {
    use tauri::Emitter;
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, payload);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_argo_write_names_its_app() {
        let args = json!({ "site": "CP", "env": "QAT", "app": "auth", "kind": "Deployment" });
        for name in ["argocd_sync", "argocd_sync_resource", "argocd_restart", "argocd_restart_pod", "argocd_rollback"] {
            assert_eq!(changed(name, &args), Some(json!({ "site": "CP", "env": "QAT", "app": "auth" })), "{name}");
        }
    }

    #[test]
    fn reads_and_incomplete_calls_say_nothing() {
        let args = json!({ "site": "CP", "env": "QAT", "app": "auth" });
        assert_eq!(changed("argocd_app", &args), None);
        assert_eq!(changed("argocd_restart", &json!({ "site": "CP", "env": "QAT" })), None);
        assert_eq!(changed("argocd_sync", &json!({ "site": "CP", "env": " ", "app": "auth" })), None);
    }
}
