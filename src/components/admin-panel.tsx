"use client";

import { FormEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AdminViewHeader } from "@/components/admin-view-header";
import { AdminEventQueue } from "@/components/admin-event-queue";
import { AuctionTimer } from "@/components/auction-timer";
import { AuctionStartNotice } from "@/components/auction-start-notice";
import { ClearAuctionActivityControl } from "@/components/clear-auction-activity-control";
import { PresentationEventControl } from "@/components/presentation-event-control";
import { ResetAuctionControl } from "@/components/reset-auction-control";
import { applyAdminLiveEvents, emptyAdminLiveState, replayAdminSnapshot, type AdminBid, type AdminLiveEvent, type AdminLiveState } from "@/lib/admin-live-state";
import { emptyAuctionLiveState, normalizeAuctionDashboard, type LiveParticipantInsert } from "@/lib/auction-live-state";
import { createLiveEventBatcher } from "@/lib/live-event-batcher";
import { subscribeAuctionBatches, usesAuctionBroadcast } from "@/lib/auction-broadcast";
import { createRefreshScheduler } from "@/lib/refresh-scheduler";
import { applyAuctionQueueEvent, moveAuctionInQueue, orderAuctions, selectCurrentAuction, selectPresentationAuction } from "@/lib/auction-queue";
import { AUCTION_START_COUNTDOWN_SECONDS } from "@/lib/auction-timer";
import { auctionActivityWasCleared, clearDemoAuctionActivity, reopenDemoAuction, type AuctionActivityScope, type ClearAuctionActivityResult } from "@/lib/auction-activity";
import { selectWinningBids } from "@/lib/auction-winners";
import { summarizeDonations, type DonationTotal } from "@/lib/donation-summary";
import { browserDemoMode } from "@/lib/deployment-mode";
import {
  clearDemoParticipantId,
  createDemoAuctionState,
  DEMO_STATE_KEY,
  loadDemoAuctionState,
  saveDemoAuctionState,
  type DemoAuctionState,
} from "@/lib/demo-auction";
import { formatMoney, formatTime } from "@/lib/format";
import { getAuctionContent } from "@/lib/auction-content";
import { getSupabaseBrowserClient, hasSupabaseBrowserConfig } from "@/lib/supabase-browser";
import type {
  Auction,
  LeaderboardEntry,
  WinnerReportEntry,
} from "@/lib/types";

type FormState = {
  title: string;
  description: string;
  hosts: string;
  imageUrl: string;
  startingPrice: string;
  minimumIncrement: string;
  maximumDifference: string;
  winnerCount: string;
  timerDurationMinutes: string;
  currency: string;
};

type Message = { kind: "error" | "success"; text: string; scope?: "reset" }
  | { kind: "start"; auctionId: string }
  | null;

const PRODUCT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const DEMO_IMAGE_MAX_BYTES = 1024 * 1024;
const PRODUCT_IMAGE_TYPES = ["image/png", "image/jpeg"];

const emptyForm: FormState = {
  title: "",
  description: "",
  hosts: "",
  imageUrl: "",
  startingPrice: "0",
  minimumIncrement: "1",
  maximumDifference: "",
  winnerCount: "1",
  timerDurationMinutes: "2",
  currency: "EUR",
};

function formFromAuction(auction: Auction): FormState {
  return {
    title: auction.title,
    ...getAuctionContent(auction),
    imageUrl: auction.image_url ?? "",
    startingPrice: String(auction.starting_price),
    minimumIncrement: String(auction.minimum_increment),
    maximumDifference: auction.maximum_bid_difference == null
      ? ""
      : String(auction.maximum_bid_difference),
    winnerCount: String(auction.winner_count),
    timerDurationMinutes: String(auction.timer_duration_seconds / 60),
    currency: auction.currency,
  };
}

function normalizedAuction(auction: Auction): Auction {
  return {
    ...auction,
    starting_price: Number(auction.starting_price),
    minimum_increment: Number(auction.minimum_increment),
    maximum_bid_difference: auction.maximum_bid_difference == null
      ? null
      : Number(auction.maximum_bid_difference),
    winner_count: Number(auction.winner_count ?? 1),
    timer_duration_seconds: Number(auction.timer_duration_seconds ?? 120),
    activity_revision: Number(auction.activity_revision ?? 0),
    sort_order: Number(auction.sort_order),
  };
}

function mapAdminBids(rows: Array<Record<string, unknown>> = []): AdminBid[] {
  return rows.map((bid) => ({
    id: String(bid.id),
    participant_id: String(bid.participant_id),
    amount: Number(bid.amount),
    created_at: String(bid.created_at),
    username: String(bid.username ?? "Unknown participant"),
    email: String(bid.email ?? ""),
  }));
}

function mapDonationTotals(rows: Array<Record<string, unknown>> = []): DonationTotal[] {
  return rows.map((row) => ({
    auction_id: String(row.auction_id),
    title: String(row.title),
    currency: String(row.currency),
    sort_order: Number(row.sort_order),
    bid_count: Number(row.bid_count),
    total_bid_amount: Number(row.total_bid_amount),
  }));
}

function mapWinnerReport(rows: Array<Record<string, unknown>> = []): WinnerReportEntry[] {
  return rows.map((row) => ({
    auction_id: String(row.auction_id),
    title: String(row.title),
    sort_order: Number(row.sort_order),
    winner_rank: Number(row.winner_rank),
    participant_id: String(row.participant_id),
    username: String(row.username),
    email: String(row.email ?? ""),
    winning_amount: Number(row.winning_amount),
    currency: String(row.currency),
    finalized_at: String(row.finalized_at),
    payment_status: String(row.payment_status) as WinnerReportEntry["payment_status"],
    paid_at: row.paid_at ? String(row.paid_at) : null,
  }));
}

function fileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result)));
    reader.addEventListener("error", () => reject(reader.error ?? new Error("Could not read the image.")));
    reader.readAsDataURL(file);
  });
}

export function AdminPanel() {
  const configured = hasSupabaseBrowserConfig();
  const demoMode = browserDemoMode(configured);
  if (!configured && !demoMode) return <><AdminViewHeader /><AdminNotConfigured /></>;
  return <ConnectedAdminPanel demo={demoMode} />;
}

function ConnectedAdminPanel({ demo = false }: { demo?: boolean }) {
  const [checking, setChecking] = useState(true);
  const [configured, setConfigured] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);

  useEffect(() => {
    void fetch("/api/admin/session", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: { configured?: boolean; authenticated?: boolean }) => {
        setConfigured(Boolean(data.configured));
        setAuthenticated(Boolean(data.authenticated));
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setChecking(false));
  }, []);

  const content = demo ? <DemoAuctionEditor />
    : checking ? <div className="panel h-80 animate-pulse" />
      : !configured ? <AdminNotConfigured />
        : !authenticated ? <AdminLogin onAuthenticated={() => setAuthenticated(true)} />
          : <AuctionEditor onSignedOut={() => setAuthenticated(false)} />;

  return (
    <>
      <AdminViewHeader authenticated={!checking && authenticated} demo={demo} />
      {content}
    </>
  );
}

