"use client";

import { useEffect, useRef, useState } from "react";

import { formatMoney } from "@/lib/format";
import type { DonationTotal } from "@/lib/donation-summary";
import type { Auction, AuctionStatus } from "@/lib/types";

const filters: { value: "all" | AuctionStatus; label: string }[] = [
  { value: "all", label: "All" },
  { value: "upcoming", label: "Upcoming" },
  { value: "active", label: "Live" },
  { value: "ended", label: "Ended" },
];

export function AdminEventQueue({
  auctions, selectedId, displayedId, donationTotals, onSelect,
}: {
  auctions: Auction[];
  selectedId?: string;
  displayedId?: string;
  donationTotals: Map<string, DonationTotal>;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | AuctionStatus>("all");
  const listRef = useRef<HTMLDivElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const visibleEvents = auctions.map((event, index) => ({ event, number: index + 1 }))
    .filter(({ event, number }) => (filter === "all" || event.status === filter)
      && (!query || `${event.title} event ${number}`.toLocaleLowerCase().includes(query)));
  const selectedIsHidden = Boolean(selectedId && !visibleEvents.some(({ event }) => event.id === selectedId));
  const selectedPosition = auctions.findIndex(event => event.id === selectedId);

  // Reveal the selection within the queue without scrolling the page or editor.
  useEffect(() => {
    const list = listRef.current;
    const selected = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!list || !selected) return;
    function revealSelection() {
      if (!list || !selected) return;
      const listRect = list.getBoundingClientRect();
      const selectedRect = selected.getBoundingClientRect();
      if (selectedRect.top < listRect.top) list.scrollTop += selectedRect.top - listRect.top - 4;
      else if (selectedRect.bottom > listRect.bottom) list.scrollTop += selectedRect.bottom - listRect.bottom + 4;
    }
    revealSelection();
    const observer = new ResizeObserver(revealSelection);
    observer.observe(list);
    return () => observer.disconnect();
  }, [selectedId, selectedPosition, search, filter]);

  function clearFilters() {
    setSearch("");
    setFilter("all");
  }

  return (
    <nav className="panel flex flex-col self-start overflow-hidden lg:sticky lg:top-6 lg:max-h-[calc(100dvh-3rem)]" aria-labelledby="event-list-title">
      <div className="shrink-0 space-y-4 border-b border-ink/10 p-4">
        <div className="flex items-center justify-between gap-3">
          <h2 id="event-list-title" className="text-lg font-semibold">Events</h2>
          <span className="rounded-full bg-forest/10 px-2.5 py-1 text-xs font-bold text-forest">{auctions.length} total</span>
        </div>
        <div>
          <label htmlFor="event-search" className="sr-only">Search events by name or number</label>
          <input id="event-search" type="search" className="field !py-2.5 !text-sm" placeholder="Search by name or number…" value={search} onChange={event => setSearch(event.target.value)} aria-controls="admin-event-list" />
        </div>
        <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Filter events by status">
          {filters.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              aria-controls="admin-event-list"
              onClick={() => setFilter(value)}
              className={`flex min-h-10 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-lime ${filter === value ? "bg-forest text-white" : "bg-ink/5 text-ink/65 hover:bg-ink/10"}`}
            >
              {label}<span className="tabular-nums opacity-75">{value === "all" ? auctions.length : auctions.filter(event => event.status === value).length}</span>
            </button>
          ))}
        </div>
      </div>

      <div id="admin-event-list" ref={listRef} className="min-h-0 max-h-72 overflow-y-auto overscroll-contain p-2 lg:max-h-[clamp(12rem,calc(100dvh-44rem),36rem)] [scrollbar-gutter:stable]">
        {visibleEvents.length ? (
          <ol className="space-y-1" aria-label="Events in auction order">
            {visibleEvents.map(({ event, number }) => {
              const selected = selectedId === event.id;
              const displayed = displayedId === event.id;
              return (
                <li key={event.id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-current={selected ? "true" : undefined}
                    title={`Event ${number}: ${event.title}`}
                    onClick={() => onSelect(event.id)}
                    className={`flex w-full cursor-pointer items-start gap-2.5 rounded-xl border px-2.5 py-3 text-left transition focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-lime ${selected ? "border-forest bg-forest text-white" : "border-transparent hover:border-forest/20 hover:bg-forest/5"}`}
                  >
                    <span className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg text-xs font-bold tabular-nums ${selected ? "bg-white/15 text-white" : "bg-ink/5 text-ink/50"}`} aria-label={`Event ${number}`}>{String(number).padStart(2, "0")}</span>
                    <span className="min-w-0 flex-1">
                      <strong className="block truncate text-sm font-semibold">{event.title}</strong>
                      <span className={`mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] ${selected ? "text-white/80" : "text-ink/65"}`}>
                        <span className="inline-flex items-center gap-1.5 font-semibold"><span className={`status-dot ${event.status}`} />{event.status === "active" ? "Live" : event.status === "ended" ? "Ended" : "Upcoming"}</span>
                        <span>· {event.winner_count} {event.winner_count === 1 ? "winner" : "winners"}</span>
                        <span className="font-semibold" title="Donation total">· {formatMoney(donationTotals.get(event.id)?.total_bid_amount ?? 0, event.currency)}</span>
                      </span>
                      {displayed && <span className={`mt-1 inline-flex rounded px-1.5 py-0.5 text-[10px] font-bold ${selected ? "bg-lime text-forest" : "bg-forest/10 text-forest"}`}>On presentation</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="px-3 py-8 text-center text-sm text-ink/60">
            <p>{auctions.length ? "No matching events." : "No events yet. Add the first event."}</p>
            {auctions.length > 0 && <button type="button" className="text-link mt-2" onClick={clearFilters}>Clear filters</button>}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-ink/10 px-4 py-3 text-xs text-ink/60">
        <p role="status">Showing {visibleEvents.length} of {auctions.length} events</p>
        {selectedIsHidden && (
          <button type="button" className="mt-1 min-h-9 text-left font-semibold text-forest underline underline-offset-4" onClick={clearFilters}>Show selected event in list</button>
        )}
      </div>
    </nav>
  );
}
