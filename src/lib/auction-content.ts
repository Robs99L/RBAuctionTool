import type { Auction } from "./types";

/** Read hosts appended by the earlier Excel importer until the event is saved. */
export function getAuctionContent(auction: Pick<Auction, "description" | "hosts">) {
  const hosts = auction.hosts?.trim() ?? "";
  if (hosts) return { description: auction.description, hosts };

  const legacy = auction.description.match(/^(?:([\s\S]*)\n\n)?Hosts: ([\s\S]+)$/);
  if (!legacy || legacy[2].trim().length > 500) {
    return { description: auction.description, hosts: "" };
  }
  return { description: legacy[1] ?? "", hosts: legacy[2].trim() };
}
