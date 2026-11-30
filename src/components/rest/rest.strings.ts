// The REST module's words: the `rest.*` entries of the workbench catalogs (workbench/lib/i18n/en.ts, zh.ts).
import { tOr, tn, tx, type KeysUnder } from "@/workbench/lib/i18n";

export type RestKey = KeysUnder<"rest.">;

export function rs(key: RestKey, params?: Record<string, string | number>): string {
  return tOr(`rest.${key}`, key, params);
}

export { tn as rsn, tx as rsx };
export { useLanguage as useRestLanguage } from "@/workbench/lib/i18n";
