"use client";

import { useEffect, useState } from "react";

import { remainingAuctionStartSeconds } from "@/lib/auction-timer";
import type { AuctionStatus } from "@/lib/types";
import { useAuctionClock } from "@/lib/use-auction-clock";

export function AuctionStartNotice({ startsAt, status }: {
  startsAt: string | null;
  status: AuctionStatus;
}) {
  const clockReady = useAuctionClock();
  const [, tick] = useState(0);
  const seconds = clockReady ? remainingAuctionStartSeconds(startsAt) : null;
  const countingDown = status === "active" && seconds !== null && seconds > 0;

  useEffect(() => {
    if (!countingDown) return;
    const interval = window.setInterval(() => tick(value => value + 1), 250);
    return () => window.clearInterval(interval);
  }, [countingDown]);

  if (status !== "active") return null;

  return (
    <div className="notice notice-success" role="status">
      {seconds === null
        ? "Synchronizing auction time…"
        : seconds > 0
          ? `Start countdown is running. Bidding opens in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`
          : "Bidding is open."}
    </div>
  );
}
