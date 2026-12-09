import { describe, expect, it } from "vitest";
import { getAuctionContent } from "./auction-content";

describe("event hosts compatibility", () => {
  it("reads the hosts field without changing normal descriptions", () => {
    expect(getAuctionContent({ hosts: " Anna; Max ", description: "Dinner" })).toEqual({ hosts: "Anna; Max", description: "Dinner" });
    expect(getAuctionContent({ hosts: "", description: "Dinner" })).toEqual({ hosts: "", description: "Dinner" });
  });

  it("extracts the trailing paragraph created by the earlier Excel importer", () => {
    expect(getAuctionContent({ description: "Dinner\n\nHosts: Anna Müller; Max Schmidt" })).toEqual({ hosts: "Anna Müller; Max Schmidt", description: "Dinner" });
    expect(getAuctionContent({ hosts: "", description: "Hosts: Anna" })).toEqual({ hosts: "Anna", description: "" });
  });

  it("keeps prose and explicit hosts intact", () => {
    expect(getAuctionContent({ hosts: "Max", description: "Dinner\n\nHosts: Anna" })).toEqual({ hosts: "Max", description: "Dinner\n\nHosts: Anna" });
    expect(getAuctionContent({ description: "Hosts are welcome." })).toEqual({ hosts: "", description: "Hosts are welcome." });
  });
});
