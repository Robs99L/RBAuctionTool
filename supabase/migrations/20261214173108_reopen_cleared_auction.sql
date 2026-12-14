-- Permit an ended event to start a fresh round only after its bids/results
-- have been cleared. Keep all other lifecycle and configuration protections.
create or replace function private.protect_auction_lifecycle()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if old.status = 'ended' and new.status = 'upcoming' then
    if exists (select 1 from public.bids where auction_id = old.id)
       or exists (select 1 from public.auction_winners where auction_id = old.id) then
      raise exception 'Delete all bids and winner data before reopening this event.';
    end if;
    if new.starts_at is not null or new.ends_at is not null then
      raise exception 'Reset event timestamps before reopening.';
    end if;
  end if;

  if old.status is distinct from new.status
     and not (
       (old.status = 'upcoming' and new.status = 'active')
       or (old.status = 'active' and new.status = 'ended')
       or (old.status = 'ended' and new.status = 'upcoming')
     ) then
    raise exception 'Invalid auction status transition from % to %.', old.status, new.status;
  end if;

  if (old.status <> 'upcoming' or new.status <> 'upcoming')
     and (
       old.starting_price is distinct from new.starting_price
       or old.minimum_increment is distinct from new.minimum_increment
       or old.maximum_bid_difference is distinct from new.maximum_bid_difference
       or old.winner_count is distinct from new.winner_count
       or old.timer_duration_seconds is distinct from new.timer_duration_seconds
       or old.currency is distinct from new.currency
     ) then
    raise exception 'Auction rules cannot change after an event has started.';
  end if;

  if old.status = 'active'
     and (
       old.title is distinct from new.title
       or old.description is distinct from new.description
       or old.hosts is distinct from new.hosts
       or old.image_url is distinct from new.image_url
     ) then
    raise exception 'Auction details cannot change while an event is active.';
  end if;
  return new;
end;
$$;
revoke all on function private.protect_auction_lifecycle() from public, anon, authenticated;

create or replace function public.reopen_auction(p_auction_id uuid)
returns setof public.auctions
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status public.auction_status;
begin
  -- Share the lifecycle lock and auction-before-bid lock order with starts,
  -- bid acceptance, finalization and activity deletion.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_status_change', 0)
  );
  select status into v_status from public.auctions
    where id = p_auction_id for update;
  if not found then
    raise exception 'Auction event not found.';
  end if;
  if v_status <> 'ended' then
    raise exception 'Only an ended auction event can be reopened.';
  end if;
  if exists (select 1 from public.bids where auction_id = p_auction_id)
     or exists (select 1 from public.auction_winners where auction_id = p_auction_id) then
    raise exception 'Delete all bids and winner data before reopening this event.';
  end if;

  -- The preparation and activation are one transaction. Reuse the normal
  -- countdown, presentation selection and finalization of another active lot.
  update public.auctions set status = 'upcoming', starts_at = null, ends_at = null
    where id = p_auction_id;
  return query select * from public.activate_auction(p_auction_id);
end;
$$;
revoke all on function public.reopen_auction(uuid) from public, anon, authenticated;
grant execute on function public.reopen_auction(uuid) to service_role;
notify pgrst, 'reload schema';
