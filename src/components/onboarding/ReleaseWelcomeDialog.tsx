import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, ArrowRight, Loader2, TriangleAlert, X } from "lucide-react";
import { ThemedMascotImg, type MascotPose } from "@/components/common/ThemedMascotImg";
import { shouldShowReleaseWelcome } from "@/lib/app-update";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { cn } from "@/lib/utils";
import { ICON_BUTTON, LanguagePill, PRIMARY_BUTTON, TEXT_BUTTON, useModalFocus } from "@/workbench/components/page";
import { t, useLanguage } from "@/workbench/lib/i18n";
import { motionWanted } from "@/workbench/vault/motion";
import { MCP_MODULES, McpIntroBody, SaseIntroBody, ToolsIntroBody, type McpModuleId } from "./McpIntro";
import "./onboarding.css";
import { MODULE_HASH } from "@/workbench/shell/modules";
import { settingsRouteHash } from "@/workbench/settings/settingsRoute";

// The "what's new" sheet (five clickable cards), shown once per installed version (also on a fresh install). The first
// time on a Mac (APP_VALUE_KEYS.mcpIntroSeen) it is the first of four pages that cannot be skipped: 新版本有什么 →
// 要先连 SASE → MCP 能做什么 (its 「看完了，下一步」 opens after 8 s) → Penguin 只提供工具, whose 「开始使用 Penguin」
// opens once 「我知道了」 is ticked and is the only way out (no ×, Esc or outside click on any page); pressing it is the
// acceptance, kept only locally in the same markers. Later versions: page 1 only, closable. Nothing sits in front of the app any more (the network
// check is a rail pill), so the sheet opens at once. Settings › AI 接入 opens the MCP page alone (McpIntroDialog), closable.
type McpRefreshState = "refreshing" | "ready" | "needs-attention";

interface McpInstallResult {
  message: string;
  wroteConfig: boolean;
  changedClients: string[];
  unchangedClients: string[];
  skippedClients: string[];
}

type WhatsNewId = "vault" | "sites" | "ai" | "sase" | "language";

/** Each card and where a click goes: the shell's own module and Settings hashes. `shots` live in public/whats-new/. */
export const WHATS_NEW: ReadonlyArray<{ id: WhatsNewId; hash: string; shots: readonly string[] }> = [
  { id: "vault", hash: MODULE_HASH.vault, shots: ["/whats-new/vault.png", "/whats-new/argocd.png", "/whats-new/jenkins.png"] },
  { id: "sites", hash: settingsRouteHash({ section: "sites" }), shots: ["/whats-new/sites.png"] },
  { id: "ai", hash: settingsRouteHash({ section: "ai-permissions" }), shots: ["/whats-new/ai.png"] },
  // Drawn below: the old screenshot showed the removed full-page gate (and a real host).
  { id: "sase", hash: settingsRouteHash({ section: "sase" }), shots: [] },
  // The language card's picture is the 中文/English switch itself, drawn below.
  { id: "language", hash: settingsRouteHash({ section: "appearance" }), shots: [] },
];

const FAN_LABELS = ["Vault", "Argo CD", "Jenkins"];

