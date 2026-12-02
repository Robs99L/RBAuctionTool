import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PresentationEventControl } from "./presentation-event-control";
import type { Auction } from "@/lib/types";

const upcoming = { id: "next", title: "Next event", status: "upcoming" } as Auction;
const ended = { id: "previous", title: "Previous event", status: "ended" } as Auction;

function markup(auction: Auction | null, displayedAuction: Auction | null, hasActiveAuction = false, saving = false) {
  return renderToStaticMarkup(createElement(PresentationEventControl, {
    auction, displayedAuction, firstAuction: upcoming, hasActiveAuction, saving, onShow: () => {}, onStartAuction: () => {},
  }));
}

describe("admin presentation control", () => {
  it("starts the auction from the welcome screen before opening event bidding", () => {
    const html = markup(upcoming, null);
    expect(html).toContain("Welcome &amp; registration QR code");
    expect(html).toContain("Start auction");
    expect(html).toContain("first event: Next event");
    expect(html).toContain("start that event separately");
    expect(html).not.toContain("Show in presentation");
    expect(html).not.toContain("disabled");
  });
  it("requires a queued event to start the auction", () => {
    const html = renderToStaticMarkup(createElement(PresentationEventControl, {
      auction: null, displayedAuction: null, firstAuction: null, hasActiveAuction: false,
      saving: false, onShow: () => {}, onStartAuction: () => {},
    }));
    expect(html).toContain("Add an event");
    expect(html).toContain("disabled");
  });
  it("offers the selected upcoming event without starting bidding", () => {
    const html = markup(upcoming, ended);
    expect(html).toContain("On screen: Previous event");
    expect(html).toContain("Show in presentation");
    expect(html).toContain("Bidding opens only after you start the event.");
    expect(html).not.toContain("disabled");
  });
  it("disables changing the presentation while any event is active", () => {
    const html = markup(upcoming, { ...ended, status: "active" }, true);
    expect(html).toContain("disabled");
    expect(html).toContain("End bidding to choose another event.");
  });
  it("marks the already displayed event and prevents duplicate selection", () => {
    const html = markup(upcoming, upcoming);
    expect(html).toContain("Shown in presentation");
    expect(html).toContain("disabled");
  });
  it("requires a saved selected event and disables actions during a request", () => {
    expect(markup(null, ended)).toContain("disabled");
    expect(markup(upcoming, ended, false, true)).toContain("disabled");
  });
});
