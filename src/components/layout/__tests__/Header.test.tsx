import { useCallback, useRef, useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { AppUpdateController } from "@/hooks/useAppUpdateScheduler";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { BrokerConnections, type BrokerNavigationGuard } from "@/components/broker/workspace/BrokerConnections";
import { Header } from "../Header";

const mocks = vi.hoisted(() => ({ openLauncher: vi.fn() }));
vi.mock("@/submodules/submodule-store", () => ({ useSubmoduleStore: { getState: () => mocks } }));
vi.mock("@/hooks/useGreeting", () => ({ useGreeting: () => "Fixture greeting" }));
vi.mock("@/hooks/useClock", () => ({ useClock: () => ({ time: "12:00", isLunch: false }) }));
vi.mock("@/hooks/useEnvironments", () => ({ useEnvironments: () => ({ environments: [], activeEnvId: null, setActiveEnvId: vi.fn(), protocol: "rest" }) }));
vi.mock("@/components/common/ThemedMascotImg", () => ({ ThemedMascotImg: () => <span>Fixture mascot</span> }));
vi.mock("@/lib/store", () => ({ useAppStore: () => ({ theme: "light", setTheme: vi.fn() }), THEMES: [], ENV_COLORS: [] }));
vi.mock("@/lib/environment-sync", () => ({ syncRemoteConfigForProtocol: vi.fn() }));
const update = { hasVisibleUpdate: false, updateVersion: null } as AppUpdateController;
const connection: BrokerConnection = { id: "fixture", kind: "pulsar", name: "Fixture", environmentKind: "fixture", configVersion: 1, environmentFingerprint: "fixture", color: "blue", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650", authType: "none", secretHandleId: null, produceSecretHandleId: null, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: "public", defaultNamespace: "default", readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: "unknown", lastCheckedAt: null, brokerVersion: null, capabilities: null, createdAt: 1, updatedAt: 1 };

describe("Header Extras continuation", () => {
  it("keeps a dirty connection editor until the Header Extras continuation is explicitly confirmed", async () => {
    const user = userEvent.setup();
    const saved = vi.fn(async () => {});
    function Host() {
      const guard = useRef<BrokerNavigationGuard | null>(null);
      const register = useCallback((value: BrokerNavigationGuard | null) => { guard.current = value; }, []);
      const [exited, setExited] = useState(false);
      const open = () => { const next = () => { mocks.openLauncher(); setExited(true); }; if (guard.current) guard.current(next); else next(); };
      return <><Header appUpdate={update} onOpenSettings={vi.fn()} showClientControls={false} onOpenExtras={open}/>
        {exited ? <p>Fixture Extras page</p> : <BrokerConnections connections={[connection]} activeId="fixture" state="ready" save={saved} remove={vi.fn(async () => {})} setActive={vi.fn()} test={vi.fn(async () => {})} onRegisterNavigationGuard={register}/>}</>;
    }
    render(<Host/>);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Name"), " unsaved");
    await user.click(screen.getByRole("button", { name: "Open Extras" }));
    expect(screen.getByRole("dialog", { name: "Discard connection changes?" })).toBeVisible();
    expect(mocks.openLauncher).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Fixture unsaved");
    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveFocus());
    await user.click(screen.getByRole("button", { name: "Open Extras" }));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(mocks.openLauncher).toHaveBeenCalledOnce();
    expect(screen.getByText("Fixture Extras page")).toBeVisible();
    expect(saved).not.toHaveBeenCalled();
  });
  it("retains direct Extras behavior for a consumer without a navigation guard", async () => {
    render(<Header appUpdate={update} onOpenSettings={vi.fn()} showClientControls={false}/>);
    await userEvent.setup().click(screen.getByRole("button", { name: "Open Extras" }));
    expect(mocks.openLauncher).toHaveBeenCalledOnce();
  });
});
