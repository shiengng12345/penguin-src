/**
 * A name that holds (or names) a credential, the one rule for the whole window: the AI never sets one
 * (aiSettingsApply.ts), a literal value under one is never written to tab storage (clientTabs.ts), and a saved request
 * file leaves it out (clientRequestFile.ts). Rust's `credential_name` (src-tauri/src/ai_bridge/tools/settings.rs) is
 * the same pattern; credentialName.test.ts fails when the two differ.
 */
export const CREDENTIAL_NAME = /authorization|cookie|token|secret|passw(or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|session|signature|jwt|bearer|(^|[-_.])(pass|auth)($|[-_.])|^hmac_.+_key$|_hmac_key$/i
