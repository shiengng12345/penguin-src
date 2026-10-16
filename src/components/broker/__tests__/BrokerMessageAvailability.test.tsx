import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { BrokerMessageAvailability } from "../workspace/BrokerMessageAvailability";

vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn()}));

it("renders only real navigation without fake message rows or any browse IPC",async()=>{
  const user=userEvent.setup(),playground=vi.fn(),subscriptions=vi.fn();
  render(<BrokerMessageAvailability onPlayground={playground} onSubscriptions={subscriptions}/>);
  expect(screen.getByText(/Message browsing is unavailable/)).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.queryByText(/sample message|message payload|message id/i)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button",{name:"View subscriptions"}));
  await user.click(screen.getByRole("button",{name:"Open in Playground"}));
  expect(subscriptions).toHaveBeenCalledTimes(1);expect(playground).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalled();
});
