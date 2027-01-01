export type PersistedProtocol = "grpc-web" | "grpc" | "sdk" | "rest";

export const APP_VALUE_KEYS = {
  brokerWorkspace: "broker.workspace.v1",
  brokerConsoleWorkspace: "broker.console.v2",
  theme: "penguin-theme",
  themeDefaultOnboarded: "penguin-theme-default-onboarded",
  layout: "penguin-layout",
  userName: "penguin-username",
  tabs: "penguin-tabs",
  activeTab: "penguin-active-tab",
  history: "penguin-history",
  maxHistory: "penguin-max-history",
  savedRequests: "penguin-saved-requests",
  defaultHeaders: "penguin-default-headers",
  // Default wire transport for NEW grpc-web tabs: "grpc-web" (old servers)
  // or "connect" (migrated servers). Per-tab flips always win over this.
  defaultWebTransport: "penguin-default-web-transport",
  releaseWelcomeSeenVersion: "penguin-release-welcome-seen-version",
  // The welcome splash with the loading bar: once per installed version (also on a fresh install).
  startupSplashSeenVersion: "penguin-startup-splash-seen-version",
  // The first-run SASE and MCP intro pages: shown (and not skippable) once per Mac; later versions show page 1 only.
  mcpIntroSeen: "penguin-mcp-intro-seen",
  // Auto-update preference — user opts IN (default false). When false, the
  // scheduler skips its startup + interval + focus checks. The Settings
  // "Check for Updates" button still works manually regardless.
  // Installer registry auto-refresh toggle. Persisted so the green toggle
  // survives closing/reopening the installer, and so the app-level poller keeps
  // the registry cache warm in the background while the installer is closed.
  installerAutoRefresh: "penguin-installer-auto-refresh",
  // Survives Penguin main-webview reloads — e.g. user right-clicks the
  // page and picks "Reload" from the OS context menu. Without this
  // the active module resets to "client" because every module-open
  // flag is just a `useState(false)`.
  activeModule: "penguin-active-module",
  // Last time the user opened the error-log dialog. Used to count
  // "unread" entries (errors with timestamp > this value) for the
  // StatusBar badge.
  errorLogLastSeenAt: "penguin-error-log-last-seen-at",
} as const;

export const ENVIRONMENT_VALUE_KEYS: Record<PersistedProtocol, string> = {
  "grpc-web": "penguin-grpc-web-environments",
  grpc: "penguin-grpc-environments",
  sdk: "penguin-sdk-environments",
  rest: "penguin-rest-environments",
};

export const ACTIVE_ENV_VALUE_KEYS: Record<PersistedProtocol, string> = {
  "grpc-web": "penguin-grpc-web-active-env",
  grpc: "penguin-grpc-active-env",
  sdk: "penguin-sdk-active-env",
  rest: "penguin-rest-active-env",
};

export const LEGACY_BROWSER_STORAGE_KEYS = [
  ...Object.values(APP_VALUE_KEYS),
  ...Object.values(ENVIRONMENT_VALUE_KEYS),
  ...Object.values(ACTIVE_ENV_VALUE_KEYS),
];
