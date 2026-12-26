/** The partner sales drawers: a partner and their terms, stock moved, and a sales report. */

import { useEffect, useState } from 'react';
import { useFetcher } from 'react-router';
import { Plus, Trash } from 'phosphor-react';
import { Button } from '~/components/ui/button';
import { Drawer } from '~/components/ui/drawer';
import { Field } from '~/components/ui/field';
import { Input } from '~/components/ui/input';
import { NativeSelect } from '~/components/ui/native-select';
import { Textarea } from '~/components/ui/textarea';
import type { ProductOption } from '~/lib/api/collections.server';
import {
  REPORT_STYLES,
  itemKey,
  summarisePartners,
  type PartnerSalesData,
  type PaymentChoice,
  type SalesPartner,
} from '~/lib/partner-sales';
import { money, shortDate } from './model';
import { useCollectionAction } from './use-collection-action';

const today = () => new Date().toISOString().slice(0, 10);

function ActionError({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-[14px] text-destructive">
      {error}
    </p>
  ) : null;
}

export function PartnerDrawer({
  partner,
  open,
  onClose,
}: {
  partner: SalesPartner | null;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      open={open}
      onOpenChange={o => !o && onClose()}
      eyebrow="Sales partner"
      title={partner ? partner.name : 'Add a partner.'}
      description="Who sells on your behalf, what they keep and how they report"
    >
      {open && <PartnerForm key={partner?.id ?? 'new'} partner={partner} onDone={onClose} />}
    </Drawer>
  );
}

