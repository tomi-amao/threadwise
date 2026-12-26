-- What a partner has paid for a collection's consignment sales.
--
-- A link from a bank transaction (money in) to a partner and collection, with how much of it
-- counts, in the partner's currency. One transaction can pay for several collections. Like
-- reports, a link posts nothing: the transaction is journalled on its own.

create table public.collection_partner_payments (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  collection_id uuid not null,
  partner_id uuid not null,
  financial_transaction_id uuid not null
    references public.financial_transactions(id) on delete cascade,
  amount numeric(14, 2) not null check (amount > 0),
  created_at timestamptz not null default now(),
  constraint collection_partner_payments_once
    unique (collection_id, partner_id, financial_transaction_id),
  foreign key (collection_id, entity_id)
    references public.collections (id, entity_id) on delete cascade,
  foreign key (partner_id, entity_id) references public.sales_partners (id, entity_id)
);

create index collection_partner_payments_collection
  on public.collection_partner_payments (collection_id);
create index collection_partner_payments_transaction
  on public.collection_partner_payments (financial_transaction_id);

-- The transaction is money into the same business, and in its own currency it is not counted
-- for more than it was. Across currencies the user says what it paid off.
create or replace function public.partner_payment_within_transaction()
returns trigger
language plpgsql
set search_path to 'public'
as $$
declare
  v_txn record;
  v_currency text;
  v_others numeric;
begin
  -- One link to a transaction at a time, so two cannot both take what is left. Not a row lock:
  -- that needs a right to update bank transactions, which the signed-in user does not have.
  perform pg_advisory_xact_lock(hashtextextended(new.financial_transaction_id::text, 0));

  select amount, currency_code, direction into v_txn
  from financial_transactions
  where id = new.financial_transaction_id and entity_id = new.entity_id;
  if not found or v_txn.direction::text <> 'in' then
    raise exception 'partner_payment_not_money_in' using errcode = 'P0001';
  end if;

  select currency into v_currency from sales_partners where id = new.partner_id;
  if v_currency = btrim(v_txn.currency_code) then
    select coalesce(sum(pp.amount), 0) into v_others
    from collection_partner_payments pp
    join sales_partners p on p.id = pp.partner_id
    where pp.financial_transaction_id = new.financial_transaction_id
      and pp.id <> new.id
      and p.currency = v_currency;
    if v_others + new.amount > round(v_txn.amount, 2) then
      raise exception 'partner_payment_over_transaction' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger partner_payment_within_transaction
  before insert or update on public.collection_partner_payments
  for each row execute function public.partner_payment_within_transaction();

-- A payment fixes the partner's currency as a report does; how they report depends on reports.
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
  if new.currency is distinct from old.currency
     and exists (select 1 from collection_partner_payments p where p.partner_id = old.id) then
    raise exception 'partner_terms_locked' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

alter table public.collection_partner_payments enable row level security;

create policy collection_partner_payments_owner on public.collection_partner_payments
  to authenticated
  using (exists (select 1 from public.entities e
    where e.id = collection_partner_payments.entity_id and e.owner_user_id = auth.uid()))
  with check (exists (select 1 from public.entities e
    where e.id = collection_partner_payments.entity_id and e.owner_user_id = auth.uid()));

revoke all on public.collection_partner_payments from anon;
grant select, insert, update, delete on public.collection_partner_payments
  to authenticated, service_role;
