import { describe, expect, it } from "vitest";
import { auctionActivityWasCleared, clearDemoAuctionActivity, reopenDemoAuction } from "./auction-activity";
import { createDemoAuctionState } from "./demo-auction";

describe("local demo activity deletion", () => {
  it("clears bids and participants while preserving event settings, lifecycle and images", () => {
    const state = createDemoAuctionState();
    const next = clearDemoAuctionActivity(state);
    expect(next.bids).toEqual([]);
    expect(next.participants).toEqual([]);
    expect(next.auctions).toEqual(state.auctions.map(auction => ({ ...auction, activity_revision: 1 })));
    expect(state.bids).toHaveLength(3);
  });
  it("clears only one event’s bids and preserves participants and other bids", () => {
    const state = createDemoAuctionState();
    state.bids.push({ ...state.bids[0], id: "other-bid", auction_id: state.auctions[1].id });
    const next = clearDemoAuctionActivity(state, state.auctions[0].id);
    expect(next.bids).toEqual([state.bids[3]]);
    expect(next.participants).toBe(state.participants);
    expect(next.auctions.slice(1)).toEqual(state.auctions.slice(1));
    expect(auctionActivityWasCleared(state.auctions[0], next.auctions[0])).toBe(true);
  });
  it("distinguishes activity clears from event edits, event changes and legacy records", () => {
    const auction = createDemoAuctionState().auctions[0];
    expect(auctionActivityWasCleared(auction, { ...auction, title: "Changed title", activity_revision: 0 })).toBe(false);
    expect(auctionActivityWasCleared(auction, { ...auction, activity_revision: 1 })).toBe(true);
    expect(auctionActivityWasCleared(auction, { ...auction, id: "other", activity_revision: 1 })).toBe(false);
    expect(auctionActivityWasCleared(null, auction)).toBe(false);
  });
  it("reopens a cleared ended demo event with a new countdown and preserved participants", () => {
    const state = createDemoAuctionState();
    const event = { ...state.auctions[1], status: "ended" as const, ends_at: "2026-12-14T17:00:00Z" };
    state.auctions[1] = event;
    const now = Date.parse("2026-12-14T18:00:00Z");
    const next = reopenDemoAuction(state, event.id, now);
    expect(next.auctions[1]).toEqual({ ...event, status: "active", starts_at: "2026-12-14T18:00:15.000Z", ends_at: null, presentation_selected: true });
    expect(next.auctions[0]).toMatchObject({ status: "ended", ends_at: "2026-12-14T18:00:00.000Z", presentation_selected: false });
    expect(next.bids).toBe(state.bids);
    expect(next.participants).toBe(state.participants);
    expect(next.auctions[2]).toEqual({ ...state.auctions[2], presentation_selected: false });
  });
  it("requires deletion of every bid in the selected demo event before reopening", () => {
    const state = createDemoAuctionState();
    state.auctions[0].status = "ended";
    expect(() => reopenDemoAuction(state, state.auctions[0].id)).toThrow("Delete all bids");
    const cleared = clearDemoAuctionActivity(state, state.auctions[0].id);
    expect(reopenDemoAuction(cleared, state.auctions[0].id).auctions[0].status).toBe("active");
  });
  it("rejects upcoming, active and missing demo events", () => {
    const state = createDemoAuctionState();
    for (const id of [state.auctions[0].id, state.auctions[1].id, "missing"]) {
      expect(() => reopenDemoAuction(state, id)).toThrow("Only an ended event");
    }
  });
});
