"use client";

import Image from "next/image";
import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import charityAuctionImage from "../../Roland Berger Charity Auction Pic.png";
import { auctionActivityWasCleared } from "@/lib/auction-activity";
import { AuctionTimer } from "@/components/auction-timer";
import { PresentationView } from "@/components/presentation-view";
import { getAuctionContent } from "@/lib/auction-content";
import { RbLogo } from "@/components/rb-logo";
import { Snowfall } from "@/components/snowfall";
import styles from "./auction-app.module.css";
import {
  applyAuctionRules,
  applyLiveAuctionEvents,
  emptyAuctionLiveState,
  normalizeAuctionDashboard,
  type LiveAuctionEvent,
  type LiveBidInsert,
  type LiveParticipantInsert,
} from "@/lib/auction-live-state";
import { createLiveEventBatcher } from "@/lib/live-event-batcher";
import { subscribeAuctionBatches, usesAuctionBroadcast } from "@/lib/auction-broadcast";
import { applyAuctionQueueEvent, selectNextAuction, selectParticipantAuction, selectPresentationAuction, type AuctionQueueEvent } from "@/lib/auction-queue";
import { getAuctionNow } from "@/lib/auction-clock";
import { useAuctionClock } from "@/lib/use-auction-clock";
import { useTrackOnline } from "@/lib/use-online-count";
import { remainingAuctionStartSeconds } from "@/lib/auction-timer";
import { selectWinningBids } from "@/lib/auction-winners";
import { parseBidAmount } from "@/lib/bid-rules";
import { browserDemoMode } from "@/lib/deployment-mode";
import { formatMoney } from "@/lib/format";
import { normalizeParticipantProfile } from "@/lib/participant-profile";
import { continueParticipantAcrossLots } from "@/lib/participant-session";
import {
  ensureAnonymousSupabaseSession,
  getSupabaseBrowserClient,
  getVerifiedSupabaseSession,
  hasSupabaseBrowserConfig,
} from "@/lib/supabase-browser";
import {
  clearDemoParticipantId,
  createDemoAuctionState,
  DEMO_STATE_KEY,
  loadDemoAuctionState,
  loadDemoParticipantId,
  saveDemoAuctionState,
  saveDemoParticipantId,
  type DemoAuctionState,
} from "@/lib/demo-auction";
import type {
  Auction,
  AuctionStatus,
  Bid,
  BidReceipt,
  LeaderboardEntry,
  Participant,
} from "@/lib/types";

type ConnectionState = "connecting" | "live" | "offline";

function normalizeAuction(value: Record<string, unknown>): Auction {
  return {
    ...(value as unknown as Auction),
    starting_price: Number(value.starting_price),
    minimum_increment: Number(value.minimum_increment),
    maximum_bid_difference: value.maximum_bid_difference == null
      ? null
      : Number(value.maximum_bid_difference),
    winner_count: Number(value.winner_count ?? 1),
    timer_duration_seconds: Number(value.timer_duration_seconds ?? 120),
    activity_revision: Number(value.activity_revision ?? 0),
    sort_order: Number(value.sort_order),
  };
}

function auctionError(error: unknown, fallback: string) {
  const message = error instanceof Error
    ? error.message
    : typeof error === "object" && error && "message" in error
      ? String(error.message)
      : "";
  const knownMessages = [
    "That name is already in use for this auction.",
    "This auction is not accepting bids.",
    "Registration is closed because this auction has ended.",
    "Enter a valid bid with no more than two decimal places.",
    "Please wait a moment before placing another bid.",
    "Join the auction before placing a bid.",
    "Your session has expired. Please rejoin the auction.",
  ];
  const known = knownMessages.find((candidate) => message.includes(candidate));
  if (known) return known;
  if (message.includes("minimum bid is")) return message;
  if (message.includes("maximum bid is")) return message;
  return fallback;
}

function effectiveStatus(auction: Auction): AuctionStatus {
  if (
    auction.status === "active" &&
    auction.ends_at &&
    new Date(auction.ends_at).getTime() <= getAuctionNow()
  ) {
    return "ended";
  }
  return auction.status;
}

function useBiddingOpen(status: AuctionStatus, startsAt: string | null) {
  const clockReady = useAuctionClock();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const update = () => {
      setOpen(clockReady && status === "active" && remainingAuctionStartSeconds(startsAt) === 0);
    };
    const initialUpdate = window.setTimeout(update, 0);
    const interval = window.setInterval(update, 100);
    return () => {
      window.clearTimeout(initialUpdate);
      window.clearInterval(interval);
    };
  }, [clockReady, startsAt, status]);

  return clockReady && open && status === "active" && remainingAuctionStartSeconds(startsAt) === 0;
}

