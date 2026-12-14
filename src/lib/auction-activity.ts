import type { DemoAuctionState } from "@/lib/demo-auction";
import type { Auction } from "@/lib/types";

export type AuctionActivityScope = "all" | "event";

export type ClearAuctionActivityResult = {
  deletedParticipantCount: number;
  deletedBidCount: number;
  deletedWinnerCount: number;
};

export function auctionActivityWasCleared(previous: Auction | null | undefined, next: Auction | null | undefined) {
  return Boolean(previous && next && previous.id === next.id
    && (previous.activity_revision ?? 0) !== (next.activity_revision ?? 0));
}

export function clearDemoAuctionActivity(state: DemoAuctionState, auctionId?: string): DemoAuctionState {
  return {
    ...state,
    auctions: state.auctions.map(auction => !auctionId || auction.id === auctionId
      ? { ...auction, activity_revision: (auction.activity_revision ?? 0) + 1 }
      : auction),
    bids: auctionId ? state.bids.filter(bid => bid.auction_id !== auctionId) : [],
    participants: auctionId ? state.participants : [],
  };
}

export function reopenDemoAuction(state: DemoAuctionState, auctionId: string): DemoAuctionState {
  const selected = state.auctions.find(auction => auction.id === auctionId);
  if (!selected || selected.status !== "ended") throw new Error("Only an ended event can be reopened.");
  if (state.bids.some(bid => bid.auction_id === auctionId)) {
    throw new Error("Delete all bids for this event before reopening it.");
  }
  return {
    ...state,
    auctions: state.auctions.map(auction => auction.id === auctionId
      ? { ...auction, status: "upcoming" as const, starts_at: null, ends_at: null }
      : auction),
  };
}
