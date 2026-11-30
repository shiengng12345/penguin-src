// The first-run sheet's later pages (docs/upgrade/terms-and-mcp-intro-plan-2026-11-30.md, mock v8): 要先连 SASE and
// MCP 能做什么; then (docs/upgrade/welcome-extra-pages-mock-2026-11-30.html, frame D) Penguin 只提供工具. The MCP page: 11 items on the left (the first, 打开页面, is penguin_open's 「在 Penguin 打开」 links), the
// picked one on the right: 3 capabilities (the ones that change things tagged), a small drawn Penguin window, and a
// prompt that starts with 「用 Penguin」 with its <placeholders> as chips, to copy. Below 768 px: one column, the items a
// row of chips. Illustrations use generic placeholder names only.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Bot, Box, Check, ChartLine, Code, Copy, ExternalLink, Globe, KeyRound, Layers, Link as LinkIcon, List, Pencil, ShieldCheck, SlidersHorizontal, Wifi, Wrench, type LucideIcon } from "lucide-react";
import { ThemedMascotImg } from "@/components/common/ThemedMascotImg";
import { cn } from "@/lib/utils";
import { t, tOr, useLanguage } from "@/workbench/lib/i18n";
import { a } from "@/workbench/ai/ai.strings";
import { copyTextToClipboard } from "@/workbench/lib/clipboard";

type Group = "general" | "apis" | "messaging" | "ops" | "other";
export type McpModuleId = "open" | "client" | "rest" | "broker" | "vault" | "argocd" | "jenkins" | "grafana" | "logs" | "bots" | "settings";

/** The items, in order; `writes` lists the capabilities (1–3) that change things. */
export const MCP_MODULES: ReadonlyArray<{ id: McpModuleId; group: Group; icon: LucideIcon; writes: readonly number[] }> = [
  { id: "open", group: "general", icon: ExternalLink, writes: [] },
  { id: "client", group: "apis", icon: Code, writes: [] },
  { id: "rest", group: "apis", icon: Globe, writes: [2] },
  { id: "broker", group: "messaging", icon: Layers, writes: [3] },
  { id: "vault", group: "ops", icon: KeyRound, writes: [3] },
  { id: "argocd", group: "ops", icon: Box, writes: [3] },
  { id: "jenkins", group: "ops", icon: Wrench, writes: [3] },
  { id: "grafana", group: "ops", icon: ChartLine, writes: [] },
  { id: "logs", group: "ops", icon: List, writes: [] },
  { id: "bots", group: "other", icon: Bot, writes: [3] },
  { id: "settings", group: "other", icon: SlidersHorizontal, writes: [2] },
];

const m = (id: McpModuleId, part: string): string => tOr(`mcpIntro.mod.${id}.${part}`, "");
const w = (key: string, params?: Record<string, string>): string => tOr(`mcpIntro.ill.${key}`, key, params);

/** A prompt's text for the clipboard: each [[placeholder]] as <placeholder>. */
export const promptText = (prompt: string): string => prompt.replace(/\[\[(.+?)\]\]/g, "<$1>");

function Prompt(props: { text: string }): ReactElement {
  return <>{props.text.split(/\[\[(.+?)\]\]/).map((part, index) => (index % 2 === 1
    ? <span key={index} className="rounded-[5px] bg-[oklch(0.82_0.13_60/0.14)] px-1 text-[oklch(0.82_0.13_60)]" data-testid="mcp-intro-chip">{part}</span>
    : part))}</>;
}

// --- the drawn windows ---------------------------------------------------------------------------

const TONE = { ok: "bg-success", bad: "bg-destructive", warn: "bg-warning", blue: "bg-[oklch(0.6_0.13_250)]", grey: "bg-muted-foreground/50" } as const;
type Tone = keyof typeof TONE;

