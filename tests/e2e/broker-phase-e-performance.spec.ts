import { expect, type Page, test } from "@playwright/test";
import { start,nav,explorer,queryReady,orders } from "./broker-workspace-helpers";

type TrendReport = {
  schemaVersion: "phase-e-v1";
  phase: "E";
  stage: "E1";
  environment: "chromium-stub";
  claimClass: "trend";
  status: "pass";
  command: string;
  result: {
    samplesMs: Record<string, number[]>;
    longTasksMs: number[];
  };
  limitations: string[];
};

async function openTopics(page:Page){await explorer(page);return page.getByRole("treeitem",{name:"orders",exact:true});}

async function elapsed(page: Page, action: () => Promise<void>) {
  const started = await page.evaluate(() => performance.now());
  await action();
  const ended = await page.evaluate(() => performance.now());
  return ended - started;
}

test.describe("Phase E browser trend evidence", () => {
  test("measures navigation and cached detail trends without promoting Chromium to native", async ({ page }, testInfo) => {
    await start(page);await explorer(page);

    const samplesMs: Record<string, number[]> = {
      connectionsToTopics: [],
      cachedTopicDetailRevisit: [],
      cachedTopicSearch: [],
      developerNavigation: [],
    };

    for (let iteration = 0; iteration < 3; iteration += 1) {
      await nav(page,"Connections").click();
      samplesMs.connectionsToTopics.push(
        await elapsed(page, async () => {
          await nav(page,"Explorer").click();
          await queryReady(page,1000,"");
        }),
      );
    }

    const ordersRow = await openTopics(page);
    const topicSearch = page.getByRole("searchbox", { name: "Search topics" });
    for (let iteration = 0; iteration < 3; iteration += 1) {
      samplesMs.cachedTopicSearch.push(
        await elapsed(page, async () => {
          await topicSearch.fill("persistent://public/default/orders");
          await queryReady(page,1,orders);
          await topicSearch.fill("");
          await queryReady(page,1000,"");
        }),
      );
    }

    for (let iteration = 0; iteration < 3; iteration += 1) {
      samplesMs.cachedTopicDetailRevisit.push(
        await elapsed(page, async () => {
          await ordersRow.press("Enter");
          await expect(page.getByRole("tabpanel", { name:orders,exact:true })).toBeVisible();
          await page.getByRole("button", { name: `Close ${orders}`,exact:true }).click();
          await expect(page.getByRole("tabpanel", { name:orders,exact:true })).toHaveCount(0);
        }),
      );
    }

    samplesMs.developerNavigation.push(
      await elapsed(page, async () => {
        await nav(page,"Diagnostics").click();
        await expect(page.getByRole("heading", { name: "Diagnostics",exact:true })).toBeVisible();
      }),
    );

    const longTasksMs = await page.evaluate(() =>
      performance
        .getEntriesByType("longtask")
        .map((entry) => entry.duration)
        .filter((duration) => Number.isFinite(duration)),
    );
    const report: TrendReport = {
      schemaVersion: "phase-e-v1",
      phase: "E",
      stage: "E1",
      environment: "chromium-stub",
      claimClass: "trend",
      status: "pass",
      command: "rtk pnpm test:e2e -- tests/e2e/broker-phase-e-performance.spec.ts",
      result: { samplesMs, longTasksMs },
      limitations: [
        "Retained workspace v2: actual namespace/query/page completion replaces old remount selection timing.",
        "This is headless Chromium with the in-memory Tauri IPC harness, not a native Tauri WebView measurement.",
        "The harness does not measure Pulsar Admin REST latency, broker load, payload size, Windows runtime, or external Pulsar behavior.",
        "These trend samples cannot satisfy the native §15.7 reference-performance budgets.",
      ],
    };
    await testInfo.attach("phase-e-browser-trend.json", {
      body: JSON.stringify(report, null, 2),
      contentType: "application/json",
    });

    expect(samplesMs.connectionsToTopics).toHaveLength(3);
    expect(samplesMs.cachedTopicSearch).toHaveLength(3);
    expect(samplesMs.cachedTopicDetailRevisit).toHaveLength(3);
    expect(samplesMs.developerNavigation).toHaveLength(1);
    expect(samplesMs.connectionsToTopics.every((sample) => Number.isFinite(sample) && sample >= 0)).toBe(true);
    expect(samplesMs.cachedTopicDetailRevisit.every((sample) => Number.isFinite(sample) && sample >= 0)).toBe(true);
    expect(samplesMs.cachedTopicSearch.every((sample) => Number.isFinite(sample) && sample >= 0)).toBe(true);
  });
});
