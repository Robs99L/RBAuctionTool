-- Reopening prepares a cleared event for a later, explicit administrator start.
-- Preserve presentation selection and every other event's lifecycle.
create or replace function public.reopen_auction(p_auction_id uuid)
returns setof public.auctions
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status public.auction_status;
begin
  -- Keep the lifecycle and auction-before-bid lock order used by other actions.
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

  return query
    update public.auctions set status = 'upcoming', starts_at = null, ends_at = null
      where id = p_auction_id
      returning *;
end;
$$;
revoke all on function public.reopen_auction(uuid) from public, anon, authenticated;
grant execute on function public.reopen_auction(uuid) to service_role;
notify pgrst, 'reload schema';
