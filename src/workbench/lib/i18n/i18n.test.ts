import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { en } from './en'
import { getPersistedValue } from '@/lib/app-persistence'
import { LANGUAGE_STORAGE_KEY, english, readStoredLanguage, formatDate, getLanguage, languageTag, setLanguage, t, tn, tOr, tText, tx } from './index'
import { moduleLevelCalls, scanPath, scanSource, textDependentLogic } from './scanHardcoded'
import { zh } from './zh'

// The whole workbench: every word a person reads is in the catalogs.
// Prevent sleep's store and its Tauri calls too (their words reach the menu and the toasts).
const CONVERTED = ['src/workbench', 'src/lib/runtime-store.ts', 'src/lib/runtime-client.ts', 'src/hooks/useRuntime.ts']

// Deliberately English in both languages: the catalogs and their scanner.
const ENGLISH_BY_DESIGN = [
  'src/workbench/client/clientImportDoc.ts', // Copy Text: a fixed format, pasted to other people.
  'src/workbench/client/clientDocImage.ts', // Copy Image: the same document.
  'src/workbench/client/clientDiagnostics.ts', // HMAC placeholders and copy-as commands: wire words. The diagnostics report itself uses the catalogs.
  'src/workbench/client/clientDesk.ts', // Copy as cURL and the status chip: wire words.
  'src/workbench/lib/i18n/en.ts',
  'src/workbench/lib/i18n/zh.ts',
  'src/workbench/lib/i18n/scanHardcoded.ts',
  'src/workbench/lib/i18n/index.ts',
]

function sources(path: string): string[] {
  if (statSync(path).isFile()) return [path]
  return readdirSync(path).flatMap((name) => {
    const at = join(path, name)
    if (statSync(at).isDirectory()) return sources(at)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [at] : []
  })
}

const slots = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort()

describe('the catalogs', () => {
  it('have the same keys', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('have no empty text, and the same slots in both languages', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(zh[key].trim(), key).not.toBe('')
      expect(slots(zh[key]), key).toEqual(slots(en[key]))
    }
  })
})

describe('hard-coded words', () => {
  // Parses every frontend source: 6 s on a loaded gate machine (11-19), over vitest's 5 s default.
  it('none in the converted folders', () => {
    const found = CONVERTED.flatMap((path) => scanPath(path)).filter((hit) => !ENGLISH_BY_DESIGN.includes(hit.file))
    expect(found.map((hit) => `${hit.file}:${hit.line} ${hit.text}`)).toEqual([])
  }, 30_000)

  it('no t() at module level: it would never switch', () => {
    const found = CONVERTED.flatMap(sources).flatMap((file) => moduleLevelCalls(file, readFileSync(file, 'utf8')))
    expect(found.map((hit) => `${hit.file}:${hit.line} ${hit.text}`)).toEqual([])
  })

  it('no logic depends on a translated word', () => {
    const found = CONVERTED.flatMap(sources).filter((file) => !file.startsWith('src/lib/i18n/')).flatMap((file) => textDependentLogic(file, readFileSync(file, 'utf8')))
    expect(found.map((hit) => `${hit.file}:${hit.line} ${hit.text}`)).toEqual([])
  })

  it('that check catches comparisons, selectors, keys, data fields and mangled names', () => {
    const hits = textDependentLogic('a.ts', `
      if (action.label === 'Disable') go()
      if (name === t('common.close')) go()
      if (t('common.close').includes(word)) go()
      root.querySelector('button[aria-label^="Close"]')
      const code = 'NETWORK_ERROR()'
      const row = { value: t('common.close') }
      const picked = table[t('common.close')]
      if (typeof value.title === 'string' || event.key === 'Escape' || action.id === 'reset') go()
      const fine = { label: t('common.close') }
    `)
    expect(hits).toHaveLength(7)
  })

  it('the scanner catches text, attributes, ternaries and notifications, and leaves code alone', () => {
    const hits = scanSource('a.tsx', `
      const a = <p title="Save it" className="h-4 w-4">Hello there</p>
      const b = <p>{busy ? 'Saving' : t('common.close')}</p>
      notify('error', 'It failed.')
      const c = cn('h-4 w-4', kind === 'Admin' && 'text-sm')
      const d = <p title="Keep" /> // i18n-ignore
    `).map((hit) => hit.text)
    expect(hits).toEqual(['Save it', 'Hello there', 'Saving', 'It failed.'])
  })
})

