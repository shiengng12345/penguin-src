// The REST page's open request tabs (2026-11-29): kept in the REST store (`tabs`, so they come back after a restart),
// pinned ones first. A tab is only a request's id; its edits are the request (or draft) itself, its answer is the
// response slot keyed by that id, and its scroll is kept here for the session.
import { useLayoutEffect, type RefObject } from "react";

export type RestTab = { id: string; pinned?: boolean };

const pinnedFirst = (tabs: RestTab[]): RestTab[] => [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)];

/** The tabs to draw: pinned first, only those whose request (or draft) is still there, then any unsaved draft
 *  without a tab yet (one kept from before tabs). */
export function shownTabs(tabs: RestTab[], exists: (id: string) => boolean, draftIds: string[]): RestTab[] {
  const kept = pinnedFirst(tabs.filter((t) => exists(t.id)));
  const have = new Set(kept.map((t) => t.id));
  return [...kept, ...draftIds.filter((id) => !have.has(id)).map((id) => ({ id }))];
}

export function openTab(tabs: RestTab[], id: string): RestTab[] {
  return tabs.some((t) => t.id === id) ? tabs : [...tabs, { id }];
}

/** The tab shown after `closed` closes: the same one, or when `closed` was shown, its right neighbour, else its left,
 *  else none (首页). */
export function afterClose(tabs: RestTab[], closed: string, active: string | null): string | null {
  if (active !== closed) return active;
  const at = tabs.findIndex((t) => t.id === closed);
  return tabs[at + 1]?.id ?? tabs[at - 1]?.id ?? null;
}

export function togglePin(tabs: RestTab[], id: string): RestTab[] {
  return pinnedFirst(tabs.map((t) => (t.id !== id ? t : t.pinned ? { id: t.id } : { id: t.id, pinned: true })));
}

/** Drag and drop: `id` goes before `before` (null: last), then pinned ones go first again. */
export function moveTab(tabs: RestTab[], id: string, before: string | null): RestTab[] {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || id === before) return tabs;
  const rest = tabs.filter((t) => t.id !== id);
  const at = before === null ? rest.length : rest.findIndex((t) => t.id === before);
  if (at < 0) return tabs;
  return pinnedFirst([...rest.slice(0, at), tab, ...rest.slice(at)]);
}

// ---- Scroll, per tab, for the session ----
type Spot = { path: number[]; top: number; left: number };
const scrolls = new Map<string, Spot[]>();

const pathOf = (root: Element, el: Element): number[] | null => {
  const path: number[] = [];
  for (let node: Element | null = el; node && node !== root; node = node.parentElement) {
    if (!node.parentElement) return null;
    path.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
  }
  return path;
};
const atPath = (root: Element, path: number[]): Element | null =>
  path.reduce<Element | null>((node, i) => node?.children[i] ?? null, root);

/** Remembers where each scrolled box inside `ref` was for tab `id`, and puts it back when the tab is shown again. */
export function useKeptScroll(ref: RefObject<HTMLElement | null>, id: string): void {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const restore = () => {
      for (const spot of scrolls.get(id) ?? []) {
        const el = atPath(root, spot.path);
        if (el) { el.scrollTop = spot.top; el.scrollLeft = spot.left; }
      }
    };
    restore();
    // A long answer is drawn a moment later (highlighting): once more then.
    const frame = window.requestAnimationFrame(restore);
    const seen = new Map<Element, { top: number; left: number }>();
    const onScroll = (e: Event) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el) seen.set(el, { top: el.scrollTop, left: el.scrollLeft });
    };
    root.addEventListener("scroll", onScroll, true);
    return () => {
      window.cancelAnimationFrame(frame);
      root.removeEventListener("scroll", onScroll, true);
      const spots = new Map((scrolls.get(id) ?? []).map((s) => [s.path.join("."), s]));
      for (const [el, at] of seen) {
        const path = pathOf(root, el);
        if (path) spots.set(path.join("."), { path, ...at });
      }
      scrolls.set(id, [...spots.values()]);
    };
  }, [ref, id]);
}
