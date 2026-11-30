import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { moduleLevelCalls, scanPath } from "@/workbench/lib/i18n/scanHardcoded";
import { setLanguage } from "@/workbench/lib/i18n";
import { rs, rsn } from "./rest.strings";

const REST = "src/components/rest";
const sources = readdirSync(REST).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)).map((name) => join(REST, name));

afterEach(() => setLanguage("en", { remember: false }));

describe("REST's words", () => {
  it("none hard-coded: every word a person reads is in the catalogs", () => {
    expect(scanPath(REST).map((hit) => `${hit.file}:${hit.line} ${hit.text}`)).toEqual([]);
  }, 30_000);

  it("no catalog lookup at module level, where it would never switch", () => {
    expect(sources.flatMap((file) => moduleLevelCalls(file, readFileSync(file, "utf8"))).map((hit) => `${hit.file}:${hit.line} ${hit.text}`)).toEqual([]);
  });

  it("Chinese by default, English one switch away", () => {
    setLanguage("zh", { remember: false });
    expect(rs("home.recent")).toBe("最近发过");
    expect(rs("tree.confirm_delete_collection", { name: "订单" })).toBe("删除「订单」？其中的请求也会一并删除。\n此操作无法撤销。");
    expect(rsn("rest.curl.headers", 1)).toBe("1 个 header");
    setLanguage("en", { remember: false });
    expect(rs("home.recent")).toBe("Recently sent");
    expect(rsn("rest.curl.headers", 1)).toBe("1 header");
    expect(rsn("rest.curl.headers", 2)).toBe("2 headers");
  });
});
