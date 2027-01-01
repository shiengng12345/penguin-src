// Screenshot harness (not shipped) for e2e/vault-review-shots.mjs: the real Vault review sheet (VaultSheet + VaultReview)
// in a plain headless browser, on a secret like the owner's of 2026-12-24: a field holding a 26-key object, one value in
// it changed near the end of a long line. `?theme=light|dark|penguin`, `?lang=en|zh` (English unless said), `?case=` below. Every name
// and address is made-up fixture data (example.net); nothing is saved (Save is never pressed).
import { createRoot } from "react-dom/client";
import { hydratePersistedValues } from "@/lib/app-persistence";
import { isAppTheme } from "@/lib/theme";
import { setLanguage } from "@/workbench/lib/i18n";
import { workbenchThemeAttributes } from "@/workbench/lib/theme";
import { VaultReview, VaultSheet } from "@/workbench/vault/VaultReview";
import { installOpsFixtureBackend } from "./ops-backend-fixture";
import "@/index.css";

const NAMES = ["ACCOUNT", "AUDIT", "BILLING", "CAPTCHA", "CATALOG", "CHAT", "CONFIG", "GATEWAY", "IDENTITY", "INVENTORY", "KYC", "LEDGER", "MAIL",
  "MEDIA", "NOTIFY", "ORDER", "PAYMENT", "PAYOUT", "PROFILE", "PROMO", "REPORT", "RISK", "SEARCH", "SETTLEMENT", "SMS", "WALLET"];
const ENDPOINTS = Object.fromEntries(NAMES.map((name, i) => [`${name}_SERVICE`, `https://${name.toLowerCase()}-svc.internal.example.net:8443/api/v1/${name.toLowerCase()}/rpc?timeout=${3000 + i * 10}&retries=2`]));
const BEFORE = { APP_NAME: "demo-app", LOG_LEVEL: "info", SERVICE_ENDPOINTS: ENDPOINTS, TIMEOUT_MS: 3000 };
const retries5 = (name: string): string => ENDPOINTS[name]!.replace("retries=2", "retries=5");
// `?case=`: owner (one value in the block, the default), many (four values in it), list (one host put into the middle of
// a 14-item list), entries (a list of host + port entries: one put in first, another's port changed, RECHECK-KP K2),
// deep (three changes with long key paths: at 900 px the names are cut, never the count, RECHECK-KP K7), long (the same
// with two keys over 50 characters that differ at the end, RECHECK-KP3 n1), clash (an item taken out and another put in
// at one place of a list, named [n]− and [n]+, RECHECK-KP3 n2).
const HOSTS = Array.from({ length: 14 }, (_, i) => `node-${String(i + 1).padStart(2, "0")}.cluster.internal.example.net:9092`);
const entry = (n: number, port: number) => ({ host: `node-${String(n).padStart(2, "0")}.cluster.internal.example.net`, port });
const REGIONS = { SOUTHEAST_ASIA_PRIMARY_ENDPOINT: "https://sea-1.example.net/v2", SOUTHEAST_ASIA_SECONDARY_ENDPOINT: "https://sea-2.example.net/v2", EUROPE_CENTRAL_PRIMARY_ENDPOINT: "https://euc-1.example.net/v2" };
const v3 = (regions: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(regions).map(([key, url]) => [key, url.replace("/v2", "/v3")]));
const LONG = { SOUTHEAST_ASIA_PAYMENT_GATEWAY_FALLBACK_ENDPOINT_PRIMARY: "https://sea-1.example.net/v2", SOUTHEAST_ASIA_PAYMENT_GATEWAY_FALLBACK_ENDPOINT_SECONDARY: "https://sea-2.example.net/v2", EUROPE_CENTRAL_PRIMARY_ENDPOINT: "https://euc-1.example.net/v2" };
const CASES: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
  owner: [BEFORE, { ...BEFORE, SERVICE_ENDPOINTS: { ...ENDPOINTS, PAYMENT_SERVICE: retries5("PAYMENT_SERVICE") } }],
  many: [BEFORE, { ...BEFORE, SERVICE_ENDPOINTS: { ...ENDPOINTS, ...Object.fromEntries(["PAYMENT_SERVICE", "SMS_SERVICE", "LEDGER_SERVICE", "WALLET_SERVICE"].map((name) => [name, retries5(name)])) } }],
  list: [{ APP_NAME: "demo-app", BROKERS: HOSTS, TIMEOUT_MS: 3000 }, { APP_NAME: "demo-app", BROKERS: [...HOSTS.slice(0, 6), "node-15.cluster.internal.example.net:9092", ...HOSTS.slice(6)], TIMEOUT_MS: 3000 }],
  entries: [{ APP_NAME: "demo-app", BROKERS: [1, 2, 3, 4].map((n) => entry(n, 9092)), TIMEOUT_MS: 3000 }, { APP_NAME: "demo-app", BROKERS: [entry(5, 9092), entry(1, 9092), entry(2, 9093), entry(3, 9092), entry(4, 9092)], TIMEOUT_MS: 3000 }],
  deep: [{ ...BEFORE, PAYMENT_PROVIDER_SETTINGS: { REGIONAL_ENDPOINT_OVERRIDES: REGIONS } }, { ...BEFORE, PAYMENT_PROVIDER_SETTINGS: { REGIONAL_ENDPOINT_OVERRIDES: v3(REGIONS) } }],
  long: [{ ...BEFORE, PAYMENT_PROVIDER_SETTINGS: { REGIONAL_ENDPOINT_OVERRIDES: LONG } }, { ...BEFORE, PAYMENT_PROVIDER_SETTINGS: { REGIONAL_ENDPOINT_OVERRIDES: v3(LONG) } }],
  clash: [{ APP_NAME: "demo-app", BROKERS: [HOSTS[1]!, HOSTS[6]!, HOSTS[7]!], TIMEOUT_MS: 3000 }, { APP_NAME: "demo-app", BROKERS: [HOSTS[0]!, HOSTS[1]!, HOSTS[8]!], TIMEOUT_MS: 3000 }],
};

async function mount(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get("theme") ?? "light";
  const [before, after] = CASES[params.get("case") ?? "owner"] ?? CASES.owner!;
  installOpsFixtureBackend(null);
  await hydratePersistedValues();
  setLanguage(params.get("lang") === "zh" ? "zh" : "en", { remember: false });
  if (isAppTheme(theme)) document.documentElement.setAttribute("data-theme", theme);
  // As the Vault module has it: the workbench's palette for the theme, and the layered look's surfaces.
  createRoot(document.getElementById("root")!).render(
    <div className="pg-workbench pg-layered h-screen" {...workbenchThemeAttributes(theme)}>
      <VaultSheet label="Review before saving" step="review" leaving={false} onDismiss={() => undefined}>
        <VaultReview place={{ site: "SA", env: "QAT" }} caps={null} mount="kv" path="demo/qat" before={before} after={after} baseVersion={41}
          onSaved={() => undefined} onBack={() => undefined} onDiscard={() => undefined} />
      </VaultSheet>
    </div>,
  );
}

void mount();
