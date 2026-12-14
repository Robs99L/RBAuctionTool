import { describe, expect, it } from "vitest";
import { auctionActivityWasCleared, clearDemoAuctionActivity } from "./auction-activity";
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
});
