-- The preceding presentation migration backfilled a selection even for an
-- entirely upcoming queue. Such a queue should begin on the registration slide.
-- Preserve selections and results when any bidding round has already started.
select pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtextextended('public.auction_status_change', 0)
);

update public.auctions
set presentation_selected = false
where presentation_selected
  and not exists (
    select 1 from public.auctions
    where status <> 'upcoming' or starts_at is not null or ends_at is not null
  );

-- Starting the auction selects the first saved event in the current queue.
-- Event activation, the countdown and bid acceptance remain separate actions.
create function public.start_auction_presentation()
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_first_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_status_change', 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_queue_order', 0)
  );

  if exists (
    select 1 from public.auctions
    where presentation_selected or status <> 'upcoming'
  ) then
    raise exception 'The auction has already started.';
  end if;

  select id into v_first_id
  from public.auctions
  where status = 'upcoming'
  order by sort_order, id
  limit 1
  for update;

  if v_first_id is null then
    raise exception 'Add an event before starting the auction.';
  end if;

  perform public.set_presentation_auction(v_first_id);
  return v_first_id;
end;
$$;

revoke all on function public.start_auction_presentation()
  from public, anon, authenticated;
grant execute on function public.start_auction_presentation() to service_role;
