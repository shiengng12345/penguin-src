# fixtures/me: answers of `GET /api/v1/me`

Header of every request: `Authorization: Bearer <token>` (tests use `pa_test_0000`). `/me` takes no query.

All names are made up and used the same way everywhere: sites `alpha`, `beta`; projects `alpha-shop`, `alpha-pay`, `beta-shop`; envs `qat`, `uat`, `ext` (`ext` plays the environment the platform only lets you view: the NAME means nothing, product code must never look at it); host `platform.example.net`; mounts `kv-main/` (KV v2), `kv-team/` (KV v2), `kv-old/` (KV v1), `shared/`; secrets `team/app-config`, `team/app-config-new`, `team/missing`, `team/old-deleted`; app `demo-app` with workloads `web`; person `sam@example.net`; `audit_id` values are counters. Secret values are dummy text. No token appears.
Keys are in alphabetical order because the platform sends them so (every raw body captured is sorted).

- **EXACT**: field names, types and nesting as captured on 2026-12-22 (values renamed).
- **RECONSTRUCTED**: only a summary of the answer was captured, or only the guide describes it. The note says what is assumed.

`index.json` holds the same table for a fake server (method, path, query, status, headers, file).

| File | Request | HTTP | Headers | Kind | Cut from | Note |
|---|---|---|---|---|---|---|
| `me-write-token.json` | `GET /api/v1/me` | 200 | — | EXACT | inputs/retest/ev-me.json (out.rest + out.role), scopes cut from 14 to one of each feature set seen | A token that may change things (can_write true). Captured 2026-12-22T06:05:52Z: 1 hour before expires_at, expires_in_days is 0. Scopes: full with sync (8), full (7), view-only (4), one system only (argocd_read / vault_read), empty. `user` really holds more keys than `role` (the capture kept only role); `token.last4` probably exists (the capture script deletes it) but was never captured. |
| `me-view-token.json` | `GET /api/v1/me` | 200 | — | RECONSTRUCTED | inputs/retest/api-docs-today.txt sections 1 and 3 (write features exist only with Allow changes); shape from ev-me.json | A token that may only view (can_write false). NEVER OBSERVED: the 12-22 token had Allow changes. Assumes no scope lists argocd_restart / argocd_sync / argocd_pod_delete / vault_edit, and that quota.write_per_min_left is still present. expires_in_days 29 assumes it is rounded down (only 0 for a 1-hour token was seen). |
| `me-vault-only-token.json` | `GET /api/v1/me` | 200 | — | RECONSTRUCTED | inputs/retest/api-docs-today.txt section 1 (Can use: ArgoCD, Endpoints, Vault, at least one); shape from ev-me.json | A token created for Vault only (token.features has no argocd). NEVER OBSERVED. Assumes the scopes then list no argocd_* feature. |
| `me-extra-keys.json` | `GET /api/v1/me` | 200 | — | RECONSTRUCTED | ev-me.json plus keys the capture removed (j-me.js lines 2-3: `user` except role, `token.last4`) and keys named only in the guide | For tolerant parsing: keys Penguin has not seen must be ignored, not fatal. Holds token.last4, more user keys, a feature name from the guide never seen (endpoints_read, argocd_pod_delete), token feature `endpoints`, and one invented future key (`future_field`) at each level. |
