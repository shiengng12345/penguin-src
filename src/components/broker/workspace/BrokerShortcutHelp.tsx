import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
export function BrokerShortcutHelp({ onClose }: { onClose(): void }) {
  return <Dialog open onOpenChange={onClose}><DialogContent className="broker-shortcut-help" aria-label="Broker keyboard shortcuts" onClose={onClose}>
    <button onClick={onClose}>Close shortcuts</button><DialogTitle>Broker keyboard shortcuts</DialogTitle>
    <p>Outside inputs, editors, composition and other dialogs. Commands keep their normal confirmation steps.</p>
    <dl><dt>⌘ / Ctrl + K</dt><dd>Commands, connections and observed topics</dd>
      <dt>⌘ / Ctrl + F</dt><dd>Focus this view’s search (or command palette)</dd>
      <dt>⌘ / Ctrl + R · r</dt><dd>Refresh current scope; Playground refreshes local history</dd>
      <dt>⌘ / Ctrl + W</dt><dd>Close active Explorer resource</dd>
      <dt>⌘ / Ctrl + Enter</dt><dd>Prepare only, inside the Playground editor</dd>
      <dt>1 / 2 / 3 / 4 / 5</dt><dd>Connections / Dashboard / Explorer / Playground / Diagnostics</dd>
      <dt>g / t / o / ?</dt><dd>Diagnostics / Playground / Dashboard / Shortcuts</dd>
      <dt>/</dt><dd>Explorer namespace search</dd></dl>
  </DialogContent></Dialog>;
}
