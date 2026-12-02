-- The protected server API can reset auction content in one transaction.
-- Keep authentication, administrator settings and the existing audit trail.
grant select, delete on private.auction_live_outbox to service_role;

create function public.reset_auction_data(p_confirmation text)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_event_count bigint;
  v_participant_count bigint;
  v_bid_count bigint;
  v_winner_count bigint;
  v_image_urls jsonb;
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

  select count(*), coalesce(jsonb_agg(distinct image_url)
    filter (where image_url is not null), '[]'::jsonb)
    into v_event_count, v_image_urls from public.auctions;
  select count(*) into v_participant_count from public.participants;
  select count(*) into v_bid_count from public.bids;
  select count(*) into v_winner_count from public.auction_winners;

  -- Respect restrictive foreign keys. Payments and contacts cascade from
  -- winners and participants. DELETE retains audit and Realtime triggers.
  delete from public.auction_winners;
  delete from public.bids;
  delete from public.participants;
  delete from public.auctions;
  delete from private.auction_live_outbox;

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
