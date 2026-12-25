-- What partners sell on consignment.
--
-- A partner holds a collection's stock and pays nothing until it sells, then says what sold: a
-- spreadsheet, a document or a message. None of that reached ThreadWise, whose collection sales
-- come from order lines only.
--
--   sales_partners                    who they are, what they keep, and how they report
--   collection_partner_stock          units sent to a partner and units that came back
--   collection_partner_reports        one report from a partner about one collection
--   collection_partner_report_lines   the figures in it, as the partner gave them
--   collection_partner_sales          (view) what each line says actually sold
--
-- Some partners report only what sold since last time, others a running total to date. The
-- figures are stored as given and the view takes the difference for running totals, so a report
-- added or removed out of order corrects itself.
--
-- Nothing here posts to the ledger or moves stock: income is the partner's bank payment.

-- A child row names its business and its parent together, so it cannot point at another
-- business's collection or partner.
alter table public.collections
  add constraint collections_id_entity_key unique (id, entity_id);

create table public.sales_partners (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities(id) on delete cascade,
  name text not null check (btrim(name) <> ''),
  report_style text not null default 'new_sales'
    check (report_style in ('new_sales', 'running_total')),
  commission_pct numeric(5, 2) not null default 0 check (commission_pct between 0 and 100),
  currency text not null default 'GBP' check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, entity_id)
);

create unique index sales_partners_name_key on public.sales_partners (entity_id, lower(btrim(name)));

create table public.collection_partner_stock (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  collection_id uuid not null,
  partner_id uuid not null,
  kind text not null check (kind in ('sent', 'returned')),
  moved_on date not null,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null check (btrim(product_name) <> ''),
  size text not null default '',
  quantity integer not null check (quantity > 0),
  created_at timestamptz not null default now(),
  foreign key (collection_id, entity_id)
    references public.collections (id, entity_id) on delete cascade,
  foreign key (partner_id, entity_id) references public.sales_partners (id, entity_id)
);

create index collection_partner_stock_collection on public.collection_partner_stock (collection_id);
create index collection_partner_stock_partner on public.collection_partner_stock (partner_id);

create table public.collection_partner_reports (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  collection_id uuid not null,
  partner_id uuid not null,
  period_start date,
  period_end date not null,
  -- The partner's terms when the report was entered.
  commission_pct numeric(5, 2) not null check (commission_pct between 0 and 100),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  notes text,
  created_at timestamptz not null default now(),
  constraint collection_partner_reports_period check (period_start is null or period_start <= period_end),
  constraint collection_partner_reports_once unique (collection_id, partner_id, period_end),
  foreign key (collection_id, entity_id)
    references public.collections (id, entity_id) on delete cascade,
  foreign key (partner_id, entity_id) references public.sales_partners (id, entity_id)
);

create index collection_partner_reports_partner on public.collection_partner_reports (partner_id);

