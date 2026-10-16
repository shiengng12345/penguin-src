export type BrokerShortcut = "connections" | "overview" | "topics" | "send" | "developer" | "help" | "refresh" | "palette" | "search" | "close";

export interface BrokerShortcutInput {
  key: string;
  target: EventTarget | null;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  shiftKey?: boolean;
}

export function resolveBrokerShortcut(input: BrokerShortcutInput): BrokerShortcut | null {
  if (input.defaultPrevented || input.isComposing || input.altKey || isEditableTarget(input.target)) return null;
  if (input.metaKey || input.ctrlKey) {
    if (input.shiftKey) return null;
    return ({ k: "palette", f: "search", r: "refresh", w: "close" } as const)[input.key.toLowerCase() as "k"] ?? null;
  }
  switch (input.key.toLowerCase()) {
    case "1": return "connections";
    case "2":
    case "o": return "overview";
    case "3": return "topics";
    case "4":
    case "t": return "send";
    case "5":
    case "g": return "developer";
    case "?": return "help";
    case "r": return "refresh";
    default: return null;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.contentEditable === "true") return true;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], .cm-editor, [role='dialog'], [role='menu']"));
}