const Pill = (props: { tone: Tone; children: ReactNode; className?: string }) => <span className={cn("rounded-[5px] px-[5px] text-[9.5px] font-bold text-white", TONE[props.tone], props.className)}>{props.children}</span>;
const Mono = (props: { children: ReactNode; className?: string }) => <span className={cn("font-mono text-[10.5px]", props.className)}>{props.children}</span>;
const Sub = (props: { children: ReactNode; className?: string }) => <span className={cn("text-muted-foreground", props.className)}>{props.children}</span>;
const Dot = (props: { tone: Tone }) => <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", TONE[props.tone])} />;
function Row(props: { hl?: boolean; children: ReactNode }): ReactElement {
  return <div className={cn("flex items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-[7px] px-[7px] py-1", props.hl ? "bg-primary/10 shadow-[inset_0_0_0_1.5px_var(--color-primary)]" : "bg-muted/60")}>{props.children}</div>;
}
function Win(props: { title: string; children: ReactNode }): ReactElement {
  return (
    <>
      <div className="flex items-center gap-[5px] border-b border-border bg-muted/50 px-[9px] py-1.5 text-[10.5px] text-muted-foreground">
        <i className="h-[7px] w-[7px] rounded-full bg-border" /><i className="h-[7px] w-[7px] rounded-full bg-border" /><i className="h-[7px] w-[7px] rounded-full bg-border" />
        <span className="ml-[5px] font-semibold">{w("window", { name: props.title })}</span>
      </div>
      <div className="grid gap-[5px] px-2.5 py-[9px]">{props.children}</div>
    </>
  );
}
const Bar = (props: { pct: number; tone: Tone }) => <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-border"><i className={cn("block h-full rounded-full", TONE[props.tone])} style={{ width: `${props.pct}%` }} /></span>;