describe('switching', () => {
  afterEach(() => setLanguage('en'))

  it('the chosen language wins; never chosen, the system language; unreadable storage is Chinese', () => {
    expect(readStoredLanguage(() => null, 'zh-CN')).toBe('zh')
    expect(readStoredLanguage(() => null, 'en-US')).toBe('zh') // never chosen: Chinese even on an English Mac
    expect(readStoredLanguage(() => null, '')).toBe('zh')
    expect(readStoredLanguage(() => 'zh', 'en-US')).toBe('zh')
    expect(readStoredLanguage(() => 'fr', 'zh-Hans')).toBe('zh')
    expect(readStoredLanguage(() => 'en', 'zh-CN')).toBe('en')
    expect(readStoredLanguage(() => { throw new Error('SecurityError') }, 'en-US')).toBe('zh')
  })

  it('follows the choice at once (the tests run in English: src/test/setup.ts)', () => {
    expect(getLanguage()).toBe('en')
    expect(t('common.close')).toBe('Close')
    setLanguage('zh')
    expect(t('common.close')).toBe('关闭')
  })

  it('fills slots and counts', () => {
    expect(t('table.ofTotal', { total: 3 })).toBe('of 3')
    expect(tn('shell.unreadErrors', 1)).toBe('1 new error since you last looked')
    expect(tn('shell.unreadErrors', 2)).toBe('2 new errors since you last looked')
    setLanguage('zh')
    expect(tn('shell.unreadErrors', 1)).toBe('自上次查看后新增 1 个错误')
  })

  it('a counted English text says one thing for 1 and another for more; Chinese says the same for both (final review U6)', () => {
    const cases: Array<[Parameters<typeof tn>[0], string, string]> = [
      ['ops.vault.items_n', '1 item', '2 items'],
      ['ops.creds.plat_saved_n', 'Saved; 1 platform environment read', 'Saved; 2 platform environments read'],
      ['ops.creds.route_n_no_direct', '1 has no direct connection', '2 have no direct connection'],
      ['ops.creds.plat_envs_show', 'Show this one', 'Show these 2'],
      ['ops.time.days', '1 day ago', '2 days ago'],
      ['ops.argo.map.band_ok_all', '1 pod healthy', '2 pods healthy'],
      ['ops.argo.map.band_busy_all', '1 pod starting', '2 pods starting'],
    ]
    for (const [key, one, more] of cases) {
      expect(tn(key, 1)).toBe(one)
      expect(tn(key, 2)).toBe(more)
    }
    setLanguage('zh')
    expect(tn('ops.creds.route_n_no_direct', 1)).toBe('1 项未添加直连')
    expect(tn('ops.vault.items_n', 1)).toBe('1 项')
    for (const [key] of cases) expect(tn(key, 1).replace('1', '2')).toBe(tn(key, 2))
  })

  it('no English text holds Chinese characters or 「」, except the Lark app\'s own name (final review C14)', () => {
    const cjk = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/
    expect(Object.entries(en).filter(([, text]) => cjk.test(text.replaceAll('企鹅APP', ''))).map(([key]) => key)).toEqual([])
  })

  it('a source word falls back to the source text', () => {
    expect(tOr('status.NEVER_HEARD_OF_IT', 'NEVER HEARD OF IT')).toBe('NEVER HEARD OF IT')
    setLanguage('zh')
    expect(tOr('status.ACTIVE', 'ACTIVE')).toBe('正常')
  })

  it('a kept message follows the language; anything else stays as it is', () => {
    const kept = english('common.dismiss')
    setLanguage('zh')
    expect(kept).toBe('Dismiss')
    expect(tText(kept)).toBe('关闭')
    expect(tText('source words')).toBe('source words')
  })

  it('puts elements where the language wants them', () => {
    const element = tx('kit.backTo', { name: 'Topics' })
    expect((element.props as { children: unknown[] }).children).toEqual(['Back to ', 'Topics', ''])
  })

  it('dates follow the language, in the same time zone', () => {
    const date = new Date(2026, 10, 1, 9, 41)
    const options = { month: 'short', day: 'numeric' } as const
    expect(formatDate(date, options)).toBe('Nov 1')
    setLanguage('zh')
    expect(formatDate(date, options)).toBe('11月1日')
  })

  it('is remembered in Penguin\'s app storage under a penguin key, and the container gets its tag', () => {
    expect(LANGUAGE_STORAGE_KEY.startsWith('penguin.')).toBe(true)
    setLanguage('zh')
    expect(getPersistedValue(LANGUAGE_STORAGE_KEY)).toBe('zh')
    expect(languageTag()).toBe('zh-CN')
    setLanguage('en')
    expect(getPersistedValue(LANGUAGE_STORAGE_KEY)).toBe('en')
    expect(languageTag()).toBe('en')
  })

  it('never writes the document\'s own language (the legacy modules keep it)', () => {
    const before = document.documentElement.lang
    setLanguage('zh')
    expect(document.documentElement.lang).toBe(before)
  })
})

