import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConsoleShell } from "../shell/ConsoleShell";

const renderShell = (onNavigate = vi.fn(), destination: "topics" | "subscriptions" | "connections" = "subscriptions") =>
  render(
    <ConsoleShell topBar={<header>Top</header>} destination={destination} onNavigate={onNavigate} density="comfortable"
      drawer={<aside role="complementary" aria-label="Send to orders">Drawer</aside>}>
      Page
    </ConsoleShell>,
  );

describe("ConsoleShell (spec §3)", () => {
  it("offers exactly Topics, Subscriptions and Connections and hosts one drawer", () => {
    const onNavigate = vi.fn();
    renderShell(onNavigate);
    const consoleRegion = screen.getByRole("region", { name: "Broker console" });
    expect(consoleRegion).toHaveAttribute("data-density", "comfortable");
    const nav = screen.getByRole("navigation", { name: "Broker destinations" });
    expect(within(nav).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Topics", "Subscriptions", "Connections"]);
    expect(within(nav).getByRole("button", { name: "Subscriptions" })).toHaveAttribute("aria-current", "page");
    for (const removed of ["Dashboard", "Explorer", "Playground", "Diagnostics"]) {
      expect(within(nav).queryByRole("button", { name: removed })).toBeNull();
    }
    fireEvent.click(within(nav).getByRole("button", { name: "Connections" }));
    expect(onNavigate).toHaveBeenCalledWith("connections");
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("data-destination", "subscriptions");
    expect(within(main).getAllByRole("complementary")).toHaveLength(1);
  });

  it("marks only the active destination with aria-current", () => {
    renderShell(vi.fn(), "topics");
    const nav = screen.getByRole("navigation", { name: "Broker destinations" });
    const current = within(nav).getAllByRole("button").filter((button) => button.hasAttribute("aria-current"));
    expect(current.map((button) => button.getAttribute("aria-label"))).toEqual(["Topics"]);
  });

  it("is reachable by keyboard in order and activates with Enter and Space", async () => {
    const onNavigate = vi.fn();
    const user = userEvent.setup();
    renderShell(onNavigate);
    for (const name of ["Topics", "Subscriptions", "Connections"]) {
      await user.tab();
      expect(screen.getByRole("button", { name })).toHaveFocus();
    }
    await user.keyboard("{Enter}");
    expect(onNavigate).toHaveBeenLastCalledWith("connections");
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Topics" })).toHaveFocus();
    await user.keyboard(" ");
    expect(onNavigate).toHaveBeenLastCalledWith("topics");
  });

  it("carries no explanatory sentences in the navigation (spec §3.2)", () => {
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Broker destinations" });
    expect(nav.textContent).toBe("TopicsSubscriptionsConnections");
  });
});