function Illustration(props: { id: McpModuleId }): ReactElement {
  const name = m(props.id, "name");
  switch (props.id) {
    case "open": return (
      <div className="grid gap-[5px] p-2.5">
        <div className="rounded-[12px_12px_12px_4px] bg-foreground px-2.5 py-2 text-[11.5px] leading-[1.5] text-background">
          {w("found")}<br />
          <span className="mt-[5px] inline-flex items-center gap-1 rounded-[7px] bg-primary px-2 py-0.5 text-[11px] font-semibold text-primary-foreground"><ExternalLink className="h-3 w-3" />{w("open_link")}</span>
        </div>
        <div className="text-center text-[14px] leading-none text-muted-foreground/70">{w("click")}</div>
        <div className="overflow-hidden rounded-[10px] border border-border">
          <Win title={m("logs", "name")}>
            <Row><Pill tone="grey">INFO</Pill><Mono>request start</Mono></Row>
            <Row hl><Pill tone="bad">ERROR</Pill><Mono>TimeoutError: upstream</Mono><Sub className="ml-auto">{w("this_one")}</Sub></Row>
          </Win>
        </div>
      </div>
    );
    case "client": return <Win title={name}>
      <Row><Pill tone="blue">gRPC</Pill><Mono>ServiceA / GetItem</Mono></Row>
      <Row><Sub>{w("env_a")}</Sub><Pill tone="ok">OK</Pill><Mono className="ml-auto">32 ms</Mono></Row>
      <Row hl><Sub>{w("env_b")}</Sub><Pill tone="bad">{w("differs")}</Pill><Mono className="ml-auto">level: 3 → 5</Mono></Row>
    </Win>;
    case "rest": return <Win title={name}>
      <Row><Pill tone="warn">POST</Pill><Mono>/api/orders</Mono><Pill tone="ok" className="ml-auto">200</Pill></Row>
      <Row><Mono className="text-muted-foreground">{'{ "id": 1024, "status": "paid" }'}</Mono></Row>
      <Row hl><Sub>{w("saved_to")}</Sub><Mono className="ml-auto">{w("saved_path")}</Mono></Row>
    </Win>;
    case "broker": return <Win title={`${name} · topic-a`}>
      <Row><Mono>{w("sub", { name: "A" })}</Mono><Bar pct={12} tone="ok" /><Mono>12</Mono></Row>
      <Row hl><Mono>{w("sub", { name: "B" })}</Mono><Bar pct={88} tone="warn" /><Mono>8,420</Mono></Row>
      <Row><Mono>{w("sub", { name: "C" })}</Mono><Bar pct={4} tone="ok" /><Mono>0</Mono></Row>
    </Win>;
    case "vault": return <Win title={name}>
      <Row><Mono>DB_HOST</Mono><Mono className="ml-auto text-muted-foreground">••••••</Mono></Row>
      <Row><Mono>DB_PASSWORD</Mono><Mono className="ml-auto text-muted-foreground">••••••</Mono></Row>
      <Row hl><Mono>REDIS_URL</Mono><Pill tone="bad" className="ml-auto">{w("missing_b")}</Pill></Row>
    </Win>;
    case "argocd": return <Win title={name}>
      <Row><Dot tone="ok" /><Mono>app-a</Mono><Sub className="ml-auto">Healthy</Sub></Row>
      <Row hl><Dot tone="bad" /><Mono>app-b</Mono><span className="ml-auto font-semibold text-destructive">{w("restarts")}</span></Row>
      <Row><Dot tone="warn" /><Mono>app-c</Mono><Sub className="ml-auto">Progressing</Sub></Row>
    </Win>;
    case "jenkins": return <Win title={name}>
      <Row hl><Pill tone="ok">✓</Pill><Mono>#1024</Mono><Sub className="ml-auto">{w("this_build")}</Sub></Row>
      <Row><Pill tone="bad">✗</Pill><Mono>#1023</Mono><Sub className="ml-auto">{w("tests_failed")}</Sub></Row>
      <Row><Mono className="text-muted-foreground">{w("image_chain")}</Mono></Row>
    </Win>;
    case "grafana": return <Win title={name}>
      <svg viewBox="0 0 200 64" className="h-16 w-full" aria-hidden="true">
        <line x1="0" y1="18" x2="200" y2="18" className="stroke-destructive" strokeDasharray="4 3" strokeWidth="1" />
        <polyline fill="none" stroke="oklch(0.6 0.13 250)" strokeWidth="2" points="0,50 20,46 40,48 60,44 80,47 100,40 120,12 135,8 150,30 170,42 200,45" />
        <circle cx="135" cy="8" r="3.5" className="fill-destructive" />
      </svg>
      <Row hl><Pill tone="bad">{w("alert")}</Pill><span>{w("cpu")}</span><Mono className="ml-auto text-muted-foreground">10:42</Mono></Row>
    </Win>;
    case "logs": return <Win title={name}>
      <Row><Pill tone="bad">ERROR</Pill><Mono>TimeoutError: upstream</Mono></Row>
      <Row><Pill tone="bad">ERROR</Pill><Mono>TimeoutError: upstream</Mono></Row>
      <Row hl><span>{w("most_common")}</span><Mono className="ml-auto">× 42</Mono></Row>
    </Win>;
    case "bots": return <Win title={`${name} · ${w("card_preview")}`}>
      <div className="overflow-hidden rounded-[9px] border border-border">
        <div className="bg-[oklch(0.6_0.13_250)] px-[9px] py-[5px] font-bold text-white">{w("release")}</div>
        <div className="grid gap-[3px] px-[9px] py-1.5">
          <Sub>{w("service")} <b className="text-foreground">{w("service_a")}</b>　{w("version")} <b className="text-foreground">1.2.0</b></Sub>
          <Pill tone="blue" className="justify-self-start px-2 py-0.5">{w("details")}</Pill>
        </div>
      </div>
      <Row hl><span>{w("preview_only")}</span></Row>
    </Win>;
    case "settings": return <Win title={`${name} · ${w("sites_envs")}`}>
      <Row><b>{w("site_a")}</b><Sub className="ml-auto">{w("two_envs")}</Sub></Row>
      <Row><span className="pl-2.5">QAT</span><span className="ml-auto"><Dot tone="ok" /></span></Row>
      <Row hl><span className="pl-2.5">{w("new_env")}</span><Pill tone="ok" className="ml-auto">{w("just_added")}</Pill></Row>
    </Win>;
  }
}

// --- the MCP page -----------------------------------------------------------------------------

