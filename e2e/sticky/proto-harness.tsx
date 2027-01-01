// The pinned-bar check (e2e/sticky-screenshots.mjs, not shipped): the Client's proto definitions popup alone, a made-up
// method with many fields.
import { createRoot } from "react-dom/client";
import "@/index.css";

(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string) => (cmd === "db_list_app_values" ? {} : cmd.startsWith("db_list_") ? [] : cmd.startsWith("db_count_") ? 0 : null),
  transformCallback: () => 0, unregisterCallback: () => undefined,
  metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
};

async function mount(): Promise<void> {
  const { workbenchThemeAttributes } = await import("@/workbench/lib/theme");
  const { languageTag } = await import("@/workbench/lib/i18n");
  const { ProtoDefinitionsDialog } = await import("@/workbench/client/ClientDocDialogs");
  const field = (name: string, type = "string") => ({ name, type, repeated: false, optional: false });
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => field(`${prefix}_${i + 1}`, i % 3 === 0 ? "int64" : "string"));
  const method = {
    name: "GetPlayerProfile", fullName: "demo.player.PlayerService/GetPlayerProfile", requestType: "GetPlayerProfileRequest", responseType: "GetPlayerProfileResponse",
    requestFields: [field("player_id"), field("platform_id", "int32"), ...many("filter", 24)],
    responseFields: [field("player_id"), { name: "profile", type: "Profile", repeated: false, optional: false, fields: many("profile_field", 30) }, ...many("extra", 20)],
  };
  createRoot(document.getElementById("root")!).render(
    <div className="pg-workbench flex h-screen w-full overflow-hidden bg-background" {...workbenchThemeAttributes("penguin")} lang={languageTag()}>
      <ProtoDefinitionsDialog method={method as never} onClose={() => undefined} />
    </div>,
  );
}

void mount();