/** The network card's thumbnail: one light per service, as the network check shows them, one of them down. */
function NetworkThumb() {
  return (
    <div className="absolute inset-0 flex flex-col justify-center gap-2 px-10">
      {[...FAN_LABELS, "Grafana"].map((name, index) => (
        <div key={name} className="flex items-center gap-2.5 rounded-lg bg-card px-3 py-1 text-xs font-semibold text-foreground shadow-sm">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${index === 2 ? "bg-destructive" : "bg-success"}`} />
          {name}
        </div>
      ))}
    </div>
  );
}

/** The language card's thumbnail: the Appearance page's 中文 / English switch, the current one on. */
function LanguageThumb({ language }: { language: string }) {
  const seg = (on: boolean) => `rounded-[7px] px-[18px] py-1.5 text-sm font-semibold ${on ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`;
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3.5">
      <div className="flex rounded-[9px] bg-border/70 p-[3px]">
        <b className={seg(language === "zh")}>中文</b>
        <b className={seg(language !== "zh")}>English</b>
      </div>
      <div className="text-xs text-muted-foreground">{t("whatsNew.language_where")}</div>
    </div>
  );
}

interface ReleaseWelcomeDialogProps {
  onOpenMcpSettings: () => void;
}

/** How long the MCP page's exit stays closed the first time. */
export const MCP_INTRO_WAIT_SECONDS = 8;

type Page = "new" | "sase" | "mcp" | "tools";
const PAGES: readonly Page[] = ["new", "sase", "mcp", "tools"];

export function ReleaseWelcomeDialog({ onOpenMcpSettings }: ReleaseWelcomeDialogProps) {
  const language = useLanguage();
  const [version, setVersion] = useState<string | null>(null);
  const [forced] = useState(() => getPersistedValue(APP_VALUE_KEYS.mcpIntroSeen) === null);
  const [mcpRefreshState, setMcpRefreshState] = useState<McpRefreshState>("refreshing");
  const [justChanged, setJustChanged] = useState(false);

  useEffect(() => {
    let active = true;

    void getVersion()
      .then(async (currentVersion) => {
        if (!active || (!forced && !shouldShowReleaseWelcome({
          currentVersion,
          lastSeenVersion: getPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion),
        }))) {
          return;
        }

        setVersion(currentVersion);
        try {
          // This refreshes the stable ~/.penguin/mcp runtime and rewrites only
          // detected Claude/Codex clients to the canonical `penguin` entry.
          const result = await invoke<McpInstallResult>("mcp_install_to_local_clients");
          if (active) { setMcpRefreshState("ready"); setJustChanged(result?.changedClients?.length > 0); }
        } catch {
          // A machine with no supported AI client, or an unwritable client
          // config, can retry explicitly from Settings without blocking App boot.
          if (active) setMcpRefreshState("needs-attention");
        }
      })
      .catch(() => {
        // An unavailable app version cannot be acknowledged reliably, so do
        // not show a dialog that would repeat forever.
      });

    return () => {
      active = false;
    };
  }, [forced]);

  const acknowledge = useCallback(() => {
    if (version) {
      setPersistedValue(APP_VALUE_KEYS.releaseWelcomeSeenVersion, version);
    }
    if (forced) setPersistedValue(APP_VALUE_KEYS.mcpIntroSeen, "1");
    setVersion(null);
  }, [version, forced]);

  if (!version) return null;

  return <FirstRunSheet version={version} language={language} forced={forced} mcpRefreshState={mcpRefreshState} justChanged={justChanged}
    onDone={acknowledge} onOpenMcp={() => { acknowledge(); onOpenMcpSettings(); }} />;
}

/** The sheet's frame: scrim, card, the language pill. `onClose` null: nothing closes it (no ×, Esc or outside click). */
function Frame(props: { onClose: (() => void) | null; label: string; wide?: boolean; narrow?: boolean; testId: string; children: ReactNode; initialFocus?: React.RefObject<HTMLButtonElement | null> }): ReactElement {
  const panel = useRef<HTMLElement>(null);
  // Initial focus on the main button, without a ring, since nobody pressed a key yet.
  useLayoutEffect(() => { props.initialFocus?.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions); }, []);
  // Tab stays inside; Escape closes only a closable sheet.
  useModalFocus(panel, props.onClose ?? (() => {}));
  return (
    <div className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4">
      <div className="pg-scrim-in absolute inset-0 bg-[rgba(20,24,30,0.42)]" onClick={props.onClose ?? undefined} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={props.label} data-state="open" data-testid={props.testId}
        className={cn("pg-dialog-in relative w-full overflow-hidden rounded-popup border border-border bg-card text-foreground shadow-[var(--pg-shadow-popup)]", props.wide ? "max-w-[960px]" : props.narrow ? "max-w-[820px]" : "max-w-[920px]")}>
        {props.onClose
          ? <button type="button" data-pg-close="" aria-label={t("common.closeNamed", { name: props.label })} onClick={props.onClose}
            className={`${ICON_BUTTON} absolute right-[18px] top-[18px] z-[2] rounded-lg`}><X className="h-4 w-4" /></button>
          : <LanguagePill className="absolute right-4 top-3.5 z-[2]" />}
        {props.children}
      </section>
    </div>
  );
}

function Dots(props: { at: number; total: number }): ReactElement {
  return (
    <span role="img" aria-label={t("whatsNew.pages", { page: props.at + 1, total: props.total })} className="mr-1.5 flex gap-1.5" data-testid="first-run-dots">
      {Array.from({ length: props.total }, (_, index) => <i key={index} className={cn("h-[7px] rounded-full transition-all", index === props.at ? "w-[22px] bg-primary" : "w-[7px] bg-border")} />)}
    </span>
  );
}

/** The header of the SASE and MCP pages: the penguin, an eyebrow, the title and a lead. */
function PageHeader(props: { eyebrow: string; title: string; lead: string; pose: MascotPose }): ReactElement {
  return (
    <header className="flex items-center gap-4 px-7 pb-5 pt-[26px] max-md:px-5">
      <ThemedMascotImg pose={props.pose} alt="" draggable={false} className={cn("h-[60px] w-[60px] shrink-0 object-contain", motionWanted() && "pg-gate-idle")} />
      <div className="min-w-0 pr-24">
        <div className="text-xs tracking-[0.02em] text-muted-foreground">{props.eyebrow}</div>
        <h2 className="mb-1 mt-0.5 text-[23px] font-semibold leading-[1.25] tracking-[-0.015em]">{props.title}</h2>
        <p className="m-0 text-[13.5px] text-muted-foreground">{props.lead}</p>
      </div>
    </header>
  );
}

/** The 8-second wait, from when the page first shows (reduced motion too: the wait is not motion). */
function useCountdown(running: boolean): number {
  const [left, setLeft] = useState(MCP_INTRO_WAIT_SECONDS);
  useEffect(() => {
    if (!running || left <= 0) return;
    const timer = window.setTimeout(() => setLeft((now) => now - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [running, left]);
  return left;
}

function useSeen(): [ReadonlySet<McpModuleId>, (id: McpModuleId) => void] {
  const [seen, setSeen] = useState<ReadonlySet<McpModuleId>>(() => new Set());
  const add = useCallback((id: McpModuleId) => setSeen((now) => (now.has(id) ? now : new Set([...now, id]))), []);
  return [seen, add];
}

function SeenCount(props: { seen: number }): ReactElement {
  return (
    <span className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="mcp-intro-seen">
      {t("mcpIntro.seen", { count: props.seen, total: MCP_MODULES.length })}
      <span className="h-[5px] w-[120px] overflow-hidden rounded-full bg-border max-md:hidden"><i className="block h-full rounded-full bg-success transition-[width]" style={{ width: `${(props.seen / MCP_MODULES.length) * 100}%` }} /></span>
    </span>
  );
}

const FOOT = "flex flex-wrap items-center gap-3 border-t border-border bg-muted/40 px-[26px] py-4 max-md:px-5";
const BIG = "h-[42px] shrink-0 rounded-[11px] px-5 font-semibold";

interface FirstRunSheetProps {
  version: string;
  language: string;
  forced: boolean;
  mcpRefreshState: McpRefreshState;
  justChanged: boolean;
  onDone: () => void;
  onOpenMcp: () => void;
}

function FirstRunSheet(props: FirstRunSheetProps): ReactElement {
  const [page, setPage] = useState<Page>("new");
  const [seen, addSeen] = useSeen();
  const [mcpShown, setMcpShown] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const left = useCountdown(mcpShown);
  const start = useRef<HTMLButtonElement>(null);
  const go = (next: Page): void => { setPage(next); if (next === "mcp") setMcpShown(true); };
  if (!props.forced || page === "new") {
    const onGo = (hash: string): void => {
      window.location.hash = hash;
      if (props.forced) go("sase"); else props.onDone();
    };
    return (
      <Frame onClose={props.forced ? null : props.onDone} label={t("whatsNew.title")} testId="whats-new" initialFocus={start}>
        <WhatsNewContent version={props.version} language={props.language} onGo={onGo} />
        <footer className="flex items-center gap-4 px-8 pb-6 pt-0">
          <McpRefreshLine state={props.mcpRefreshState} onOpenMcp={props.onOpenMcp} forced={props.forced} />
          {props.forced && <span className="ml-auto"><Dots at={0} total={PAGES.length} /></span>}
          <button ref={start} type="button" className={cn(PRIMARY_BUTTON, "h-10 shrink-0 rounded-lg px-[26px] font-semibold", !props.forced && "ml-auto")}
            onClick={() => (props.forced ? go("sase") : props.onDone())} data-testid="whats-new-done">
            {props.forced ? <>{t("whatsNew.next")}<ArrowRight /></> : t("whatsNew.done")}
          </button>
        </footer>
      </Frame>
    );
  }
  if (page === "sase") return (
    <Frame onClose={null} label={t("saseIntro.title")} testId="first-run-sase">
      <PageHeader pose="snowball" eyebrow={t("saseIntro.eyebrow")} title={t("saseIntro.title")} lead={t("saseIntro.lead")} />
      <SaseIntroBody />
      <footer className={FOOT}>
        <button type="button" className={cn(TEXT_BUTTON, BIG)} onClick={() => go("new")} data-testid="first-run-back"><ArrowLeft />{t("whatsNew.back")}</button>
        <span className="flex-1" />
        <Dots at={1} total={PAGES.length} />
        <button type="button" className={cn(PRIMARY_BUTTON, BIG)} onClick={() => go("mcp")} data-testid="first-run-next">{t("whatsNew.next_mcp")}<ArrowRight /></button>
      </footer>
    </Frame>
  );
  if (page === "tools") return (
    <Frame onClose={null} label={t("toolsIntro.title_a") + t("toolsIntro.title_em")} narrow testId="first-run-tools">
      <ToolsIntroBody agreed={agreed} onAgree={setAgreed} />
      <footer className={FOOT}>
        <button type="button" className={cn(TEXT_BUTTON, BIG)} onClick={() => go("mcp")} data-testid="first-run-back"><ArrowLeft />{t("whatsNew.back")}</button>
        <span className="flex-1" />
        <Dots at={3} total={PAGES.length} />
        <button type="button" className={cn(PRIMARY_BUTTON, BIG, "transition-opacity")} disabled={!agreed} onClick={props.onDone} data-testid="first-run-start">{t("toolsIntro.start")}<ArrowRight /></button>
      </footer>
    </Frame>
  );
  return (
    <Frame onClose={null} label={t("mcpIntro.title")} wide testId="mcp-intro">
      <PageHeader pose="explorer" eyebrow={t("mcpIntro.eyebrow")} title={t("mcpIntro.title")} lead={t("mcpIntro.lead")} />
      <McpIntroBody justChanged={props.justChanged} seen={seen} onSeen={addSeen} />
      <footer className={FOOT}>
        <button type="button" className={cn(TEXT_BUTTON, BIG)} onClick={() => go("sase")} data-testid="first-run-back"><ArrowLeft />{t("whatsNew.back")}</button>
        <SeenCount seen={seen.size} />
        <span className="flex-1" />
        <Dots at={2} total={PAGES.length} />
        <button type="button" className={cn(PRIMARY_BUTTON, BIG, left === 0 && motionWanted() && "pg-pop-in")} disabled={left > 0} onClick={() => go("tools")} data-testid="mcp-intro-done">
          {left > 0 ? t("mcpIntro.wait", { seconds: left }) : <>{t("mcpIntro.done")}<ArrowRight /></>}
        </button>
      </footer>
    </Frame>
  );
}

/** Settings › AI 接入's 「再看一次 MCP 介绍」: the MCP page alone, closable at once. */
export function McpIntroDialog(props: { onClose: () => void }): ReactElement {
  useLanguage();
  const [seen, addSeen] = useSeen();
  const done = useRef<HTMLButtonElement>(null);
  return (
    <Frame onClose={props.onClose} label={t("mcpIntro.title")} wide testId="mcp-intro" initialFocus={done}>
      <PageHeader pose="explorer" eyebrow={t("mcpIntro.eyebrow")} title={t("mcpIntro.title")} lead={t("mcpIntro.lead")} />
      <McpIntroBody justChanged={false} seen={seen} onSeen={addSeen} />
      <footer className={FOOT}>
        <SeenCount seen={seen.size} />
        <span className="flex-1" />
        <button ref={done} type="button" className={cn(PRIMARY_BUTTON, BIG)} onClick={props.onClose} data-testid="mcp-intro-done">{t("mcpIntro.close")}</button>
      </footer>
    </Frame>
  );
}

function McpRefreshLine(props: { state: McpRefreshState; onOpenMcp: () => void; forced: boolean }): ReactElement {
  const { state } = props;
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid="whats-new-mcp" data-state={state}>
      {state === "refreshing" ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : state === "ready" ? (
        <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-success" />
      ) : (
        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
      )}
      <span className="min-w-0">
        {t(state === "refreshing" ? "whatsNew.mcp_refreshing" : state === "ready" ? "whatsNew.mcp_ready" : "whatsNew.mcp_attention")}
      </span>
      {/* The first time, the sheet cannot be left halfway: the MCP page says what to do instead. */}
      {state === "needs-attention" && !props.forced && (
        <button type="button" className="shrink-0 text-xs font-medium text-primary hover:underline" onClick={props.onOpenMcp} data-testid="whats-new-open-mcp">
          {t("whatsNew.mcp_open")}
        </button>
      )}
    </div>
  );
}

interface WhatsNewContentProps {
  version: string;
  language: string;
  onGo: (hash: string) => void;
}

function WhatsNewContent({ version, language, onGo }: WhatsNewContentProps) {
  const title = t("whatsNew.title");
  return (
    <div className="px-8 pb-[22px] pt-7">
        <header className="mb-[22px] flex items-center gap-4 pr-24">
          <ThemedMascotImg pose="cheer" alt="" draggable={false} className="h-14 w-14 shrink-0 object-contain" />
          <div>
            <div className="mb-1 text-xs tracking-[0.02em] text-muted-foreground">{t("whatsNew.version", { version })}</div>
            <h2 id="whats-new-title" className="text-[22px] font-semibold tracking-[-0.01em]">{title}</h2>
          </div>
        </header>
        <div className="grid grid-cols-3 gap-4 max-md:grid-cols-2">
          {WHATS_NEW.map((item) => {
            const desc = t(`whatsNew.${item.id}`);
            const where = item.id === "sites" ? t("whatsNew.sites_where") : "";
            return (
              <button key={item.id} type="button" onClick={() => onGo(item.hash)} data-testid={`whats-new-go-${item.id}`}
                aria-labelledby={`whats-new-name-${item.id}`} aria-describedby={`whats-new-line-${item.id}`}
                className={`group relative flex flex-col overflow-hidden rounded-xl border border-border bg-card text-left transition-all duration-150 hover:-translate-y-0.5 hover:border-primary hover:shadow-[0_6px_18px_rgba(0,0,0,0.08)] focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${item.id === "vault" ? "col-span-2" : ""}`}>
                <div className="relative h-[150px] overflow-hidden border-b border-border bg-muted" aria-hidden="true">
                  {item.id === "vault" ? item.shots.map((src, index) => (
                    <div key={src} className="absolute h-[188px] w-[300px] overflow-hidden rounded-lg border border-black/10 shadow-[0_4px_14px_rgba(0,0,0,0.14)]"
                      style={{ left: 18 + index * 114, top: 16 + index * 10 }}>
                      <img src={src} alt="" draggable={false} className="h-full w-full object-cover" />
                      <span className="absolute left-2 top-2 rounded-full bg-white px-[9px] py-0.5 text-[11px] font-semibold text-[#111] shadow-[0_1px_3px_rgba(0,0,0,0.15)]">{FAN_LABELS[index]}</span>
                    </div>
                  )) : item.shots.length ? (
                    <img src={item.shots[0]} alt="" draggable={false} className="h-full w-full object-cover object-left-top" />
                  ) : item.id === "sase" ? <NetworkThumb /> : <LanguageThumb language={language} />}
                </div>
                <div className="px-4 pb-[15px] pt-[13px]">
                  <div className="mb-[5px] flex items-center justify-between text-[15px] font-semibold">
                    <span id={`whats-new-name-${item.id}`}>{t(`whatsNew.${item.id}_title`)}</span>
                    <span className="text-xs font-medium text-primary opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden="true">{t("whatsNew.go")}</span>
                  </div>
                  <div id={`whats-new-line-${item.id}`} className="text-[13px] leading-[1.55] text-muted-foreground">
                    {where && desc.includes(where) ? <>{desc.split(where)[0]}<span className="whitespace-nowrap font-medium text-foreground">{where}</span>{desc.split(where)[1]}</> : desc}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
    </div>
  );
}