interface McpStatus { claude_desktop_configured: boolean; claude_code_configured: boolean; codex_configured: boolean; gemini_configured: boolean; antigravity_configured: boolean }
const CLIENTS: ReadonlyArray<[keyof McpStatus, string]> = [["claude_code_configured", "Claude Code"], ["codex_configured", "Codex"], ["claude_desktop_configured", "Claude Desktop"], ["gemini_configured", "Gemini CLI"], ["antigravity_configured", "Antigravity"]]; // i18n-ignore: product names

/** 已配置 (never 已连接): the tools whose config names Penguin, from `mcp_status`; `justChanged`: the install just wrote. */
function McpStatusLine(props: { justChanged: boolean }): ReactElement {
  const [clients, setClients] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    invoke<McpStatus>("mcp_status").then((status) => { if (alive) setClients(CLIENTS.filter(([key]) => status?.[key] === true).map(([, name]) => name)); }, () => { if (alive) setClients([]); });
    return () => { alive = false; };
  }, []);
  const pill = "inline-flex items-center gap-2 rounded-full py-[5px] pl-2.5 pr-3 text-[12.5px] font-medium";
  if (clients === null) return <span className={cn(pill, "bg-muted text-muted-foreground")} data-testid="mcp-intro-status" data-state="checking">{t("mcpIntro.status_checking")}</span>;
  if (clients.length === 0) return (
    <span className="flex flex-wrap items-center gap-2.5" data-testid="mcp-intro-status" data-state="none">
      <span className={cn(pill, "bg-warning/15 text-warning")}><span className="h-[7px] w-[7px] rounded-full bg-warning" />{t("mcpIntro.status_none")}</span>
      <span className="text-xs text-muted-foreground">{t("mcpIntro.status_none_hint")}</span>
    </span>
  );
  return (
    <span className="flex flex-wrap items-center gap-2.5" data-testid="mcp-intro-status" data-state="configured" title={clients.join(", ")}>
      <span className={cn(pill, "bg-success/15 text-success")}><span className="h-[7px] w-[7px] rounded-full bg-success" />{clients.length > 2 ? t("mcpIntro.status_ok_many", { first: clients[0], count: clients.length }) : t("mcpIntro.status_ok", { clients: clients.join(t("mcpIntro.and")) })}</span>
      {props.justChanged && <span className="text-xs text-muted-foreground" data-testid="mcp-intro-restart">{t("mcpIntro.status_restart")}</span>}
    </span>
  );
}