function AdminLogin({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function login(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const response = await fetch("/api/admin/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Sign-in failed.");
      setSecret("");
      onAuthenticated();
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : "Sign-in failed.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="panel mx-auto max-w-lg p-7 sm:p-10">
      <p className="text-xs font-bold uppercase tracking-[.16em] text-forest">Protected area</p>
      <h1 className="mt-3 text-3xl font-semibold tracking-[-.04em]">Auction administration</h1>
      <p className="mt-4 leading-7 text-ink/60">Enter the server-configured administrator secret to manage the event queue.</p>
      <form className="mt-7" onSubmit={login}>
        <label className="field-label" htmlFor="admin-secret">Administrator secret</label>
        <input
          id="admin-secret"
          type="password"
          className="field"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          autoComplete="current-password"
          autoFocus
        />
        {error && <div className="notice notice-error mt-3" role="alert">{error}</div>}
        <button className="btn-primary mt-5 w-full" disabled={submitting || !secret}>
          {submitting ? "Authorizing…" : "Continue"}
        </button>
      </form>
    </section>
  );
}

function AuctionEditor({ onSignedOut }: { onSignedOut: () => void }) {
  const [dashboard, setDashboard] = useState(emptyAdminLiveState);
  const { auctions, auction, bids, donationTotals, winnerReport } = dashboard;
  const dashboardRef = useRef(dashboard);
  const liveEventsRef = useRef<AdminLiveEvent[]>([]);
  const pendingLoadRef = useRef<number | null>(null);
  const loadInFlightRef = useRef<{ auctionId?: string; requestId: number; promise: Promise<void> } | null>(null);
  const liveBatcherRef = useRef<ReturnType<typeof createLiveEventBatcher<AdminLiveEvent>> | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);
  const [snapshotReady, setSnapshotReady] = useState(false);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const selectedAuctionIdRef = useRef<string | null>(null);
  const creatingAuctionRef = useRef(false);
  const loadRequestRef = useRef(0);
  const liveRefreshRef = useRef<ReturnType<typeof createRefreshScheduler> | null>(null);
  const suppressAuctionRefreshUntilRef = useRef(0);

  const commitDashboard = useCallback((next: AdminLiveState) => {
    dashboardRef.current = next;
    setDashboard(next);
  }, []);
  const setAuctions = (next: Auction[]) => commitDashboard({ ...dashboardRef.current, auctions: next });
  const setAuction = (next: Auction | null) => commitDashboard({ ...dashboardRef.current, auction: next });
  const setBids = (next: AdminBid[]) => commitDashboard({ ...dashboardRef.current, bids: next, loadedAuctionId: null, standings: emptyAuctionLiveState() });

  const load = useCallback((auctionId?: string, preserveForm = false): Promise<void> => {
    if (!preserveForm) creatingAuctionRef.current = false;
    const existing = loadInFlightRef.current;
    if (existing && existing.auctionId === auctionId) return existing.promise;
    const requestId = ++loadRequestRef.current;
    liveBatcherRef.current?.flush();
    pendingLoadRef.current = requestId;
    liveEventsRef.current = [];
    if (auctionId && !preserveForm) selectedAuctionIdRef.current = auctionId;
    const request = (async () => {
      try {
        const query = auctionId ? `?auctionId=${encodeURIComponent(auctionId)}` : "";
        const response = await fetch(`/api/admin/auction${query}`, {
          cache: "no-store", signal: AbortSignal.timeout(10_000),
        });
        const data = (await response.json()) as {
          auctions?: Auction[];
          auction?: Auction | null;
          bids?: Array<Record<string, unknown>>;
          donationTotals?: Array<Record<string, unknown>>;
          winnerReport?: Array<Record<string, unknown>>;
          participants?: LiveParticipantInsert[];
        dashboard?: unknown;
          error?: string;
        };
        if (response.status === 401) {
          onSignedOut();
          return;
        }
        if (!response.ok) throw new Error(data.error ?? "Could not load the event queue.");
        if (requestId !== loadRequestRef.current) return;
        const publicSnapshot = data.auction
          ? normalizeAuctionDashboard(data.dashboard, row => normalizedAuction(row as Auction)) : null;
        const next = replayAdminSnapshot({
          auctions: publicSnapshot
            ? applyAuctionQueueEvent((data.auctions ?? []).map(normalizedAuction), { kind: "upsert", auction: publicSnapshot.auction })
            : orderAuctions((data.auctions ?? []).map(normalizedAuction)),
          auction: publicSnapshot?.auction ?? null,
          bids: mapAdminBids(data.bids),
          donationTotals: mapDonationTotals(data.donationTotals),
          winnerReport: mapWinnerReport(data.winnerReport),
          participantNames: {}, loadedAuctionId: data.auction?.id ?? null,
          standings: publicSnapshot?.liveState ?? emptyAuctionLiveState(),
        }, data.participants ?? [], liveEventsRef.current);
        liveBatcherRef.current?.cancel();
        const selected = next.auction;
        const selectionChanged = selectedAuctionIdRef.current !== (selected?.id ?? null);
        selectedAuctionIdRef.current = selected?.id ?? null;
        commitDashboard(next);
        setSnapshotReady(true);
        if (!preserveForm || selectionChanged) setForm(selected ? formFromAuction(selected) : emptyForm);
      } catch (loadError) {
        if (requestId !== loadRequestRef.current) return;
        setSnapshotReady(false);
        setMessage({
          kind: "error",
          text: loadError instanceof Error ? loadError.message : "Could not load the event queue.",
        });
      } finally {
        if (requestId === loadRequestRef.current) {
          setLoading(false);
          pendingLoadRef.current = null;
          liveEventsRef.current = [];
        }
        if (loadInFlightRef.current?.requestId === requestId) loadInFlightRef.current = null;
      }
    })();
    loadInFlightRef.current = { auctionId, requestId, promise: request };
    return request;
  }, [commitDashboard, onSignedOut]);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(initialLoad);
  }, [load]);

  useEffect(() => {
    const batcher = createLiveEventBatcher<AdminLiveEvent>(events => {
      commitDashboard(applyAdminLiveEvents(dashboardRef.current, events));
    });
    liveBatcherRef.current = batcher;
    const scheduler = createRefreshScheduler(async () => {
      if (creatingAuctionRef.current || Date.now() < suppressAuctionRefreshUntilRef.current) return;
      await load(selectedAuctionIdRef.current ?? undefined, true);
    }, 1_000);
    liveRefreshRef.current = scheduler;
    const refresh = () => scheduler.request();
    const recover = () => scheduler.request(true);
    const accept = (event: AdminLiveEvent) => {
      if (pendingLoadRef.current !== null) liveEventsRef.current.push(event);
      batcher.push(event);
      refresh();
    };
    const offline = () => setLiveConnected(false);
    const whenVisible = () => {
      if (document.visibilityState === "visible") recover();
    };
    const interval = window.setInterval(
      whenVisible,
      15_000,
    );
    const client = getSupabaseBrowserClient();
    const batched = usesAuctionBroadcast();
    let queueConnected = false;
    let batchesConnected = !batched;
    const updateConnection = () => setLiveConnected(queueConnected && batchesConnected);
    const stopBatches = batched ? subscribeAuctionBatches(client, {
      onEvents: events => { events.forEach(accept); },
      onStatus: status => {
        batchesConnected = status === "SUBSCRIBED";
        updateConnection();
        if (batchesConnected) recover();
      },
      onError: error => {
        batchesConnected = false;
        updateConnection();
        setMessage({ kind: "error", text: error.message });
      },
    }) : () => {};
    let channel = client
      .channel("admin-auction-dashboard")
      .on("postgres_changes", { event: "*", schema: "public", table: "auctions" }, payload => {
        if (payload.eventType === "UPDATE" && auctionActivityWasCleared(
          dashboardRef.current.auctions.find(item => item.id === payload.new.id), normalizedAuction(payload.new as Auction),
        )) {
          loadRequestRef.current += 1;
          loadInFlightRef.current = null;
          pendingLoadRef.current = null;
          liveEventsRef.current = [];
          batcher.cancel();
          setSnapshotReady(false);
        }
        accept({ kind: "queue", event: payload.eventType === "DELETE"
          ? { kind: "delete", id: String(payload.old.id) }
          : { kind: "upsert", auction: normalizedAuction(payload.new as Auction) } });
        recover();
      });
    if (!batched) channel = channel
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "bids", select: ["id", "auction_id", "participant_id", "amount", "created_at"] }, payload => {
        const row = payload.new;
        accept({ kind: "bid", record: {
          id: String(row.id), auction_id: String(row.auction_id), participant_id: String(row.participant_id),
          amount: Number(row.amount), created_at: String(row.created_at),
        } });
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "participants", select: ["id", "auction_id", "username"] }, payload => {
        accept({ kind: "participant", record: {
          id: String(payload.new.id), auction_id: String(payload.new.auction_id), username: String(payload.new.username),
        } });
      });
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") { queueConnected = true; updateConnection(); recover(); }
      else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) {
        queueConnected = false;
        updateConnection();
      }
    });
    window.addEventListener("online", recover);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", whenVisible);

    return () => {
      window.clearInterval(interval);
      scheduler.dispose();
      batcher.dispose();
      stopBatches();
      if (liveBatcherRef.current === batcher) liveBatcherRef.current = null;
      if (liveRefreshRef.current === scheduler) liveRefreshRef.current = null;
      window.removeEventListener("online", recover);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", whenVisible);
      void client.removeChannel(channel);
    };
  }, [commitDashboard, load, auction?.activity_revision]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    const creating = !auction;
    try {
      const payload = new FormData(event.currentTarget);
      if (auction) payload.set("id", auction.id);
      const response = await fetch("/api/admin/auction", {
        method: "PUT",
        body: payload,
      });
      const data = (await response.json()) as { auction?: Auction; error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not save the event.");
      if (data.auction) await load(data.auction.id);
      setMessage({ kind: "success", text: creating ? "Event added to the queue." : "Event details saved." });
    } catch (saveError) {
      setMessage({ kind: "error", text: saveError instanceof Error ? saveError.message : "Could not save the event." });
    } finally {
      setSaving(false);
    }
  }

  async function importEvents(file: File) {
    if (saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const payload = new FormData();
      payload.set("file", file);
      const response = await fetch("/api/admin/auction-import", {
        method: "POST",
        body: payload,
      });
      const data = (await response.json()) as {
        imported?: number;
        auctions?: Auction[];
        error?: string;
        rowErrors?: string[];
      };
      if (response.status === 401) {
        onSignedOut();
        return;
      }
      if (!response.ok) {
        const details = data.rowErrors?.length ? ` ${data.rowErrors.join(" ")}` : "";
        throw new Error(`${data.error ?? "Could not import the events."}${details}`);
      }
      const firstImportedId = data.auctions?.[0]?.id;
      await load(firstImportedId);
      const imported = data.imported ?? 0;
      setMessage({
        kind: "success",
        text: `${imported} event${imported === 1 ? "" : "s"} imported and added to the queue.`,
      });
    } catch (importError) {
      setMessage({
        kind: "error",
        text: importError instanceof Error ? importError.message : "Could not import the events.",
      });
    } finally {
      setSaving(false);
    }
  }

  async function changeStatus(action: "start" | "end" | "reopen") {
    if (!auction || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/auction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: auction.id, action }),
      });
      const data = (await response.json()) as { auction?: Auction; error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not update the auction status.");
      await load(auction.id);
      setMessage(action === "start"
        ? { kind: "start", auctionId: auction.id }
        : { kind: "success", text: action === "reopen"
          ? "Event reopened. Choose Start this event when you are ready to begin bidding."
          : "Bidding for this event has ended." });
    } catch (statusError) {
      setMessage({ kind: "error", text: statusError instanceof Error ? statusError.message : "Could not update the auction status." });
    } finally {
      setSaving(false);
    }
  }

  async function showInPresentation() {
    if (!auction || saving || auctions.some(item => item.status === "active")) return;
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/auction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: auction.id, action: "present" }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not show the event in presentation.");
      await load(selectedAuctionIdRef.current ?? undefined, true);
      setMessage({ kind: "success", text: "Presentation updated. Bidding remains closed until you start the event." });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? error.message : "Could not show the event in presentation." });
    } finally {
      setSaving(false);
    }
  }

  async function startAuction() {
    if (saving || selectPresentationAuction(auctions)) return;
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/auction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start_auction" }),
      });
      const data = (await response.json()) as { auction?: Auction; error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not start the auction.");
      await load(data.auction?.id);
      setMessage({ kind: "success", text: "Auction started. The first event is on screen. Choose Start this event when ready to open bidding." });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? error.message : "Could not start the auction." });
    } finally {
      setSaving(false);
    }
  }

  async function queueAction(action: "move_up" | "move_down" | "duplicate") {
    if (!auction || saving) return;
    const isMove = action === "move_up" || action === "move_down";
    const previousAuctions = auctions;
    const previousAuction = auction;
    if (isMove) {
      suppressAuctionRefreshUntilRef.current = Number.POSITIVE_INFINITY;
      liveRefreshRef.current?.cancel();
      const optimisticAuctions = moveAuctionInQueue(
        auctions,
        auction.id,
        action === "move_up" ? -1 : 1,
      );
      setAuctions(optimisticAuctions);
      setAuction(optimisticAuctions.find((item) => item.id === auction.id) ?? auction);
    }
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/auction", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: auction.id, action }),
      });
      const data = (await response.json()) as {
        auction?: Auction;
        auctions?: Auction[];
        error?: string;
      };
      if (!response.ok) throw new Error(data.error ?? "Could not update the event queue.");
      if (isMove && data.auctions) {
        const canonicalAuctions = orderAuctions(data.auctions.map(normalizedAuction));
        setAuctions(canonicalAuctions);
        setAuction(canonicalAuctions.find((item) => item.id === auction.id) ?? auction);
      } else {
        await load(data.auction?.id ?? auction.id);
      }
      setMessage({
        kind: "success",
        text: action === "duplicate" ? "A copy was added to the queue." : "Queue order updated.",
      });
    } catch (actionError) {
      if (isMove) {
        setAuctions(previousAuctions);
        setAuction(previousAuction);
      }
      setMessage({ kind: "error", text: actionError instanceof Error ? actionError.message : "Could not update the event queue." });
    } finally {
      if (isMove) suppressAuctionRefreshUntilRef.current = Date.now() + 750;
      setSaving(false);
    }
  }

  async function deleteAuction() {
    if (!auction || saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/auction", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: auction.id }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not delete the event.");
      await load();
      setMessage({ kind: "success", text: "Event deleted from the queue." });
    } catch (deleteError) {
      setMessage({ kind: "error", text: deleteError instanceof Error ? deleteError.message : "Could not delete the event." });
    } finally {
      setSaving(false);
    }
  }

  async function resetDatabase() {
    if (saving) return;
    setSaving(true);
    setMessage(null);
    suppressAuctionRefreshUntilRef.current = Date.now() + 60_000;
    try {
      const response = await fetch("/api/admin/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "RESET" }),
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 401) {
        onSignedOut();
        return;
      }
      const data = await response.json() as { error?: string; deletedEventCount: number; imageCleanupFailed?: boolean };
      if (!response.ok) throw new Error(data.error ?? "Could not reset the auction database.");
      // Discard snapshots and queued notifications captured before the reset.
      loadRequestRef.current += 1;
      loadInFlightRef.current = null;
      pendingLoadRef.current = null;
      liveEventsRef.current = [];
      liveBatcherRef.current?.cancel();
      creatingAuctionRef.current = false;
      selectedAuctionIdRef.current = null;
      commitDashboard(emptyAdminLiveState());
      setForm(emptyForm);
      setSnapshotReady(false);
      await load();
      setMessage({ kind: "success", scope: "reset", text: data.imageCleanupFailed
        ? "All auction data was reset. Some event images could not be removed from storage."
        : `Database reset. ${data.deletedEventCount} ${data.deletedEventCount === 1 ? "event was" : "events were"} deleted, including registrations, bids and winner data.` });
    } catch (resetError) {
      setMessage({ kind: "error", scope: "reset", text: resetError instanceof Error ? resetError.message : "Could not reset the auction database." });
    } finally {
      suppressAuctionRefreshUntilRef.current = 0;
      setSaving(false);
    }
  }

  async function signOut() {
    await fetch("/api/admin/session", { method: "DELETE" });
    onSignedOut();
  }

  async function clearActivity(scope: AuctionActivityScope) {
    if (saving || (scope === "event" && !auction)) return;
    const selectedId = auction?.id;
    setSaving(true);
    setMessage(null);
    suppressAuctionRefreshUntilRef.current = Date.now() + 60_000;
    try {
      const response = await fetch("/api/admin/activity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, confirmation: "DELETE", ...(scope === "event" ? { auctionId: selectedId } : {}) }),
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 401) {
        onSignedOut();
        return;
      }
      const data = await response.json() as ClearAuctionActivityResult & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Could not delete auction activity.");
      loadRequestRef.current += 1;
      loadInFlightRef.current = null;
      pendingLoadRef.current = null;
      liveEventsRef.current = [];
      liveBatcherRef.current?.cancel();
      liveRefreshRef.current?.cancel();
      commitDashboard({ ...emptyAdminLiveState(), auctions: dashboardRef.current.auctions, auction: dashboardRef.current.auction });
      setSnapshotReady(false);
      await load(selectedId, true);
      setMessage({ kind: "success", scope: "reset", text: scope === "all"
        ? `${data.deletedBidCount} bids and ${data.deletedParticipantCount} participant registrations deleted. All events were kept.`
        : `${data.deletedBidCount} bids and associated winner data deleted for this event. Events and participant registrations were kept.` });
    } catch (clearError) {
      setMessage({ kind: "error", scope: "reset", text: clearError instanceof Error ? clearError.message : "Could not delete auction activity." });
    } finally {
      suppressAuctionRefreshUntilRef.current = 0;
      setSaving(false);
    }
  }

  function selectAuction(id: string) {
    liveBatcherRef.current?.flush();
    setSnapshotReady(false);
    selectedAuctionIdRef.current = id;
    const selected = auctions.find((item) => item.id === id);
    if (selected) {
      setAuction(selected);
      setForm(formFromAuction(selected));
      setBids([]);
      setMessage(null);
    }
    void load(id);
  }

  if (loading) return <div className="panel h-[34rem] animate-pulse" />;

  return (
    <AuctionManagerView
      auctions={auctions}
      auction={auction}
      bids={bids}
      leaderboard={dashboard.loadedAuctionId === auction?.id ? dashboard.standings.leaderboard : []}
      donationTotals={donationTotals}
      winnerReport={winnerReport}
      form={form}
      message={message}
      saving={saving}
      connection={liveConnected ? snapshotReady ? "live" : "connecting" : "offline"}
      onFormChange={setForm}
      onSelect={selectAuction}
      onNew={() => {
        liveBatcherRef.current?.flush();
        creatingAuctionRef.current = true;
        selectedAuctionIdRef.current = null;
        loadRequestRef.current += 1;
        pendingLoadRef.current = null;
        liveEventsRef.current = [];
        setAuction(null);
        setForm(emptyForm);
        setBids([]);
        setMessage(null);
      }}
      onSave={save}
      onStatusChange={(action) => void changeStatus(action)}
      onPresent={() => void showInPresentation()}
      onStartAuction={() => void startAuction()}
      onQueueAction={(action) => void queueAction(action)}
      onDelete={() => void deleteAuction()}
      onResetDatabase={() => void resetDatabase()}
      onClearActivity={(scope) => void clearActivity(scope)}
      onImport={(file) => void importEvents(file)}
      onRefresh={() => void load(auction?.id)}
      onSignOut={() => void signOut()}
    />
  );
}

