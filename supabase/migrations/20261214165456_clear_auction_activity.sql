-- Preserve event configuration/lifecycle while clearing selected activity.
-- The revision makes every connected view discard pre-deletion snapshots.
alter table public.auctions
  add column if not exists activity_revision integer not null default 0
  check (activity_revision >= 0);

create or replace function public.clear_auction_activity(
  p_confirmation text,
  p_auction_id uuid default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event_ids uuid[];
  v_participant_count bigint := 0;
  v_bid_count bigint;
  v_winner_count bigint;
begin
  if p_confirmation is distinct from 'DELETE' then
    raise exception 'Type DELETE to confirm deleting auction activity.';
  end if;

  -- Follow the same lock order as lifecycle, queue and full reset operations.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_status_change', 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_queue_order', 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(726218, 1);

  if p_auction_id is null then
    -- Prevent new events/registrations escaping a complete activity clear.
    lock table public.auctions in share row exclusive mode;
  end if;
  -- Serialize with registrations, bid acceptance and finalization. Reads continue.
  perform 1 from public.auctions
    where p_auction_id is null or id = p_auction_id
    order by id for update;
  select coalesce(array_agg(id), '{}'::uuid[]) into v_event_ids
    from public.auctions where p_auction_id is null or id = p_auction_id;
  if p_auction_id is not null and cardinality(v_event_ids) = 0 then
    raise exception 'Auction event not found.' using errcode = 'P0002';
  end if;

  -- Remove restrictive winner references first; payment records cascade.
  -- Every DELETE has an explicit filter for the Data API safe-update guard.
  delete from public.auction_winners where auction_id = any(v_event_ids);
  get diagnostics v_winner_count = row_count;
  delete from public.bids where auction_id = any(v_event_ids);
  get diagnostics v_bid_count = row_count;
  if p_auction_id is null then
    delete from public.participants where auction_id = any(v_event_ids);
    get diagnostics v_participant_count = row_count;
  end if;

  if pg_catalog.to_regclass('private.auction_live_outbox') is not null then
    -- Do not publish deleted bids/names later. Preserve every other event.
    execute 'delete from private.auction_live_outbox
      where event -> ''record'' ->> ''auction_id'' = any($1::text[])'
      using v_event_ids;
  end if;

  -- Reuse the existing public queue channel and audit trigger. Status, timers,
  -- images and presentation selection remain unchanged.
  update public.auctions set activity_revision = activity_revision + 1
    where id = any(v_event_ids);

  return jsonb_build_object(
    'deletedParticipantCount', v_participant_count,
    'deletedBidCount', v_bid_count,
    'deletedWinnerCount', v_winner_count
  );
end;
$$;

revoke all on function public.clear_auction_activity(text, uuid)
  from public, anon, authenticated;
grant execute on function public.clear_auction_activity(text, uuid) to service_role;
notify pgrst, 'reload schema';
