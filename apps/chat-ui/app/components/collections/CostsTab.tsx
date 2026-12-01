/**
 * CostsTab: the spend linked to this collection. Each row is a real bank transaction, so the
 * amount can never drift from the books; linking one files it under a category taken from the
 * expense account it was journalled to. When a payment also covered other things, only part of it
 * counts here (its allocation). A transaction's parts across every collection never add up to
 * more than the transaction: the database refuses it (collection_cost_within_transaction).
 */

import { useEffect, useRef, useState } from 'react';
import { Link, useFetcher } from 'react-router';
import { MagnifyingGlass, PencilSimple, Trash } from 'phosphor-react';
import { ShareChart } from '~/components/charts';
import { Button } from '~/components/ui/button';
import { Chip } from '~/components/ui/chip';
import { DataTable } from '~/components/ui/data-table';
import { Drawer } from '~/components/ui/drawer';
import { EmptyState } from '~/components/ui/empty-state';
import { Field } from '~/components/ui/field';
import { Input } from '~/components/ui/input';
import { Panel } from '~/components/ui/panel';
import type { CostCandidate, CostRow } from '~/lib/api/collections.server';
import { cn } from '~/lib/utils';
import { Segmented } from '~/components/ui/segmented';
import { money, prettyType, shortDate } from './model';
import { ConfirmRemove, useCollectionAction } from './use-collection-action';

const payee = (c: CostRow) => c.vendor || c.description || 'Transaction';

const PENNY = 0.005;
const toPence = (value: number) => Math.round(value * 100) / 100;
/** An amount for the input: no trailing zeros beyond pence. */
const asInput = (value: number) => String(toPence(value));
const collections = (n: number) => `${n} other collection${n === 1 ? '' : 's'}`;

/** Counted more than once: this link and the others together exceed the transaction. */
const overCounted = (c: CostRow) => c.amount + c.countedElsewhere > c.transactionAmount + PENNY;

// ─── How much of a transaction counts here ────────────────────────────

type Share = 'all' | 'part';

interface Allocation {
  share: Share;
  amount: string;
}

/** The form value: '' when the whole transaction counts, else the amount typed. */
const allocationValue = (a: Allocation) => (a.share === 'all' ? '' : a.amount.trim());

/** What the allocation counts, or null while the amount typed is not a usable one. */
function allocationAmount(a: Allocation, total: number): number | null {
  if (a.share === 'all') return total;
  const n = Number(a.amount.replace(/[£$€,\s]/g, ''));
  return a.amount.trim() && Number.isFinite(n) && n > 0 && n <= total + PENNY ? toPence(n) : null;
}

/**
 * All of a transaction, or part of it, with a bar of where the whole transaction goes: this
 * collection, the other collections it is linked to, and what is not counted anywhere.
 */
