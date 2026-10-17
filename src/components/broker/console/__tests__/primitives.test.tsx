import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { StateBadge } from "../primitives/StateBadge";
import { ConsoleSelect, type ConsoleSelectOption } from "../primitives/ConsoleSelect";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";

describe("InfoTip", () => {
  it("reveals its reason and closes on Escape without reaching outer handlers", () => {
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    try {
      render(<InfoTip label="Backlog">Counts entries.</InfoTip>);
      fireEvent.click(screen.getByRole("button", { name: "Backlog: details" }));
      expect(screen.getByRole("note")).toHaveTextContent("Counts entries.");
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      expect(screen.queryByRole("note")).toBeNull();
      expect(outer).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outer);
    }
  });

  it("is keyboard reachable and announces its reason while closed", () => {
    render(<InfoTip label="Backlog">Counts entries.</InfoTip>);
    const trigger = screen.getByRole("button", { name: "Backlog: details" });
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger).not.toHaveAttribute("tabindex", "-1");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAccessibleDescription("Counts entries.");
  });

  it("never triggers the clickable row it sits in", () => {
    const rowClick = vi.fn();
    const rowKey = vi.fn();
    render(
      <div role="row" tabIndex={0} onClick={rowClick} onKeyDown={rowKey}>
        <InfoTip label="Backlog">Counts entries.</InfoTip>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Backlog: details" });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(trigger, { key: " " });
    fireEvent.click(screen.getByRole("note"));
    expect(rowClick).not.toHaveBeenCalled();
    expect(rowKey).not.toHaveBeenCalled();
  });

  it("closes when the pointer goes down outside it", () => {
    render(<div><InfoTip label="Backlog">Counts entries.</InfoTip><p>elsewhere</p></div>);
    fireEvent.click(screen.getByRole("button", { name: "Backlog: details" }));
    fireEvent.pointerDown(screen.getByText("elsewhere"));
    expect(screen.queryByRole("note")).toBeNull();
  });
});