function PartnerForm({ partner, onDone }: { partner: SalesPartner | null; onDone: () => void }) {
  const [name, setName] = useState(partner?.name ?? '');
  const [style, setStyle] = useState<string>(partner?.reportStyle ?? 'new_sales');
  const [commission, setCommission] = useState(String(partner?.commissionPct ?? ''));
  const [currency, setCurrency] = useState(partner?.currency ?? 'GBP');
  const action = useCollectionAction(onDone);
  const locked = !!partner?.hasReports;

  return (
    <>
      <Field label="Name">
        <Input value={name} onChange={e => setName(e.target.value)} />
      </Field>
      <Field
        label="Their reports show"
        hint={locked ? 'Fixed once they have sent a report.' : undefined}
      >
        <NativeSelect
          aria-label="Their reports show"
          shape="field"
          className="w-full"
          value={style}
          disabled={locked}
          onChange={e => setStyle(e.target.value)}
        >
          {REPORT_STYLES.map(s => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="They keep (%)" hint="Their commission on each sale.">
          <Input
            type="number"
            min={0}
            max={100}
            step="0.01"
            inputMode="decimal"
            value={commission}
            onChange={e => setCommission(e.target.value)}
          />
        </Field>
        <Field label="Currency">
          <Input
            value={currency}
            maxLength={3}
            disabled={locked}
            onChange={e => setCurrency(e.target.value.toUpperCase())}
          />
        </Field>
      </div>
      <ActionError error={action.error} />
      <Button
        disabled={action.busy}
        onClick={() =>
          action.submit({
            intent: 'savePartner',
            partnerId: partner?.id ?? '',
            name,
            reportStyle: style,
            commissionPct: commission,
            currency,
          })
        }
      >
        {action.busy ? 'Saving…' : partner ? 'Save' : 'Add partner'}
      </Button>
    </>
  );
}

// ─── Product rows, shared by stock and reports ────────────────────────

interface Row {
  key: number;
  productId: string;
  size: string;
  count: string;
  price: string;
  /** For a line read from a message or file: the words, and what is wrong with it. */
  source?: string;
  problems?: string[];
  needsSize?: boolean;
}

const blank = (key: number): Row => ({ key, productId: '', size: '', count: '', price: '' });

function useRows() {
  const [rows, setRows] = useState<Row[]>([blank(0)]);
  return {
    rows,
    replace: (next: Omit<Row, 'key'>[]) =>
      setRows(next.length ? next.map((row, key) => ({ ...row, key })) : [blank(0)]),
    add: () => setRows(r => [...r, blank(r[r.length - 1].key + 1)]),
    remove: (key: number) => setRows(r => r.filter(x => x.key !== key)),
    update: (key: number, patch: Partial<Row>) =>
      setRows(r => r.map(x => (x.key === key ? { ...x, ...patch } : x))),
    json: () =>
      JSON.stringify(
        rows.map(({ productId, size, count, price }) => ({ productId, size, count, price }))
      ),
  };
}

function ProductRows({
  state,
  products,
  countLabel,
  priceLabel,
  priceFor,
}: {
  state: ReturnType<typeof useRows>;
  products: ProductOption[];
  countLabel: string;
  /** Set for reports: each line has a selling price. */
  priceLabel?: string;
  /** A price to fill in when a product and size are chosen. */
  priceFor?: (productName: string, size: string) => number | null;
}) {
  const fill = (row: Row, productId: string, size: string) => {
    const name = products.find(p => p.id === productId)?.name;
    const known = name ? priceFor?.(name, size) : null;
    state.update(row.key, {
      productId,
      size,
      needsSize: false,
      ...(row.price === '' && known != null ? { price: String(known) } : {}),
    });
  };

  return (
    <>
      {state.rows.map((row, index) => {
        const sizes = products.find(p => p.id === row.productId)?.sizes ?? [];
        const n = index + 1;
        return (
          <fieldset key={row.key} className="space-y-3 rounded-xl border p-3.5">
            <legend className="eyebrow px-1">Line {n}</legend>
            {row.source && (
              <p className="text-[13px] text-text-2">
                “{row.source}”
                {row.problems?.map(problem => (
                  <span key={problem} className="block text-destructive">
                    {problem}
                  </span>
                ))}
              </p>
            )}
            <div className="flex items-center gap-2">
              <NativeSelect
                aria-label={`Product, line ${n}`}
                shape="field"
                className="w-full"
                value={row.productId}
                onChange={e => fill(row, e.target.value, '')}
              >
                <option value="">Choose a product</option>
                {products.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
              {state.rows.length > 1 && (
                <button
                  type="button"
                  onClick={() => state.remove(row.key)}
                  aria-label={`Remove line ${n}`}
                  className="ml-auto inline-flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Trash size={16} weight="light" aria-hidden />
                </button>
              )}
            </div>
            <div className={priceLabel ? 'grid grid-cols-3 gap-3' : 'grid grid-cols-2 gap-3'}>
              <Field label="Size">
                {sizes.length > 0 ? (
                  <NativeSelect
                    aria-label={`Size, line ${n}`}
                    shape="field"
                    className="w-full"
                    value={row.size}
                    onChange={e => fill(row, row.productId, e.target.value)}
                  >
                    <option value="">{row.needsSize ? 'Choose a size' : 'None'}</option>
                    {sizes.map(s => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <Input
                    aria-label={`Size, line ${n}`}
                    value={row.size}
                    onChange={e => state.update(row.key, { size: e.target.value })}
                  />
                )}
              </Field>
              <Field label={countLabel}>
                <Input
                  aria-label={`${countLabel}, line ${n}`}
                  type="number"
                  step={1}
                  value={row.count}
                  onChange={e => state.update(row.key, { count: e.target.value })}
                />
              </Field>
              {priceLabel && (
                <Field label={priceLabel}>
                  <Input
                    aria-label={`${priceLabel}, line ${n}`}
                    type="number"
                    min={0}
                    step="0.01"
                    inputMode="decimal"
                    value={row.price}
                    onChange={e => state.update(row.key, { price: e.target.value })}
                  />
                </Field>
              )}
            </div>
          </fieldset>
        );
      })}
      <Button variant="outline" size="sm" onClick={state.add}>
        <Plus size={14} weight="bold" aria-hidden /> Add line
      </Button>
    </>
  );
}

function PartnerSelect({
  partners,
  value,
  onChange,
}: {
  partners: SalesPartner[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <Field label="Partner">
      <NativeSelect
        aria-label="Partner"
        shape="field"
        className="w-full"
        value={value}
        onChange={e => onChange(e.target.value)}
      >
        {partners.map(p => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
}

// ─── Stock sent or returned ───────────────────────────────────────────

export function PartnerStockDrawer({
  data,
  products,
  open,
  onClose,
}: {
  data: PartnerSalesData;
  products: ProductOption[];
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      open={open && data.partners.length > 0}
      onOpenChange={o => !o && onClose()}
      eyebrow="Consignment stock"
      title="Sent or returned."
      description="Record units sent to a partner, or units that came back"
    >
      {open && <StockForm data={data} products={products} onDone={onClose} />}
    </Drawer>
  );
}

function StockForm({
  data,
  products,
  onDone,
}: {
  data: PartnerSalesData;
  products: ProductOption[];
  onDone: () => void;
}) {
  const [partnerId, setPartnerId] = useState(data.partners[0]?.id ?? '');
  const [kind, setKind] = useState('sent');
  const [movedOn, setMovedOn] = useState(today);
  const state = useRows();
  const action = useCollectionAction(onDone);

  return (
    <>
      <PartnerSelect partners={data.partners} value={partnerId} onChange={setPartnerId} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="What happened">
          <NativeSelect
            aria-label="What happened"
            shape="field"
            className="w-full"
            value={kind}
            onChange={e => setKind(e.target.value)}
          >
            <option value="sent">Sent to them</option>
            <option value="returned">Returned to you</option>
          </NativeSelect>
        </Field>
        <Field label="Date">
          <Input type="date" value={movedOn} onChange={e => setMovedOn(e.target.value)} />
        </Field>
      </div>
      <ProductRows state={state} products={products} countLabel="Units" />
      <ActionError error={action.error} />
      <Button
        disabled={action.busy}
        onClick={() =>
          action.submit({
            intent: 'addPartnerStock',
            partnerId,
            kind,
            movedOn,
            lines: state.json(),
          })
        }
      >
        {action.busy ? 'Saving…' : 'Save'}
      </Button>
    </>
  );
}

// ─── A sales report ───────────────────────────────────────────────────

export function PartnerReportDrawer({
  data,
  products,
  open,
  onClose,
  onSaved,
}: {
  data: PartnerSalesData;
  products: ProductOption[];
  open: boolean;
  onClose: () => void;
  /** Told the new report's id, to show what to do about its stock and cost. */
  onSaved: (reportId: string) => void;
}) {
  return (
    <Drawer
      open={open && data.partners.length > 0}
      onOpenChange={o => !o && onClose()}
      eyebrow="Sales report"
      title="What they sold."
      description="Enter a partner's sales report"
    >
      {open && <ReportForm data={data} products={products} onSaved={onSaved} />}
    </Drawer>
  );
}

function ReportForm({
  data,
  products,
  onSaved,
}: {
  data: PartnerSalesData;
  products: ProductOption[];
  onSaved: (reportId: string) => void;
}) {
  const [partnerId, setPartnerId] = useState(data.partners[0]?.id ?? '');
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState(today);
  const [notes, setNotes] = useState('');
  const state = useRows();
  const action = useCollectionAction(({ id }) => id && onSaved(id));
  const partner = data.partners.find(p => p.id === partnerId);
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  // What the lines were read from: sent with the report, to be kept as proof.
  const [source, setSource] = useState<File | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [unsized, setUnsized] = useState<string | null>(null);
  const reading = useCollectionAction(({ draft }) => {
    if (!draft) return;
    if (draft.periodStart) setPeriodStart(draft.periodStart);
    if (draft.periodEnd) setPeriodEnd(draft.periodEnd);
    setWarnings(draft.warnings);
    state.replace(
      draft.lines.map(l => {
        const name = products.find(p => p.id === l.productId)?.name;
        const price = l.unitPrice ?? (name ? lastPrice(name, l.size) : null);
        return {
          productId: l.productId ?? '',
          size: l.size,
          count: l.units == null ? '' : String(l.units),
          price: price == null ? '' : String(price),
          source: l.source,
          problems: l.problems,
          needsSize: l.needsSize,
        };
      })
    );
  });
  const read = () => {
    const from =
      file ?? (message.trim() ? new File([message], 'message.txt', { type: 'text/plain' }) : null);
    setSource(from);
    setUnsized(null);
    reading.submit({ intent: 'readPartnerReport', partnerId, ...(from ? { source: from } : {}) });
  };
  const add = () => {
    // A size the reader could not match must be chosen, not silently left out.
    const open = state.rows.findIndex(r => r.needsSize && !r.size);
    if (open >= 0) return setUnsized(`Line ${open + 1}: choose a size.`);
    setUnsized(null);
    action.submit({
      intent: 'addPartnerReport',
      partnerId,
      periodStart,
      periodEnd,
      notes,
      lines: state.json(),
      ...(source ? { source } : {}),
    });
  };
  const running = partner?.reportStyle === 'running_total';

  // What this partner last sold the item for (reports are newest first).
  const lastPrice = (productName: string, size: string) =>
    data.reports
      .filter(r => r.partnerId === partnerId)
      .flatMap(r => r.lines)
      .find(l => itemKey(l.productName, l.size) === itemKey(productName, size))?.unitPrice ?? null;

  return (
    <>
      <PartnerSelect partners={data.partners} value={partnerId} onChange={setPartnerId} />
      <p className="rounded-xl bg-accent-tint px-3.5 py-2.5 text-[14px] text-accent-text">
        {running
          ? `${partner?.name} reports running totals: enter the total sold to date. Only the increase since their last report is counted.`
          : `${partner?.name} reports new sales: enter what sold since their last report. Use a negative number for customer returns.`}
      </p>
      <fieldset className="space-y-3 rounded-xl border p-3.5">
        <legend className="eyebrow px-1">Read it from a message or file</legend>
        <Field label="Their message">
          <Textarea
            rows={3}
            value={message}
            disabled={!!file}
            onChange={e => setMessage(e.target.value)}
          />
        </Field>
        <Field label="Or a file" hint="PDF, image, Word, Excel or CSV, up to 4 MB.">
          <Input
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.docx,.xlsx,.csv,.tsv,.txt"
            onChange={e => setFile(e.target.files?.[0] ?? null)}
          />
        </Field>
        <Button
          variant="outline"
          size="sm"
          disabled={reading.busy || (!file && !message.trim())}
          onClick={read}
        >
          {reading.busy ? 'Reading…' : 'Read it'}
        </Button>
        <ActionError error={reading.error} />
      </fieldset>
      {warnings.length > 0 && (
        <ul role="status" className="space-y-1 rounded-xl border px-3.5 py-2.5 text-[14px]">
          {warnings.map(warning => (
            <li key={warning} className="text-destructive">
              {warning}
            </li>
          ))}
        </ul>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="From (optional)">
          <Input type="date" value={periodStart} onChange={e => setPeriodStart(e.target.value)} />
        </Field>
        <Field label="Up to">
          <Input type="date" value={periodEnd} onChange={e => setPeriodEnd(e.target.value)} />
        </Field>
      </div>
      <ProductRows
        state={state}
        products={products}
        countLabel={running ? 'Total sold' : 'Sold'}
        priceLabel={`Price (${partner?.currency ?? 'GBP'})`}
        priceFor={lastPrice}
      />
      <Field label="Notes">
        <Textarea rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
      </Field>
      <ActionError error={unsized ?? action.error} />
      <Button disabled={action.busy || reading.busy} onClick={add}>
        {action.busy ? 'Saving…' : 'Add report'}
      </Button>
    </>
  );
}

// ─── Linking a payment ────────────────────────────────────────────────

export function PartnerPaymentDrawer({
  data,
  partnerId,
  open,
  onClose,
}: {
  data: PartnerSalesData;
  partnerId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const partner = data.partners.find(p => p.id === partnerId) ?? null;
  return (
    <Drawer
      open={open && !!partner}
      onOpenChange={o => !o && onClose()}
      eyebrow={partner ? `Payment from ${partner.name}` : 'Payment'}
      title="Link a bank payment."
      description="Search money received and link it as a partner's payment"
    >
      {open && partner && <PaymentForm data={data} partner={partner} onDone={onClose} />}
    </Drawer>
  );
}

function PaymentForm({
  data,
  partner,
  onDone,
}: {
  data: PartnerSalesData;
  partner: SalesPartner;
  onDone: () => void;
}) {
  const search = useFetcher<{ payments: PaymentChoice[] }>();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<PaymentChoice | null>(null);
  const [amount, setAmount] = useState('');
  const action = useCollectionAction(onDone);
  const owed = summarisePartners(data).find(s => s.partner.id === partner.id)?.owed ?? 0;

  useEffect(() => {
    const url = `/api/collections/transactions?received=1&q=${encodeURIComponent(query.trim())}`;
    const timer = setTimeout(() => search.load(url), query ? 300 : 0);
    return () => clearTimeout(timer);
    // `search` is a fresh object each render; the query is what should trigger a search.
  }, [query]);

  const pick = (choice: PaymentChoice) => {
    setPicked(choice);
    // In their currency, offer what is owed or what is left of the payment, whichever is less.
    // In another, only the user knows what it paid off.
    const left = choice.amount - choice.linked;
    const offer = choice.currency === partner.currency ? Math.min(left, owed > 0 ? owed : left) : 0;
    setAmount(offer > 0 ? offer.toFixed(2) : '');
  };

  const choices = search.data?.payments ?? [];

  return (
    <>
      <p className="text-[15px] text-text-2">
        {owed > 0 ? `${money(owed, partner.currency, 2)} is still owed.` : 'Nothing is owed yet.'}
      </p>
      <Input
        type="search"
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder="Payer, reference or amount"
        aria-label="Search money received"
        className="rounded-full"
      />
      {choices.length === 0 ? (
        <p className="text-[15px] text-text-2">
          {search.data ? 'No money received matches that.' : 'Searching…'}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border" aria-label="Money received">
          {choices.map(c => (
            <li key={c.id}>
              <label className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 hover:bg-accent">
                <input
                  type="radio"
                  name="payment"
                  checked={picked?.id === c.id}
                  onChange={() => pick(c)}
                  className="size-4 accent-[var(--primary)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px]">{c.description}</span>
                  <span className="block font-mono text-xs text-text-2">
                    {shortDate(c.paidOn)}
                    {c.linked > 0
                      ? ` · ${money(c.linked, partner.currency, 2)} already linked`
                      : ''}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-[15px]">
                  {money(c.amount, c.currency, 2)}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <Field
        label={`Paid off (${partner.currency})`}
        hint="Less than the whole payment if it covers other things too."
      >
        <Input
          type="number"
          min={0}
          step="0.01"
          inputMode="decimal"
          value={amount}
          onChange={e => setAmount(e.target.value)}
        />
      </Field>
      <ActionError error={action.error} />
      <Button
        disabled={action.busy || !picked}
        onClick={() =>
          picked &&
          action.submit({
            intent: 'addPartnerPayment',
            partnerId: partner.id,
            transactionId: picked.id,
            amount,
          })
        }
      >
        {action.busy ? 'Linking…' : 'Link payment'}
      </Button>
    </>
  );
}
