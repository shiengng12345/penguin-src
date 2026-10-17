import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown } from "lucide-react";

export interface ConsoleSelectOption { value: string; label: string; detail?: string }

/** Styled select-only combobox (spec §5): exact values, full keyboard
 *  behaviour (arrows, Home/End, type-ahead, Enter, Escape, Tab). */
export function ConsoleSelect({ label, value, options, onChange, disabled = false, placeholder = "Select…" }: {
  label: string; value: string; options: ConsoleSelectOption[]; onChange(value: string): void; disabled?: boolean; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const selected = options.findIndex((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, id]);

  const openList = () => {
    if (disabled || options.length === 0) return;
    setActive(Math.max(0, selected));
    setOpen(true);
  };
  const choose = (index: number) => {
    const option = options[index];
    setOpen(false);
    if (option && option.value !== value) onChange(option.value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); openList(); }
      return;
    }
    switch (event.key) {
      case "Escape": event.preventDefault(); event.stopPropagation(); setOpen(false); return;
      case "ArrowDown": event.preventDefault(); setActive((i) => Math.min(options.length - 1, i + 1)); return;
      case "ArrowUp": event.preventDefault(); setActive((i) => Math.max(0, i - 1)); return;
      case "Home": event.preventDefault(); setActive(0); return;
      case "End": event.preventDefault(); setActive(options.length - 1); return;
      case "Enter": case " ": event.preventDefault(); choose(active); return;
      case "Tab": setOpen(false); return;
      default:
        if (event.key.length === 1) {
          const now = Date.now();
          typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase(), at: now };
          const match = options.findIndex((option) => option.label.toLowerCase().startsWith(typed.current.text));
          if (match >= 0) setActive(match);
        }
    }
  };

  return (
    <div className="bc-select" ref={root}>
      <button type="button" role="combobox" className="bc-select-trigger" aria-label={label} aria-haspopup="listbox"
        aria-expanded={open} aria-controls={`${id}-list`} aria-activedescendant={open ? `${id}-${active}` : undefined}
        disabled={disabled} onKeyDown={onKeyDown} onClick={() => (open ? setOpen(false) : openList())}>
        <span>{selected >= 0 ? options[selected].label : placeholder}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <ul role="listbox" id={`${id}-list`} aria-label={label} className="bc-select-list">
          {options.map((option, index) => (
            <li key={option.value} id={`${id}-${index}`} role="option" aria-selected={option.value === value}
              data-active={index === active} onPointerMove={() => setActive(index)} onPointerDown={(event) => event.preventDefault()} onClick={() => choose(index)}>
              <span>{option.label}</span>{option.detail && <small>{option.detail}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
