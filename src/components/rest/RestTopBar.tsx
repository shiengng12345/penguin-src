// The REST page's top: a thin strip in the current environment's colour, the project menu, the big search (⌘K),
// every environment as a dot (always in view; colour only, nothing is ever blocked), its variables, cURL import, New.
import { useState, type ReactElement } from "react";
import { ChevronDown, List, Pencil, Plus, Search, Terminal, Trash2 } from "lucide-react";

import { ICON_BUTTON, Monogram, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON } from "@/workbench/components/page";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { EnvDot, envInk } from "./RestBits";
import type { RestEnvironment, RestProject } from "./rest-types";

export interface RestTopBarProps {
  projects: RestProject[];
  project: RestProject | null;
  environments: RestEnvironment[];
  envId: string | null;
  varCount: number;
  onList(): void;
  onSelectProject(id: string): void;
  onNewProject(): void;
  onRenameProject(project: RestProject): void;
  onDeleteProject(project: RestProject): void;
  onSelectEnv(id: string | null): void;
  onOpenEnvs(): void;
  onFind(): void;
  onCurl(): void;
  onNew(): void;
}

export function RestTopBar(props: RestTopBarProps): ReactElement {
  const [menu, setMenu] = useState(false);
  const current = props.environments.find((e) => e.id === props.envId)?.name ?? null;
  const envs: Array<{ id: string | null; name: string }> = [{ id: null, name: rs("top.no_env") }, ...props.environments];
  return (
    <div className="shrink-0">
      <div data-testid="rest-env-strip" data-env={current ?? ""} style={envInk(current)} className="h-0.5 bg-muted-foreground" />
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-nav)] px-3 py-1.5 max-md:flex-nowrap max-md:gap-1 max-md:px-2">
        <button type="button" className={cn(ICON_BUTTON, "md:hidden")} aria-label={rs("list.title")} onClick={props.onList}><List className="h-4 w-4" /></button>
        <div className="relative min-w-0" onKeyDown={(e) => { if (menu && e.key === "Escape") { e.preventDefault(); setMenu(false); } }}>
          <button type="button" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)} data-testid="rest-project-menu"
            className="flex h-9 w-full max-w-[220px] items-center gap-2 rounded-control px-1.5 hover:bg-accent">
            {props.project && <Monogram name={[...props.project.name][0] ?? ""} size="xs" />}
            <span className="truncate text-[14px] font-semibold">{props.project?.name ?? rs("sidebar.projects")}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
          </button>
          {menu && (
            <>
              <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setMenu(false)} />
              <div role="menu" aria-label={rs("sidebar.projects")} className="pg-dialog-in absolute left-0 top-[42px] z-50 w-[260px] rounded-card border border-border bg-card p-1.5 shadow-[var(--pg-shadow-popup)]">
                {props.projects.length === 0 && <p className="px-2 py-1.5 text-[12px] text-muted-foreground">{rs("top.no_projects")}</p>}
                {props.projects.map((p) => (
                  <div key={p.id} className={cn("group flex h-8 items-center gap-2 rounded-control px-2 text-[13px] hover:bg-accent", p.id === props.project?.id && "bg-accent/60 font-semibold")}>
                    <button type="button" role="menuitemradio" aria-checked={p.id === props.project?.id} className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => { setMenu(false); props.onSelectProject(p.id); }}>
                      <Monogram name={[...p.name][0] ?? ""} size="xs" /><span className="truncate">{p.name}</span>
                    </button>
                    <button type="button" className={cn(ICON_BUTTON, "h-6 w-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} aria-label={rs("top.rename_named", { name: p.name })} onClick={() => { setMenu(false); props.onRenameProject(p); }}><Pencil className="h-3 w-3" /></button>
                    <button type="button" className={cn(ICON_BUTTON, "h-6 w-6 opacity-0 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100")} aria-label={rs("top.delete_named", { name: p.name })} onClick={() => { setMenu(false); props.onDeleteProject(p); }}><Trash2 className="h-3 w-3" /></button>
                  </div>
                ))}
                <button type="button" role="menuitem" className="mt-1 flex h-8 w-full items-center gap-2 rounded-control border-t border-border px-2 text-[13px] text-primary hover:bg-accent" onClick={() => { setMenu(false); props.onNewProject(); }}>
                  <Plus className="h-3.5 w-3.5" />{rs("sidebar.new_project")}
                </button>
              </div>
            </>
          )}
        </div>
        <button type="button" onClick={props.onFind} aria-label={rs("find.label")} data-testid="rest-find-open" aria-keyshortcuts={"Meta+K" /* i18n-ignore: a key name */}
          className="mx-auto flex h-9 min-w-[140px] max-w-[520px] flex-1 items-center gap-2 rounded-control border border-input bg-card px-2.5 text-muted-foreground hover:border-ring/60 max-md:mr-0 max-md:min-w-0 max-md:flex-none max-md:border-0 max-md:bg-transparent">
          <Search className="h-4 w-4 shrink-0" /><span className="flex-1 max-md:hidden" /><kbd className="rounded border border-border px-1 text-[10.5px] max-md:hidden">⌘K</kbd>
        </button>
        <div className="flex flex-wrap items-center gap-1 max-md:min-w-0 max-md:flex-nowrap max-md:gap-0 max-md:overflow-x-auto max-md:p-px" role="radiogroup" aria-label={rs("sidebar.environments")} data-testid="rest-env-dots">
          {envs.map((e) => {
            const on = e.id === props.envId;
            return (
              <button key={e.id ?? "none"} type="button" role="radio" aria-checked={on} onClick={() => props.onSelectEnv(e.id)}
                className={cn("flex h-7 max-w-[140px] shrink-0 items-center gap-1.5 rounded-round px-2.5 max-md:px-2 text-[12.5px] font-medium transition-colors", on ? "bg-card text-foreground shadow-sm ring-1 ring-border" : "text-muted-foreground hover:bg-accent")}>
                <EnvDot name={e.id === null ? null : e.name} className="h-1.5 w-1.5" /><span className="truncate">{e.name}</span>
              </button>
            );
          })}
        </div>
        <button type="button" className={cn(ROW_BUTTON, "shrink-0")} onClick={props.onOpenEnvs} data-testid="rest-env-open">{rs("top.vars", { count: props.varCount })}</button>
        <button type="button" className={cn(TEXT_BUTTON, "h-8 max-md:hidden")} onClick={props.onCurl}><Terminal />{rs("top.import_curl")}</button>
        <button type="button" className={cn(PRIMARY_BUTTON, "h-8 shrink-0")} onClick={props.onNew} aria-label={rs("page.new")}><Plus /><span className="max-md:hidden">{rs("page.new")}</span></button>
      </div>
    </div>
  );
}
