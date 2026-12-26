-- A report whose cost of goods is in the books is not deleted from under it.
--
-- The agent posts the cost (source_type 'partner_report_cogs', the report's id), and the app
-- reverses it before deleting a report. This holds that for every other way a report can go,
-- such as deleting its collection.

create or replace function public.partner_report_cost_reversed_first()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if exists (
    select 1 from journals j
    where j.source_type = 'partner_report_cogs' and j.source_id = old.id and j.status = 'posted'
  ) then
    raise exception 'partner_report_has_cost' using errcode = 'P0001';
  end if;
  return old;
end;
$$;

create trigger partner_report_cost_reversed_first
  before delete on public.collection_partner_reports
  for each row execute function public.partner_report_cost_reversed_first();
