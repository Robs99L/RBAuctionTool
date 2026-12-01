import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PresentationEventControl } from "./presentation-event-control";
import type { Auction } from "@/lib/types";

const upcoming = { id: "next", title: "Next event", status: "upcoming" } as Auction;
const ended = { id: "previous", title: "Previous event", status: "ended" } as Auction;

function markup(auction: Auction | null, displayedAuction: Auction | null, hasActiveAuction = false, saving = false) {
  return renderToStaticMarkup(createElement(PresentationEventControl, {
    auction, displayedAuction, hasActiveAuction, saving, onShow: () => {},
  }));
}

describe("admin presentation control", () => {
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
