// 环境: every environment of the project as a card with all its variables in full (credentials too, the owner's rule).
// A value that differs from the current environment's is marked. Click a card to use it; the current one's variables
// are edited here. Colours are only colours.
import { useEffect, useState, type ReactElement } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";

import { ICON_BUTTON, TEXT_BUTTON, Tag } from "@/workbench/components/page";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { rs } from "./rest.strings";
import { envDiff, envTone } from "./rest-home";
import { resolveSecretPlain } from "./rest-keychain";
import { EnvDot } from "./RestBits";
import { RestPopup } from "./RestPopup";
import type { RestEnvironment, RestEnvVar } from "./rest-types";

export interface RestEnvDialogProps {
  environments: RestEnvironment[];
  envId: string | null;
  variables: RestEnvVar[];
  onClose(): void;
  onSelect(id: string | null): void;
  onNew(): void;
  onRename(env: RestEnvironment): void;
  onDelete(env: RestEnvironment): void;
  onUpsertVar(v: RestEnvVar): void;
  onDeleteVar(id: string): void;
}

export function RestEnvDialog(props: RestEnvDialogProps): ReactElement {
  // A credential variable's value lives behind its handle: read it once to show it in full.
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  // Keyed on the handles, not the variables: typing in a variable reads no credential again.
  const handles = [...new Set(props.variables.filter((v) => v.isSecret && v.secretHandleId).map((v) => v.secretHandleId!))].join("\n");
  useEffect(() => {
    let live = true;
    for (const id of handles ? handles.split("\n") : []) {
      void resolveSecretPlain({ id }).then((r) => { if (live) setSecrets((s) => ({ ...s, [id]: r.plaintext })); }).catch(() => undefined);
    }
    return () => { live = false; };
  }, [handles]);
  const valueOf = (v: RestEnvVar): string => (v.isSecret && v.secretHandleId ? secrets[v.secretHandleId] ?? "" : v.value ?? "");
  const varsOf = (envId: string): RestEnvVar[] => props.variables.filter((v) => v.scope === "env" && v.scopeId === envId);
  const mapOf = (envId: string | null): Record<string, string> =>
    Object.fromEntries(envId ? varsOf(envId).filter((v) => v.key.trim()).map((v) => [v.key.trim(), valueOf(v)]) : []);
  const current = mapOf(props.envId);
  const currentName = props.environments.find((e) => e.id === props.envId)?.name ?? rs("top.no_env");

  const addVar = (envId: string) => props.onUpsertVar({
    id: `ev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, scope: "env", scopeId: envId,
    key: "", value: "", isSecret: false, secretHandleId: null, updatedAt: Date.now(),
  });

  return (
    <RestPopup title={rs("env.title")} width={980} testId="rest-env-popup" onClose={props.onClose}
      footer={<><button type="button" className={TEXT_BUTTON} onClick={props.onNew}><Plus />{rs("sidebar.new_environment")}</button><span className="flex-1" /><span className="text-[12px] text-muted-foreground">{rs("env.diff_note", { name: currentName })}</span></>}>
      <div className="grid grid-cols-4 gap-2.5 max-[1100px]:grid-cols-2 max-md:grid-cols-1">
        <EnvCard name={rs("top.no_env")} tone="neutral" current={props.envId === null} count={0} onSelect={() => props.onSelect(null)}>
          <span className="text-[12px] text-muted-foreground">{rs("env.none_note")}</span>
        </EnvCard>
        {props.environments.map((env, i) => {
          const on = env.id === props.envId;
          const vars = varsOf(env.id);
          const diff = envDiff(current, mapOf(env.id));
          return (
            <EnvCard key={env.id} name={env.name} tone={envTone(i)} current={on} count={vars.length} onSelect={() => props.onSelect(env.id)}
              actions={<>
                <button type="button" className={cn(ICON_BUTTON, "h-6 w-6")} aria-label={rs("top.rename_named", { name: env.name })} onClick={() => props.onRename(env)}><Pencil className="h-3 w-3" /></button>
                <button type="button" className={cn(ICON_BUTTON, "h-6 w-6 hover:text-destructive")} aria-label={rs("top.delete_named", { name: env.name })} onClick={() => props.onDelete(env)}><Trash2 className="h-3 w-3" /></button>
              </>}>
              {on ? (
                <div className="flex flex-col gap-1" data-testid="rest-env-vars">
                  {vars.map((v) => (
                    <div key={v.id} className="flex items-center gap-1">
                      <Input value={v.key} aria-label={rs("sidebar.var_name")} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                        onChange={(e) => props.onUpsertVar({ ...v, key: e.target.value, updatedAt: Date.now() })} className="h-7 w-[42%] px-1.5 font-mono text-[11px]" />
                      {v.isSecret
                        ? <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={valueOf(v)}>{valueOf(v)}<Tag className="ml-1 h-[16px] px-1 text-[10px]">{rs("env.credential")}</Tag></span>
                        : <Input value={v.value ?? ""} aria-label={rs("sidebar.var_value")} spellCheck={false} autoCapitalize="off" autoCorrect="off"
                            onChange={(e) => props.onUpsertVar({ ...v, value: e.target.value, updatedAt: Date.now() })} className="h-7 min-w-0 flex-1 px-1.5 font-mono text-[11px]" />}
                      <button type="button" className={cn(ICON_BUTTON, "h-6 w-6 hover:text-destructive")} aria-label={rs("sidebar.remove_variable")} onClick={() => props.onDeleteVar(v.id)}><Trash2 className="h-3 w-3" /></button>
                    </div>
                  ))}
                  <button type="button" className="mt-1 flex h-7 items-center gap-1 self-start text-[12px] text-primary" onClick={() => addVar(env.id)}><Plus className="h-3.5 w-3.5" />{rs("sidebar.add_variable")}</button>
                </div>
              ) : vars.length === 0 ? <span className="text-[12px] text-muted-foreground">{rs("sidebar.no_variables_short")}</span> : vars.map((v) => (
                <span key={v.id} className="flex min-w-0 flex-col font-mono text-[11px] leading-[15px]">
                  <span className="text-muted-foreground">{v.key}</span>
                  <span data-diff={diff.has(v.key.trim()) ? "" : undefined} className={cn("break-all", diff.has(v.key.trim()) && "text-[var(--pg-ly-warn-ink)]")}>{valueOf(v) || "—"}</span>
                </span>
              ))}
            </EnvCard>
          );
        })}
      </div>
    </RestPopup>
  );
}

function EnvCard(props: { name: string; tone: ReturnType<typeof envTone>; current: boolean; count: number; onSelect(): void; actions?: ReactElement; children: ReactElement | ReactElement[] }): ReactElement {
  return (
    // The one in use is edited here: twice as wide, so its values show in full.
    <div className={cn("flex min-w-0 flex-col gap-2 rounded-card border p-3", props.current ? "col-span-2 border-primary bg-[var(--pg-ly-accent-soft)] max-md:col-span-1" : "border-border hover:bg-accent/40")}>
      <div className="flex items-center gap-2">
        <button type="button" onClick={props.onSelect} aria-pressed={props.current} className="flex min-w-0 flex-1 items-center gap-2 text-left text-[14px] font-semibold">
          <EnvDot tone={props.tone} className="h-2.5 w-2.5" /><span className="truncate">{props.name}</span>
        </button>
        {props.current ? <Tag tone="accent">{rs("env.current")}</Tag> : <span className="shrink-0 text-[11.5px] text-muted-foreground">{rs("env.var_count", { count: props.count })}</span>}
        {props.actions}
      </div>
      {props.children}
    </div>
  );
}
