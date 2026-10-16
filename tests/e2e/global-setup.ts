import { chromium } from "@playwright/test";

const HARNESS_URL = "http://127.0.0.1:1430/e2e/broker-panel-harness.html";
const MODULE_URL = "http://127.0.0.1:1430/e2e/broker-panel-harness.tsx";
const SETUP_DEADLINE_MS = 120_000;
const FETCH_TIMEOUT_MS = 10_000;
const BROWSER_LAUNCH_TIMEOUT_MS = 20_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const SELECTOR_TIMEOUT_MS = 5_000;

async function fetchReady(url: string): Promise<void> {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`E2E_VITE_WARMUP_FAILED: ${url} returned HTTP ${response.status}`);
  }
  await response.arrayBuffer();
}

async function assertBrowserEntrypoint(): Promise<void> {
  const browser = await chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS });
  try {
    const page = await browser.newPage();
    await page.goto(HARNESS_URL, {
      waitUntil: "domcontentloaded",
      timeout: NAVIGATION_TIMEOUT_MS,
    });
    await page.getByRole("button", { name: "Dashboard", exact: true }).waitFor({state:"visible",timeout:SELECTOR_TIMEOUT_MS});
    const selector=page.getByRole("combobox",{name:"Active Broker connection"});
    await selector.waitFor({state:"visible",timeout:SELECTOR_TIMEOUT_MS});
    // Genuine connection actions prove hydration, event handling and completed
    // application reads. A static Dashboard label alone cannot pass warmup.
    await selector.selectOption("");
    await page.getByRole("button",{name:"Connections",exact:true}).waitFor({state:"visible",timeout:SELECTOR_TIMEOUT_MS});
    await selector.selectOption("e2e-connection");
    await page.getByRole("button",{name:"Dashboard",exact:true}).click({timeout:SELECTOR_TIMEOUT_MS});
    await page.waitForFunction(()=>window.__BROKER_E2E__.calls.some(call=>call.command==="broker_get_overview") && document.querySelector('.broker-coverage')?.textContent?.includes('1000'),{},{timeout:SELECTOR_TIMEOUT_MS});

  } finally {
    // Preserve the original readiness failure if Chromium itself is already
    // shutting down or reports a close error.
    await browser.close().catch(() => undefined);
  }
}

export default async function globalSetup(): Promise<void> {
  const deadline = Date.now() + SETUP_DEADLINE_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      // Playwright's webServer URL only proves that Vite is listening. These
      // bounded probes and the isolated browser entrypoint prove that the
      // actual TSX graph is transformable before the suite starts.
      await fetchReady(HARNESS_URL);
      await fetchReady(MODULE_URL);
      await assertBrowserEntrypoint();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(
    `E2E_VITE_WARMUP_TIMEOUT: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}
