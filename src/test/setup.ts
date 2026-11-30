import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, vi } from "vitest";

import { setAgentTasksShownForTests } from "@/workbench/agentTasks/shown";

// Penguin opens in Chinese; the UI tests are written against the English catalog, so they run in English. Imported
// in beforeAll, after the test file's vi.mock calls: a static import here would load penguin-db with the real Tauri
// invoke first, and the test's own stand-in would never reach it. Not remembered, so no app-storage write either.
beforeAll(async () => {
  const { setLanguage } = await import("@/workbench/lib/i18n");
  setLanguage("en", { remember: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// jsdom has no ResizeObserver, which @tanstack/react-virtual requires.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

// CodeMirror measures browser text ranges; jsdom supplies no layout geometry.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => ({ x:0, y:0, width:0, height:0, top:0, right:0, bottom:0, left:0, toJSON:()=>({}) }) as DOMRect;

// Agent 任务 is hidden in the app for now (agentTasks/shown.ts); its own tests still run against it.
beforeEach(() => setAgentTasksShownForTests(true));
