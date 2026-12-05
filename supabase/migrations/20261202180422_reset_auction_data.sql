-- The protected server API can reset auction content in one transaction.
-- Keep authentication, administrator settings and the existing audit trail.
-- Reset must also install on projects that still use Postgres Changes and
-- have not enabled the optional Broadcast outbox migration.
do $$
begin
  if pg_catalog.to_regclass('private.auction_live_outbox') is not null then
    execute 'grant select, delete on private.auction_live_outbox to service_role';
  end if;
end;
$$;

create or replace function public.reset_auction_data(p_confirmation text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event_ids uuid[];
  v_event_count bigint;
  v_participant_count bigint;
  v_bid_count bigint;
  v_winner_count bigint;
  v_image_urls jsonb;
  v_last_outbox_id bigint;
begin
  if p_confirmation is distinct from 'RESET' then
    raise exception 'Type RESET to confirm deleting all auction data.';
  end if;

  -- Match the status/queue lock order used by start_auction_presentation.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_status_change', 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_queue_order', 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(726218, 1);

  -- Block event creation/updates while allowing ordinary reads. Lock event
  -- rows before dependent records, like registration and bid acceptance do.
  lock table public.auctions in share row exclusive mode;
  perform 1 from public.auctions order by id for update;

  select coalesce(array_agg(id), '{}'::uuid[]), count(*), coalesce(jsonb_agg(distinct image_url)
    filter (where image_url is not null), '[]'::jsonb)
    into v_event_ids, v_event_count, v_image_urls from public.auctions;
  select count(*) into v_participant_count from public.participants;
  select count(*) into v_bid_count from public.bids;
  select count(*) into v_winner_count from public.auction_winners;

  -- Respect restrictive foreign keys and the Data API's safe-update guard.
  -- Explicitly target the event IDs captured while the queue is locked.
  -- Payments and contacts cascade; DELETE retains audit/Realtime triggers.
  delete from public.auction_winners where auction_id = any(v_event_ids);
  delete from public.bids where auction_id = any(v_event_ids);
  delete from public.participants where auction_id = any(v_event_ids);
  delete from public.auctions where id = any(v_event_ids);
  if pg_catalog.to_regclass('private.auction_live_outbox') is not null then
    -- Also remove stale notifications for events that were deleted earlier.
    -- The publisher lock prevents a concurrent batch from changing this queue.
    execute 'select max(id) from private.auction_live_outbox' into v_last_outbox_id;
    if v_last_outbox_id is not null then
      execute 'delete from private.auction_live_outbox where id <= $1' using v_last_outbox_id;
    end if;
  end if;

  return jsonb_build_object(
    'deletedEventCount', v_event_count,
    'deletedParticipantCount', v_participant_count,
    'deletedBidCount', v_bid_count,
    'deletedWinnerCount', v_winner_count,
    'imageUrls', v_image_urls
  );
end;
$$;

revoke all on function public.reset_auction_data(text)
  from public, anon, authenticated;
grant execute on function public.reset_auction_data(text) to service_role;

-- Make the new RPC available immediately after installation commits.
notify pgrst, 'reload schema';
