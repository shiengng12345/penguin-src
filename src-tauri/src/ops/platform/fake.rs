//! A stand-in platform on 127.0.0.1 for the tests (the `ops::http::mock` server underneath): it answers each path with a
//! recorded answer from `tests/fixtures/platform/<folder>/` (status, headers and body as that folder's `index.json`
//! lists them) and keeps every request (`Mock::requests`). A request without `Authorization: Bearer <TOKEN>` gets the
//! platform's 401; a path no route names gets the platform's HTML 404 page, as an unknown endpoint does.
use serde_json::Value;

use crate::ops::http::mock::{self, Mock, Resp};

/// The token the tests save and the fake expects (an obviously fake one).
pub(crate) const TOKEN: &str = "pa_test_0000";

/// One recorded answer.
#[derive(Clone)]
pub(crate) struct Fixture {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Fixture {
    pub(crate) fn resp(&self) -> Resp {
        Resp { status: self.status, headers: self.headers.clone(), body: self.body.clone(), hold: None }
    }
}

fn folder(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/platform").join(name)
}

/// `<folder>/index.json`'s entries: the list itself, or (argocd/) its `fixtures`.
fn index(name: &str) -> Vec<Value> {
    let index: Value = serde_json::from_str(&std::fs::read_to_string(folder(name).join("index.json")).unwrap()).unwrap();
    serde_json::from_value(index.get("fixtures").cloned().unwrap_or(index)).unwrap()
}

/// The entries of `<folder>/index.json` that have a status (a request body has none).
pub(crate) fn listed(name: &str) -> Vec<String> {
    index(name).iter().filter(|e| e["status"].is_u64()).map(|e| e["file"].as_str().unwrap().to_owned()).collect()
}

/// `<folder>/<file>` as the platform answered it.
pub(crate) fn fixture(name: &str, file: &str) -> Fixture {
    let index = index(name);
    let entry = index.iter().find(|e| e["file"] == file).unwrap_or_else(|| panic!("{name}/{file} is not in its index.json"));
    let kind = if file.ends_with(".html") { "text/html; charset=utf-8" } else { "application/json" };
    let mut headers = vec![("Content-Type".to_owned(), kind.to_owned())];
    for (k, v) in entry["headers"].as_object().into_iter().flatten() {
        headers.push((k.clone(), v.as_str().unwrap().to_owned()));
    }
    Fixture { status: entry["status"].as_u64().unwrap() as u16, headers, body: std::fs::read_to_string(folder(name).join(file)).unwrap() }
}

/// Query pairs a request must carry to take a route.
pub(crate) type Asked = &'static [(&'static str, &'static str)];
/// Routes that also name what a request must ask: a path, its `Asked` and its answer.
pub(crate) type Routes = Vec<(&'static str, Asked, Fixture)>;

/// Serves `routes` (a path such as `/api/v1/me`, its query aside, and its answer) to requests with `TOKEN`.
pub(crate) async fn serve(routes: Vec<(&'static str, Fixture)>) -> Mock {
    serve_asked(routes.into_iter().map(|(path, answer)| (path, &[][..], answer)).collect()).await
}

/// `serve`, each route also naming query pairs a request must carry to take it: the first route that fits answers.
pub(crate) async fn serve_asked(routes: Routes) -> Mock {
    let (rejected, unknown) = (fixture("errors", "401-invalid_token.json"), fixture("errors", "404-unknown-endpoint.html"));
    let server = mock::serve(move |req| {
        if req.header("authorization") != Some(&format!("Bearer {TOKEN}")) {
            return rejected.resp();
        }
        let (path, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
        let sent: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let fits = |asked: &[(&str, &str)]| asked.iter().all(|(key, value)| sent.iter().any(|(k, v)| k == key && v == value));
        routes.iter().find(|(p, asked, _)| *p == path && fits(asked)).map_or_else(|| unknown.resp(), |(_, _, f)| f.resp())
    })
    .await;
    // The system hands a port out again: what the limits kept about the stand-in that had it (answers for 5 s, a
    // pause after an outage) is not about this one.
    super::limit::LIMITS.forget(&super::key_of(&server.url, TOKEN));
    server
}
