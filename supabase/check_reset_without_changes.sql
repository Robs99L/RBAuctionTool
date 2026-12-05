-- Run this entire block in Supabase SQL Editor.
-- The inner exception block rolls back every reset change, including a
-- successful reset. The final error displays the diagnostic in SQL Editor.
-- This script never commits deleted auction data.
do $reset_check$
declare
  v_code text;
  v_message text;
begin
  begin
    set local role service_role;
    perform public.reset_auction_data('RESET');
    raise exception using errcode = 'ZX001', message = 'RESET_CHECK_OK';
  exception when others then
    get stacked diagnostics
      v_code = returned_sqlstate,
      v_message = message_text;
  end;

  if v_code = 'ZX001' and v_message = 'RESET_CHECK_OK' then
    raise exception 'Reset-Pruefung erfolgreich. Alle Testaenderungen wurden zurueckgerollt.';
  end if;
  raise exception 'Reset-Pruefung [%]: % (Testaenderungen wurden zurueckgerollt.)', v_code, v_message;
end;
$reset_check$;