describe("MetricValue", () => {
  it("renders a measured 0 as a plain 0", () => {
    const { container } = render(<MetricValue label="Backlog" value={{ kind: "measured", text: "0", approximate: false }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "measured");
    expect(container).toHaveTextContent(/^0$/);
  });

  it("prefixes an approximate value with ≈", () => {
    const { container } = render(<MetricValue label="Backlog" value={{ kind: "measured", text: "1,400", approximate: true }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "approximate");
    expect(container).toHaveTextContent(/^≈ 1,400$/);
  });

  it("renders a lower bound as ≥ and never also as ≈", () => {
    const { container } = render(<MetricValue label="Backlog" value={{ kind: "lowerBound", text: "1,400", approximate: true }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "lowerBound");
    expect(container).toHaveTextContent(/^≥ 1,400$/);
  });

  it("renders unavailable as — with the reason behind a reachable ⓘ, never as 0", () => {
    const { container } = render(<MetricValue label="Backlog" value={{ kind: "unavailable", reason: "Not loaded on the broker" }} />);
    expect(container.firstChild).toHaveAttribute("data-value-state", "unavailable");
    expect(container).toHaveTextContent("—");
    expect(container).not.toHaveTextContent("0");
    const trigger = screen.getByRole("button", { name: "Backlog: details" });
    expect(trigger).toHaveAccessibleDescription("Not loaded on the broker");
    fireEvent.click(trigger);
    expect(screen.getByRole("note")).toHaveTextContent("Not loaded on the broker");
  });
});

describe("StateBadge", () => {
  it("carries its tone and optional reason", () => {
    render(<StateBadge tone="amber" info="The broker deletes this topic about 1–2 min after it has no subscriptions and no producers.">Deleted when inactive</StateBadge>);
    expect(screen.getByText("Deleted when inactive").closest(".bc-badge")).toHaveAttribute("data-tone", "amber");
    fireEvent.click(screen.getByRole("button", { name: "Deleted when inactive: details" }));
    expect(screen.getByRole("note")).toHaveTextContent(/1–2 min/);
  });

  it("uses infoLabel for a non-text badge and shows no ⓘ without info", () => {
    const { rerender } = render(<StateBadge tone="green" info="Reachable." infoLabel="Broker"><b>OK</b></StateBadge>);
    expect(screen.getByRole("button", { name: "Broker: details" })).toBeInTheDocument();
    rerender(<StateBadge tone="grey">Idle</StateBadge>);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Idle").closest(".bc-badge")).toHaveAttribute("data-tone", "grey");
  });
});

const OPTIONS: ConsoleSelectOption[] = [
  { value: "public/p 1", label: "p 1" },
  { value: "public/a%2Fb", label: "a%2Fb", detail: "3 topics" },
  { value: "public/billing", label: "billing" },
];

function Harness({ onChange, initial = "public/p 1" }: { onChange(value: string): void; initial?: string }) {
  const [value, setValue] = useState(initial);
  return <ConsoleSelect label="Namespace" value={value} options={OPTIONS} onChange={(next) => { setValue(next); onChange(next); }} />;
}

function activeLabel(trigger: HTMLElement): string | null {
  const id = trigger.getAttribute("aria-activedescendant");
  return id ? document.getElementById(id)?.querySelector("span")?.textContent ?? null : null;
}

describe("ConsoleSelect", () => {
  it("keyboard_selection_round_trips_exact_values", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox", { name: "Namespace" })).toBeInTheDocument();
    expect(activeLabel(trigger)).toBe("p 1");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(activeLabel(trigger)).toBe("a%2Fb");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/a%2Fb");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(activeLabel(trigger)).toBe("a%2Fb");
    fireEvent.keyDown(trigger, { key: "End" });
    expect(activeLabel(trigger)).toBe("billing");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/billing");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Home" });
    expect(activeLabel(trigger)).toBe("p 1");
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "p" });
    expect(activeLabel(trigger)).toBe("p 1");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("public/p 1");
    expect(trigger).toHaveTextContent("p 1");
  });

  it("clamps ArrowUp at the first option and ArrowDown at the last", () => {
    render(<Harness onChange={vi.fn()} initial="public/a%2Fb" />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(activeLabel(trigger)).toBe("a%2Fb");
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(activeLabel(trigger)).toBe("p 1");
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(activeLabel(trigger)).toBe("p 1");
    fireEvent.keyDown(trigger, { key: "End" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(activeLabel(trigger)).toBe("billing");
  });

  it("selects with Space", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    fireEvent.keyDown(trigger, { key: " " });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "End" });
    fireEvent.keyDown(trigger, { key: " " });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("public/billing");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes on Tab without selecting", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "End" });
    fireEvent.keyDown(trigger, { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(trigger).toHaveTextContent("p 1");
  });

  it("selects an option by pointer and marks the current value", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Namespace" }));
    expect(screen.getByRole("option", { name: "p 1" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("option", { name: /a%2Fb/ }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("public/a%2Fb");
  });

  it("moves the active option with the pointer", () => {
    render(<Harness onChange={vi.fn()} />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    fireEvent.click(trigger);
    fireEvent.pointerMove(screen.getByRole("option", { name: "billing" }));
    expect(activeLabel(trigger)).toBe("billing");
  });

  it("shows the placeholder for a value with no option and stays shut when disabled", () => {
    render(<ConsoleSelect label="Namespace" value="" options={OPTIONS} onChange={vi.fn()} placeholder="Choose" disabled />);
    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    expect(trigger).toHaveTextContent("Choose");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("ConsoleDrawer", () => {
  it("is one labelled region that expands and closes on Escape", () => {
    const onClose = vi.fn();
    const onExpandedChange = vi.fn();
    render(<ConsoleDrawer open title="Send to orders" subtitle="persistent://public/p1/orders" expanded={false} onExpandedChange={onExpandedChange} onClose={onClose}>Body</ConsoleDrawer>);
    const drawer = screen.getByRole("complementary", { name: "Send to orders" });
    expect(drawer).toHaveAttribute("data-expanded", "false");
    expect(drawer).toHaveTextContent("persistent://public/p1/orders");
    fireEvent.click(screen.getByRole("button", { name: "Expand drawer" }));
    expect(onExpandedChange).toHaveBeenCalledWith(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("renders nothing when closed and collapses when expanded", () => {
    const onExpandedChange = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(<ConsoleDrawer open={false} title="Message" expanded={false} onExpandedChange={onExpandedChange} onClose={onClose}>Body</ConsoleDrawer>);
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    rerender(<ConsoleDrawer open title="Message" expanded onExpandedChange={onExpandedChange} onClose={onClose} footer={<button type="button">Send</button>}>Body</ConsoleDrawer>);
    expect(screen.getByRole("complementary", { name: "Message" })).toHaveAttribute("data-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse drawer" }));
    expect(onExpandedChange).toHaveBeenCalledWith(false);
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close drawer" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("ignores Escape while an input method is composing", () => {
    const onClose = vi.fn();
    render(<ConsoleDrawer open title="Send" expanded={false} onExpandedChange={vi.fn()} onClose={onClose}>Body</ConsoleDrawer>);
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Escape closes only the topmost layer: an open ⓘ or select list before the drawer", () => {
    const onClose = vi.fn();
    render(
      <ConsoleDrawer open title="Send to orders" expanded={false} onExpandedChange={vi.fn()} onClose={onClose}>
        <InfoTip label="Key">Partition key.</InfoTip>
        <Harness onChange={vi.fn()} />
      </ConsoleDrawer>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Key: details" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Key: details" }), { key: "Escape" });
    expect(screen.queryByRole("note")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    const trigger = screen.getByRole("combobox", { name: "Namespace" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
