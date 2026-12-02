-- Part of a transaction can count against a collection.
--
-- A linked cost always counted its whole bank transaction, so a payment that also covered
-- something else (another collection's samples, general stock) overstated the collection's spend.
-- And nothing stopped one transaction being linked to two collections, where it counted in full
-- twice.
--
-- 1. collection_costs.allocated_amount: how much of the transaction counts here, in the
--    transaction's base currency (what costs were always summed in). Null means all of it, so
--    every existing link keeps its meaning.
-- 2. A transaction's allocations across all collections cannot add up to more than its amount. A
--    change that lowers the total is always allowed, so two links that already count a
--    transaction twice can be put right one at a time.
-- 3. collection_cost_amounts: each link with the amount it counts and how much of its transaction
--    other collections count. The pages and the assistant's SQL read costs from here, so they
--    cannot disagree about what a collection spent.

-- ── 1. The allocation ────────────────────────────────────────────────────────────────────────

alter table public.collection_costs
  add column allocated_amount numeric(14, 2)
    constraint collection_costs_allocated_amount_positive
      check (allocated_amount is null or allocated_amount > 0);

comment on column public.collection_costs.allocated_amount is
  'How much of the transaction counts against this collection, in the transaction''s base currency. Null: all of it.';

-- ── 2. No more than the transaction ──────────────────────────────────────────────────────────

create or replace function public.collection_cost_within_transaction()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_total numeric;
  v_mine numeric;
  v_before numeric := 0;
  v_others numeric;
begin
  -- One writer at a time per transaction, so two links cannot both take the last of it.
  perform pg_advisory_xact_lock(hashtextextended(new.financial_transaction_id::text, 0));

  -- What the pages count a cost in: the base-currency amount, or the amount when there is none.
  select abs(coalesce(base_amount, amount)) into v_total
    from financial_transactions where id = new.financial_transaction_id;
  if v_total is null then
    return new; -- the foreign key refuses it
  end if;

  if new.allocated_amount is not null and new.allocated_amount > v_total + 0.005 then
    raise exception 'The amount for this collection (%) is more than the transaction (%).',
      round(new.allocated_amount, 2), round(v_total, 2)
      using errcode = 'check_violation';
  end if;

  v_mine := coalesce(new.allocated_amount, v_total);
  if tg_op = 'UPDATE' and old.financial_transaction_id = new.financial_transaction_id then
    v_before := coalesce(old.allocated_amount, v_total);
  end if;

  select coalesce(sum(coalesce(c.allocated_amount, v_total)), 0) into v_others
    from collection_costs c
   where c.financial_transaction_id = new.financial_transaction_id
     and c.id <> new.id;

  if v_others + v_mine > v_total + 0.005 and v_mine > v_before then
    raise exception 'Only % of this transaction is left to count here: % of its % is already counted in other collections.',
      round(greatest(v_total - v_others, 0), 2), round(v_others, 2), round(v_total, 2)
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger trg_collection_cost_within_transaction
  before insert or update of allocated_amount, financial_transaction_id
  on public.collection_costs
  for each row execute function public.collection_cost_within_transaction();

-- A trigger function only; nobody calls it directly.
revoke execute on function public.collection_cost_within_transaction()
  from public, anon, authenticated;

-- ── 3. What each link counts ─────────────────────────────────────────────────────────────────

create view public.collection_cost_amounts
with (security_invoker = true) as
select
  c.id,
  c.entity_id,
  c.collection_id,
  c.financial_transaction_id,
  c.cost_type,
  c.notes,
  c.created_at,
  t.description,
  t.counterparty_name,
  t.occurred_at,
  coalesce(t.base_currency_code, t.currency_code, 'GBP') as currency,
  abs(coalesce(t.base_amount, t.amount)) as transaction_amount,
  c.allocated_amount,
  coalesce(c.allocated_amount, abs(coalesce(t.base_amount, t.amount))) as amount,
  coalesce(o.counted, 0) as counted_elsewhere,
  coalesce(o.collections, 0)::integer as other_collections
from public.collection_costs c
join public.financial_transactions t on t.id = c.financial_transaction_id
left join lateral (
  select sum(coalesce(x.allocated_amount, abs(coalesce(t.base_amount, t.amount)))) as counted,
         count(*) as collections
    from public.collection_costs x
   where x.financial_transaction_id = c.financial_transaction_id
     and x.id <> c.id
) o on true;

comment on view public.collection_cost_amounts is
  'Each linked cost with the amount it counts against its collection (allocated_amount, else the whole transaction in its base currency) and how much of the transaction other collections count.';

revoke all on public.collection_cost_amounts from anon;
grant select on public.collection_cost_amounts to authenticated, service_role;
