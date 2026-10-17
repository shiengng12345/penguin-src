import { useRef, type ReactNode } from "react";
import { useVirtualizer, type Rect } from "@tanstack/react-virtual";
import { observeRectWithFallback } from "@/lib/virtual-rect";
import { InfoTip } from "./InfoTip";

export interface GridColumn<T> { id: string; label: string; width: string; align?: "left" | "right"; sortKey?: string; info?: string; render(row: T): ReactNode }

// Used only while the scroller measures 0x0 (jsdom, a collapsed container); see lib/virtual-rect.ts.
const FALLBACK_RECT: Rect = { width: 1200, height: 720 };
const observeRect = observeRectWithFallback(FALLBACK_RECT);
// A control inside a row acts on its own; only the row itself opens the topic (review 1d I1).
const INNER_CONTROL = 'button, a, input, select, textarea, [role="note"]';

/** A virtualised, sortable console table (spec §4.1): `role="table"` with
 *  sortable column headers (`aria-sort`) and focusable body rows that Enter or
 *  a click activates. Only a window of rows is mounted. */
export function ConsoleGrid<T>({ label, columns, rows, rowKey, rowHeight, sort, onSort, onActivate, empty }: {
  label: string; columns: GridColumn<T>[]; rows: T[]; rowKey(row: T): string; rowHeight: number;
  sort?: { key: string; direction: "asc" | "desc" }; onSort?(key: string): void; onActivate(row: T): void; empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => rowHeight, overscan: 12,
    getItemKey: (index) => rowKey(rows[index]), observeElementRect: observeRect, initialRect: FALLBACK_RECT,
  });
  const template = columns.map((column) => column.width).join(" ");
  return (
    <div className="bc-grid" role="table" aria-label={label} aria-rowcount={rows.length + 1}>
      <div className="bc-grid-head" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template }}>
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
      <div className="bc-grid-body" ref={scroller}>
        {rows.length === 0 ? empty : (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index];
              return (
                <div key={item.key} role="row" aria-rowindex={item.index + 2} tabIndex={0} className="bc-grid-row" data-topic={rowKey(row)}
                  style={{ gridTemplateColumns: template, height: rowHeight, transform: `translateY(${item.start}px)` }}
                  onClick={(event) => { if (!(event.target as HTMLElement).closest(INNER_CONTROL)) onActivate(row); }}
                  onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); onActivate(row); } }}>
                  {columns.map((column) => <div key={column.id} role="cell" className="bc-grid-cell" data-align={column.align ?? "left"}>{column.render(row)}</div>)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
