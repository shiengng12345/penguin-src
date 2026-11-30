import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { CREDENTIAL_NAME } from './credentialName'

describe('CREDENTIAL_NAME', () => {
  it('is exactly the pattern of Rust credential_name', () => {
    const rust = readFileSync('src-tauri/src/ai_bridge/tools/settings.rs', 'utf8')
    const body = rust.slice(rust.indexOf('pub(crate) fn credential_name'))
    const pattern = /regex::Regex::new\(r"\(\?i\)([^"]+)"\)/.exec(body)?.[1]
    expect(pattern).toBeTruthy()
    expect(CREDENTIAL_NAME.source).toBe(pattern)
    expect(CREDENTIAL_NAME.flags).toBe('i')
  })

  it('knows the names a header or variable carries a credential under', () => {
    for (const name of ['TOKEN', 'X_SIGNATURE', 'X-Access-Key', 'X-Session-Id', 'db_pwd', 'Credential', 'HMAC_PAY_KEY', 'X_HMAC_KEY', 'DB_PASS', 'PASS', 'db.pass', 'JWT', 'BEARER_TOKEN', 'BASIC_AUTH', 'AUTH', 'X-Auth-Key']) expect(CREDENTIAL_NAME.test(name), name).toBe(true)
    for (const name of ['URL', 'HMAC_PAY_SERVICE', 'TENANT_CODE', 'Content-Type', 'AUTHOR', 'x-author-id', 'PASSPORT_NO', 'BYPASS_CACHE', 'COMPASS']) expect(CREDENTIAL_NAME.test(name), name).toBe(false)
  })
})
