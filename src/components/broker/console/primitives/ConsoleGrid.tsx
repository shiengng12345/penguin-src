import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer, type Rect } from "@tanstack/react-virtual";
import { observeRectWithFallback } from "@/lib/virtual-rect";
import { InfoTip } from "./InfoTip";

export interface GridColumn<T> { id: string; label: string; width: string; align?: "left" | "right"; sortKey?: string; info?: string; render(row: T): ReactNode }

// Used only while the scroller measures 0x0 (jsdom, a collapsed container); see lib/virtual-rect.ts.
const FALLBACK_RECT: Rect = { width: 1200, height: 720 };
const observeRect = observeRectWithFallback(FALLBACK_RECT);
// A control inside a row acts on its own; only the row itself opens the topic (review 1d I1).
const CONTROLS = "button, a, input, select, textarea";
const INNER_CONTROL = `${CONTROLS}, [role="note"]`;

const HEAD_HEIGHT = 32;
const KEYBOARD_HINT = "Arrow keys move between rows; Right arrow reaches a row's controls";
/** The smallest width a column can take ("84px", "minmax(240px, 2.4fr)"), so the table can scroll sideways as one piece. */
const minWidthOf = (width: string) => Number(/(\d+(?:\.\d+)?)px/.exec(width)?.[1] ?? 0);

/** A virtualised, sortable console table (spec §4.1): `role="table"` with
 *  sortable column headers (`aria-sort`) and body rows that Enter or Space
 *  activates, or a click on the row itself.
 *
 *  Keyboard model (Ruling D18): the body is ONE tab stop (roving tabindex: the
 *  active row has tabIndex 0, the rest -1). ArrowUp/Down, Home/End and
 *  PageUp/PageDown move the active row and scroll it into view; the active row
 *  is always mounted (rangeExtractor), so focus never falls to the body when
 *  the list scrolls. A row's own controls (favourite star, ⓘ) are taken out of
 *  the tab order (tabindex -1, set after each render) and are reached with
 *  ArrowRight from the row; ArrowRight/ArrowLeft move between them and
 *  ArrowLeft from the first one returns to the row. Header and rows share one
 *  scroll container, so sideways scrolling moves them together. */
export function ConsoleGrid<T>({ label, columns, rows, rowKey, rowHeight, sort, onSort, onActivate, empty }: {
  label: string; columns: GridColumn<T>[]; rows: T[]; rowKey(row: T): string; rowHeight: number;
  sort?: { key: string; direction: "asc" | "desc" }; onSort?(key: string): void; onActivate(row: T): void; empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  // The active row is tracked by key, so a sort or filter keeps focus and the tab stop on the same row.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const found = activeKey === null ? -1 : rows.findIndex((row) => rowKey(row) === activeKey);
  const active = found >= 0 ? found : 0;
  const focusPending = useRef(false);
  const virtualizer = useVirtualizer({
    count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => rowHeight, overscan: 12, scrollMargin: HEAD_HEIGHT, scrollPaddingStart: HEAD_HEIGHT,
    getItemKey: (index) => rowKey(rows[index]), observeElementRect: observeRect, initialRect: FALLBACK_RECT,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      return rows.length > 0 && !indexes.includes(active) ? [...indexes, active].sort((a, b) => a - b) : indexes;
    },
  });
  const items = virtualizer.getVirtualItems();
  const template = columns.map((column) => column.width).join(" ");
  const minWidth = columns.reduce((sum, column) => sum + minWidthOf(column.width), 0);

  useLayoutEffect(() => {
    scroller.current?.querySelectorAll<HTMLElement>(".bc-grid-row :is(button, a, input, select, textarea)").forEach((control) => { control.tabIndex = -1; });
  });
  useEffect(() => {
    if (!focusPending.current) return;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (row) { focusPending.current = false; row.focus(); }
  });

  const moveTo = (index: number) => {
    const next = Math.min(Math.max(index, 0), rows.length - 1);
    focusPending.current = true;
    setActiveKey(rowKey(rows[next]));
    virtualizer.scrollToIndex(next);
  };
  const onRowKeyDown = (event: KeyboardEvent<HTMLDivElement>, row: T, index: number) => {
    const onRow = event.target === event.currentTarget;
    if (!onRow) {
      // A control inside the row: arrows walk the row's controls; Enter/Space belong to the control.
      const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(CONTROLS)];
      const at = controls.indexOf(event.target as HTMLElement);
      if (at < 0) return;
      if (event.key === "ArrowRight" && at < controls.length - 1) { event.preventDefault(); controls[at + 1].focus(); }
      else if (event.key === "ArrowLeft") { event.preventDefault(); (at === 0 ? event.currentTarget : controls[at - 1]).focus(); }
      return;
    }
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight || FALLBACK_RECT.height) / rowHeight) - 1);
    switch (event.key) {
      case "ArrowDown": moveTo(index + 1); break;
      case "ArrowUp": moveTo(index - 1); break;
      case "PageDown": moveTo(index + page); break;
      case "PageUp": moveTo(index - page); break;
      case "Home": moveTo(0); break;
      case "End": moveTo(rows.length - 1); break;
      case "ArrowRight": event.currentTarget.querySelector<HTMLElement>(CONTROLS)?.focus(); break;
      case "Enter": case " ": if (!event.repeat) onActivate(row); break;
      default: return;
    }
    event.preventDefault();
  };
  return (
    <div className="bc-grid" role="table" aria-label={label} aria-rowcount={rows.length + 1} title={KEYBOARD_HINT} aria-description={KEYBOARD_HINT}>
      <div className="bc-grid-body" ref={scroller}>
        <div style={{ minWidth, position: "relative" }}>
          <div className="bc-grid-head" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template, height: HEAD_HEIGHT }}>
            {columns.map((column) => {
              const sorted = sort && column.sortKey === sort.key ? (sort.direction === "asc" ? "ascending" : "descending") : undefined;
              return (
                <div key={column.id} role="columnheader" aria-sort={column.sortKey ? sorted ?? "none" : undefined} aria-label={column.label} data-align={column.align ?? "left"} className="bc-grid-cell">
                  {column.sortKey && onSort
                    ? <button type="button" className="bc-grid-sort" onClick={() => onSort(column.sortKey!)}>{column.label}{sorted ? (sorted === "ascending" ? " ↑" : " ↓") : ""}</button>
                    : <span>{column.label}</span>}
                  {column.info && <InfoTip label={column.label}>{column.info}</InfoTip>}
                </div>
              );
            })}
          </div>
          {rows.length === 0 ? empty : (
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {items.map((item) => {
                const row = rows[item.index];
                return (
                  <div key={item.key} role="row" aria-rowindex={item.index + 2} data-index={item.index} tabIndex={item.index === active ? 0 : -1} className="bc-grid-row" data-topic={rowKey(row)}
                    style={{ gridTemplateColumns: template, height: rowHeight, transform: `translateY(${item.start - HEAD_HEIGHT}px)` }}
                    onFocus={(event) => { if (event.target === event.currentTarget) setActiveKey(rowKey(row)); }}
                    onClick={(event) => { if (!(event.target as HTMLElement).closest(INNER_CONTROL)) onActivate(row); }}
                    onKeyDown={(event) => onRowKeyDown(event, row, item.index)}>
                    {columns.map((column) => <div key={column.id} role="cell" className="bc-grid-cell" data-align={column.align ?? "left"}>{column.render(row)}</div>)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
