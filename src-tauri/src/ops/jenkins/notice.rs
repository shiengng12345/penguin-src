//! Tells the page a Jenkins job was just built (a trigger or a rerun, from the UI or an AI tool), so an open Jenkins
//! page on that job reads its builds again at once instead of at its next idle read (30 s). Like `argo_notice`.
use serde_json::{json, Value};
use std::sync::OnceLock;

pub const EVENT: &str = "jenkins-job-changed";

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Kept at setup.
pub(crate) fn set_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// The job's full path (as `jenkins_builds` names it) when `name` starts a build, a rerun too; else `None`.
pub fn changed(name: &str, args: &Value) -> Option<String> {
    if name != "jenkins_trigger" {
        return None;
    }
    crate::ops::http::path_segments("job", args.get("job").and_then(Value::as_str)?, false).ok().map(|p| p.join("/"))
}

/// `{job, queueId}`: the page tells the build by its queue id.
pub fn emit(job: &str, answer: &Value) {
    use tauri::Emitter;
    if let Some(app) = APP.get() {
        let _ = app.emit(EVENT, json!({ "job": job, "queueId": answer.get("queueId").cloned().unwrap_or(Value::Null) }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_jenkins_trigger_names_its_job() {
        for args in [json!({ "job": "FPMS_NT/deploy", "parameters": {} }), json!({ "job": "/FPMS_NT/deploy/", "from_build": 241 })] {
            assert_eq!(changed("jenkins_trigger", &args).as_deref(), Some("FPMS_NT/deploy"), "{args}");
        }
    }

    #[test]
    fn reads_and_incomplete_calls_say_nothing() {
        let args = json!({ "job": "FPMS_NT/deploy", "build": 241 });
        for name in ["jenkins_builds", "jenkins_console", "jenkins_queue", "jenkins_abort"] {
            assert_eq!(changed(name, &args), None, "{name}");
        }
        assert_eq!(changed("jenkins_trigger", &json!({ "parameters": {} })), None);
        assert_eq!(changed("jenkins_trigger", &json!({ "job": " " })), None);
    }
}
