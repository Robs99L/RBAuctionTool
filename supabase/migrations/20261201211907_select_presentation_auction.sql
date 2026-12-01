-- Presentation selection is independent of bidding and travels through the
-- existing auctions publication. Browser roles retain read-only access.
alter table public.auctions
  add column presentation_selected boolean not null default false;

create unique index auctions_one_presentation_idx
  on public.auctions (presentation_selected)
  where presentation_selected;

-- Preserve the currently displayed event when upgrading an existing project.
update public.auctions
set presentation_selected = true
where id = (
  select auction.id from public.auctions as auction
  order by
    case auction.status when 'active' then 0 when 'ended' then 1 else 2 end,
    case when auction.status = 'ended' then auction.sort_order end desc,
    auction.sort_order, auction.id
  limit 1
);

create function public.set_presentation_auction(p_auction_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Use the same ordering boundary as activate_auction. A simultaneous start
  -- either follows this selection or makes it fail without changing the screen.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.auction_status_change', 0)
  );

  if exists (select 1 from public.auctions where status = 'active') then
    raise exception 'End bidding before choosing another presentation event.';
  end if;

  perform 1 from public.auctions where id = p_auction_id for update;
  if not found then
    raise exception 'Auction event not found.';
  end if;

  update public.auctions set presentation_selected = false
  where presentation_selected and id <> p_auction_id;
  update public.auctions set presentation_selected = true
  where id = p_auction_id and not presentation_selected;
end;
$$;

revoke all on function public.set_presentation_auction(uuid)
  from public, anon, authenticated;
grant execute on function public.set_presentation_auction(uuid) to service_role;

-- Starting any event makes it the presentation event, and ending it keeps its
-- winners on screen until the administrator selects another event. This also
-- covers an event started without first using the presentation control.
create function private.sync_auction_presentation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.status = 'active' then
    update public.auctions set presentation_selected = false
    where presentation_selected and id <> new.id;
    new.presentation_selected := true;
  end if;
  return new;
end;
$$;

revoke all on function private.sync_auction_presentation()
  from public, anon, authenticated;

create trigger auctions_sync_presentation
before insert or update of status on public.auctions
for each row execute function private.sync_auction_presentation();

comment on column public.auctions.presentation_selected is
  'The event displayed between bidding rounds. Active bidding always takes precedence.';