create table public.collection_partner_report_lines (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.collection_partner_reports(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null check (btrim(product_name) <> ''),
  size text not null default '',
  -- As the partner gave it. Negative: customer returns in a "new sales" report.
  units integer not null,
  unit_price numeric(14, 2) not null check (unit_price >= 0)
);

create unique index collection_partner_report_lines_item
  on public.collection_partner_report_lines (report_id, lower(product_name), lower(size));

-- A running total only means something against the earlier ones, so how a partner reports (and
-- in what currency) is fixed once a report from them exists.
create or replace function public.sales_partner_terms_locked()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if (new.report_style, new.currency) is distinct from (old.report_style, old.currency)
     and exists (select 1 from collection_partner_reports r where r.partner_id = old.id) then
    raise exception 'partner_terms_locked' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger sales_partner_terms_locked
  before update on public.sales_partners
  for each row execute function public.sales_partner_terms_locked();

-- ── Row-level security ──────────────────────────────────────────────────────────────────────

alter table public.sales_partners enable row level security;
alter table public.collection_partner_stock enable row level security;
alter table public.collection_partner_reports enable row level security;
alter table public.collection_partner_report_lines enable row level security;

create policy sales_partners_owner on public.sales_partners to authenticated
  using (exists (select 1 from public.entities e
    where e.id = sales_partners.entity_id and e.owner_user_id = auth.uid()))
  with check (exists (select 1 from public.entities e
    where e.id = sales_partners.entity_id and e.owner_user_id = auth.uid()));

create policy collection_partner_stock_owner on public.collection_partner_stock to authenticated
  using (exists (select 1 from public.entities e
    where e.id = collection_partner_stock.entity_id and e.owner_user_id = auth.uid()))
  with check (exists (select 1 from public.entities e
    where e.id = collection_partner_stock.entity_id and e.owner_user_id = auth.uid()));

create policy collection_partner_reports_owner on public.collection_partner_reports to authenticated
  using (exists (select 1 from public.entities e
    where e.id = collection_partner_reports.entity_id and e.owner_user_id = auth.uid()))
  with check (exists (select 1 from public.entities e
    where e.id = collection_partner_reports.entity_id and e.owner_user_id = auth.uid()));

create policy collection_partner_report_lines_owner on public.collection_partner_report_lines
  to authenticated
  using (exists (select 1 from public.collection_partner_reports r
    where r.id = collection_partner_report_lines.report_id))
  with check (exists (select 1 from public.collection_partner_reports r
    where r.id = collection_partner_report_lines.report_id));

revoke all on public.sales_partners, public.collection_partner_stock,
  public.collection_partner_reports, public.collection_partner_report_lines from anon;
grant select, insert, update, delete on public.sales_partners, public.collection_partner_stock,
  public.collection_partner_reports, public.collection_partner_report_lines
  to authenticated, service_role;

-- ── What sold ───────────────────────────────────────────────────────────────────────────────

create view public.collection_partner_sales
with (security_invoker = true) as
select
  l.id as line_id,
  r.id as report_id,
  r.entity_id,
  r.collection_id,
  r.partner_id,
  r.period_end,
  l.product_id,
  l.product_name,
  l.size,
  l.units as reported_units,
  s.sold_units,
  l.unit_price,
  r.commission_pct,
  r.currency,
  round(s.sold_units * l.unit_price, 2) as gross_amount,
  round(s.sold_units * l.unit_price * (1 - r.commission_pct / 100), 2) as your_amount
from public.collection_partner_report_lines l
join public.collection_partner_reports r on r.id = l.report_id
join public.sales_partners p on p.id = r.partner_id
join lateral (
  select case
    when p.report_style = 'running_total' then l.units - coalesce((
      select pl.units
      from public.collection_partner_report_lines pl
      join public.collection_partner_reports pr on pr.id = pl.report_id
      where pr.collection_id = r.collection_id
        and pr.partner_id = r.partner_id
        and pr.period_end < r.period_end
        and lower(pl.product_name) = lower(l.product_name)
        and lower(pl.size) = lower(l.size)
      order by pr.period_end desc
      limit 1
    ), 0)
    else l.units
  end as sold_units
) s on true;

revoke all on public.collection_partner_sales from anon;
grant select on public.collection_partner_sales to authenticated, service_role;

-- ── Entering a report ───────────────────────────────────────────────────────────────────────

-- The report and its lines together or not at all. Runs as the caller, under the policies above.
create or replace function public.add_partner_report(
  p_collection_id uuid,
  p_partner_id uuid,
  p_period_start date,
  p_period_end date,
  p_notes text,
  p_lines jsonb
)
returns uuid
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_report uuid;
begin
  insert into collection_partner_reports
    (entity_id, collection_id, partner_id, period_start, period_end, commission_pct, currency, notes)
  select p.entity_id, p_collection_id, p.id, p_period_start, p_period_end,
         p.commission_pct, p.currency, p_notes
  from sales_partners p
  where p.id = p_partner_id
  returning id into v_report;

  if v_report is null then
    raise exception 'partner_not_found' using errcode = 'P0002';
  end if;

  insert into collection_partner_report_lines
    (report_id, product_id, product_name, size, units, unit_price)
  select v_report, x.product_id, x.product_name, coalesce(x.size, ''), x.units, x.unit_price
  from jsonb_to_recordset(p_lines)
    as x(product_id uuid, product_name text, size text, units integer, unit_price numeric);

  return v_report;
end;
$$;

revoke all on function public.add_partner_report(uuid, uuid, date, date, text, jsonb) from public, anon;
grant execute on function public.add_partner_report(uuid, uuid, date, date, text, jsonb)
  to authenticated, service_role;