function DemoAuctionEditor() {
  const [demoState, setDemoState] = useState<DemoAuctionState | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [message, setMessage] = useState<Message>(null);

  const selected = useMemo(
    () => demoState?.auctions.find((item) => item.id === selectedId) ?? null,
    [demoState, selectedId],
  );
  const bids = useMemo(
    () => selected && demoState
      ? demoState.bids
        .filter((bid) => bid.auction_id === selected.id)
        .map((bid) => ({
          ...bid,
          email: demoState.participants.find((participant) => participant.id === bid.participant_id)?.email ?? "",
        }))
      : [],
    [demoState, selected],
  );
  const donationTotals = useMemo(
    () => demoState ? summarizeDonations(demoState.auctions, demoState.bids) : [],
    [demoState],
  );
  const winnerReport = useMemo<WinnerReportEntry[]>(() => {
    if (!demoState) return [];
    return orderAuctions(demoState.auctions).flatMap((item) => {
      if (item.status !== "ended") return [];
      const itemBids = demoState.bids.filter((bid) => bid.auction_id === item.id);
      return selectWinningBids(itemBids, item.winner_count).map((bid) => {
        const participant = demoState.participants.find((entry) => entry.id === bid.participant_id);
        return {
          auction_id: item.id,
          title: item.title,
          sort_order: item.sort_order,
          winner_rank: bid.rank,
          participant_id: bid.participant_id,
          username: bid.username,
          email: participant?.email ?? "",
          winning_amount: bid.amount,
          currency: item.currency,
          finalized_at: item.ends_at ?? bid.created_at,
          payment_status: "pending" as const,
          paid_at: null,
        };
      });
    });
  }, [demoState]);

  const load = useCallback((preferredId?: string) => {
    const next = loadDemoAuctionState();
    const current = next.auctions.find((item) => item.id === preferredId) ?? selectCurrentAuction(next.auctions);
    setDemoState(next);
    setSelectedId(current?.id ?? null);
    setForm(current ? formFromAuction(current) : emptyForm);
    saveDemoAuctionState(next);
  }, []);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => load(), 0);
    const syncAcrossTabs = (event: StorageEvent) => {
      if (event.key === DEMO_STATE_KEY) load(selectedIdRef.current ?? undefined);
    };
    window.addEventListener("storage", syncAcrossTabs);
    return () => {
      window.clearTimeout(initialLoad);
      window.removeEventListener("storage", syncAcrossTabs);
    };
  }, [load]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const commitState = useCallback((next: DemoAuctionState) => {
    setDemoState(next);
    saveDemoAuctionState(next);
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!demoState) return;
    if (selected?.status === "active") {
      setMessage({ kind: "error", text: "Event settings cannot change while bidding is live." });
      return;
    }
    setMessage(null);
    const startingPrice = Number(form.startingPrice);
    const minimumIncrement = Number(form.minimumIncrement);
    const maximumDifference = form.maximumDifference.trim() === ""
      ? null
      : Number(form.maximumDifference);
    const winnerCount = Number(form.winnerCount);
    const timerDurationSeconds = Number(form.timerDurationMinutes) * 60;
    if (
      !Number.isFinite(startingPrice) ||
      startingPrice < 0 ||
      !Number.isFinite(minimumIncrement) ||
      minimumIncrement <= 0 ||
      (maximumDifference !== null && (
        !Number.isFinite(maximumDifference) ||
        maximumDifference < minimumIncrement
      )) ||
      !Number.isSafeInteger(winnerCount) ||
      winnerCount < 1 ||
      winnerCount > 1000 ||
      !Number.isSafeInteger(timerDurationSeconds) ||
      timerDurationSeconds < 30 ||
      timerDurationSeconds > 86_400
    ) {
      setMessage({
        kind: "error",
        text: "Enter valid event details and a timer duration between 0.5 and 1,440 minutes.",
      });
      return;
    }
    const imageEntry = new FormData(event.currentTarget).get("image");
    const imageFile = imageEntry instanceof File && imageEntry.size > 0 ? imageEntry : null;
    if (imageFile && (!PRODUCT_IMAGE_TYPES.includes(imageFile.type) || imageFile.size > DEMO_IMAGE_MAX_BYTES)) {
      setMessage({ kind: "error", text: "Demo images must be PNG or JPEG files up to 1 MB." });
      return;
    }
    let imageUrl = form.imageUrl;
    if (imageFile) {
      try {
        imageUrl = await fileAsDataUrl(imageFile);
      } catch {
        setMessage({ kind: "error", text: "Could not read the selected image." });
        return;
      }
    }
    const now = new Date().toISOString();
    const nextAuction: Auction = selected
      ? {
        ...selected,
        title: form.title.trim(),
        description: form.description.trim(),
        hosts: form.hosts.trim(),
        image_url: imageUrl || null,
        starting_price: startingPrice,
        minimum_increment: minimumIncrement,
        maximum_bid_difference: maximumDifference,
        winner_count: winnerCount,
        timer_duration_seconds: timerDurationSeconds,
        currency: form.currency.trim().toUpperCase(),
      }
      : {
        id: crypto.randomUUID(),
        title: form.title.trim(),
        description: form.description.trim(),
        hosts: form.hosts.trim(),
        image_url: imageUrl || null,
        starting_price: startingPrice,
        minimum_increment: minimumIncrement,
        maximum_bid_difference: maximumDifference,
        winner_count: winnerCount,
        timer_duration_seconds: timerDurationSeconds,
        currency: form.currency.trim().toUpperCase(),
        status: "upcoming",
        starts_at: null,
        ends_at: null,
        sort_order: Math.max(0, ...demoState.auctions.map((item) => item.sort_order)) + 1,
        created_at: now,
      };
    const auctions = selected
      ? demoState.auctions.map((item) => item.id === selected.id ? nextAuction : item)
      : [...demoState.auctions, nextAuction];
    commitState({ ...demoState, auctions });
    setSelectedId(nextAuction.id);
    setForm(formFromAuction(nextAuction));
    setMessage({ kind: "success", text: selected ? "Demo event saved." : "Demo event added to the queue." });
  }

  function changeStatus(action: "start" | "end" | "reopen") {
    if (!demoState || !selected) return;
    if (action === "reopen") {
      try {
        commitState(reopenDemoAuction(demoState, selected.id));
        setMessage({ kind: "success", text: "Event reopened. Choose Start this event when you are ready to begin bidding." });
      } catch (error) {
        setMessage({ kind: "error", text: error instanceof Error ? error.message : "Could not reopen this event." });
      }
      return;
    }
    const now = new Date().toISOString();
    const scheduledStart = new Date(
      Date.now() + AUCTION_START_COUNTDOWN_SECONDS * 1000,
    ).toISOString();
    const auctions = demoState.auctions.map((item) => {
      if (action === "start") item = { ...item, presentation_selected: item.id === selected.id };
      if (action === "start" && item.status === "active" && item.id !== selected.id) {
        return { ...item, status: "ended" as const, ends_at: now };
      }
      if (item.id !== selected.id) return item;
      return action === "start"
        ? { ...item, status: "active" as const, starts_at: scheduledStart, ends_at: null }
        : { ...item, status: "ended" as const, ends_at: now };
    });
    commitState({ ...demoState, auctions });
    setMessage(action === "start"
      ? { kind: "start", auctionId: selected.id }
      : { kind: "success", text: "Demo bidding has ended." });
  }

  function resetDemo() {
    const next = createDemoAuctionState();
    const current = selectCurrentAuction(next.auctions);
    clearDemoParticipantId();
    commitState(next);
    setSelectedId(current?.id ?? null);
    setForm(current ? formFromAuction(current) : emptyForm);
    setMessage({ kind: "success", text: "Demo data reset." });
  }

  function queueAction(action: "move_up" | "move_down" | "duplicate") {
    if (!demoState || !selected) return;
    if (action === "duplicate") {
      const copy: Auction = {
        ...selected,
        id: crypto.randomUUID(),
        title: `${selected.title} (copy)`.slice(0, 120),
        status: "upcoming",
        presentation_selected: false,
        starts_at: null,
        ends_at: null,
        sort_order: Math.max(0, ...demoState.auctions.map((item) => item.sort_order)) + 1,
        created_at: new Date().toISOString(),
      };
      commitState({ ...demoState, auctions: [...demoState.auctions, copy] });
      setSelectedId(copy.id);
      setForm(formFromAuction(copy));
      setMessage({ kind: "success", text: "A demo copy was added to the queue." });
      return;
    }

    const ordered = orderAuctions(demoState.auctions);
    const index = ordered.findIndex((item) => item.id === selected.id);
    const targetIndex = action === "move_up" ? index - 1 : index + 1;
    if (index < 0 || targetIndex < 0 || targetIndex >= ordered.length) return;
    const currentOrder = ordered[index].sort_order;
    ordered[index] = { ...ordered[index], sort_order: ordered[targetIndex].sort_order };
    ordered[targetIndex] = { ...ordered[targetIndex], sort_order: currentOrder };
    commitState({ ...demoState, auctions: ordered });
    setMessage({ kind: "success", text: "Demo queue order updated." });
  }

  function deleteAuction() {
    if (!demoState || !selected) return;
    const hasActivity = demoState.participants.some((item) => item.auction_id === selected.id)
      || demoState.bids.some((item) => item.auction_id === selected.id);
    if (selected.status !== "upcoming" || hasActivity) {
      setMessage({ kind: "error", text: "Only an upcoming event without registrations or bids can be deleted." });
      return;
    }
    const next = { ...demoState, auctions: demoState.auctions.filter((item) => item.id !== selected.id) };
    const current = selectCurrentAuction(next.auctions);
    commitState(next);
    setSelectedId(current?.id ?? null);
    setForm(current ? formFromAuction(current) : emptyForm);
    setMessage({ kind: "success", text: "Demo event deleted." });
  }

  if (!demoState) return <div className="panel h-[34rem] animate-pulse" />;

  return (
    <AuctionManagerView
      auctions={orderAuctions(demoState.auctions)}
      auction={selected}
      bids={bids}
      donationTotals={donationTotals}
      winnerReport={winnerReport}
      form={form}
      message={message}
      saving={false}
      demo
      onReset={resetDemo}
      onResetDatabase={() => {
        const next: DemoAuctionState = { auctions: [], bids: [], participants: [] };
        clearDemoParticipantId();
        commitState(next);
        setSelectedId(null);
        setForm(emptyForm);
        setMessage({ kind: "success", scope: "reset", text: "All local demo events, registrations, bids and winner data were deleted." });
      }}
      onClearActivity={(scope) => {
        if (scope === "event" && !selected) return;
        commitState(clearDemoAuctionActivity(demoState, scope === "event" ? selected!.id : undefined));
        if (scope === "all") clearDemoParticipantId();
        setMessage({ kind: "success", scope: "reset", text: scope === "all"
          ? "All local demo bids and participants were deleted. All events were kept."
          : "This demo event’s bids were deleted. Events and participant registrations were kept." });
      }}
      onFormChange={setForm}
      onSelect={(id) => {
        const next = demoState.auctions.find((item) => item.id === id) ?? null;
        setSelectedId(id);
        setForm(next ? formFromAuction(next) : emptyForm);
        setMessage(null);
      }}
      onNew={() => {
        setSelectedId(null);
        setForm(emptyForm);
        setMessage(null);
      }}
      onSave={save}
      onStatusChange={changeStatus}
      onPresent={() => {
        if (!selected || demoState.auctions.some(item => item.status === "active")) return;
        commitState({ ...demoState, auctions: demoState.auctions.map(item => ({
          ...item, presentation_selected: item.id === selected.id,
        })) });
        setMessage({ kind: "success", text: "Presentation updated. Bidding remains closed until you start the event." });
      }}
      onStartAuction={() => {
        if (selectPresentationAuction(demoState.auctions)) return;
        const first = orderAuctions(demoState.auctions).find(item => item.status === "upcoming");
        if (!first) return;
        commitState({ ...demoState, auctions: demoState.auctions.map(item => ({
          ...item, presentation_selected: item.id === first.id,
        })) });
        setSelectedId(first.id);
        setForm(formFromAuction(first));
        setMessage({ kind: "success", text: "Auction started. The first event is on screen. Choose Start this event when ready to open bidding." });
      }}
      onQueueAction={queueAction}
      onDelete={deleteAuction}
      onRefresh={() => load(selectedId ?? undefined)}
    />
  );
}

