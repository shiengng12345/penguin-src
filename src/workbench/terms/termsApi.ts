// 使用须知's Tauri commands (src-tauri/src/terms): the window only. Rust keeps the record per Lark account in
// ~/.penguin/terms-state.json; the page asks whether the signed-in person still has to accept, and accepts.
import { invoke } from '@tauri-apps/api/core'
import { exit } from '@tauri-apps/plugin-process'

export interface TermsRecord { termsVersion: string; acceptedAt: number; name: string | null; appVersion: string }
export interface TermsView { required: boolean; termsVersion: string; record: TermsRecord | null }

export const termsStatus = (): Promise<TermsView> => invoke<TermsView>('terms_status')
export const acceptTerms = (): Promise<TermsView> => invoke<TermsView>('terms_accept')
/** 不同意，退出 Penguin: the process ends; the next start asks again. */
export const quitPenguin = (): Promise<void> => exit(0)

/** The 8 items, in order: the first 4 are 你的责任, the rest 数据去哪儿. */
export const TERMS_ITEMS = [1, 2, 3, 4, 5, 6, 7, 8] as const
