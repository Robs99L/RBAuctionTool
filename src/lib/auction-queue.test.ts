import { describe, expect, it } from "vitest";

import {
  applyAuctionQueueEvent,
  moveAuctionInQueue,
  selectCurrentAuction,
  selectNextAuction,
  selectParticipantAuction,
  selectPresentationAuction,
} from "./auction-queue";
import type { Auction } from "./types";

function lot(id: string, sortOrder: number, status: Auction["status"]): Auction {
  return {
    id,
    title: id,
    description: "",
    image_url: null,
    starting_price: 10,
    minimum_increment: 1,
    maximum_bid_difference: null,
    winner_count: 1,
    timer_duration_seconds: 120,
    currency: "EUR",
    status,
    starts_at: null,
    ends_at: null,
    sort_order: sortOrder,
    created_at: "2026-10-14T00:00:00.000Z",
  };
}

describe("auction queue", () => {
  it("replays newer queue events over a delayed queue response", () => {
    const oldQueue = [lot("first", 1, "active"), lot("next", 2, "upcoming"), lot("deleted", 3, "upcoming")];
    let queue = applyAuctionQueueEvent(oldQueue, { kind: "upsert", auction: lot("first", 1, "ended") });
    queue = applyAuctionQueueEvent(queue, { kind: "upsert", auction: lot("next", 2, "active") });
    queue = applyAuctionQueueEvent(queue, { kind: "delete", id: "deleted" });
    expect(selectParticipantAuction(queue)?.id).toBe("next");
    expect(queue.find(auction => auction.id === "first")?.status).toBe("ended");
    expect(queue.some(auction => auction.id === "deleted")).toBe(false);
  });
  it("moves an auction by swapping its stable queue position", () => {
    const auctions = [
      lot("first", 10, "upcoming"),
      lot("second", 20, "upcoming"),
      lot("third", 30, "upcoming"),
    ];

    const moved = moveAuctionInQueue(auctions, "second", -1);

    expect(moved.map((auction) => auction.id)).toEqual(["second", "first", "third"]);
    expect(moved.map((auction) => auction.sort_order)).toEqual([10, 20, 30]);
    expect(auctions.map((auction) => auction.id)).toEqual(["first", "second", "third"]);
  });

  it("keeps the queue unchanged at its boundaries", () => {
    const auctions = [lot("first", 1, "upcoming"), lot("second", 2, "upcoming")];

    expect(moveAuctionInQueue(auctions, "first", -1).map((auction) => auction.id))
      .toEqual(["first", "second"]);
    expect(moveAuctionInQueue(auctions, "second", 1).map((auction) => auction.id))
      .toEqual(["first", "second"]);
  });

  it("prefers the active lot regardless of its position", () => {
    expect(selectCurrentAuction([
      lot("next", 2, "upcoming"),
      lot("live", 3, "active"),
      lot("ended", 1, "ended"),
    ])?.id).toBe("live");
  });

  it("shows the earliest upcoming lot when none is active", () => {
    expect(selectCurrentAuction([
      lot("later", 3, "upcoming"),
      lot("next", 2, "upcoming"),
      lot("ended", 1, "ended"),
    ])?.id).toBe("next");
  });

  it("keeps the latest result visible after the queue ends", () => {
    expect(selectCurrentAuction([
      lot("first", 1, "ended"),
      lot("last", 2, "ended"),
    ])?.id).toBe("last");
  });

  it("keeps final results visible to participants until the next lot starts", () => {
    const auctions = [
      lot("ended", 1, "ended"),
      lot("next", 2, "upcoming"),
    ];

    expect(selectParticipantAuction(auctions)?.id).toBe("ended");
    expect(selectParticipantAuction([
      ...auctions,
      lot("live", 3, "active"),
    ])?.id).toBe("live");
  });

  it("selects the next upcoming lot after the current one", () => {
    const auctions = [
      lot("ended", 1, "ended"),
      lot("live", 2, "active"),
      lot("skipped", 3, "ended"),
      lot("next", 4, "upcoming"),
      lot("later", 5, "upcoming"),
    ];

    expect(selectNextAuction(auctions, "live")?.id).toBe("next");
    expect(selectNextAuction(auctions, "later")).toBeNull();
  });

  it("previews the selected upcoming event while participants keep their final result", () => {
    const auctions = [lot("ended", 1, "ended"), {
      ...lot("preview", 3, "upcoming"), presentation_selected: true,
    }, lot("next", 2, "upcoming")];
    expect(selectPresentationAuction(auctions)?.id).toBe("preview");
    expect(selectCurrentAuction(auctions)?.id).toBe("preview");
    expect(selectParticipantAuction(auctions)?.id).toBe("ended");
    expect(selectPresentationAuction(auctions)?.starts_at).toBeNull();
  });

  it("keeps the active event on presentation regardless of the saved preview", () => {
    const auctions = [{ ...lot("preview", 2, "upcoming"), presentation_selected: true }, lot("live", 1, "active")];
    expect(selectPresentationAuction(auctions)?.id).toBe("live");
  });

  it("keeps presentation on the welcome screen while participants can register for the first event", () => {
    const auctions = [lot("later", 2, "upcoming"), lot("first", 1, "upcoming")];
    expect(selectPresentationAuction(auctions)).toBeNull();
    expect(selectParticipantAuction(auctions)?.id).toBe("first");
    expect(selectCurrentAuction(auctions)?.id).toBe("first");
    const started = auctions.map(auction => ({ ...auction, presentation_selected: auction.id === "first" }));
    expect(selectPresentationAuction(started)).toMatchObject({ id: "first", status: "upcoming", starts_at: null });
  });

  it("retains the displayed result even when a later event already ended", () => {
    const auctions = [{ ...lot("displayed", 1, "ended"), presentation_selected: true }, lot("later", 2, "ended")];
    expect(selectPresentationAuction(auctions)?.id).toBe("displayed");
  });

  it("supports older snapshots and a removed presentation event", () => {
    const auctions = [lot("ended", 1, "ended"), { ...lot("preview", 2, "upcoming"), presentation_selected: true }];
    expect(selectPresentationAuction(applyAuctionQueueEvent(auctions, { kind: "delete", id: "preview" }))?.id).toBe("ended");
    expect(selectPresentationAuction([])).toBeNull();
  });
});
