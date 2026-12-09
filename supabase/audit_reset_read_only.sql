-- Read-only audit: paste into Supabase SQL Editor. No reset is executed.
-- Checks the installed function body, unlike the rollback diagnostic, so the
-- Data API DELETE guard can be verified without deleting any auction data.
with reset_function as (
  select p.oid, pg_catalog.pg_get_functiondef(p.oid) as definition
  from pg_catalog.pg_proc as p
  join pg_catalog.pg_namespace as n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'reset_auction_data'
    and pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_confirmation text'
)
select
  exists (select 1 from reset_function) as reset_installed,
  coalesce((select definition like '%delete from public.auction_winners where auction_id = any(v_event_ids)%'
    and definition like '%delete from public.bids where auction_id = any(v_event_ids)%'
    and definition like '%delete from public.participants where auction_id = any(v_event_ids)%'
    and definition like '%delete from public.auctions where id = any(v_event_ids)%'
    and definition like '%delete from private.auction_live_outbox where id <= $1%'
    from reset_function), false) as latest_delete_guard_fix_installed,
  coalesce((select pg_catalog.has_function_privilege('service_role', oid, 'EXECUTE')
    from reset_function), false) as server_can_reset,
  coalesce((select pg_catalog.has_function_privilege('anon', oid, 'EXECUTE')
    from reset_function), false) as anonymous_can_reset,
  coalesce((select pg_catalog.has_function_privilege('authenticated', oid, 'EXECUTE')
    from reset_function), false) as participant_can_reset,
  pg_catalog.to_regclass('private.auction_live_outbox') is not null as broadcast_outbox_installed;
f53gtgjl