describe('settings sentences match what the app does', () => {
  it('the appearance help names every theme there is, and no more', async () => {
    const { THEMES } = await import('@/lib/theme')
    expect(THEMES.map((theme) => theme.id)).toEqual(['dark', 'light', 'penguin'])
    expect(zh['settingsPage.appearance.theme_help']).toContain('三种')
    expect(en['settingsPage.appearance.theme_help']).toMatch(/^Light, dark and Penguin/)
  })

  it('deleting a site or environment warns that its Vault / Argo CD credentials and AI permissions go too, for good', () => {
    for (const key of ['settingsPage.sites.delete_site_hint', 'settingsPage.sites.delete_env_hint'] as const) {
      expect(zh[key]).toMatch(/Vault \/ Argo CD 凭据.*AI 权限设置.*不能恢复/)
      expect(en[key]).toMatch(/Vault \/ Argo CD credentials.*AI permission settings.*cannot be undone/)
    }
  })
})

describe('one state, one word on both Settings pages', () => {
  it('站点与环境 and 连接与凭据 say a Vault / Argo CD check the same way, and the secret is 令牌 in Chinese', () => {
    for (const [cell, status] of [['ok', 'ok'], ['sase', 'sase_off'], ['rejected', 'credentials_rejected'], ['unreachable', 'unreachable'], ['error', 'error']] as const) {
      expect(zh[`ops.creds.cell_${cell}`], cell).toBe(zh[`settingsPage.status.${status}`])
    }
    expect(zh['ops.creds.token']).toBe('令牌')
    for (const key of Object.keys(zh).filter((one) => one.startsWith('ops.creds.') || one.startsWith('settingsPage.connections.'))) {
      expect(zh[key as keyof typeof zh], key).not.toMatch(/token/i)
    }
  })

  it('the signing dialog asks in plain words, never about how the key is stored', () => {
    expect(zh['hmac.choosePlace']).not.toContain('一个值')
  })
})

describe('no fixed environment names', () => {
  it('the missing-keys lead names only the configured place, never PROD', () => {
    expect(zh['ops.compare.copy_missing']).not.toMatch(/PROD/i)
    expect(en['ops.compare.copy_missing']).not.toMatch(/PROD/i)
  })
})
