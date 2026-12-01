import type { Auction } from "@/lib/types";

export function PresentationEventControl({
  auction, displayedAuction, hasActiveAuction, saving, onShow,
}: {
  auction: Auction | null;
  displayedAuction: Auction | null;
  hasActiveAuction: boolean;
  saving: boolean;
  onShow: () => void;
}) {
  const isDisplayed = Boolean(auction && displayedAuction?.id === auction.id);
  return (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ink/10 bg-mist p-4">
      <div className="min-w-0">
        <p className="text-xs font-bold uppercase tracking-[.12em] text-forest">Presentation view</p>
        <p className="mt-1 text-sm font-semibold" role="status">
          {displayedAuction ? `On screen: ${displayedAuction.title}` : "No event on screen"}
        </p>
        <p className="mt-1 text-xs text-ink/60">
          {hasActiveAuction
            ? "The live event is shown automatically. End bidding to choose another event."
            : "Select an event, then show it on screen. Bidding opens only after you start the event."}
        </p>
      </div>
      <button
        type="button"
        className="btn-secondary w-full sm:w-auto"
        disabled={saving || hasActiveAuction || !auction || isDisplayed}
        onClick={onShow}
      >
        {isDisplayed ? "Shown in presentation" : "Show in presentation"}
      </button>
    </div>
  );
}
