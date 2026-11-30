import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ ready: true, now: 0 }));
vi.mock("@/lib/use-auction-clock", () => ({ useAuctionClock: () => clock.ready }));
vi.mock("@/lib/auction-clock", () => ({ getAuctionNow: () => clock.now }));

import { AuctionStartNotice } from "./auction-start-notice";

const startsAt = "2026-11-30T12:00:15.000Z";
const start = Date.parse(startsAt);
const render = (status: "active" | "upcoming" | "ended" = "active") =>
  renderToStaticMarkup(createElement(AuctionStartNotice, { startsAt, status }));

beforeEach(() => { clock.ready = true; clock.now = start - 15_000; });
afterEach(() => vi.restoreAllMocks());

describe("admin start notice", () => {
  it("uses the actual remaining countdown instead of a fixed 15-second message", () => {
    expect(render()).toContain("Bidding opens in 15 seconds.");
    clock.now = start - 7_000;
    expect(render()).toContain("Bidding opens in 7 seconds.");
    clock.now = start - 1;
    expect(render()).toContain("Bidding opens in 1 second.");
  });

  it("reports open bidding at the exact start and after the visual timer elapses", () => {
    for (const now of [start, start + 10_000, start + 180_000]) {
      clock.now = now;
      expect(render()).toContain("Bidding is open.");
      expect(render()).not.toContain("Bidding opens in");
    }
  });

  it("waits for the shared clock before claiming bidding is open", () => {
    clock.ready = false;
    clock.now = start + 60_000;
    expect(render()).toContain("Synchronizing auction time");
    expect(render()).not.toContain("Bidding is open.");
  });

  it("does not show a start notice for upcoming or ended events", () => {
    expect(render("upcoming")).toBe("");
    expect(render("ended")).toBe("");
  });
});
