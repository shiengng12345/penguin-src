import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import { t } from "@/workbench/lib/i18n";
import { motionWanted } from "@/workbench/vault/motion";
import "./startup-splash.css";

// 「更新后第一次」: the owner's welcome picture over the whole window, once per installed version (also on a fresh
// install), with a real loading bar laid exactly over the one drawn in the picture. main.tsx puts it inside the update
// gate (a required update wins: the splash is never mounted) and outside the Lark sign-in. What comes next loads
// underneath meanwhile; the splash only covers it.

export const SPLASH_MIN_MS = 1800;
export const SPLASH_MAX_MS = 6000;
const TICK_MS = 50;
/** 准备好了！ shows this long at 100 % before the splash leaves. */
const HOLD_MS = 450;
const LEAVE_MS = 320;

/** Every launch of a release build shows it (owner 2026-11-30: 「每一次重新打开都有」); `seen` is kept for the record only. */
export function shouldShowStartupSplash(version: string, _seen: string | null): boolean {
  return version.trim() !== "";
}

/** Where the bar heads `elapsed` ms in with `done` of `total` startup steps finished: the real progress, never full
 *  before the minimum, creeping on while a step is slow, and full at the maximum whatever is still loading. */
export function splashGoal(elapsed: number, done: number, total: number): number {
  if (elapsed >= SPLASH_MAX_MS) return 1;
  const real = total > 0 ? done / total : 1;
  const creep = (0.97 * elapsed) / SPLASH_MAX_MS;
  return Math.min(elapsed / SPLASH_MIN_MS, Math.max(real, creep));
}

type Phase = "loading" | "ready" | "leaving" | "gone";

export function StartupSplash(props: { version: string; steps: ReadonlyArray<Promise<unknown>>; children: ReactNode }): ReactElement {
  const [shown, setShown] = useState(0);
  const [phase, setPhase] = useState<Phase>("loading");
  const done = useRef(0);
  const started = useRef(Date.now());
  const [moving] = useState(motionWanted);

  useEffect(() => {
    let live = true;
    // A failed step counts as finished: the app's own error page shows it once the splash is gone.
    for (const step of props.steps) void step.then(() => {}, () => {}).then(() => { if (live) done.current += 1; });
    return () => { live = false; };
  }, [props.steps]);

  useEffect(() => {
    if (phase !== "loading") return;
    const timer = window.setInterval(() => {
      const goal = splashGoal(Date.now() - started.current, done.current, props.steps.length);
      setShown((now) => (goal - now < 0.01 ? goal : now + (goal - now) * 0.25));
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [phase, props.steps.length]);

  useEffect(() => { if (phase === "loading" && shown >= 1) setPhase("ready"); }, [phase, shown]);

  useEffect(() => {
    if (phase === "ready") { const timer = window.setTimeout(() => setPhase("leaving"), HOLD_MS); return () => window.clearTimeout(timer); }
    if (phase === "leaving") {
      setPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion, props.version);
      const timer = window.setTimeout(() => setPhase("gone"), LEAVE_MS);
      return () => window.clearTimeout(timer);
    }
  }, [phase, props.version]);

  const skip = (): void => {
    if (phase === "leaving" || phase === "gone") return;
    if (shown < 1 && Date.now() - started.current < SPLASH_MIN_MS) return;
    setShown(1);
    setPhase("leaving");
  };
  const skipRef = useRef(skip);
  skipRef.current = skip;
  useEffect(() => {
    if (phase === "gone") return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      skipRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [phase]);

  const percent = Math.round(shown * 100);
  const gone = phase === "gone";
  return (
    <>
      {/* Not clickable or focusable under the splash; display:contents keeps the app's own layout. */}
      <div style={{ display: "contents" }} inert={!gone || undefined}>{props.children}</div>
      {!gone && (
        <div className="pg-splash" data-testid="startup-splash" data-phase={phase} data-moving={moving || undefined} onClick={skip}>
          <div className="pg-splash-pic">
            <img src="/onboarding/welcome-splash.jpg" alt="" draggable={false} />
            <p className="pg-splash-text" aria-live="polite" data-testid="startup-splash-text">
              {phase === "loading" ? t("startupSplash.loading") : t("startupSplash.ready")}
            </p>
            <div className="pg-splash-pill" role="progressbar" aria-label={t("startupSplash.label")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className="pg-splash-track">
                <div className="pg-splash-fill" style={{ width: `${shown * 100}%` }} data-testid="startup-splash-fill" />
                <span className="pg-splash-percent" data-testid="startup-splash-percent">{percent}%</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
