import { EditorView } from "@codemirror/view";

/**
 * The style nonce Tauri put on index.html's carrier <style> (it adds the same nonce to the CSP's style-src).
 * Empty where no nonce is issued: the dev server and the browser harness, which send no CSP.
 */
export function styleNonce(): string {
  const carrier = document.querySelector<HTMLStyleElement>("style[data-csp-nonce-carrier]");
  return carrier?.nonce || carrier?.getAttribute("nonce") || "";
}

/** Every editor takes this: the release CSP (style-src 'self') admits CodeMirror's injected <style> only by nonce. */
export const editorCspNonce = () => EditorView.cspNonce.of(styleNonce());
