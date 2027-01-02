// Small pieces the REST page shows in many places: a method in its colour, a request's name, a status code, {{variables}}.
import type { ReactElement } from "react";

import { TONE_TEXT, Tag, type LayerTone } from "@/workbench/components/page";
import { envDotColour } from "@/workbench/sites/envColour";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { METHOD_TONE, highlight, type RequestLabel } from "./rest-home";
import type { RestMethod } from "./rest-types";

export const envInk = (name: string | null) => (name === null ? undefined : { backgroundColor: envDotColour(name) });

export function MethodText(props: { method: RestMethod; className?: string }): ReactElement {
  // i18n-ignore: HTTP methods
  return <span className={cn("w-[46px] shrink-0 font-mono text-[11px] font-bold", TONE_TEXT[METHOD_TONE[props.method]], props.className)}>{props.method === "DELETE" ? "DEL" : props.method}</span>;
}

export function Hit(props: { text: string; query?: string }): ReactElement {
  return <>{highlight(props.text, props.query ?? "").map((part, i) => part.hit
    ? <mark key={i} className="rounded-[3px] bg-[var(--pg-ly-gold)]/40 px-px text-inherit">{part.text}</mark>
    : <span key={i}>{part.text}</span>)}</>;
}

/** A request as a list shows it: its name, or its path marked 未命名; a shared name gets its path in grey; twins 第 n 个. */
export function RequestName(props: { label: RequestLabel | undefined; query?: string; tag?: boolean }): ReactElement {
  const label = props.label ?? { title: "", unnamed: true, suffix: null, ordinal: null };
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className={cn("truncate", label.unnamed && "font-mono text-[12px]")}>{label.title ? <Hit text={label.title} query={props.query} /> : rs("page.untitled")}</span>
      {label.suffix && <span className="truncate font-mono text-[11px] text-muted-foreground"><Hit text={label.suffix} query={props.query} /></span>}
      {label.ordinal !== null && <span className="shrink-0 text-[11px] text-muted-foreground">· {rs("list.ordinal", { n: label.ordinal })}</span>}
      {props.tag !== false && label.unnamed && label.title && <Tag className="h-[17px] px-1 text-[10.5px] font-medium">{rs("page.untitled")}</Tag>}
    </span>
  );
}

export function StatusCode(props: { status: number }): ReactElement {
  const tone: LayerTone = props.status === 0 ? "neutral" : props.status < 300 ? "ok" : props.status < 500 ? "warn" : "bad";
  return <span className={cn("shrink-0 font-mono text-[12px] font-bold", TONE_TEXT[tone])}>{props.status || "—"}</span>;
}

/** An environment's dot, in the colour its name has on every page; grey for none. */
export function EnvDot(props: { name: string | null; className?: string }): ReactElement {
  return <span aria-hidden="true" style={envInk(props.name)} className={cn("inline-block h-2 w-2 shrink-0 rounded-full bg-muted-foreground", props.className)} />;
}

/** The URL with its {{variables}} tinted. */
export function UrlText(props: { url: string }): ReactElement {
  return <>{props.url.split(/(\{\{\s*[\w$.-]+\s*\}\})/).map((part, i) => /^\{\{/.test(part)
    ? <span key={i} data-var="" className="rounded-[4px] bg-[var(--pg-ly-accent-soft)] text-[var(--pg-ly-accent-ink)]">{part}</span>
    : <span key={i}>{part}</span>)}</>;
}

/** MYT clock time of a stamp, or its date when not today. */
export function timeOf(ms: number): string {
  const myt = (t: number) => new Date(t + 8 * 3600_000).toISOString();
  const at = myt(ms);
  return at.slice(0, 10) === myt(Date.now()).slice(0, 10) ? at.slice(11, 16) : `${at.slice(5, 10)} ${at.slice(11, 16)}`;
}
