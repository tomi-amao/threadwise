/**
 * PartnerSalesTab: what partners hold on consignment and what they say has sold. Per partner:
 * units sent, sold, returned and still with them, your share after their commission, and the
 * reports and stock entries those figures come from.
 */

import { useState } from 'react';
import { PencilSimple, Trash } from 'phosphor-react';
import { Button } from '~/components/ui/button';
import { DataTable } from '~/components/ui/data-table';
import { EmptyState } from '~/components/ui/empty-state';
import { Eyebrow } from '~/components/ui/eyebrow';
import { Stat, StatStrip } from '~/components/ui/stat-strip';
import { summarisePartners, type PartnerSalesData, type PartnerSummary } from '~/lib/partner-sales';
import { cn } from '~/lib/utils';
import { int, money, shortDate } from './model';
import { ConfirmRemove, useCollectionAction } from './use-collection-action';

const iconButton =
  'inline-flex size-9 items-center justify-center rounded-full text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

interface Removal {
  title: string;
  description: string;
  fields: Record<string, string>;
}

export function PartnerSalesTab({
  data,
  onAddPartner,
  onEditPartner,
  onStock,
  onPayment,
  onCost,
}: {
  data: PartnerSalesData;
  onAddPartner: () => void;
  onEditPartner: (id: string) => void;
  onStock: () => void;
  onPayment: (partnerId: string) => void;
  onCost: (reportId: string) => void;
}) {
  const [removal, setRemoval] = useState<Removal | null>(null);
  const remove = useCollectionAction(() => setRemoval(null));
  const summaries = summarisePartners(data);
  const idle = data.partners.filter(p => !summaries.some(s => s.partner.id === p.id));

  if (data.partners.length === 0) {
    return (
      <div className="overflow-hidden rounded-2xl border bg-row">
        <EmptyState
          eyebrow="No partners yet"
          title="Nothing is out on consignment."
          description="Add a partner who sells this collection for you, then record what you send them and what they say has sold."
          action={
            <Button size="sm" onClick={onAddPartner}>
              Add partner
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-end gap-2.5">
        <Button variant="outline" size="sm" onClick={onAddPartner}>
          Add partner
        </Button>
        <Button variant="outline" size="sm" onClick={onStock}>
          Stock sent or returned
        </Button>
      </div>

      {summaries.map(s => (
        <PartnerCard
          key={s.partner.id}
          summary={s}
          data={data}
          onEdit={() => onEditPartner(s.partner.id)}
          onRemove={setRemoval}
          onPayment={() => onPayment(s.partner.id)}
          onCost={onCost}
        />
      ))}

      {idle.length > 0 && (
        <div className="rounded-2xl border bg-row px-5 py-4">
          <Eyebrow>Nothing recorded on this collection</Eyebrow>
          <ul className="mt-2 flex flex-wrap gap-2">
            {idle.map(p => (
              <li key={p.id}>
                <Button variant="outline" size="sm" onClick={() => onEditPartner(p.id)}>
                  <PencilSimple size={14} weight="light" aria-hidden /> {p.name}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmRemove
        open={!!removal}
        title={removal?.title ?? ''}
        description={removal?.description ?? ''}
        confirmLabel="Delete"
        busy={remove.busy}
        error={remove.error}
        onCancel={() => setRemoval(null)}
        onConfirm={() => removal && remove.submit(removal.fields)}
      />
    </div>
  );
}

function PartnerCard({
  summary,
  data,
  onEdit,
  onRemove,
  onPayment,
  onCost,
}: {
  summary: PartnerSummary;
  data: PartnerSalesData;
  onEdit: () => void;
  onRemove: (removal: Removal) => void;
  onPayment: () => void;
  onCost: (reportId: string) => void;
}) {
  const { partner, holdings } = summary;
  const reports = data.reports.filter(r => r.partnerId === partner.id);
  const stock = data.stock.filter(m => m.partnerId === partner.id);
  const running = partner.reportStyle === 'running_total';
  const payments = data.payments.filter(p => p.partnerId === partner.id);
  const amounts = (key: 'gross' | 'yours') =>
    summary.money.map(m => money(m[key], m.currency, 2)).join(' + ') ||
    money(0, partner.currency, 2);

  return (
    <section
      aria-label={partner.name}
      className="overflow-hidden rounded-2xl border bg-row [&>*+*]:border-t"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div className="min-w-0">
          <h2 className="truncate font-serif text-[22px]">{partner.name}</h2>
          <p className="text-[13px] text-text-2">
            Keeps {partner.commissionPct}% · reports{' '}
            {running ? 'a running total' : 'new sales each time'}
          </p>
        </div>
        <button
          type="button"
          onClick={onEdit}
          aria-label={`Edit ${partner.name}`}
          className={cn(iconButton, 'hover:text-foreground')}
        >
          <PencilSimple size={16} weight="light" aria-hidden />
        </button>
      </div>

      <StatStrip className="rounded-none border-x-0 border-b-0">
        <Stat
          label="Sent"
          value={int(summary.sent)}
          caption={`${int(summary.returned)} returned`}
        />
        <Stat label="Sold" value={int(summary.sold)} caption={`${amounts('gross')} of sales`} />
        <Stat
          label="Still with them"
          value={int(summary.remaining)}
          tone={summary.remaining < 0 ? 'negative' : 'default'}
          caption={summary.remaining < 0 ? 'More sold than recorded as sent' : 'units'}
        />
        <Stat label="Your share" value={amounts('yours')} caption="After their commission" />
      </StatStrip>

      <DataTable label={`Stock with ${partner.name}`} bare surface="page">
        <thead>
          <tr>
            <th>Product</th>
            <th>Size</th>
            <th className="hidden text-right sm:table-cell">Sent</th>
            <th className="hidden text-right sm:table-cell">Returned</th>
            <th className="text-right">Sold</th>
            <th className="text-right">Left</th>
          </tr>
        </thead>
        <tbody>
          {holdings.map(h => (
            <tr key={`${h.productName}|${h.size}`}>
              <td>{h.productName}</td>
              <td className="text-text-2">{h.size || '–'}</td>
              <td className="hidden text-right tabular-nums sm:table-cell">{int(h.sent)}</td>
              <td className="hidden text-right tabular-nums sm:table-cell">{int(h.returned)}</td>
              <td className="text-right tabular-nums">{int(h.sold)}</td>
              <td className={cn('text-right tabular-nums', h.remaining < 0 && 'text-destructive')}>
                {int(h.remaining)}
              </td>
            </tr>
          ))}
        </tbody>
      </DataTable>

      {reports.length > 0 && (
        <div className="px-5 py-4">
          <Eyebrow>Sales reports</Eyebrow>
          <ul className="mt-2 divide-y">
            {reports.map(r => {
              const label = r.periodStart
                ? `${shortDate(r.periodStart)} to ${shortDate(r.periodEnd)}`
                : `To ${shortDate(r.periodEnd)}`;
              const sold = r.lines.reduce((t, l) => t + l.soldUnits, 0);
              const yours = r.lines.reduce((t, l) => t + l.yours, 0);
              return (
                <li key={r.id} className="flex items-start gap-3 py-2">
                  <details className="min-w-0 flex-1">
                    <summary className="cursor-pointer text-[15px]">
                      {label}
                      <span className="text-text-2">
                        {' '}
                        · {int(sold)} sold · yours {money(yours, r.currency, 2)}
                      </span>
                    </summary>
                    <ul className="mt-2 space-y-1 text-[14px] text-text-2">
                      {r.lines.map(l => (
                        <li key={l.id}>
                          {l.productName}
                          {l.size ? ` (${l.size})` : ''}: {int(l.soldUnits)} sold at{' '}
                          {money(l.unitPrice, r.currency, 2)}
                          {running ? `, running total ${int(l.reportedUnits)}` : ''}
                        </li>
                      ))}
                      {r.notes && <li>Note: {r.notes}</li>}
                      {r.sourceName && (
                        <li>
                          <a
                            href={`/api/collections/partner-source?report=${r.id}`}
                            className="underline underline-offset-2 hover:text-foreground"
                          >
                            Original: {r.sourceName}
                          </a>
                        </li>
                      )}
                    </ul>
                  </details>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => onCost(r.id)}
                    aria-label={`Stock and cost for report ${label}`}
                  >
                    {!r.cost
                      ? 'Stock and cost'
                      : r.cost.stale
                        ? 'Cost out of date'
                        : `Cost ${money(r.cost.total, 'GBP', 2)}`}
                  </Button>
                  <button
                    type="button"
                    aria-label={`Delete report ${label}`}
                    className={cn(iconButton, 'hover:text-destructive')}
                    onClick={() =>
                      onRemove({
                        title: 'Delete this report?',
                        description: `The report from ${partner.name} (${label}) and its sales are removed.${r.cost ? ' Its cost entry is reversed.' : ''}${running ? ' Later running totals are worked out again without it.' : ''}`,
                        fields: { intent: 'removePartnerReport', reportId: r.id },
                      })
                    }
                  >
                    <Trash size={16} weight="light" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[15px]" data-testid="partner-balance">
            Paid {money(summary.paid, partner.currency, 2)} ·{' '}
            <span className="font-semibold">
              {summary.owed < 0
                ? `${money(-summary.owed, partner.currency, 2)} more than your share`
                : `${money(summary.owed, partner.currency, 2)} still owed`}
            </span>
          </p>
          <Button variant="outline" size="sm" onClick={onPayment}>
            Link a payment
          </Button>
        </div>
        {payments.length > 0 && (
          <ul className="mt-2 divide-y">
            {payments.map(p => {
              const what = `${money(p.amount, partner.currency, 2)} from ${p.description}`;
              return (
                <li key={p.id} className="flex items-center gap-3 py-1 text-[14px]">
                  <span className="min-w-0 flex-1">
                    {shortDate(p.paidOn)} · {what}
                  </span>
                  <button
                    type="button"
                    aria-label={`Unlink ${what}`}
                    className={cn(iconButton, 'hover:text-destructive')}
                    onClick={() =>
                      onRemove({
                        title: 'Unlink this payment?',
                        description: `${what} no longer counts as paid. The bank transaction itself is untouched.`,
                        fields: { intent: 'removePartnerPayment', paymentId: p.id },
                      })
                    }
                  >
                    <Trash size={16} weight="light" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {stock.length > 0 && (
        <details className="px-5 py-4">
          <summary className="cursor-pointer text-[15px]">
            Stock sent and returned <span className="text-text-2">· {stock.length}</span>
          </summary>
          <ul className="mt-2 divide-y">
            {stock.map(m => {
              const what = `${m.quantity} × ${m.productName}${m.size ? ` (${m.size})` : ''}`;
              return (
                <li key={m.id} className="flex items-center gap-3 py-1 text-[14px]">
                  <span className="min-w-0 flex-1">
                    {shortDate(m.movedOn)} · {m.kind === 'sent' ? 'Sent' : 'Returned'} {what}
                  </span>
                  <button
                    type="button"
                    aria-label={`Delete ${m.kind} ${what}`}
                    className={cn(iconButton, 'hover:text-destructive')}
                    onClick={() =>
                      onRemove({
                        title: 'Delete this entry?',
                        description: `${what}, ${m.kind} on ${shortDate(m.movedOn)}, is removed from ${partner.name}'s stock.`,
                        fields: { intent: 'removePartnerStock', moveId: m.id },
                      })
                    }
                  >
                    <Trash size={16} weight="light" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