export function AuctionApp({ presentation = false }: { presentation?: boolean }) {
  const configured = hasSupabaseBrowserConfig();
  const demoMode = browserDemoMode(configured);
  useTrackOnline(demoMode);
  const client = useMemo(
    () => (configured && !demoMode ? getSupabaseBrowserClient() : null),
    [configured, demoMode],
  );
  const [auctions, setAuctions] = useState<Auction[]>([]);
  const [auction, setAuction] = useState<Auction | null>(null);
  const [participant, setParticipant] = useState<Participant | null>(null);
  const [rejoinRequested, setRejoinRequested] = useState(false);
  const [liveState, setLiveState] = useState(emptyAuctionLiveState);
  const [loading, setLoading] = useState(configured && !demoMode);
  const [restoredAuctionId, setRestoredAuctionId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [synchronizedAuctionId, setSynchronizedAuctionId] = useState<string | null>(null);
  const auctionsRef = useRef<Auction[]>([]);
  const auctionRef = useRef<Auction | null>(null);
  const liveStateRef = useRef(liveState);
  const liveEventBufferRef = useRef<LiveAuctionEvent[]>([]);
  const liveBatcherRef = useRef<ReturnType<typeof createLiveEventBatcher<LiveAuctionEvent>> | null>(null);
  const snapshotGenerationRef = useRef(0);
  const snapshotRequestRef = useRef<{
    auctionId: string;
    generation: number;
    promise: Promise<void>;
  } | null>(null);
  const recoveryRequestRef = useRef<Promise<void> | null>(null);
  const queueRequestRef = useRef<Promise<void> | null>(null);
  const queueEventBufferRef = useRef<AuctionQueueEvent[]>([]);
  const queueConnectedRef = useRef(false);
  const queueSnapshotReadyRef = useRef(false);
  const auctionConnectedRef = useRef(false);
  const snapshotReadyAuctionIdRef = useRef<string | null>(null);
  const { leaderboard, participantCount } = liveState;
  const auctionId = auction?.id;
  const activityRevision = auction?.activity_revision ?? 0;
  const shouldObserveLiveAuction = Boolean(auction) && (presentation || Boolean(participant) || auction?.status === "ended");
  const viewConnection = connection === "live" && shouldObserveLiveAuction && synchronizedAuctionId !== auctionId
    ? "connecting" : connection;
  const shouldObserveLiveAuctionRef = useRef(shouldObserveLiveAuction);
  const nextAuction = useMemo(
    () => selectNextAuction(auctions, auctionId),
    [auctionId, auctions],
  );

  useEffect(() => {
    shouldObserveLiveAuctionRef.current = shouldObserveLiveAuction;
  }, [shouldObserveLiveAuction]);

  const markSynchronized = useCallback(() => {
    if (queueConnectedRef.current && queueSnapshotReadyRef.current && (
      !auctionRef.current || !shouldObserveLiveAuctionRef.current ||
      (auctionConnectedRef.current && snapshotReadyAuctionIdRef.current === auctionRef.current?.id)
    )) setConnection("live");
  }, []);

  const commitLiveState = useCallback((nextState: typeof liveState) => {
    liveStateRef.current = nextState;
    setLiveState(nextState);
  }, []);

  useEffect(() => {
    const batcher = createLiveEventBatcher<LiveAuctionEvent>((events) => {
      const current = auctionRef.current;
      if (!current) return;
      commitLiveState(applyLiveAuctionEvents(
        liveStateRef.current,
        events.filter(event => event.record.auction_id === current.id),
        current,
      ));
    });
    liveBatcherRef.current = batcher;
    return () => {
      batcher.dispose();
      if (liveBatcherRef.current === batcher) liveBatcherRef.current = null;
    };
  }, [commitLiveState]);

  const commitAuction = useCallback((nextAuction: Auction | null) => {
    const previousAuction = auctionRef.current;
    const activityCleared = auctionActivityWasCleared(previousAuction, nextAuction);
    auctionRef.current = nextAuction;
    setAuction(nextAuction);

    if (activityCleared) {
      snapshotGenerationRef.current += 1;
      snapshotRequestRef.current = null;
      recoveryRequestRef.current = null;
      liveEventBufferRef.current = [];
      setParticipant(null);
      setRestoredAuctionId(null);
    }
    if (!nextAuction || previousAuction?.id !== nextAuction.id || activityCleared) {
      liveBatcherRef.current?.cancel();
      snapshotReadyAuctionIdRef.current = null;
      setSynchronizedAuctionId(null);
      auctionConnectedRef.current = false;
      setConnection("connecting");
      commitLiveState(emptyAuctionLiveState());
      return;
    }
    commitLiveState(applyAuctionRules(liveStateRef.current, nextAuction));
  }, [commitLiveState]);

  const commitAuctions = useCallback((nextAuctions: Auction[]) => {
    auctionsRef.current = nextAuctions;
    setAuctions(nextAuctions);
    commitAuction(presentation ? selectPresentationAuction(nextAuctions) : selectParticipantAuction(nextAuctions));
  }, [commitAuction, presentation]);

  const loadCurrentAuction = useCallback(async () => {
    if (!client) return;
    if (queueRequestRef.current) return queueRequestRef.current;
    queueEventBufferRef.current = [];
    const request = (async () => {
      const { data, error: loadError } = await client
        .from("auctions")
        .select("*")
        .order("sort_order", { ascending: true })
        .abortSignal(AbortSignal.timeout(10_000));
      if (loadError) throw loadError;
      const nextAuctions = (data ?? []).map((row) => normalizeAuction(row));
      queueSnapshotReadyRef.current = true;
      commitAuctions(queueEventBufferRef.current.reduce(applyAuctionQueueEvent, nextAuctions));
    })().catch((error: unknown) => {
      queueSnapshotReadyRef.current = false;
      throw error;
    }).finally(() => {
      queueRequestRef.current = null;
      queueEventBufferRef.current = [];
    });
    queueRequestRef.current = request;
    return request;
  }, [client, commitAuctions]);

  const refreshDashboard = useCallback(async () => {
    const requestedAuction = auctionRef.current;
    const requestedAuctionId = requestedAuction?.id;
    if (!client || !requestedAuctionId) return;
    const existingRequest = snapshotRequestRef.current;
    if (existingRequest?.auctionId === requestedAuctionId) return existingRequest.promise;

    const generation = ++snapshotGenerationRef.current;
    liveBatcherRef.current?.flush();
    liveEventBufferRef.current = [];

    const replayBufferedEvents = (baseState: typeof liveState, snapshotAuction: Auction) => {
      const buffered = liveEventBufferRef.current;
      liveEventBufferRef.current = [];
      liveBatcherRef.current?.cancel();
      return applyLiveAuctionEvents(baseState, buffered, snapshotAuction);
    };

    const request = (async () => {
      const { data, error: snapshotError } = await client.rpc("get_auction_dashboard", {
        p_auction_id: requestedAuctionId,
      }).abortSignal(AbortSignal.timeout(10_000));
      if (snapshotError) throw snapshotError;
      if (
        generation !== snapshotGenerationRef.current ||
        auctionRef.current?.id !== requestedAuctionId
      ) {
        return;
      }

      const snapshot = normalizeAuctionDashboard(data, normalizeAuction);
      // Queue updates received during this request are newer than its snapshot.
      const currentAuction = (snapshot.auction.activity_revision ?? 0) > (auctionRef.current?.activity_revision ?? 0)
        ? snapshot.auction : auctionRef.current !== requestedAuction
        ? auctionRef.current!
        : snapshot.auction;
      if (auctionActivityWasCleared(requestedAuction, currentAuction)) commitAuction(currentAuction);
      const nextState = applyAuctionRules(
        replayBufferedEvents(snapshot.liveState, currentAuction),
        currentAuction,
      );
      auctionRef.current = currentAuction;
      setAuction(currentAuction);
      commitLiveState(nextState);
      snapshotReadyAuctionIdRef.current = requestedAuctionId;
      setSynchronizedAuctionId(requestedAuctionId);
      markSynchronized();
    })().catch((snapshotError: unknown) => {
      if (
        generation === snapshotGenerationRef.current &&
        auctionRef.current?.id === requestedAuctionId
      ) {
        const currentAuction = auctionRef.current;
        commitLiveState(replayBufferedEvents(liveStateRef.current, currentAuction));
        setConnection("offline");
      }
      throw snapshotError;
    }).finally(() => {
      if (snapshotRequestRef.current?.generation === generation) {
        snapshotRequestRef.current = null;
      }
    });

    snapshotRequestRef.current = { auctionId: requestedAuctionId, generation, promise: request };
    return request;
  }, [client, commitAuction, commitLiveState, markSynchronized]);

  const recoverAuction = useCallback(() => {
    if (recoveryRequestRef.current) return recoveryRequestRef.current;
    const request = (async () => {
      const previousAuctionId = auctionRef.current?.id;
      await loadCurrentAuction();
      // A different event gets its snapshot after its new live channel joins.
      if (auctionRef.current?.id === previousAuctionId && shouldObserveLiveAuctionRef.current) {
        await refreshDashboard();
      }
      markSynchronized();
    })().finally(() => {
      if (recoveryRequestRef.current === request) recoveryRequestRef.current = null;
    });
    recoveryRequestRef.current = request;
    return request;
  }, [loadCurrentAuction, markSynchronized, refreshDashboard]);

  const handleLiveEvent = useCallback((event: LiveAuctionEvent) => {
    const currentAuction = auctionRef.current;
    if (!currentAuction || event.record.auction_id !== currentAuction.id) return;

    if (snapshotRequestRef.current?.auctionId === currentAuction.id) {
      liveEventBufferRef.current.push(event);
    }
    // Keep displaying live bids while a reconciliation request is in flight.
    liveBatcherRef.current?.push(event);
  }, []);

  const joinAuction = useCallback(async (username: string, email: string) => {
    if (!client || !auctionId) throw new Error("The auction is not available.");
    await ensureAnonymousSupabaseSession(client);
    const { data, error: joinError } = await client.rpc("join_auction_with_contact", {
      p_auction_id: auctionId,
      p_username: username,
      p_email: email,
    });
    if (joinError) {
      const { data: existingData, error: existingError } = await client.rpc(
        "get_my_participant_with_contact",
        { p_auction_id: auctionId },
      );
      const existingParticipant = existingData?.[0] as Participant | undefined;
      if (
        !existingError &&
        existingParticipant?.username.toLocaleLowerCase() === username.toLocaleLowerCase() &&
        existingParticipant?.email?.toLocaleLowerCase() === email.toLocaleLowerCase()
      ) {
        return existingParticipant;
      }
      throw new Error(auctionError(joinError, "Could not join the auction."));
    }
    if (!data?.[0]) throw new Error("The auction could not be joined.");
    return data[0] as Participant;
  }, [auctionId, client]);

  const placeBid = useCallback(async (amount: number): Promise<BidReceipt> => {
    if (!client || !auctionId) throw new Error("The auction is not available.");
    const { data, error: bidError } = await client.rpc("place_bid", {
      p_auction_id: auctionId,
      p_amount: amount,
    });
    if (bidError) {
      if (
        bidError.message.includes("Join the auction before placing a bid.") ||
        bidError.message.includes("Your session has expired.") ||
        bidError.code === "PGRST301" || bidError.code === "PGRST303"
      ) setParticipant(null);
      throw new Error(auctionError(bidError, "Your bid could not be accepted."));
    }
    const receipt = data?.[0];
    if (!receipt) throw new Error("The accepted bid receipt is unavailable.");
    const normalizedReceipt = {
      bid_id: String(receipt.bid_id),
      amount: Number(receipt.amount),
      created_at: String(receipt.created_at),
      username: String(receipt.username),
    };
    if (participant) {
      handleLiveEvent({
        kind: "bid",
        record: {
          id: normalizedReceipt.bid_id,
          auction_id: auctionId,
          participant_id: participant.id,
          amount: normalizedReceipt.amount,
          created_at: normalizedReceipt.created_at,
          username: normalizedReceipt.username,
        },
      });
    }
    return normalizedReceipt;
  }, [auctionId, client, handleLiveEvent, participant]);

  useEffect(() => {
    if (!client || presentation) return;
    const { data } = client.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") setParticipant(null);
    });
    return () => data.subscription.unsubscribe();
  }, [client, presentation]);

  useEffect(() => {
    if (!client) return;
    let active = true;

    async function load() {
      setLoading(true);
      try {
        await loadCurrentAuction();
        if (active) setError("");
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : "Could not load the auction queue.");
        }
      }
      if (active) setLoading(false);
    }

    void load();
    return () => {
      active = false;
    };
  }, [client, loadCurrentAuction]);

  useEffect(() => {
    if (!client) return;
    let active = true;
    const applyQueueChange = (payload: {
      eventType: "INSERT" | "UPDATE" | "DELETE";
      new: Record<string, unknown>;
      old: Record<string, unknown>;
    }) => {
      const event: AuctionQueueEvent = payload.eventType === "DELETE"
        ? { kind: "delete", id: String(payload.old.id ?? "") }
        : { kind: "upsert", auction: normalizeAuction(payload.new) };
      if (queueRequestRef.current) queueEventBufferRef.current.push(event);
      commitAuctions(applyAuctionQueueEvent(auctionsRef.current, event));
    };
    const channel = client
      .channel("auction-queue")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "auctions" },
        (payload) => applyQueueChange(payload as Parameters<typeof applyQueueChange>[0]),
      )
      .subscribe((status) => {
        if (!active) return;
        if (status === "SUBSCRIBED") {
          queueConnectedRef.current = true;
          void recoverAuction()
            .then(() => { if (active) { setError(""); markSynchronized(); } })
            .catch((queueError: unknown) => {
              if (!active) return;
              setConnection("offline");
              setError(queueError instanceof Error ? queueError.message : "Could not load the auction queue.");
            });
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          queueConnectedRef.current = false;
          queueSnapshotReadyRef.current = false;
          setConnection("offline");
        }
      });

    return () => {
      active = false;
      queueConnectedRef.current = false;
      void client.removeChannel(channel);
    };
  }, [client, commitAuctions, markSynchronized, recoverAuction]);

  useEffect(() => {
    if (!client || !auctionId || presentation) return;
    let active = true;

    async function restoreParticipant() {
      setParticipant(null);
      try {
        const session = await getVerifiedSupabaseSession(client!);
        if (!session || !active) return;
        const { data, error: restoreError } = await client!.rpc("get_my_participant_with_contact", {
          p_auction_id: auctionId,
        });
        if (restoreError) throw restoreError;
        if (!active) return;

        const currentParticipant = data?.[0] ? data[0] as Participant : null;
        if (!currentParticipant && auctionRef.current?.status === "ended") {
          setParticipant(null);
          return;
        }
        let previousIdentity: { username: string; email: string } | null = null;
        if (!currentParticipant?.email) {
          const { data: identityData, error: identityError } = await client!.rpc(
            "get_my_auction_identity_with_contact",
          );
          if (identityError) throw identityError;
          const identity = identityData?.[0];
          previousIdentity = identity?.username && identity?.email
            ? { username: identity.username, email: identity.email }
            : null;
        }
        if (!active) return;

        const restoredParticipant = await continueParticipantAcrossLots(
          currentParticipant,
          previousIdentity,
          joinAuction,
        );
        if (active) setParticipant(restoredParticipant);
      } catch (restoreError) {
        if (active) {
          setError(
            restoreError instanceof Error
              ? restoreError.message
              : "Could not restore the participant session.",
          );
        }
      } finally {
        if (active) setRestoredAuctionId(auctionId ?? null);
      }
    }

    void restoreParticipant();
    return () => {
      active = false;
    };
  }, [auctionId, activityRevision, client, joinAuction, presentation]);

  useEffect(() => {
    if (
      !client ||
      !auctionId ||
      !shouldObserveLiveAuction
    ) return;
    let active = true;
    let subscribed = false;

    const recoverSnapshot = () => {
      void refreshDashboard()
        .then(() => {
          if (active) setError("");
        })
        .catch((refreshError: unknown) => {
          if (!active) return;
          setConnection("offline");
          setError(refreshError instanceof Error ? refreshError.message : "Could not load bids.");
        });
    };
    const fallbackRefresh = window.setTimeout(() => {
      if (!subscribed) recoverSnapshot();
    }, 4_000);

    if (usesAuctionBroadcast()) {
      const stop = subscribeAuctionBatches(client, {
        onEvents: events => { events.forEach(handleLiveEvent); },
        onStatus: status => {
          if (!active) return;
          if (status === "SUBSCRIBED") {
            subscribed = true;
            auctionConnectedRef.current = true;
            window.clearTimeout(fallbackRefresh);
            recoverSnapshot();
          } else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) {
            subscribed = false;
            auctionConnectedRef.current = false;
            setConnection("offline");
          }
        },
        onError: error => {
          if (!active) return;
          auctionConnectedRef.current = false;
          setConnection("offline");
          setError(error.message);
        },
      });
      return () => {
        active = false;
        stop();
        auctionConnectedRef.current = false;
        snapshotGenerationRef.current += 1;
        snapshotRequestRef.current = null;
        liveEventBufferRef.current = [];
        window.clearTimeout(fallbackRefresh);
      };
    }

    const channel = client
      .channel(`auction:${auctionId}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "bids",
          filter: `auction_id=eq.${auctionId}`,
          select: ["id", "auction_id", "participant_id", "amount", "created_at"],
        },
        (payload) => {
          const row = payload.new as Record<string, unknown>;
          handleLiveEvent({
            kind: "bid",
            record: {
              id: String(row.id),
              auction_id: String(row.auction_id),
              participant_id: String(row.participant_id),
              amount: Number(row.amount),
              created_at: String(row.created_at),
            } satisfies LiveBidInsert,
          });
        },
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "participants",
          filter: `auction_id=eq.${auctionId}`,
          select: ["id", "auction_id", "username"],
        },
        (payload) => {
          const row = payload.new as Record<string, unknown>;
          handleLiveEvent({
            kind: "participant",
            record: {
              id: String(row.id),
              auction_id: String(row.auction_id),
              username: String(row.username ?? "Unknown participant"),
            } satisfies LiveParticipantInsert,
          });
        },
      )
      .subscribe((status) => {
        if (!active) return;
        if (status === "SUBSCRIBED") {
          subscribed = true;
          auctionConnectedRef.current = true;
          window.clearTimeout(fallbackRefresh);
          recoverSnapshot();
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          subscribed = false;
          auctionConnectedRef.current = false;
          setConnection("offline");
        }
      });

    return () => {
      active = false;
      auctionConnectedRef.current = false;
      snapshotGenerationRef.current += 1;
      snapshotRequestRef.current = null;
      liveEventBufferRef.current = [];
      window.clearTimeout(fallbackRefresh);
      void client.removeChannel(channel);
    };
  }, [auctionId, activityRevision, client, handleLiveEvent, refreshDashboard, shouldObserveLiveAuction]);

  useEffect(() => {
    if (!client || !auctionId || auction?.status !== "ended") return;
    let active = true;
    const pendingSnapshot = snapshotRequestRef.current?.promise;
    const finalize = async () => {
      setConnection("connecting");
      if (pendingSnapshot) await pendingSnapshot.catch(() => undefined);
      if (!active) return;
      await refreshDashboard();
      if (active) setError("");
    };
    void finalize().catch(() => {
      if (active) setConnection("offline");
    });
    return () => { active = false; };
  }, [auctionId, activityRevision, auction?.status, client, refreshDashboard]);

  useEffect(() => {
    if (!client) return;
    let active = true;
    const recover = () => {
      void recoverAuction()
        .then(() => { if (active) setError(""); })
        .catch((recoveryError: unknown) => {
          if (!active) return;
          setConnection("offline");
          setError(recoveryError instanceof Error ? recoveryError.message : "Could not reconnect to the auction.");
        });
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") recover();
    };
    const interval = window.setInterval(
      refreshWhenVisible,
      connection === "offline" ? 10_000 : 15_000,
    );
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("online", recover);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [client, connection, recoverAuction]);

  if (demoMode) return <DemoAuctionApp presentation={presentation} />;
  if (!configured) return <ConfigurationScreen />;
  if (presentation) {
    return <PresentationView auction={auction} leaderboard={leaderboard} connection={viewConnection} loading={loading} error={error} nextEventName={nextAuction?.title} />;
  }
  if (loading) return <LoadingScreen />;
  if (error && !auction) return <ErrorScreen message={error} />;
  if (!auction) return <NoAuction />;
  if (restoredAuctionId !== auctionId || (participant && participant.auction_id !== auctionId)) {
    return <LoadingScreen />;
  }
  const showAuctionRoom = Boolean(participant) || (!rejoinRequested && effectiveStatus(auction) === "ended");

  return (
    <main className={`${styles.screen} min-h-screen flow-root`}>
      <Header connection={viewConnection} participantCount={participantCount} showConnection={showAuctionRoom} />
      {showAuctionRoom ? (
        <AuctionRoom
          key={auction.id}
          auction={auction}
          participant={participant}
          leaderboard={leaderboard}
          connection={viewConnection}
          onPlaceBid={placeBid}
          refreshDashboard={refreshDashboard}
          onRejoin={() => setRejoinRequested(true)}
        />
      ) : (
        <JoinExperience
          auction={auction}
          nextEventName={nextAuction?.title ?? null}
          onJoined={(joinedParticipant) => {
            setParticipant(joinedParticipant);
            setRejoinRequested(false);
          }}
          onJoin={joinAuction}
        />
      )}
    </main>
  );
}

function DemoAuctionApp({ presentation = false }: { presentation?: boolean }) {
  const [demoState, setDemoState] = useState<DemoAuctionState | null>(null);
  const [participant, setParticipant] = useState<Participant | null>(null);
  const [rejoinRequested, setRejoinRequested] = useState(false);
  const demoAuction = useMemo(
    () => demoState ? (presentation ? selectPresentationAuction(demoState.auctions) : selectParticipantAuction(demoState.auctions)) : null,
    [demoState, presentation],
  );
  const demoNextAuction = useMemo(
    () => demoState ? selectNextAuction(demoState.auctions, demoAuction?.id) : null,
    [demoAuction?.id, demoState],
  );
  const demoBids = useMemo(
    () => demoState && demoAuction
      ? demoState.bids.filter((bid) => bid.auction_id === demoAuction.id)
      : [],
    [demoAuction, demoState],
  );
  const demoParticipants = useMemo(
    () => demoState?.participants ?? [],
    [demoState],
  );
  const demoLeaderboard = useMemo<LeaderboardEntry[]>(() => {
    if (!demoAuction) return [];
    const ranked = selectWinningBids(demoBids, Number.MAX_SAFE_INTEGER);
    return ranked.map((bid) => ({
      bid_id: bid.id,
      participant_id: bid.participant_id,
      username: bid.username,
      amount: bid.amount,
      created_at: bid.created_at,
      bidder_rank: bid.rank,
      is_winner: bid.rank <= demoAuction.winner_count,
      is_final: demoAuction.status === "ended",
    }));
  }, [demoAuction, demoBids]);

  useEffect(() => {
    const load = () => {
      const next = loadDemoAuctionState();
      const participantId = presentation ? null : loadDemoParticipantId();
      const currentAuction = selectParticipantAuction(next.auctions);
      setDemoState(next);
      const existingParticipant = next.participants.find((item) => item.id === participantId);
      setParticipant(
        existingParticipant?.email && currentAuction
          ? { ...existingParticipant, auction_id: currentAuction.id }
          : null,
      );
      if (!presentation) saveDemoAuctionState(next);
    };
    load();

    const syncAcrossTabs = (event: StorageEvent) => {
      if (event.key === DEMO_STATE_KEY) load();
    };
    window.addEventListener("storage", syncAcrossTabs);
    return () => window.removeEventListener("storage", syncAcrossTabs);
  }, [presentation]);

  const commitState = useCallback((next: DemoAuctionState) => {
    setDemoState(next);
    saveDemoAuctionState(next);
  }, []);

  const joinDemo = useCallback(async (username: string, email: string) => {
    if (!demoState || !demoAuction) throw new Error("The demo is still loading.");
    const existingParticipant = demoState.participants.find(
      (item) => item.username.toLocaleLowerCase() === username.toLocaleLowerCase(),
    );
    if (existingParticipant) {
      if (existingParticipant.email?.trim().toLowerCase() !== email.trim().toLowerCase()) {
        throw new Error("This name is already in use. Use the same name and email as your original registration to rejoin.");
      }
      saveDemoParticipantId(existingParticipant.id);
      return { ...existingParticipant, auction_id: demoAuction.id };
    }
    if (effectiveStatus(demoAuction) === "ended") {
      throw new Error("Registration is closed because this auction has ended.");
    }

    const nextParticipant: Participant = {
      id: crypto.randomUUID(),
      auction_id: demoAuction.id,
      username,
      email,
      created_at: new Date().toISOString(),
    };
    commitState({
      ...demoState,
      participants: [...demoState.participants, nextParticipant],
    });
    saveDemoParticipantId(nextParticipant.id);
    return nextParticipant;
  }, [commitState, demoAuction, demoState]);

  const placeDemoBid = useCallback(async (amount: number) => {
    if (!demoState || !demoAuction || !participant) throw new Error("Join the demo before bidding.");
    if (effectiveStatus(demoAuction) !== "active") {
      throw new Error("This auction is not accepting bids.");
    }
    if (remainingAuctionStartSeconds(demoAuction.starts_at) > 0) {
      throw new Error("Bidding opens when the start countdown reaches zero.");
    }
    if (parseBidAmount(String(amount)) === null) {
      throw new Error("Enter a valid positive amount with no more than two decimal places.");
    }
    if (amount < demoAuction.starting_price) {
      throw new Error("Your bid must be at least the starting price.");
    }

    const nextBid: Bid = {
      id: crypto.randomUUID(),
      auction_id: demoAuction.id,
      participant_id: participant.id,
      amount,
      created_at: new Date().toISOString(),
      username: participant.username,
    };
    commitState({ ...demoState, bids: [nextBid, ...demoState.bids] });
    return {
      bid_id: nextBid.id,
      amount: nextBid.amount,
      created_at: nextBid.created_at,
      username: nextBid.username,
    } satisfies BidReceipt;
  }, [commitState, demoAuction, demoState, participant]);

  const resetDemo = useCallback(() => {
    const next = createDemoAuctionState();
    clearDemoParticipantId();
    setParticipant(null);
    commitState(next);
  }, [commitState]);

  if (presentation) {
    return <PresentationView auction={demoAuction} leaderboard={demoLeaderboard} connection="live" loading={!demoState} nextEventName={demoNextAuction?.title} demo />;
  }
  if (!demoState) return <LoadingScreen />;
  if (!demoAuction) return <NoAuction />;
  const showAuctionRoom = Boolean(participant) || (!rejoinRequested && effectiveStatus(demoAuction) === "ended");

  return (
    <main className={`${styles.screen} min-h-screen flow-root`}>
      <div className="bg-lime px-4 py-2 text-sm text-ink sm:px-8">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 sm:gap-4">
          <span className="min-w-0"><strong>Local demo</strong> · Changes are saved in this browser.</span>
          <button className="font-bold underline underline-offset-4" onClick={resetDemo}>
            Reset demo
          </button>
        </div>
      </div>
      <Header connection="live" participantCount={demoParticipants.length} showConnection={showAuctionRoom} />
      {showAuctionRoom ? (
        <AuctionRoom
          key={demoAuction.id}
          auction={demoAuction}
          participant={participant}
          leaderboard={demoLeaderboard}
          connection="live"
          onPlaceBid={placeDemoBid}
          refreshDashboard={async () => undefined}
          onRejoin={() => setRejoinRequested(true)}
        />
      ) : (
        <JoinExperience
          auction={demoAuction}
          nextEventName={demoNextAuction?.title ?? null}
          onJoined={(joinedParticipant) => {
            setParticipant(joinedParticipant);
            setRejoinRequested(false);
          }}
          onJoin={joinDemo}
        />
      )}
    </main>
  );
}

function Header({
  connection,
  participantCount,
  showConnection = true,
}: {
  connection: ConnectionState;
  participantCount: number;
  showConnection?: boolean;
}) {
  return (
    <header className={`${styles.header} border-b border-ink/10 bg-white px-4 py-3 sm:px-8 sm:py-4`}>
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 sm:gap-3">
        <div className="brand-lockup">
          <RbLogo />
          <span className="max-w-20 text-xs leading-tight sm:max-w-none sm:text-base">
            Charity Auction
          </span>
        </div>
        <div className="flex items-center justify-end gap-2 sm:gap-3">
          <span className="hidden text-sm text-ink/55 sm:inline">
            {participantCount} {participantCount === 1 ? "participant" : "participants"}
          </span>
          {showConnection && (
            <span className="status-pill" title={connection === "live" ? "Realtime updates connected" : "Realtime connection status"}>
              <span className={`status-dot ${connection === "live" ? "active" : ""}`} />
              {connection === "live" ? "Live" : connection === "connecting" ? "Connecting" : "Reconnecting"}
            </span>
          )}
          <Link href="/admin" className="text-link whitespace-nowrap">
            Admin
          </Link>
        </div>
      </div>
    </header>
  );
}

function JoinExperience({ auction, nextEventName, onJoined, onJoin }: {
  auction: Auction;
  nextEventName: string | null;
  onJoined: (participant: Participant) => void;
  onJoin: (username: string, email: string) => Promise<Participant>;
}) {
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");

  async function join(event: FormEvent) {
    event.preventDefault();
    const profile = normalizeParticipantProfile(username, email);
    if (!profile) {
      setMessage("Enter your full name and a valid email address.");
      return;
    }

    setSubmitting(true);
    setMessage("");
    try {
      onJoined(await onJoin(profile.username, profile.email));
    } catch (joinError) {
      setMessage(joinError instanceof Error ? joinError.message : "Could not join the auction.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={`${styles.join} grid grid-cols-[minmax(0,1fr)] items-center lg:grid-cols-[1.08fr_.92fr]`}>
      <Snowfall variant="participant" />
      <section className="min-w-0 max-w-full overflow-hidden bg-ink">
        <Image
          src={charityAuctionImage}
          alt="Charity Auction"
          sizes="(max-width: 639px) calc(100vw - 2rem), (max-width: 1023px) 320px, 54vw"
          className={styles.joinImage}
          placeholder="blur"
          preload
        />
      </section>

      <section className="flex min-w-0 items-center px-4 py-5 sm:px-12 sm:py-10 lg:px-16">
        <div className="flex w-full max-w-lg flex-col">
          <h2 className="wrap-anywhere text-2xl font-semibold leading-tight sm:text-4xl">Welcome to the OPS/IND/PXP Charity Auction</h2>
          <p className="mt-2 text-lg font-semibold text-forest sm:mt-3">
            {auction.status === "ended" ? "Rejoin to see your result." : "Join the bidding."}
          </p>
          <p className="mt-3 max-w-md text-sm leading-6 text-ink/60 sm:mt-5 sm:text-base sm:leading-7">
            {auction.status === "ended"
              ? "This auction has ended. Existing participants can rejoin with their original name and email."
              : "Register with your name and email. You stay in the auction automatically when the next bidding round starts."}
          </p>
          <p className="order-2 mt-4 max-w-md text-sm leading-6 text-ink/60 sm:order-none sm:mt-3">
            Lost your session? Enter the same name and email to rejoin. Your existing bids and rank are kept.
          </p>
          <AuctionTimer
            startsAt={auction.starts_at}
            durationSeconds={auction.timer_duration_seconds}
            status={auction.status}
            eventName={auction.title}
            nextEventName={nextEventName}
            compact
            className="order-3 mt-5 sm:order-none sm:mt-6"
          />
          <form className="order-1 mt-5 space-y-4 sm:order-none sm:mt-9" onSubmit={join}>
            <div>
              <label className="field-label" htmlFor="username">Full name</label>
              <input
                id="username"
                name="name"
                className="field min-h-12"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="e.g. Max Mustermann"
                maxLength={120}
                autoComplete="name"
                autoCapitalize="words"
                enterKeyHint="next"
                required
              />
            </div>
            <div>
              <label className="field-label" htmlFor="email">Email address</label>
              <input
                id="email"
                name="email"
                type="email"
                className="field min-h-12 placeholder:text-[13px] sm:placeholder:text-base"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="max.mustermann@rolandberger.com"
                maxLength={254}
                autoComplete="email"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                required
              />
            </div>
            <button className="btn-primary min-h-12 w-full" disabled={submitting}>
              {submitting ? "Joining…" : auction.status === "ended" ? "Rejoin auction" : "Join or rejoin auction"}
            </button>
            {message && <div className="notice notice-error mt-3" role="alert">{message}</div>}
          </form>
          <p className="order-4 mt-5 text-xs leading-5 text-ink/45 sm:order-none sm:mt-6">
            Your name is shown with bids. Your email stays private and is available only to auction administrators.
          </p>
        </div>
      </section>
    </div>
  );
}

function AuctionRoom({ auction, participant, leaderboard, connection, onPlaceBid, refreshDashboard, onRejoin }: {
  auction: Auction;
  participant: Participant | null;
  leaderboard: LeaderboardEntry[];
  connection: ConnectionState;
  onPlaceBid: (amount: number) => Promise<BidReceipt>;
  refreshDashboard: () => Promise<void>;
  onRejoin?: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const [resultReadyAuctionId, setResultReadyAuctionId] = useState<string | null>(null);
  const [dismissedResultAuctionId, setDismissedResultAuctionId] = useState<string | null>(null);
  const status = effectiveStatus(auction);
  const content = getAuctionContent(auction);
  const showAmounts = auction.status === "ended";
  const countdownOpen = useBiddingOpen(status, auction.starts_at);
  const biddingOpen = countdownOpen && connection === "live";
  const starting = status === "active" && !countdownOpen;
  const highest = leaderboard[0];
  const personalRank = leaderboard.find((entry) => entry.participant_id === participant?.id);
  const showResultModal = Boolean(
    participant &&
    status === "ended" &&
    resultReadyAuctionId === auction.id &&
    dismissedResultAuctionId !== auction.id,
  );

  useEffect(() => {
    if (
      !participant ||
      status !== "ended" ||
      connection !== "live" ||
      resultReadyAuctionId === auction.id
    ) return;

    let active = true;
    void refreshDashboard()
      .then(() => {
        if (active) setResultReadyAuctionId(auction.id);
      })
      .catch(() => { /* Final results require a successful authoritative snapshot. */ });
    return () => {
      active = false;
    };
  }, [auction.id, connection, participant, refreshDashboard, resultReadyAuctionId, status]);

  async function submitBid(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!biddingOpen) {
      setFeedback({ kind: "error", text: connection !== "live"
        ? "Please wait until the auction is synchronized before bidding."
        : "Bidding opens when the start countdown reaches zero." });
      return;
    }
    const parsed = parseBidAmount(amount);
    if (parsed === null) {
      setFeedback({ kind: "error", text: "Enter a valid positive amount with no more than two decimal places." });
      return;
    }
    if (parsed < auction.starting_price) {
      setFeedback({ kind: "error", text: "Your bid must be at least the starting price." });
      return;
    }

    setSubmitting(true);
    setFeedback(null);
    try {
      await onPlaceBid(parsed);
      setAmount("");
      setFeedback({
        kind: "success",
        text: "Your bid has been accepted.",
      });
    } catch (bidError) {
      setFeedback({
        kind: "error",
        text: bidError instanceof Error ? bidError.message : "Your bid could not be accepted.",
      });
      await refreshDashboard().catch(() => undefined);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-3 py-4 sm:px-8 sm:py-10">
      {showResultModal && participant && (
        <AuctionResultModal
          auction={auction}
          personalRank={personalRank}
          onClose={() => setDismissedResultAuctionId(auction.id)}
        />
      )}
      {connection === "offline" && (
        <div className="notice notice-info mb-5" role="status">
          Live updates are reconnecting. Bid entry resumes once the auction is synchronized.
        </div>
      )}
      <div className="grid gap-4 sm:gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(340px,.85fr)]">
        <div className="contents lg:block lg:space-y-6">
          <section className="panel order-1 overflow-hidden lg:order-none">
            <div>
              <div className="event-image-frame bg-ink">
                {auction.image_url ? (
                  <Image
                    src={auction.image_url}
                    alt={auction.title}
                    fill
                    sizes="(max-width: 1024px) 100vw, 58vw"
                    className="object-contain"
                  />
                ) : (
                  <div className="absolute inset-0 bg-[radial-gradient(circle_at_35%_35%,#557867,#18201d_68%)]" />
                )}
              </div>
              <div className="flex flex-col justify-between p-4 sm:p-8">
                <div>
                  <div className="flex items-center justify-between gap-4">
                    <p className="text-xs font-bold uppercase tracking-[.18em] text-forest">Current lot</p>
                    <span className="status-pill"><span className={`status-dot ${status}`} />{starting ? "starting" : status}</span>
                  </div>
                  <h1 className="mt-3 wrap-anywhere text-2xl font-semibold leading-tight sm:mt-4 sm:text-4xl">{auction.title}</h1>
                  {content.hosts && <p className="mt-3 whitespace-pre-line wrap-anywhere text-sm leading-6 text-ink/70 sm:text-base"><strong>Hosts: </strong>{content.hosts}</p>}
                  <p className="mt-3 whitespace-pre-line wrap-anywhere text-sm leading-6 text-ink/60 sm:mt-4 sm:text-base sm:leading-7">{content.description}</p>
                  <AuctionTimer
                    startsAt={auction.starts_at}
                    durationSeconds={auction.timer_duration_seconds}
                    status={status}
                    className={`${styles.roomTimer} mt-4 sm:mt-6`}
                  />
                </div>
                <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-5 border-t border-ink/10 pt-3 text-sm sm:mt-8 sm:flex sm:flex-wrap sm:gap-8 sm:pt-5">
                  <div><span className="block text-ink/45">Winner spots</span><strong className="mt-1 block">{auction.winner_count}</strong></div>
                  <div id="bid-starting-price"><span className="block text-ink/45">Starting price</span><strong className="mt-1 block tabular-nums">{formatMoney(auction.starting_price, auction.currency)}</strong></div>
                </div>
              </div>
            </div>
          </section>

          <section className="panel order-3 p-4 sm:p-7 lg:order-none">
            <div className="mb-5 flex flex-col items-start gap-2 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-[.16em] text-ink/45">
                  {status === "ended" ? "Final result" : "Current standings"}
                </p>
                <h2 className="mt-1 text-2xl font-semibold">Leaderboard</h2>
              </div>
              <span className="text-sm text-ink/45">One best bid per person</span>
            </div>
            {personalRank && (
              <div className={`notice mb-4 ${personalRank.is_winner ? "notice-success" : "notice-info"}`} role="status">
                You are ranked #{personalRank.bidder_rank}. {personalRank.is_winner
                  ? status === "ended" ? "You are a winner." : "You are currently in a winning place."
                  : status === "ended" ? "You did not finish in a winning place." : "Increase your bid to reach a winning place."}
              </div>
            )}
            {leaderboard.length ? (
              <ol className="divide-y divide-ink/10" aria-label={showAmounts ? "Final bidders and bids" : "Current bidder standings"}>
                {leaderboard.map((entry) => (
                  <li
                    key={entry.participant_id}
                    className={`grid ${showAmounts ? "grid-cols-[2rem_minmax(0,1fr)] sm:grid-cols-[2.25rem_minmax(0,1fr)_auto]" : "grid-cols-[2rem_minmax(0,1fr)] sm:grid-cols-[2.25rem_minmax(0,1fr)]"} items-center gap-2 py-3 sm:gap-3 ${entry.participant_id === participant?.id ? "bg-lime/20" : ""}`}
                  >
                    <span className={`grid h-8 w-8 place-items-center rounded-full text-sm font-bold sm:h-9 sm:w-9 ${entry.is_winner ? "bg-lime" : "bg-ink/5"}`}>
                      {entry.bidder_rank}
                    </span>
                    <div className="min-w-0">
                      <p className="wrap-anywhere font-semibold">{entry.username}</p>
                      {entry.is_winner && (
                        <span className="text-xs font-semibold text-forest">
                          {status === "ended" ? "Winner" : "Winning place"}
                        </span>
                      )}
                    </div>
                    {showAmounts && (
                      <strong className="col-start-2 shrink-0 whitespace-nowrap text-left text-sm tabular-nums sm:col-start-auto sm:text-right sm:text-base">{formatMoney(entry.amount, auction.currency)}</strong>
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <div className="rounded-xl border border-dashed border-ink/15 p-7 text-center text-sm text-ink/50">
                The leaderboard will appear after the first accepted bid.
              </div>
            )}
          </section>
        </div>

        <aside className="order-2 min-w-0 lg:order-none lg:sticky lg:top-6 lg:self-start">
          <section className="overflow-hidden rounded-3xl bg-forest text-white shadow-card">
            <div className="p-4 sm:p-8">
              <p className="text-xs font-bold uppercase tracking-[.18em] text-white/55">{status === "ended" ? "Final leader" : "Current leader"}</p>
              {showAmounts && highest && (
                <p className="mt-3 wrap-anywhere text-4xl font-semibold tabular-nums sm:text-6xl">
                  {formatMoney(highest.amount, auction.currency)}
                </p>
              )}
              <div className="mt-3 flex min-h-10 items-center gap-3 border-t border-white/15 pt-3 sm:mt-5 sm:pt-5">
                {highest ? (
                  <><span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-lime text-xs font-bold text-ink">{highest.username.slice(0, 2).toUpperCase()}</span><div className="min-w-0"><span className="block text-xs text-white/50">Leading participant</span><strong className="block wrap-anywhere">{highest.username}</strong></div></>
                ) : (
                  <span className="text-sm text-white/58">Waiting for the first bid</span>
                )}
              </div>
            </div>

            {participant ? (
            <form onSubmit={submitBid} className="bg-white p-4 text-ink sm:p-8">
              <div className="mb-5 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <div>
                  <span className="block text-xs font-bold uppercase tracking-[.13em] text-ink/45">Bidding as</span>
                  <strong className="mt-1 block wrap-anywhere">{participant.username}</strong>
                </div>
              </div>
              <label className="field-label" htmlFor="bid-amount">Your bid</label>
              <input
                id="bid-amount"
                className="field min-h-14 text-xl font-semibold tabular-nums"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                inputMode="decimal"
                enterKeyHint="done"
                placeholder="Enter your amount"
                disabled={!biddingOpen || submitting}
                aria-describedby="bid-starting-price bid-help"
              />
              <p id="bid-help" className="mt-2 text-xs leading-5 text-ink/45">
                Your bid must be at least the starting price. Use up to two decimal places.
                Every accepted bid is saved. Your highest bid counts for the leaderboard.
              </p>
              <button className="btn-primary mt-5 min-h-12 w-full" disabled={!biddingOpen || submitting}>
                {submitting
                  ? "Checking bid…"
                  : connection !== "live"
                    ? "Synchronizing…"
                  : starting
                    ? "Bidding starts shortly"
                    : status === "active"
                      ? "Place bid"
                      : status === "ended"
                        ? "Auction ended"
                        : "Auction not started"}
              </button>
              <div className="mt-3 min-h-6" aria-live="polite">
                {feedback && <div className={`notice ${feedback.kind === "error" ? "notice-error" : "notice-success"}`}>{feedback.text}</div>}
              </div>
            </form>
            ) : (
              <div className="bg-white p-6 text-ink sm:p-8">
                <p className="text-xs font-bold uppercase tracking-[.13em] text-ink/45">Bidding closed</p>
                <h2 className="mt-2 text-xl font-semibold">Final results are available above.</h2>
                <p className="mt-2 text-sm leading-6 text-ink/55">No registration is required to view the completed auction.</p>
                {onRejoin && (
                  <button type="button" className="btn-primary mt-5 w-full" onClick={onRejoin}>
                    Rejoin to see your result
                  </button>
                )}
              </div>
            )}
          </section>
        </aside>
      </div>
      <footer className={`${styles.footer} flex flex-col gap-3 py-8 text-xs sm:flex-row sm:items-center sm:justify-between`}>
        <span>Names are self-reported; email addresses remain private.</span>
        <Link href="/admin" className="text-link">Auction administration</Link>
      </footer>
    </div>
  );
}

function AuctionResultModal({
  auction,
  personalRank,
  onClose,
}: {
  auction: Auction;
  personalRank: LeaderboardEntry | undefined;
  onClose: () => void;
}) {
  const won = Boolean(personalRank?.is_winner);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-ink/60 p-4 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto overscroll-contain rounded-3xl bg-white p-6 shadow-2xl sm:p-8"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auction-result-title"
        aria-describedby="auction-result-description"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className={`text-xs font-bold uppercase tracking-[.18em] ${won ? "text-forest" : "text-ink/45"}`}>
              Final result
            </p>
            <h2 id="auction-result-title" className="mt-2 text-3xl font-semibold tracking-[-.04em]">
              {won ? "You won!" : "You did not win this lot."}
            </h2>
          </div>
          <button
            type="button"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-ink/5 text-xl font-semibold text-ink transition hover:bg-ink/10"
            onClick={onClose}
            aria-label="Close result"
          >
            &times;
          </button>
        </div>

        <p id="auction-result-description" className="mt-5 wrap-anywhere text-lg font-semibold">
          {auction.title}
        </p>
        {personalRank ? (
          <p className="mt-2 leading-7 text-ink/60">
            You finished #{personalRank.bidder_rank}{auction.status === "ended" ? ` with a bid of ${formatMoney(personalRank.amount, auction.currency)}` : ""}.
          </p>
        ) : (
          <p className="mt-2 leading-7 text-ink/60">
            No accepted bid from your account finished in a winning place.
          </p>
        )}
        <p className="mt-5 text-sm leading-6 text-ink/45">
          You can close this message now. It also closes automatically when the next round starts.
        </p>
        <button type="button" className="btn-primary mt-6 w-full" onClick={onClose} autoFocus>
          Close
        </button>
      </section>
    </div>
  );
}

function NoAuction() {
  return (
    <main className={`${styles.screen} grid min-h-dvh place-items-center p-5`}>
      <section className="panel max-w-lg p-6 text-center sm:p-8">
        <p className="text-xs font-bold uppercase tracking-[.16em] text-forest">Ready for a lot</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-[-.04em]">No auction has been created</h1>
        <p className="mt-4 leading-7 text-ink/60">Use the protected administration page to create the first auction.</p>
        <Link href="/admin" className="btn-primary mt-6">Open administration</Link>
      </section>
    </main>
  );
}

function ErrorScreen({ message }: { message: string }) {
  return (
    <main className={`${styles.screen} grid min-h-dvh place-items-center p-5`}>
      <section className="panel max-w-lg p-6 sm:p-8">
        <p className="text-xs font-bold uppercase tracking-[.16em] text-coral">Connection error</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-[-.04em]">The auction could not load</h1>
        <div className="notice notice-error mt-5">{message}</div>
        <p className="mt-4 text-sm leading-6 text-ink/55">Confirm the environment variables and apply the Supabase migration.</p>
      </section>
    </main>
  );
}

function ConfigurationScreen() {
  return (
    <main className={`${styles.screen} grid min-h-dvh place-items-center p-5`}>
      <section className="panel max-w-lg p-6 sm:p-8">
        <p className="text-xs font-bold uppercase tracking-[.16em] text-coral">Service unavailable</p>
        <h1 className="mt-3 text-3xl font-semibold">Auction configuration is missing</h1>
        <p className="mt-4 leading-7 text-ink/60">
          This deployment cannot connect to the auction service. An administrator must configure the Supabase environment variables and redeploy.
        </p>
      </section>
    </main>
  );
}

function LoadingScreen() {
  return (
    <main className={`${styles.screen} min-h-screen p-5 sm:p-10`}>
      <div className="mx-auto max-w-7xl">
        <div className="skeleton h-9 w-40" />
        <div className="mt-10 grid gap-6 lg:grid-cols-[1.15fr_.85fr]">
          <div className="skeleton h-[34rem]" />
          <div className="skeleton h-[30rem]" />
        </div>
      </div>
    </main>
  );
}