function AuctionManagerView({
  auctions,
  auction,
  bids,
  leaderboard,
  donationTotals,
  winnerReport,
  form,
  message,
  saving,
  demo = false,
  connection = "live",
  onFormChange,
  onSelect,
  onNew,
  onSave,
  onStatusChange,
  onPresent,
  onStartAuction,
  onQueueAction,
  onDelete,
  onImport,
  onRefresh,
  onSignOut,
  onReset,
  onResetDatabase,
  onClearActivity,
}: {
  auctions: Auction[];
  auction: Auction | null;
  bids: AdminBid[];
  leaderboard?: LeaderboardEntry[];
  donationTotals: DonationTotal[];
  winnerReport: WinnerReportEntry[];
  form: FormState;
  message: Message;
  saving: boolean;
  demo?: boolean;
  connection?: "live" | "connecting" | "offline";
  onFormChange: (form: FormState) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  onStatusChange: (action: "start" | "end" | "reopen") => void;
  onPresent: () => void;
  onStartAuction: () => void;
  onQueueAction: (action: "move_up" | "move_down" | "duplicate") => void;
  onDelete: () => void;
  onImport?: (file: File) => void;
  onRefresh: () => void;
  onSignOut?: () => void;
  onReset?: () => void;
  onResetDatabase: () => void;
  onClearActivity: (scope: AuctionActivityScope) => void;
}) {
  const auctionKey = auction?.id ?? "new";
  const [selectedImage, setSelectedImage] = useState<{ auctionKey: string; file: File } | null>(null);
  const selectedImageFile = selectedImage?.auctionKey === auctionKey ? selectedImage.file : null;
  const selectedImageUrl = useMemo(
    () => selectedImageFile ? URL.createObjectURL(selectedImageFile) : null,
    [selectedImageFile],
  );
  useEffect(() => () => {
    if (selectedImageUrl) URL.revokeObjectURL(selectedImageUrl);
  }, [selectedImageUrl]);
  const imagePreviewUrl = selectedImageUrl ?? form.imageUrl;
  const imageMaxBytes = demo ? DEMO_IMAGE_MAX_BYTES : PRODUCT_IMAGE_MAX_BYTES;
  const donationTotalsByAuction = new Map(
    donationTotals.map((total) => [total.auction_id, total]),
  );
  const selectedDonationTotal = auction ? donationTotalsByAuction.get(auction.id) : undefined;
  const selectedWinnerReport = auction
    ? winnerReport.filter((entry) => entry.auction_id === auction.id)
    : [];
  const rulesLocked = Boolean(auction && auction.status !== "upcoming");
  const contentLocked = auction?.status === "active";
  const displayedAuction = selectPresentationAuction(auctions);
  const hasActiveAuction = auctions.some(item => item.status === "active");
  const selectedIndex = auction ? auctions.findIndex((item) => item.id === auction.id) : -1;
  const editorRef = useRef<HTMLElement>(null);
  const [confirmation, setConfirmation] = useState<"start" | "end" | "reopen" | "delete" | null>(null);

  const rankedBidders = useMemo<LeaderboardEntry[]>(() => {
    if (!auction) return [];
    if (leaderboard) return leaderboard;
    return selectWinningBids(bids, Number.MAX_SAFE_INTEGER).map(bid => ({
      bid_id: bid.id,
      participant_id: bid.participant_id,
      username: bid.username,
      amount: bid.amount,
      created_at: bid.created_at,
      bidder_rank: bid.rank,
      is_winner: bid.rank <= auction.winner_count,
      is_final: auction.status === "ended",
    }));
  }, [auction, bids, leaderboard]);
  const participantEmails = useMemo(() => new Map(
    bids.filter(bid => bid.email).map(bid => [bid.participant_id, bid.email]),
  ), [bids]);

  function updateField(field: keyof FormState, value: string) {
    onFormChange({ ...form, [field]: value });
  }

  return (
    <div className="space-y-6">
      {demo && (
        <div className="notice notice-info flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0"><strong>Local demo:</strong> Events and bids are stored only in this browser.</span>
          <button className="font-bold underline underline-offset-4" onClick={onReset}>Reset demo</button>
        </div>
      )}

      {message && message.kind !== "start" && message.scope === "reset" && (
        <div className={`notice ${message.kind === "error" ? "notice-error" : "notice-success"}`} role="status">{message.text}</div>
      )}

      <section className="panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[.16em] text-forest">Auction sequence</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-[-.03em]">Event management</h1>
          </div>
          <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 sm:w-auto sm:justify-end">
            {!demo && <a className="text-link inline-flex min-h-11 items-center" href="/api/admin/auction-import">Download Excel template</a>}
            {!demo && onImport && (
              <label className={`text-link inline-flex min-h-11 cursor-pointer items-center ${saving ? "pointer-events-none opacity-50" : ""}`}>
                {saving ? "Working…" : "Import Excel"}
                <input
                  type="file"
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="sr-only"
                  disabled={saving}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0] ?? null;
                    event.currentTarget.value = "";
                    if (file) onImport(file);
                  }}
                />
              </label>
            )}
            {!demo && <a className="text-link inline-flex min-h-11 items-center" href="/api/admin/export">Export winners</a>}
            {onSignOut && <button className="text-link min-h-11" onClick={onSignOut}>Sign out</button>}
            <ClearAuctionActivityControl scope="all" disabled={saving || auctions.length === 0} demo={demo} onClear={() => onClearActivity("all")} />
            <ResetAuctionControl eventCount={auctions.length} saving={saving} demo={demo} onReset={() => {
              setSelectedImage(null);
              onResetDatabase();
            }} />
            <button className="btn-primary w-full sm:w-auto" onClick={onNew}>Add event</button>
          </div>
        </div>
        <PresentationEventControl
          auction={auction}
          displayedAuction={displayedAuction}
          firstAuction={auctions.find(item => item.status === "upcoming") ?? null}
          hasActiveAuction={hasActiveAuction}
          saving={saving}
          onShow={onPresent}
          onStartAuction={onStartAuction}
        />
      </section>

      <div className="grid items-start gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
        <AdminEventQueue
          auctions={auctions}
          selectedId={auction?.id}
          displayedId={displayedAuction?.id}
          donationTotals={donationTotalsByAuction}
          onSelect={(id) => {
            onSelect(id);
            if (window.matchMedia("(max-width: 1023px)").matches) {
              editorRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
              editorRef.current?.focus({ preventScroll: true });
            }
          }}
        />
        <div className="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
          <section ref={editorRef} tabIndex={-1} aria-labelledby="event-editor-title" className="panel scroll-mt-6 p-4 outline-none sm:p-6">
            <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-[.16em] text-forest">{auction ? `Event ${selectedIndex + 1} of ${auctions.length}` : "Event settings"}</p>
                <h2 id="event-editor-title" className="mt-2 break-words text-2xl font-semibold">{auction ? auction.title : "Add an event"}</h2>
                {auction && <span className="mt-2 inline-flex items-center gap-2 text-xs font-semibold text-ink/60"><span className={`status-dot ${auction.status}`} />{auction.status === "active" ? "Live" : auction.status === "ended" ? "Ended" : "Upcoming"}</span>}
              </div>
              {auction && (
                <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:justify-end">
                  <button type="button" className="btn-secondary w-full sm:w-auto" disabled={saving || selectedIndex <= 0} onClick={() => onQueueAction("move_up")}>Move up</button>
                  <button type="button" className="btn-secondary w-full sm:w-auto" disabled={saving || selectedIndex >= auctions.length - 1} onClick={() => onQueueAction("move_down")}>Move down</button>
                  <button type="button" className="btn-secondary w-full sm:w-auto" disabled={saving} onClick={() => onQueueAction("duplicate")}>Duplicate</button>
                  <ClearAuctionActivityControl key={auction.id} scope="event" eventTitle={auction.title} disabled={saving} demo={demo} onClear={() => onClearActivity("event")} />
                  {auction.status === "upcoming" && (
                    <button type="button" className="btn-danger w-full sm:w-auto" disabled={saving} onClick={() => setConfirmation("delete")}>Delete</button>
                  )}
                </div>
              )}
            </div>

            {auction && (
              <AuctionTimer
                startsAt={auction.starts_at}
                durationSeconds={auction.timer_duration_seconds}
                status={auction.status}
                compact
                className="mb-7"
              />
            )}

            {rulesLocked && (
              <div className="notice notice-info mb-6" role="status">
                {contentLocked
                  ? "This event is live. All settings are locked until bidding has ended."
                  : "Auction rules stay locked after the event ends. Name, hosts, description, and image can be updated."}
              </div>
            )}

            <form key={auctionKey} onSubmit={onSave} className="space-y-5">
              <div>
                <label className="field-label" htmlFor="title">Event name</label>
                <input id="title" name="title" className="field" value={form.title} onChange={(event) => updateField("title", event.target.value)} readOnly={contentLocked} aria-disabled={contentLocked} maxLength={120} required />
              </div>
              <div>
                <label className="field-label" htmlFor="hosts">Hosts</label>
                <input id="hosts" name="hosts" className="field" value={form.hosts} onChange={(event) => updateField("hosts", event.target.value)} readOnly={contentLocked} aria-disabled={contentLocked} aria-describedby="hosts-hint" maxLength={500} />
                <p id="hosts-hint" className="mt-2 text-sm text-ink/60">People offering this event. Separate multiple names with a semicolon.</p>
              </div>
              <div>
                <label className="field-label" htmlFor="description">Description</label>
                <textarea id="description" name="description" className="field min-h-32 resize-y" value={form.description} onChange={(event) => updateField("description", event.target.value)} readOnly={contentLocked} aria-disabled={contentLocked} maxLength={4000} />
              </div>
              <div>
                <label className="field-label" htmlFor="image">Event image</label>
                <input
                  key={auctionKey}
                  id="image"
                  name="image"
                  type="file"
                  accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                  className="field text-sm file:mr-2 file:rounded-full file:border-0 file:bg-forest file:px-3 file:py-2 file:text-sm file:font-bold file:text-white sm:file:mr-4 sm:file:px-4"
                  disabled={contentLocked}
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    const error = file && !PRODUCT_IMAGE_TYPES.includes(file.type)
                      ? "Select a PNG or JPEG image."
                      : file && file.size > imageMaxBytes
                        ? `The image must not exceed ${demo ? "1 MB" : "4 MB"}.`
                        : "";
                    event.target.setCustomValidity(error);
                    if (error) {
                      event.target.reportValidity();
                      setSelectedImage(null);
                      return;
                    }
                    setSelectedImage(file ? { auctionKey, file } : null);
                  }}
                />
                <p className="mt-2 text-xs text-ink/45">
                  PNG or JPEG, maximum {demo ? "1 MB in demo mode" : "4 MB"}. 16:9 is recommended, for example an exported PowerPoint slide. Choosing no file keeps the current image.
                </p>
                {imagePreviewUrl && (
                  <div className="event-image-frame mt-3 max-w-2xl rounded-2xl border border-ink/10 bg-mist">
                    <img src={imagePreviewUrl} alt="Event preview" className="h-full w-full object-contain" />
                  </div>
                )}
              </div>
              <input type="hidden" name="minimumIncrement" value={form.minimumIncrement} />
              <input type="hidden" name="maximumDifference" value={form.maximumDifference} />
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                <div>
                  <label className="field-label" htmlFor="starting-price">Starting price</label>
                  <input id="starting-price" name="startingPrice" type="number" min="0" step="0.01" className="field" value={form.startingPrice} onChange={(event) => updateField("startingPrice", event.target.value)} readOnly={rulesLocked} aria-disabled={rulesLocked} required />
                </div>
                <div>
                  <label className="field-label" htmlFor="winner-count">Winning bidders</label>
                  <input id="winner-count" name="winnerCount" type="number" min="1" max="1000" step="1" className="field" value={form.winnerCount} onChange={(event) => updateField("winnerCount", event.target.value)} readOnly={rulesLocked} aria-disabled={rulesLocked} required />
                </div>
                <div>
                  <label className="field-label" htmlFor="timer-duration">Timer duration (minutes)</label>
                  <input
                    id="timer-duration"
                    name="timerDurationMinutes"
                    type="number"
                    min="0.5"
                    max="1440"
                    step="0.5"
                    className="field"
                    value={form.timerDurationMinutes}
                    onChange={(event) => updateField("timerDurationMinutes", event.target.value)}
                    readOnly={rulesLocked}
                    aria-disabled={rulesLocked}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="currency">Currency</label>
                  <input id="currency" name="currency" className="field uppercase" value={form.currency} onChange={(event) => updateField("currency", event.target.value.toUpperCase())} readOnly={rulesLocked} aria-disabled={rulesLocked} minLength={3} maxLength={3} required />
                </div>
              </div>
              <p className="text-xs leading-5 text-ink/45">
                The starting price is the minimum accepted bid. Lower amounts are rejected.
                The leaderboard uses each participant&apos;s highest bid. The timer never ends bidding automatically.
              </p>
              {message && (message.kind === "start"
                ? auction?.id === message.auctionId && <AuctionStartNotice startsAt={auction.starts_at} status={auction.status} />
                : !message.scope && <div className={`notice ${message.kind === "error" ? "notice-error" : "notice-success"}`} role="status">{message.text}</div>)}
              <div className="grid gap-3 border-t border-ink/10 pt-6 sm:flex sm:flex-wrap sm:items-center">
                <button className="btn-primary w-full sm:w-auto" disabled={saving || contentLocked}>{saving ? "Saving…" : auction ? "Save changes" : "Add to queue"}</button>
                {auction?.status === "upcoming" && (
                  <button type="button" className="btn-secondary w-full sm:w-auto" disabled={saving || !displayedAuction} onClick={() => setConfirmation("start")}>Start this event</button>
                )}
                {auction?.status === "active" && (
                  <button type="button" className="btn-danger w-full sm:w-auto" disabled={saving} onClick={() => setConfirmation("end")}>End bidding</button>
                )}
                {auction?.status === "ended" && (
                  <>
                    <button type="button" className="btn-secondary w-full sm:w-auto" disabled={saving || bids.length > 0 || rankedBidders.length > 0 || selectedWinnerReport.length > 0} onClick={() => setConfirmation("reopen")}>Reopen this event</button>
                    {(bids.length > 0 || rankedBidders.length > 0 || selectedWinnerReport.length > 0) && <p className="text-xs text-ink/60">Delete all bids for this event before reopening it.</p>}
                  </>
                )}
              </div>
            </form>
          </section>

          <aside className="panel self-start p-4 sm:p-6">
            <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-[.16em] text-ink/45">Selected event</p>
                <h2 className="mt-1 text-2xl font-semibold tracking-[-.03em]">Bid ranking</h2>
                <p className="mt-1 text-xs text-ink/45">Highest bid per person, ranked from highest to lowest.</p>
                {!demo && <p className="mt-1 text-xs text-ink/60" role="status">{connection === "live" ? "Live" : connection === "connecting" ? "Synchronizing…" : "Reconnecting…"}</p>}
                {auction && (
                  <div className="mt-1 space-y-1 text-xs text-ink/45">
                    <p>Top {auction.winner_count} distinct {auction.winner_count === 1 ? "bidder wins" : "bidders win"}</p>
                    <p className="font-semibold text-forest">
                      Donation total: {formatMoney(selectedDonationTotal?.total_bid_amount ?? 0, auction.currency)} from {selectedDonationTotal?.bid_count ?? 0} winning {(selectedDonationTotal?.bid_count ?? 0) === 1 ? "bid" : "bids"}
                    </p>
                  </div>
                )}
              </div>
              <button className="text-link min-h-11" onClick={onRefresh}>Refresh</button>
            </div>
            {rankedBidders.length && auction ? (
              <ol className="mt-5 divide-y divide-ink/10" aria-label="Bid ranking">
                {rankedBidders.map(entry => (
                  <AdminRankRow
                    key={entry.participant_id}
                    rank={entry.bidder_rank}
                    username={entry.username}
                    amount={entry.amount}
                    createdAt={entry.created_at}
                    isWinner={entry.is_winner}
                    email={participantEmails.get(entry.participant_id) ?? ""}
                    currency={auction.currency}
                  />
                ))}
              </ol>
            ) : (
              <div className="mt-5 rounded-xl border border-dashed border-ink/15 p-7 text-center text-sm text-ink/50">No accepted bids for this event yet.</div>
            )}

            {auction?.status === "ended" && (
              <div className="mt-7 border-t border-ink/10 pt-6">
                <div className="flex items-end justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[.16em] text-ink/45">Final result</p>
                    <h3 className="mt-1 text-lg font-semibold">Winners</h3>
                  </div>
                  {!demo && <a className="text-link text-sm" href="/api/admin/export">CSV export</a>}
                </div>
                {selectedWinnerReport.length ? (
                  <ul className="mt-4 divide-y divide-ink/10">
                    {selectedWinnerReport.map((entry) => (
                      <li key={entry.participant_id} className="py-3">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">#{entry.winner_rank} {entry.username}</p>
                            <p className="truncate text-xs text-ink/45">{entry.email}</p>
                            <p className="mt-1 text-xs font-semibold text-forest">{formatMoney(entry.winning_amount, entry.currency)}</p>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-4 text-sm text-ink/50">This event ended without a winning bid.</p>
                )}
              </div>
            )}
          </aside>
        </div>
      </div>

      {confirmation && auction && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-ink/55 p-4"
          role="presentation"
          onKeyDown={(event) => {
            if (event.key === "Escape") setConfirmation(null);
          }}
        >
          <section
            className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-lg bg-white p-5 shadow-2xl sm:p-6"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirmation-title"
            aria-describedby="confirmation-description"
          >
            <h2 id="confirmation-title" className="text-xl font-semibold">
              {confirmation === "start" ? "Start this event?" : confirmation === "reopen" ? "Reopen this event?" : confirmation === "end" ? "End bidding now?" : "Delete this event?"}
            </h2>
            <p id="confirmation-description" className="mt-3 leading-6 text-ink/60">
              {confirmation === "start"
                ? `Starting this event ends any currently active event, locks its auction rules, and begins a public ${AUCTION_START_COUNTDOWN_SECONDS}-second countdown before bidding opens.`
                : confirmation === "reopen"
                  ? "Reopening returns this event to upcoming and keeps its participants and settings. Choose Start this event separately when you are ready to begin bidding. All bids for this event must have been deleted."
                  : confirmation === "end"
                  ? "The final winners will be recorded immediately. Reopening requires deleting this event’s bids and results first."
                  : "Only an upcoming event without registrations or bids can be deleted."}
            </p>
            <div className="mt-6 grid gap-3 sm:flex sm:justify-end">
              <button type="button" className="btn-secondary w-full sm:w-auto" autoFocus onClick={() => setConfirmation(null)}>Cancel</button>
              <button
                type="button"
                className={`${confirmation === "start" || confirmation === "reopen" ? "btn-primary" : "btn-danger"} w-full sm:w-auto`}
                disabled={saving || (confirmation === "reopen" && (bids.length > 0 || rankedBidders.length > 0 || selectedWinnerReport.length > 0))}
                onClick={() => {
                  const action = confirmation;
                  setConfirmation(null);
                  if (action === "delete") onDelete();
                  else onStatusChange(action);
                }}
              >
                {confirmation === "start" ? "Start event" : confirmation === "reopen" ? "Reopen event" : confirmation === "end" ? "End bidding" : "Delete event"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

const AdminRankRow = memo(function AdminRankRow({ rank, username, amount, createdAt, isWinner, email, currency }: {
  rank: number; username: string; amount: number; createdAt: string;
  isWinner: boolean; email: string; currency: string;
}) {
  return (
    <li className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-start gap-2 py-3">
      <span className={`grid h-8 w-8 place-items-center rounded-full text-xs font-bold ${isWinner ? "bg-lime" : "bg-ink/5"}`}>
        {rank}
      </span>
      <div className="min-w-0">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold">
          <span className="max-w-full truncate">{username}</span>
          {isWinner && <span className="shrink-0 rounded-full bg-lime px-2 py-0.5 text-[10px] font-bold text-ink">Winner #{rank}</span>}
        </p>
        <p className="mt-0.5 text-xs text-ink/45">Bid at <time dateTime={createdAt}>{formatTime(createdAt)}</time></p>
        {email && <p className="mt-0.5 truncate text-xs text-ink/45">{email}</p>}
      </div>
      <strong className="shrink-0 whitespace-nowrap text-right text-sm tabular-nums">{formatMoney(amount, currency)}</strong>
    </li>
  );
});

function AdminNotConfigured() {
  return (
    <section className="panel mx-auto max-w-xl p-7 sm:p-10">
      <p className="text-xs font-bold uppercase tracking-[.16em] text-coral">Configuration required</p>
      <h1 className="mt-3 text-3xl font-semibold tracking-[-.04em]">Set the administrator secret</h1>
      <p className="mt-4 leading-7 text-ink/60">Add an <code>ADMIN_SECRET</code> of at least 16 characters and the server-only <code>SUPABASE_SERVICE_ROLE_KEY</code> to the environment, then restart or redeploy.</p>
    </section>
  );
}
