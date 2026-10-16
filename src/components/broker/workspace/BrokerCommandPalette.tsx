import { useId, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { UseBrokerWorkspaceResult } from "@/hooks/useBrokerWorkspace";
import { brokerTargetKey, type BrokerDestination } from "@/lib/broker-workspace";

export function BrokerCommandPalette({ workspace, onClose, onHelp, onRefresh }: {
  workspace: UseBrokerWorkspaceResult; onClose(): void; onHelp(): void; onRefresh(): void;
}) {
  const [query, setQuery] = useState(""); const [selected, setSelected] = useState(0); const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => {
    const commands: Array<{id:string;label:string;detail:string;run():void}> = (["dashboard", "explorer", "playground", "diagnostics", "connections"] as BrokerDestination[]).map(destination => ({
      id: destination, label: `Go to ${destination[0].toUpperCase()}${destination.slice(1)}`, detail: "Workspace command", run: () => workspace.setDestination(destination),
    }));
    commands.push({ id: "refresh", label: "Refresh current scope", detail: "Read-only refresh", run: onRefresh },
      { id: "help", label: "Keyboard shortcuts", detail: "Workspace command", run: onHelp });
    const connections = workspace.connectionController.connections.map(connection => ({ id: `connection:${connection.id}`, label: connection.name,
      detail: `Connection · ${connection.environmentKind}`, run: () => workspace.connectionController.setActive(connection.id) }));
    const observed = [...new Map(workspace.explorer.observedTopics.map(topic => [brokerTargetKey(topic), topic])).values()];
    return [...commands, ...connections, ...observed.map(topic => ({ id: brokerTargetKey(topic), label: topic.fullName,
      detail: "Observed topic · active connection", run: () => workspace.openTopic(topic) }))];
  }, [workspace, onHelp, onRefresh]);
  const matches = entries.filter(entry => `${entry.label} ${entry.detail}`.toLowerCase().includes(query.toLowerCase()));
  const active = Math.min(selected, Math.max(0, matches.length - 1));
  const choose = (index: number) => { const entry = matches[index]; if (entry) { onClose(); entry.run(); } };
  const move = (index: number) => { setSelected(index); list.current?.children[index]?.scrollIntoView({ block: "nearest" }); };
  return <Dialog open onOpenChange={onClose}><DialogContent className="broker-command-palette" aria-label="Broker command palette" onClose={onClose}>
    <DialogTitle>Broker commands</DialogTitle>
    <input role="combobox" aria-label="Filter Broker commands" aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
      aria-activedescendant={matches.length ? `${id}-${active}` : undefined} value={query} autoComplete="off"
      onChange={event => { setQuery(event.target.value); setSelected(0); }} onKeyDown={event => {
        // Keep IME cancellation and keys already handled by the input from
        // reaching the shared Dialog's document-level Escape listener.
        if (event.nativeEvent.isComposing || event.defaultPrevented) {
          event.stopPropagation();
          return;
        }
        const next = event.key === "ArrowDown" ? (active + 1) % matches.length : event.key === "ArrowUp" ? (active + matches.length - 1) % matches.length : event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1 : null;
        if (next !== null && matches.length) { event.preventDefault(); move(next); }
        if (event.key === "Enter") { event.preventDefault(); choose(active); }
      }} />
    <p>Commands, saved connection references and already observed topics on this connection. No cluster-wide search. Use Explorer’s full-name field to verify a known topic.</p>
    <div ref={list} id={`${id}-list`} role="listbox" aria-label="Broker commands" className="broker-command-results">
      {matches.map((entry, index) => <div role="option" aria-selected={index === active} id={`${id}-${index}`} key={entry.id}
        onPointerMove={() => setSelected(index)} onClick={() => choose(index)}><span>{entry.label}</span><small>{entry.detail}</small></div>)}
    </div>{!matches.length && <p role="status">No matching commands or observed resources</p>}
    <button onClick={onClose}>Close palette</button>
  </DialogContent></Dialog>;
}
