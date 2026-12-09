-- Hosts are public event details and use the existing auction read/RLS rules.
alter table public.auctions
  add column hosts text not null default ''
  constraint auctions_hosts_length check (char_length(hosts) <= 500);

comment on column public.auctions.hosts is
  'People offering this event, separated by semicolons. Editable before or after bidding.';

create or replace function private.protect_auction_lifecycle()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if old.status is distinct from new.status
     and not (
       (old.status = 'upcoming' and new.status = 'active')
       or (old.status = 'active' and new.status = 'ended')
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

revoke all on function private.protect_auction_lifecycle()
  from public, anon, authenticated;

create or replace function public.duplicate_auction(p_auction_id uuid)
returns setof public.auctions
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_queue_order', 0)
  );

  if not exists (
    select 1 from public.auctions as auction where auction.id = p_auction_id
  ) then
    raise exception 'Auction event not found.';
  end if;

  return query
  insert into public.auctions (
    title, description, hosts, image_url, starting_price, minimum_increment,
    maximum_bid_difference, winner_count, timer_duration_seconds, currency, status
  )
  select
    left(source.title || ' (copy)', 120), source.description, source.hosts,
    source.image_url, source.starting_price, source.minimum_increment,
    source.maximum_bid_difference, source.winner_count,
    source.timer_duration_seconds, source.currency, 'upcoming'::public.auction_status
  from public.auctions as source
  where source.id = p_auction_id
  returning *;
end;
$$;

revoke all on function public.duplicate_auction(uuid)
  from public, anon, authenticated;
grant execute on function public.duplicate_auction(uuid) to service_role;
