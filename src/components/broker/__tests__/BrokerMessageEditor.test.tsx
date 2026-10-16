import { useReducer } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { BrokerMessageEditor } from "../workspace/BrokerMessageEditor";
import { formatBrokerJson } from "@/lib/broker-message-format";
it("preserves token lexemes during explicit JSON Format", () => {
    expect(formatBrokerJson('{"n":9007199254740993123,"d":1.2300e+04,"s":"\\u4f60"}')).toBe('{\n  "n": 9007199254740993123,\n  "d": 1.2300e+04,\n  "s": "\\u4f60"\n}');
});
it("actual transactions preserve whitespace Unicode and Enter; ModEnter is consumed once and readonly reconfigures", () => {
    const change = vi.fn(), prepare = vi.fn(), bubble = vi.fn();
    const props = { value: ' {"你好": 9007199254740993}  ', onChange: change, encoding: "json" as const, readonly: false, onPrepare: prepare, onUndo: vi.fn(), onRedo: vi.fn() };
    const { rerender, container } = render(<div onKeyDown={bubble}><BrokerMessageEditor {...props}/></div>);
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: props.value + '\n' } }));
    expect(change).toHaveBeenLastCalledWith(props.value + '\n');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Payload' }), { key: 'Enter' });
    expect(change).toHaveBeenLastCalledWith('\n' + props.value + '\n');
    bubble.mockClear();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Payload' }), { key: 'Enter', ctrlKey: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(bubble).not.toHaveBeenCalled();
    rerender(<div><BrokerMessageEditor {...props} readonly/></div>);
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
});
it('restores the authoritative draft when a parent rejects an edit without changing value', () => {
    function Controlled() { const [, rerender] = useReducer(n => n + 1, 0); return <BrokerMessageEditor value="retained" onChange={() => rerender()} encoding="utf8" readonly={false} onPrepare={() => { }} onUndo={() => { }} onRedo={() => { }}/>; }
    const { container } = render(<Controlled />);
    const editor = EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'rejected' } }));
    expect(editor.state.doc.toString()).toBe('retained');
});
it('separates browser deletion from typing and routes keyboard/menu history only when editable', () => {
    const onChange = vi.fn(), onUndo = vi.fn(), onRedo = vi.fn();
    const props = { value: 'typed', onChange, onUndo, onRedo, encoding: 'utf8' as const, readonly: false, onPrepare: vi.fn() };
    const { container, rerender } = render(<BrokerMessageEditor {...props}/>);
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, to: 5, insert: '' }, annotations: Transaction.userEvent.of('input.type') }));
    expect(onChange).toHaveBeenLastCalledWith('', 'delete');
    const textbox = screen.getByRole('textbox', { name: 'Payload' });
    fireEvent.keyDown(textbox, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(textbox, { key: 'z', metaKey: true, shiftKey: true });
    const menuUndo = new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true });
    fireEvent(textbox, menuUndo);
    expect(menuUndo.defaultPrevented).toBe(true);
    expect(onUndo).toHaveBeenCalledTimes(2);
    expect(onRedo).toHaveBeenCalledTimes(1);
    rerender(<BrokerMessageEditor {...props} readonly/>);
    fireEvent.keyDown(textbox, { key: 'z', ctrlKey: true });
    fireEvent(textbox, new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true, cancelable: true }));
    expect(onUndo).toHaveBeenCalledTimes(2);
    expect(onRedo).toHaveBeenCalledTimes(1);
});
