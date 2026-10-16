import type { BrokerEditGroup } from "@/lib/broker-message-history";
import { useEffect, useRef } from "react";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { insertNewline } from "@codemirror/commands";
import { syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { json } from "@codemirror/lang-json";
import type { SendPayloadEncoding } from "@penguin/broker-contracts";
export interface BrokerMessageEditorProps {
    value: string;
    onChange(value: string, group?: BrokerEditGroup): void;
    onUndo(): void;
    onRedo(): void;
    encoding: SendPayloadEncoding;
    readonly: boolean;
    onPrepare(): void;
}
/** Dedicated editor: no shared JsonEditor Enter/format behavior or document events.
 * Workspace-owned bounded Undo/Redo replaces unrelated native contenteditable history.
 * Controlled target/draft synchronization never creates editor-local history. */
export function BrokerMessageEditor(props: BrokerMessageEditorProps) {
    const parent = useRef<HTMLDivElement>(null), view = useRef<EditorView | null>(null), current = useRef(props);
    current.current = props;
    const compartments = useRef({ editable: new Compartment(), language: new Compartment(), theme: new Compartment() }).current;
    useEffect(() => {
        const editor = new EditorView({ parent: parent.current!, state: EditorState.create({ doc: current.current.value, extensions: [
                    lineNumbers(), EditorView.lineWrapping, EditorState.lineSeparator.of("\n"),
                    syntaxHighlighting(HighlightStyle.define([{ tag: tags.propertyName, color: "var(--broker-syntax-property, var(--broker-accent, var(--color-primary)))" }, { tag: tags.string, color: "var(--broker-syntax-string, var(--broker-success, var(--color-success, #16803c)))" }, { tag: [tags.number, tags.bool, tags.null], color: "var(--broker-syntax-literal, var(--broker-warning, var(--color-warning, #b06000)))" }])),
                    compartments.editable.of([EditorState.readOnly.of(current.current.readonly), EditorView.editable.of(!current.current.readonly)]),
                    compartments.language.of(current.current.encoding === 'json' ? json() : []),
                    compartments.theme.of(EditorView.theme({ '&': { height: '100%', fontSize: '13px', backgroundColor: 'transparent', color: 'var(--broker-text, var(--color-foreground))' }, '.cm-scroller': { overflow: 'auto', fontFamily: 'monospace' }, '.cm-content': { minHeight: '140px', padding: '12px 0' }, '.cm-gutters': { backgroundColor: 'var(--broker-secondary, var(--color-muted))', color: 'var(--broker-support, var(--color-muted-foreground))', border: 'none' }, '&.cm-focused': { outline: '2px solid var(--broker-accent, var(--color-ring))', outlineOffset: '-2px' } })),
                    EditorView.contentAttributes.of({ 'aria-label': 'Payload', role: 'textbox', 'aria-multiline': 'true' }),
                    Prec.highest(EditorView.domEventHandlers({ keydown: (event) => {
                            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
                                event.preventDefault();
                                event.stopPropagation();
                                if (!current.current.readonly)
                                    current.current.onPrepare();
                                return true;
                            }
                            const mod = event.ctrlKey || event.metaKey;
                            if (mod && !event.altKey && !event.isComposing && (event.key.toLowerCase() === 'z' || (event.ctrlKey && event.key.toLowerCase() === 'y'))) {
                                event.preventDefault();
                                event.stopPropagation();
                                if (!current.current.readonly) {
                                    if (event.key.toLowerCase() === 'y' || event.shiftKey)
                                        current.current.onRedo();
                                    else
                                        current.current.onUndo();
                                }
                                return true;
                            }
                            return false;
                        }, beforeinput: (event) => {
                            if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo')
                                return false;
                            event.preventDefault();
                            event.stopPropagation();
                            if (!current.current.readonly) {
                                if (event.inputType === 'historyUndo')
                                    current.current.onUndo();
                                else
                                    current.current.onRedo();
                            }
                            return true;
                        } })),
                    keymap.of([{ key: 'Enter', run: insertNewline }]),
                    EditorView.updateListener.of(update => {
                        if (update.docChanged) {
                            // Browser-native Backspace can arrive as input.type. Classify a pure
                            // deletion by its actual change so it cannot merge into typing.
                            let removed = 0, inserted = 0;
                            update.changes.iterChanges((from, to, _fromB, _toB, text) => { removed += to - from; inserted += text.length; });
                            const group: BrokerEditGroup | undefined = removed > 0 && inserted === 0 ? 'delete' : update.transactions.some(t => t.isUserEvent('input.type')) ? 'typing' : update.transactions.some(t => t.isUserEvent('delete')) ? 'delete' : undefined;
                            if (group)
                                current.current.onChange(update.state.doc.toString(), group);
                            else
                                current.current.onChange(update.state.doc.toString());
                        }
                    }),
                ] }) });
        view.current = editor;
        return () => { view.current = null; editor.destroy(); };
    }, [compartments]);
    useEffect(() => {
        const editor = view.current;
        if (!editor)
            return;
        if (editor.state.doc.toString() !== props.value)
            editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: props.value } });
    });
    useEffect(() => { view.current?.dispatch({ effects: [compartments.editable.reconfigure([EditorState.readOnly.of(props.readonly), EditorView.editable.of(!props.readonly)]), compartments.language.reconfigure(props.encoding === 'json' ? json() : [])] }); }, [props.readonly, props.encoding, compartments]);
    return <div ref={parent} className="broker-message-editor"/>;
}