function AllocationField({
  value,
  onChange,
  total,
  currency,
  countedElsewhere,
  otherCollections,
}: {
  value: Allocation;
  onChange: (value: Allocation) => void;
  total: number;
  currency: string;
  countedElsewhere: number;
  otherCollections: number;
}) {
  const left = Math.max(total - countedElsewhere, 0);
  const mine = allocationAmount(value, total);
  const typed = Number(value.amount.replace(/[£$€,\s]/g, ''));
  const tooMuch = value.share === 'part' && Number.isFinite(typed) && typed > total + PENNY;
  const over = mine != null && mine + countedElsewhere > total + PENNY;
  const width = (n: number) => `${total > 0 ? Math.max(0, Math.min(1, n / total)) * 100 : 0}%`;
  const quick = [0.25, 0.5, 0.75].map(f => ({ label: `${f * 100}%`, amount: total * f }));
  if (countedElsewhere > PENNY && left > PENNY) quick.push({ label: 'What is left', amount: left });

  const summary =
    mine == null
      ? 'Enter the part of the transaction that was for this collection.'
      : `${money(mine, currency, 2)} of ${money(total, currency, 2)} counts here` +
        (total > 0 ? ` (${Math.round((mine / total) * 100)}%).` : '.');

  return (
    <fieldset className="grid gap-3">
      <legend className="eyebrow mb-1.5">Amount for this collection</legend>
      <Segmented<Share>
        label="How much of the transaction counts here"
        value={value.share}
        onChange={share =>
          onChange({
            share,
            amount: share === 'part' && !value.amount ? asInput(left || total) : value.amount,
          })
        }
        options={[
          { value: 'all', label: 'All of it' },
          { value: 'part', label: 'Part of it' },
        ]}
      />
      {value.share === 'part' && (
        <div className="grid gap-2">
          <Input
            inputMode="decimal"
            aria-label={`Amount for this collection, in ${currency}`}
            aria-invalid={tooMuch || mine == null}
            value={value.amount}
            onChange={e => onChange({ ...value, amount: e.target.value })}
          />
          <div className="flex flex-wrap gap-1.5">
            {quick.map(q => (
              <button
                key={q.label}
                type="button"
                onClick={() => onChange({ share: 'part', amount: asInput(q.amount) })}
                className="rounded-full border px-3 py-1 text-[13px] text-text-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div
        role="img"
        aria-label={
          `${mine != null ? money(mine, currency, 2) : 'Nothing yet'} here` +
          (countedElsewhere > 0
            ? `, ${money(countedElsewhere, currency, 2)} in ${collections(otherCollections)}`
            : '') +
          `, of ${money(total, currency, 2)}`
        }
        className="flex h-2 overflow-hidden rounded-full bg-border"
      >
        <span
          className={cn('h-full', over ? 'bg-destructive' : 'bg-ramp-4')}
          style={{ width: width(mine ?? 0) }}
        />
        <span className="h-full bg-ramp-2" style={{ width: width(countedElsewhere) }} />
      </div>

      <div className="grid gap-1 text-[13px] text-text-2" aria-live="polite">
        <p>{summary}</p>
        {countedElsewhere > PENNY && (
          <p>
            {money(countedElsewhere, currency, 2)} of it counts in {collections(otherCollections)}
            {left > PENNY ? `; ${money(left, currency, 2)} is not counted anywhere yet.` : '.'}
          </p>
        )}
        {tooMuch && (
          <p className="text-destructive">
            That is more than the whole transaction ({money(total, currency, 2)}).
          </p>
        )}
        {!tooMuch && over && (
          <p className="text-destructive">
            With the other collections that is{' '}
            {money(mine! + countedElsewhere - total, currency, 2)} more than the transaction. Only{' '}
            {money(left, currency, 2)} is left to count here.
          </p>
        )}
      </div>
    </fieldset>
  );
}

export function CostsTab({
  costs,
  onAdd,
  onEdit,
}: {
  costs: CostRow[];
  onAdd: () => void;
  onEdit: (id: string) => void;
}) {
  const [removing, setRemoving] = useState<CostRow | null>(null);
  const remove = useCollectionAction(() => setRemoving(null));
  const total = costs.reduce((t, c) => t + c.amount, 0);

  if (costs.length === 0) {
    return (
      <div className="overflow-hidden rounded-2xl border bg-row">
        <EmptyState
          eyebrow="No costs linked"
          title="No spend attributed yet."
          description="Link a bank transaction to count it against this collection."
          action={
            <Button size="sm" onClick={onAdd}>
              Add cost
            </Button>
          }
        />
      </div>
    );
  }

  const byType = new Map<string, number>();
  for (const c of costs) byType.set(c.costType, (byType.get(c.costType) ?? 0) + c.amount);
  const share = [...byType.entries()]
    .map(([type, value]) => ({ id: type, label: prettyType(type), value }))
    .sort((a, b) => b.value - a.value);

  return (
    <div className="space-y-4">
      <Panel
        title="By category"
        action={<span className="font-serif text-[28px] tabular-nums">{money(total)}</span>}
      >
        <ShareChart
          data={share}
          ariaLabel="Linked costs by category"
          height={170}
          format={v => money(v)}
        />
      </Panel>

      <div className="overflow-hidden rounded-2xl border bg-row">
        <DataTable label="Linked costs" bare surface="page">
          <thead>
            <tr>
              <th>Transaction</th>
              <th>Category</th>
              <th className="hidden md:table-cell">Date</th>
              <th className="text-right">Amount</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {costs.map(c => (
              <tr key={c.id}>
                <td>
                  <Link
                    to={`/transactions?transactionId=${c.transactionId}`}
                    className="block max-w-[320px] rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="block truncate">{payee(c)}</span>
                    {c.notes && (
                      <span className="block truncate text-[13px] text-text-2">{c.notes}</span>
                    )}
                  </Link>
                </td>
                <td>
                  <Chip tone="plain">{prettyType(c.costType)}</Chip>
                </td>
                <td className="hidden whitespace-nowrap font-mono text-[13px] text-text-2 md:table-cell">
                  {shortDate(c.occurredAt)}
                </td>
                <td className="whitespace-nowrap text-right tabular-nums">
                  {money(c.amount, c.currency, 2)}
                  {c.allocatedAmount != null && (
                    <span className="block text-[13px] text-text-2">
                      of {money(c.transactionAmount, c.currency, 2)}
                    </span>
                  )}
                  {overCounted(c) ? (
                    <span className="block text-[13px] text-destructive">
                      Also counted in {collections(c.otherCollections)}
                    </span>
                  ) : (
                    c.otherCollections > 0 && (
                      <span className="block text-[13px] text-text-2">
                        Shared with {collections(c.otherCollections)}
                      </span>
                    )
                  )}
                </td>
                <td className="whitespace-nowrap text-right">
                  <button
                    type="button"
                    onClick={() => onEdit(c.id)}
                    aria-label={`Edit ${payee(c)}`}
                    className="inline-flex size-9 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PencilSimple size={16} weight="light" aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => setRemoving(c)}
                    aria-label={`Remove ${payee(c)}`}
                    className="inline-flex size-9 items-center justify-center rounded-full text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Trash size={16} weight="light" aria-hidden />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </div>

      <ConfirmRemove
        open={!!removing}
        title="Unlink this cost?"
        description={
          removing
            ? `${payee(removing)} (${money(removing.amount, removing.currency, 2)}) stops counting against this collection. The bank transaction itself is untouched.`
            : ''
        }
        confirmLabel="Unlink"
        busy={remove.busy}
        error={remove.error}
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && remove.submit({ intent: 'removeCost', costId: removing.id })}
      />
    </div>
  );
}

// ─── Link a transaction ───────────────────────────────────────────────

export function AddCostDrawer({
  collectionId,
  open,
  onClose,
}: {
  collectionId: string;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      open={open}
      onOpenChange={o => !o && onClose()}
      eyebrow="Add a cost"
      title="Link a bank transaction."
      description="Search outbound transactions and link one as a cost"
      className="w-[min(560px,100vw)]"
    >
      {open && <AddForm collectionId={collectionId} onDone={onClose} />}
    </Drawer>
  );
}

function AddForm({ collectionId, onDone }: { collectionId: string; onDone: () => void }) {
  const search = useFetcher<{ candidates: CostCandidate[] }>();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<CostCandidate | null>(null);
  const [notes, setNotes] = useState('');
  const [allocation, setAllocation] = useState<Allocation>({ share: 'all', amount: '' });
  const first = useRef(true);
  const action = useCollectionAction(onDone);

  // Search as you type, after a short pause. The first load (no text) runs at once.
  useEffect(() => {
    const url = `/api/collections/transactions?collection=${collectionId}&q=${encodeURIComponent(query.trim())}`;
    if (first.current) {
      first.current = false;
      search.load(url);
      return;
    }
    const timer = setTimeout(() => search.load(url), 300);
    return () => clearTimeout(timer);
    // `search` is a fresh object each render; the query is what should trigger a search.
  }, [query, collectionId]);

  const pick = (c: CostCandidate) => {
    setPicked(c);
    // Already part-counted elsewhere: start from what is left rather than all of it.
    setAllocation(
      c.countedElsewhere > PENNY
        ? { share: 'part', amount: asInput(Math.max(c.amount - c.countedElsewhere, 0)) }
        : { share: 'all', amount: '' }
    );
    setNotes(
      [
        c.accountName
          ? `Account: ${[c.accountNumber, c.accountName].filter(Boolean).join(' ')}`
          : null,
        c.counterparty ? `Payee: ${c.counterparty}` : null,
        c.description ? `Transaction: ${c.description}` : null,
      ]
        .filter(Boolean)
        .join(' | ')
    );
  };

  const candidates = search.data?.candidates ?? [];
  const loading = search.state !== 'idle';

  return (
    <>
      <div className="relative">
        <MagnifyingGlass
          size={16}
          weight="light"
          aria-hidden
          className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Payee, description or amount"
          aria-label="Search transactions"
          className="rounded-full pl-10"
        />
      </div>

      <div aria-busy={loading}>
        {candidates.length === 0 ? (
          <p className="text-[15px] text-text-2">
            {loading ? 'Searching…' : 'No unlinked outbound transactions match that.'}
          </p>
        ) : (
          <ul className="divide-y rounded-xl border" aria-label="Transactions">
            {candidates.map(c => {
              // Other collections already count all of it: nothing is left to link here.
              const full = c.countedElsewhere + PENNY >= c.amount;
              return (
                <li key={c.id}>
                  <label
                    className={cn(
                      'flex items-center gap-3 px-3.5 py-2.5',
                      full ? 'cursor-not-allowed text-text-2' : 'cursor-pointer hover:bg-accent',
                      picked?.id === c.id && 'bg-accent'
                    )}
                  >
                    <input
                      type="radio"
                      name="transaction"
                      checked={picked?.id === c.id}
                      disabled={full}
                      onChange={() => pick(c)}
                      className="size-4 accent-[var(--primary)]"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px]">
                        {c.counterparty || c.description || 'Transaction'}
                      </span>
                      <span className="block truncate font-mono text-xs text-text-2">
                        {shortDate(c.occurredAt)}
                        {c.accountName ? ` · ${c.accountNumber ?? ''} ${c.accountName}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-right tabular-nums text-[15px]">
                      {money(c.amount, c.currency, 2)}
                      {c.countedElsewhere > PENNY && (
                        <span className="block text-xs text-text-2">
                          {full
                            ? 'All counted in other collections'
                            : `${money(Math.max(c.amount - c.countedElsewhere, 0), c.currency, 2)} left`}
                        </span>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {picked && (
        <div className="space-y-4 rounded-xl border bg-background p-4">
          <p className="text-[14px]">
            <span className="text-text-2">Filed as </span>
            <Chip tone="plain">{prettyType(picked.costType)}</Chip>
            <span className="ml-2 text-text-2">
              {picked.accountName
                ? `from account ${picked.accountNumber ?? ''} ${picked.accountName}`
                : 'No expense account found for it yet.'}
            </span>
          </p>
          <AllocationField
            value={allocation}
            onChange={setAllocation}
            total={picked.amount}
            currency={picked.currency}
            countedElsewhere={picked.countedElsewhere}
            otherCollections={picked.otherCollections}
          />
          <Field label="Notes">
            <Input value={notes} onChange={e => setNotes(e.target.value)} maxLength={400} />
          </Field>
        </div>
      )}

      {action.error && (
        <p role="alert" className="text-[14px] text-destructive">
          {action.error}
        </p>
      )}
      <Button
        disabled={action.busy || !picked || allocationAmount(allocation, picked.amount) == null}
        onClick={() =>
          picked &&
          action.submit({
            intent: 'addCost',
            transactionId: picked.id,
            notes,
            costType: picked.costType,
            allocatedAmount: allocationValue(allocation),
          })
        }
      >
        {action.busy ? 'Linking…' : 'Link cost'}
      </Button>
    </>
  );
}

// ─── Edit a linked cost ───────────────────────────────────────────────

export function EditCostDrawer({
  cost,
  open,
  onClose,
}: {
  cost: CostRow | null;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      open={open && !!cost}
      onOpenChange={o => !o && onClose()}
      eyebrow="Linked cost"
      title={cost ? payee(cost) : 'Cost'}
      description="Category, amount and notes for this linked cost"
    >
      {cost && open && <EditForm key={cost.id} cost={cost} onDone={onClose} />}
    </Drawer>
  );
}

function EditForm({ cost, onDone }: { cost: CostRow; onDone: () => void }) {
  const [type, setType] = useState(cost.costType);
  const [notes, setNotes] = useState(cost.notes ?? '');
  const [allocation, setAllocation] = useState<Allocation>(
    cost.allocatedAmount != null
      ? { share: 'part', amount: asInput(cost.allocatedAmount) }
      : { share: 'all', amount: '' }
  );
  const action = useCollectionAction(onDone);
  return (
    <>
      <p className="text-[15px] text-text-2">
        A {money(cost.transactionAmount, cost.currency, 2)} transaction on{' '}
        {shortDate(cost.occurredAt)}.
      </p>
      <AllocationField
        value={allocation}
        onChange={setAllocation}
        total={cost.transactionAmount}
        currency={cost.currency}
        countedElsewhere={cost.countedElsewhere}
        otherCollections={cost.otherCollections}
      />
      <Field label="Category" hint="How this cost is grouped on the Overview.">
        <Input value={type} maxLength={80} onChange={e => setType(e.target.value)} />
      </Field>
      <Field label="Notes">
        <Input value={notes} maxLength={400} onChange={e => setNotes(e.target.value)} />
      </Field>
      {action.error && (
        <p role="alert" className="text-[14px] text-destructive">
          {action.error}
        </p>
      )}
      <Button
        disabled={
          action.busy ||
          !type.trim() ||
          allocationAmount(allocation, cost.transactionAmount) == null
        }
        onClick={() =>
          action.submit({
            intent: 'updateCost',
            costId: cost.id,
            costType: type,
            notes,
            allocatedAmount: allocationValue(allocation),
          })
        }
      >
        {action.busy ? 'Saving…' : 'Save'}
      </Button>
    </>
  );
}
