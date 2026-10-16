import { expect, test } from "@playwright/test";

test("keeps empty consumer expansion visible after a populated expansion and fresh snapshot", async ({ page }) => {
  await page.goto("/e2e/subscription-table-harness.html");
  await page.getByRole("button", { name: "Expand subscription-a" }).click();
  await expect(page.getByText("owned-layout-consumer", { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Refresh snapshot" }).click();
  await page.getByRole("button", { name: "Collapse subscription-a" }).click();
  await page.getByRole("button", { name: "Expand subscription-b" }).click();
  await expect(page.getByText("No consumers attached to this subscription.", { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Collapse subscription-b" }).click();
  await page.getByRole("button", { name: "Expand subscription-a" }).click();
  await expect(page.getByText("owned-layout-consumer", { exact: true })).toBeInViewport();
});