/** The MCP page's body: status, the 11 items, the picked one, the safety line. `seen` is kept by the sheet. */
export function McpIntroBody(props: { justChanged: boolean; seen: ReadonlySet<McpModuleId>; onSeen(id: McpModuleId): void }): ReactElement {
  useLanguage();
  const [picked, setPicked] = useState<McpModuleId>("open");
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => { props.onSeen(picked); }, [picked]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const [which, setWhich] = useState(0);
  const pick = (id: McpModuleId): void => { setPicked(id); setWhich(0); setCopied(false); };
  const current = MCP_MODULES.find((item) => item.id === picked)!;
  const Icon = current.icon;
  // Each item has a few example prompts (`prompt`, then p2…p5), each with a short chip label (l1…l5).
  const prompts = [1, 2, 3, 4, 5].map((n) => ({ label: m(picked, `l${n}`), text: n === 1 ? m(picked, "prompt") : m(picked, `p${n}`) })).filter((p) => p.text);
  const prompt = (prompts[which] ?? prompts[0]).text;
  const copy = async (): Promise<void> => {
    await copyTextToClipboard(promptText(prompt));
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  let group: Group | null = null;
  return (
    <>
      <div className="px-7 pb-4 max-md:px-5"><McpStatusLine justChanged={props.justChanged} /></div>
      <div className="grid grid-cols-[230px_minmax(0,1fr)] border-t border-border max-md:grid-cols-1">
        <nav aria-label={t("mcpIntro.modules")} className="flex flex-col gap-0.5 border-r border-border py-3.5 pl-3.5 pr-2.5 max-md:flex-row max-md:flex-wrap max-md:gap-1.5 max-md:border-b max-md:border-r-0 max-md:px-4 max-md:py-3">
          {MCP_MODULES.map((item) => {
            const heading = item.group !== group ? <h3 key={`g-${item.group}`} className="mx-2.5 mb-1 mt-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80 max-md:hidden">{t(`mcpIntro.group.${item.group}`)}</h3> : null;
            group = item.group;
            const on = item.id === picked;
            const ItemIcon = item.icon;
            return [heading, (
              <button key={item.id} type="button" aria-pressed={on} onClick={() => pick(item.id)} data-testid={`mcp-intro-item-${item.id}`}
                className={cn("flex items-center gap-2.5 rounded-[10px] px-2.5 py-[7px] text-left text-[13.5px] font-medium max-md:border max-md:border-border max-md:bg-card max-md:px-2.5 max-md:py-[5px] max-md:text-[12.5px]",
                  on ? "bg-primary/10 text-primary max-md:border-primary" : "text-muted-foreground hover:bg-muted")}>
                <ItemIcon className="h-[17px] w-[17px] shrink-0" />{m(item.id, "name")}
                <span aria-hidden="true" className={cn("ml-auto h-1.5 w-1.5 rounded-full bg-success max-md:hidden", props.seen.has(item.id) && !on ? "opacity-100" : "opacity-0")} />
              </button>
            )];
          })}
        </nav>
        <div className="flex flex-col bg-muted/30 px-[26px] py-5 max-md:px-5 max-md:py-4" data-testid="mcp-intro-detail" data-module={picked}>
          <div className="flex items-center gap-3">
            <span className="grid h-[42px] w-[42px] shrink-0 place-items-center rounded-[13px] bg-primary/10 text-primary"><Icon className="h-[21px] w-[21px]" /></span>
            <div><h3 className="text-[19px] font-semibold tracking-[-0.01em]" data-testid="mcp-intro-name">{m(picked, "name")}</h3><div className="text-[12.5px] text-muted-foreground">{m(picked, "sub")}</div></div>
          </div>
          <div className="mt-3.5 grid grid-cols-[1fr_1.15fr] items-start gap-[18px] max-md:grid-cols-1">
            <ul className="m-0 grid list-none gap-2 p-0">
              {[1, 2, 3].map((n) => {
                const writes = current.writes.includes(n);
                const Mark = writes ? Pencil : Check;
                return (
                  <li key={n} className="flex gap-2.5 text-[13.5px] leading-[1.5]" data-writes={writes || undefined}>
                    <Mark className={cn("mt-[3px] h-4 w-4 shrink-0 stroke-[2.4]", writes ? "text-primary" : "text-success")} />
                    <span>{m(picked, `c${n}`)}{writes && <span className="ml-1.5 whitespace-nowrap rounded-[6px] bg-primary/10 px-1.5 text-[11.5px] text-primary" data-testid="mcp-intro-writes">{t("mcpIntro.writes")}</span>}</span>
                  </li>
                );
              })}
            </ul>
            <div aria-hidden="true" className="overflow-hidden rounded-[14px] border border-border bg-card text-[11.5px] shadow-[0_6px_18px_rgba(0,0,0,0.06)]" data-testid="mcp-intro-illustration"><Illustration id={picked} /></div>
          </div>
          <div className="mt-4 overflow-hidden rounded-[14px] bg-[oklch(0.22_0.012_280)] text-[oklch(0.93_0.008_85)] shadow-[0_10px_24px_rgba(0,0,0,0.14)]">
            <div className="flex items-center gap-1.5 border-b border-white/10 px-3 py-[9px] text-[11.5px] text-[oklch(0.7_0.01_85)]">
              <i className="h-[9px] w-[9px] rounded-full bg-white/20" /><i className="h-[9px] w-[9px] rounded-full bg-white/20" /><i className="h-[9px] w-[9px] rounded-full bg-white/20" />
              <span className="ml-1.5">{t("mcpIntro.try")}</span>
            </div>
            <div className="flex min-h-16 gap-2 px-3.5 pb-3 pt-3.5 font-mono text-[13.5px] leading-[1.65]"><span className="text-primary">›</span><span data-testid="mcp-intro-prompt"><Prompt text={prompt} /></span></div>
            <div className="flex justify-end px-2.5 pb-2.5">
              <button type="button" onClick={() => void copy()} data-testid="mcp-intro-copy"
                className={cn("inline-flex h-[30px] items-center gap-1.5 rounded-[9px] px-3 text-[12.5px] font-semibold text-white", copied ? "bg-success" : "bg-white/10 hover:bg-white/20")}>
                {copied ? <Check className="h-[15px] w-[15px]" /> : <Copy className="h-[15px] w-[15px]" />}{t(copied ? "mcpIntro.copied" : "mcpIntro.copy")}
              </button>
            </div>
          </div>
          {prompts.length > 1 && (
            <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={t("mcpIntro.try")} data-testid="mcp-intro-prompts">
              {prompts.map((p, i) => (
                <button key={p.label || i} type="button" aria-pressed={i === which} onClick={() => { setWhich(i); setCopied(false); }} data-testid={`mcp-intro-prompt-${i}`}
                  className={cn("rounded-full border px-[11px] py-[5px] text-[12.5px]", i === which ? "border-foreground bg-foreground font-semibold text-background" : "border-border bg-card text-muted-foreground hover:bg-muted")}>
                  {p.label}
                </button>
              ))}
            </div>
          )}
          <p className="mt-2.5 text-xs text-muted-foreground/80">{t("mcpIntro.hint")}</p>
        </div>
      </div>
      <div className="mx-7 mb-[18px] mt-4 flex items-start gap-2.5 rounded-[12px] border border-border bg-card px-3.5 py-3 text-[12.5px] leading-[1.55] text-muted-foreground max-md:mx-5" data-testid="mcp-intro-safe">
        <ShieldCheck className="mt-px h-[18px] w-[18px] shrink-0 text-success" />
        <div><b className="font-semibold text-foreground">{t("mcpIntro.safe_b")}</b>{t("mcpIntro.safe")}</div>
      </div>
    </>
  );
}

// --- the SASE page ----------------------------------------------------------------------------

export function SaseIntroBody(): ReactElement {
  useLanguage();
  const steps = [1, 2, 3] as const;
  return (
    <div className="grid grid-cols-2 border-t border-border max-md:grid-cols-1" data-testid="sase-intro">
      <div className="px-7 pb-[22px] pt-5 max-md:px-5">
        <h3 className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">{t("saseIntro.before")}</h3>
        {steps.map((n) => (
          <div key={n} className="flex gap-3 py-[9px]">
            <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[9px] bg-foreground text-[13px] font-bold text-background">{n}</span>
            <div><div className="text-[14px] font-semibold">{t(`saseIntro.step${n}_t`)}</div><div className="mt-px text-[12.5px] text-muted-foreground">{t(`saseIntro.step${n}_d`)}</div></div>
          </div>
        ))}
        <div className="mt-3.5 flex items-start gap-2.5 rounded-[12px] border border-border bg-card px-3.5 py-3 text-[12.5px] leading-[1.55] text-muted-foreground">
          <ShieldCheck className="mt-px h-[18px] w-[18px] shrink-0 text-success" />
          <div><b className="font-semibold text-foreground">{t("saseIntro.ai_b")}</b>{t("saseIntro.ai")}</div>
        </div>
      </div>
      <div aria-hidden="true" className="border-l border-border bg-muted/30 px-7 pb-[22px] pt-5 max-md:border-l-0 max-md:border-t max-md:px-5">
        <h3 className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">{t("saseIntro.connected_label")}</h3>
        <div className="flex items-center gap-3 rounded-[14px] border border-border bg-card px-3.5 py-3 shadow-[0_6px_18px_rgba(0,0,0,0.06)]">
          <span className="grid h-[38px] w-[38px] shrink-0 place-items-center rounded-[11px] bg-[oklch(0.6_0.13_250)] text-white"><Wifi className="h-[18px] w-[18px]" /></span>
          <div><div className="font-semibold">{t("saseIntro.sase_name")}</div><div className="text-xs text-muted-foreground">{t("saseIntro.intranet")}</div></div>
          <span className="ml-auto inline-flex items-center gap-2 rounded-full bg-success/15 py-[5px] pl-2.5 pr-3 text-[12.5px] font-medium text-success"><span className="h-[7px] w-[7px] rounded-full bg-success" />{t("saseIntro.connected")}</span>
        </div>
        <h3 className="mb-2.5 mt-[18px] text-[11.5px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">{t("saseIntro.blocked_label")}</h3>
        {/* A small copy of the real SASE gate (its own words). */}
        <div className="mt-3 rounded-[14px] border border-border bg-gradient-to-br from-primary/5 to-primary/15 p-3.5 text-center text-[12.5px]">
          <ThemedMascotImg pose="umbrella" alt="" draggable={false} className="mx-auto h-11 w-11 object-contain" />
          <div className="mb-0.5 mt-1.5 text-[14px] font-semibold">{a("gate.title")}</div>
          <div className="text-muted-foreground">{t("saseIntro.gate_hint")}</div>
          <div className="mt-2 flex flex-wrap justify-center gap-3.5 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-[5px]"><span className="h-[7px] w-[7px] rounded-full bg-destructive" />{a("gate.sase_not_running")}</span>
            <span className="inline-flex items-center gap-[5px]"><span className="h-[7px] w-[7px] rounded-full bg-destructive" />{a("gate.intranet_down")}</span>
          </div>
          <div className="mt-2.5 flex justify-center gap-1.5">
            <span className="rounded-full border border-border bg-card px-[11px] py-[5px] text-muted-foreground">{a("gate.open_sase")}</span>
            <span className="rounded-full border border-border bg-card px-[11px] py-[5px] text-muted-foreground">{a("gate.recheck")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// --- Penguin 只提供工具 ------------------------------------------------------------------------------

/** The highlighted part of a big title (a marker stroke under it). */
const Highlight = (props: { children: ReactNode }) => <em className="bg-[linear-gradient(transparent_62%,oklch(0.9_0.09_85/0.7)_62%)] not-italic text-primary">{props.children}</em>;

/** The chips that float round the penguin (the mock's x/y of its 300 × 280 picture, as %). */
const ORBIT_CHIPS = [
  { id: "prod", icon: LinkIcon, tint: "bg-destructive/10 text-destructive", at: "left-[4%] top-[22.1%]", delay: "" },
  { id: "creds", icon: KeyRound, tint: "bg-warning/15 text-warning", at: "left-[63.3%] top-[31.4%]", delay: "[animation-delay:-1s]" },
  { id: "ai", icon: Bot, tint: "bg-[oklch(0.6_0.13_250/0.12)] text-[oklch(0.6_0.13_250)]", at: "left-[12%] top-[70%]", delay: "[animation-delay:-2s]" },
] as const;
const CHIP = "pg-tools-float absolute flex h-9 items-center gap-2 whitespace-nowrap rounded-full px-3 text-[13px] font-semibold shadow-[0_4px_10px_rgba(0,0,0,0.12)]";

/** The penguin in a soft circle, a dashed orbit turning slowly, chips floating round it (onboarding.css). */
function ToolsOrbit(): ReactElement {
  return (
    <div aria-hidden="true" className="relative mx-auto aspect-[300/280] w-full max-md:max-w-[260px]" data-testid="tools-intro-art">
      <svg viewBox="0 0 300 280" className="absolute inset-0 h-full w-full">
        <defs><radialGradient id="pg-tools-glow" cx="50%" cy="45%" r="60%"><stop offset="0" stopColor="oklch(0.97 0.04 70)" /><stop offset="1" stopColor="oklch(0.93 0.05 55)" /></radialGradient></defs>
        <circle cx="150" cy="140" r="118" fill="url(#pg-tools-glow)" />
        <circle cx="150" cy="140" r="92" fill="none" stroke="oklch(0.85 0.05 60)" strokeWidth="1.5" strokeDasharray="3 7" className="pg-tools-orbit" />
      </svg>
      <ThemedMascotImg pose="umbrella" alt="" draggable={false} className="pg-tools-bob absolute left-[30.7%] top-[29.3%] w-[38.7%] object-contain" />
      {ORBIT_CHIPS.map(({ id, icon: Icon, tint, at, delay }) => (
        <span key={id} className={cn(CHIP, at, delay, "bg-white text-[oklch(0.27_0.012_280)]")}>
          <span className={cn("grid h-[22px] w-[22px] place-items-center rounded-full", tint)}><Icon className="h-3 w-3" /></span>{t(`toolsIntro.chip_${id}`)}
        </span>
      ))}
      <span className={cn(CHIP, "left-[58.7%] top-[73.6%] bg-[oklch(0.27_0.012_280)] px-4 text-[12.5px] font-bold text-white [animation-delay:-3s]")}>{t("toolsIntro.chip_you")}</span>
    </div>
  );
}

const TOOLS_ITEMS = [
  { id: "prod", icon: LinkIcon, tint: "bg-destructive/10 text-destructive" },
  { id: "creds", icon: KeyRound, tint: "bg-warning/15 text-warning" },
  { id: "ai", icon: Bot, tint: "bg-[oklch(0.6_0.13_250/0.12)] text-[oklch(0.6_0.13_250)]" },
] as const;

/** The last page: Penguin only provides the tools; 「我知道了」 must be ticked before 开始使用 Penguin (the sheet keeps `agreed`). */
export function ToolsIntroBody(props: { agreed: boolean; onAgree(agreed: boolean): void }): ReactElement {
  useLanguage();
  return (
    <div className="grid grid-cols-[300px_1fr] items-center gap-[30px] px-[38px] pb-[26px] pt-[38px] max-md:grid-cols-1 max-md:gap-5 max-md:px-5" data-testid="tools-intro">
      <ToolsOrbit />
      <div className="min-w-0">
        <div className="text-xs text-muted-foreground">{t("toolsIntro.eyebrow")}</div>
        <h2 className="mb-2 mt-2 text-[28px] font-bold leading-[1.2] tracking-[-0.02em]">{t("toolsIntro.title_a")}<Highlight>{t("toolsIntro.title_em")}</Highlight></h2>
        <p className="m-0 text-[13.5px] text-muted-foreground">{t("toolsIntro.lede_a")}<b className="font-semibold text-foreground">{t("toolsIntro.lede_b")}</b>{t("toolsIntro.lede_c")}</p>
        <div className="mt-4 grid gap-2">
          {TOOLS_ITEMS.map(({ id, icon: Icon, tint }) => (
            <div key={id} className="flex items-start gap-[11px] rounded-[12px] border border-border bg-card px-3 py-2.5">
              <span className={cn("grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[9px]", tint)}><Icon className="h-4 w-4" /></span>
              <div><b className="text-[13.5px] font-semibold">{t(`toolsIntro.${id}_t`)}</b><div className="text-[12.5px] text-muted-foreground">{t(`toolsIntro.${id}_d`)}</div></div>
            </div>
          ))}
        </div>
        <label className={cn("mt-4 flex cursor-pointer items-center gap-2.5 rounded-[12px] border-[1.5px] px-3.5 py-3 text-[13.5px] font-semibold transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
          props.agreed ? "border-success bg-success/10" : "border-border bg-muted")}>
          <input type="checkbox" className="sr-only" checked={props.agreed} onChange={(event) => props.onAgree(event.target.checked)} data-testid="tools-intro-agree" />
          <span aria-hidden="true" className={cn("grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[7px] border-[1.6px] text-white",
            props.agreed ? "pg-tick-pop border-success bg-success" : "border-border bg-card")}>{props.agreed && <Check className="h-3.5 w-3.5 stroke-[3.5]" />}</span>
          {t("toolsIntro.agree")}
        </label>
      </div>
    </div>
  );
}

