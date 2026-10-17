import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(path.resolve(__dirname, "../console.css"), "utf8");

function block(marker: string): Record<string, string> {
  const start = css.indexOf(marker);
  expect(start, `missing ${marker}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--bc-[a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["--bc-bg", "--bc-panel", "--bc-raised"] as const;
const STATE_COLOURS = ["--bc-green", "--bc-red", "--bc-amber", "--bc-grey"] as const;

// Every text colour the stylesheet puts on a surface (>= 4.5:1).
const TEXT_PAIRS: [string, string][] = [
  // body text, labels, popovers, select options, drawer, nav hover
  ...SURFACES.map((bg): [string, string] => ["--bc-text", bg]),
  ["--bc-text", "--bc-selected"], // active nav item, active select option
  // muted: section labels, env chip, nav items, infotip trigger, select option hints, unavailable values
  ...SURFACES.map((bg): [string, string] => ["--bc-muted", bg]),
  ["--bc-muted", "--bc-selected"], // hint text inside the active select option
  // brand text: blue badges, links
  ...SURFACES.map((bg): [string, string] => ["--bc-brand", bg]),
  ["--bc-brand", "--bc-selected"],
  ["--bc-on-brand", "--bc-brand"], // primary button
  // status badges and lock/env chips draw their state colour as text
  ...STATE_COLOURS.flatMap((fg) => SURFACES.map((bg): [string, string] => [fg, bg])),
  ...STATE_COLOURS.map((fg): [string, string] => [fg, "--bc-selected"]),
  // top-bar status glyphs are 12px text: ok/allowed green, failed red, locked/stale amber, unknown grey,
  // on the panel (top bar) and raised (hover/expanded) surfaces; covered by the STATE_COLOURS x SURFACES pairs above.
];

// Non-text glyphs (status dots, focus ring, badge borders) need >= 3:1.
const GLYPH_PAIRS: [string, string][] = [
  // control outlines (buttons, select trigger/list, inputs, env chip) and the selected-row cue
  ...SURFACES.map((bg): [string, string] => ["--bc-control-border", bg]),
  // focus ring colour on each filled background it can appear on
  ["--bc-on-brand", "--bc-brand"], // primary button ring
  ...[0, 1, 2, 3, 4].map((i): [string, string] => ["--bc-text", `--bc-ramp-${i}`]), // ramp cell ring
  ["--bc-brand", "--bc-selected"], // 2px inset brand bar on selected rows/nav/options
  ...["--bc-brand", ...STATE_COLOURS].flatMap((fg) => [...SURFACES, "--bc-selected"].map((bg): [string, string] => [fg, bg])),
];

describe("console tokens (spec section 5)", () => {
  const dark = block(".broker-console {");
  const light = block(':is([data-theme="light"]');

  it("uses the spec's dark values and one brand hue in both themes", () => {
    expect(dark).toMatchObject({ "--bc-bg": "#15191F", "--bc-panel": "#1C222B", "--bc-raised": "#212833", "--bc-line": "#303946", "--bc-text": "#E6EDF3", "--bc-muted": "#8B97A6", "--bc-brand": "#4C8DFF" });
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((o) => parseInt(hex.slice(o, o + 2), 16) / 255);
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    expect(Math.abs(hue(dark["--bc-brand"]) - hue(light["--bc-brand"]))).toBeLessThan(6);
    for (const palette of [dark, light]) expect(Object.keys(palette)).toEqual(expect.arrayContaining(["--bc-selected", "--bc-on-brand", "--bc-ramp-0", "--bc-ramp-4"]));
  });

  it.each([["dark", dark], ["light", light]] as const)("meets 4.5:1 for every text role in the %s palette", (_name, palette) => {
    for (const [fg, bg] of TEXT_PAIRS) {
      expect(palette[fg], `${fg} defined`).toBeDefined();
      expect(palette[bg], `${bg} defined`).toBeDefined();
      expect(contrast(palette[fg], palette[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each([["dark", dark], ["light", light]] as const)("meets 3:1 for every non-text glyph in the %s palette", (_name, palette) => {
    for (const [fg, bg] of GLYPH_PAIRS) {
      expect(contrast(palette[fg], palette[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each([["dark", dark], ["light", light]] as const)("keeps text readable on every ramp step and the ramp monotonic in the %s palette", (_name, palette) => {
    const steps = [0, 1, 2, 3, 4].map((i) => palette[`--bc-ramp-${i}`]);
    for (const step of steps) expect(contrast(palette["--bc-text"], step), `text on ${step}`).toBeGreaterThanOrEqual(4.5);
    const distance = steps.map((s) => Math.abs(luminance(s) - luminance(steps[0])));
    for (let i = 1; i < distance.length; i++) expect(distance[i], `ramp step ${i}`).toBeGreaterThan(distance[i - 1]);
  });

  it("maps every light Penguin theme to the light roles with no unmeasured override", () => {
    const selector = css.slice(css.indexOf(':is([data-theme="light"]'), css.indexOf("{", css.indexOf(':is([data-theme="light"]')));
    for (const theme of ["light", "penguin", "duck", "cat", "black-cat", "hamster", "rabbit"]) expect(selector).toContain(`[data-theme="${theme}"]`);
    // Mascot themes must not override a measured role with an unmeasured mix,
    // and no other rule may redefine a colour token.
    expect(css).not.toMatch(/color-mix/);
    const colourDefinitions = [...css.matchAll(/--bc-[a-z0-9-]+:\s*#[0-9A-Fa-f]{6}/g)];
    expect(colourDefinitions).toHaveLength(Object.keys(dark).length * 2);
  });

  it("switches the focus ring colour on filled controls", () => {
    expect(css).toMatch(/\.bc-button\[data-variant="primary"\]:focus-visible\s*\{\s*outline-color:\s*var\(--bc-on-brand\)/);
    expect(css).toMatch(/\.bc-ramp-cell:focus-visible\s*\{\s*outline-color:\s*var\(--bc-text\)/);
  });

  it("sets the spec density and layout metrics", () => {
    expect(css).toMatch(/--bc-row:\s*36px/);
    expect(css).toMatch(/data-density="comfortable"\][^{]*\{[^}]*--bc-row:\s*44px/);
    expect(css).toMatch(/--bc-topbar:\s*48px/);
    expect(css).toMatch(/--bc-nav:\s*176px/);
    expect(css).toMatch(/--bc-nav:\s*56px/);
    expect(css).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});
