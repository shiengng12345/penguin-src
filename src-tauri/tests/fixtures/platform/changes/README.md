# fixtures/changes: what a change through the platform answers

Not a platform answer: what Penguin answers the page and the AI for a restart (and a new secret) through the platform,
per answer the stand-in platform gives (`argocd_restart` / `vault_write` through the dispatch, the answers cut from
`../argocd/` and `../errors/`). Written by Rust, never by hand:

    UPDATE_CHANGE_FIXTURE=1 cargo test --lib the_fixture_of_a_changes_answers

The test `the_fixture_of_a_changes_answers_is_what_a_change_through_the_platform_answers`
(`src/ops/platform/route_tests.rs`) fails when the file is stale. The UI's tests and the screenshot harness read it, so
the 原因 line and the per-target rows are drawn from Rust's own answers.

`answers.json`: one entry per case, `{ "ok": <answer> }` or `{ "error": <Rust's error> }`.

| Key | The platform answered | Rust answers |
|---|---|---|
| `done` | `restart.done` | `{ done: true }` |
| `partial` | `restart.partial` (2 targets: one done, one not in the app) | PARTIAL, `details.targets` with both |
| `refused` | `restart.failed-not-in-app` | FAILED, one target refused (`not_in_app`) |
| `unavailable` | `restart.failed-unavailable`, said of a Deployment | FAILED, retryable, one target refused (`unavailable`) |
| `unknown` | `status: unknown` | UNKNOWN_RESULT, the target not known, `details.resendsFirst` + `details.reason` |
| `held` | (nothing sent) the same change again with another reason | FIRST_REASON_HELD, `details.reason` = the first |
| `reasonShort` | (nothing sent) a reason of 2 characters | REASON_REQUIRED, `details` = `{ min, max, length }` |
| `createUnknown` | `status: unknown` to a new secret | UNKNOWN_RESULT, one target: its path, no kind |

A target: `{ name, kind (null for a secret), outcome: done | refused | unknown, code (the platform's word for a
refusal, else null), zh, en }`.
