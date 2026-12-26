/**
 * After a partner's report: what to take off the store's stock by hand, and the cost of goods
 * entry to approve. ThreadWise moves no stock here (the store's count is the user's to change);
 * the entry only moves the value of what sold from stock to cost of goods in the books.
 */

import { useState } from 'react';
import { Button } from '~/components/ui/button';
import { Drawer } from '~/components/ui/drawer';
import { Eyebrow } from '~/components/ui/eyebrow';
import { Input } from '~/components/ui/input';
import type { ProductOption } from '~/lib/api/collections.server';
import {
  COST_ENTRIES_FROM,
  type PartnerReport,
  type PartnerReportLine,
  type PartnerSalesData,
} from '~/lib/partner-sales';
import { int, money, shortDate } from './model';
import { useCollectionAction } from './use-collection-action';

const nameOf = (l: PartnerReportLine) => `${l.productName}${l.size ? ` (${l.size})` : ''}`;

export function PartnerCostDrawer({
  data,
  products,
  reportId,
  open,
  onClose,
}: {
  data: PartnerSalesData;
  products: ProductOption[];
  reportId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const report = data.reports.find(r => r.id === reportId) ?? null;
  const partner = data.partners.find(p => p.id === report?.partnerId);
  return (
    <Drawer
      open={open && !!report}
      onOpenChange={o => !o && onClose()}
      eyebrow={partner ? `${partner.name} · to ${shortDate(report!.periodEnd)}` : 'Report'}
      title="Stock and cost."
      description="Stock to take off and the cost of the units sold"
    >
      {open && report && (
        <CostForm key={report.id} report={report} products={products} onDone={onClose} />
      )}
    </Drawer>
  );
}

function CostForm({
  report,
  products,
  onDone,
}: {
  report: PartnerReport;
  products: ProductOption[];
  onDone: () => void;
}) {
  const sold = report.lines.filter(l => l.soldUnits !== 0);
  const [costs, setCosts] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      sold.map(l => [l.id, String(report.cost?.unitCosts[l.id] ?? l.suggestedCost ?? '')])
    )
  );
  const record = useCollectionAction(onDone);
  const remove = useCollectionAction(onDone);

  if (sold.length === 0) {
    return <p className="text-[15px] text-text-2">Nothing new sold on this report.</p>;
  }

  const inShopify = sold.some(
    l => products.find(p => p.id === l.productId)?.provider === 'shopify'
  );
  const total = sold.reduce((t, l) => t + l.soldUnits * (Number(costs[l.id]) || 0), 0);
  const complete = sold.every(l => Number(costs[l.id]) > 0);
  const tooEarly = report.periodEnd < COST_ENTRIES_FROM;

  return (
    <>
      <section aria-label="Stock to change" className="rounded-xl border p-3.5">
        <Eyebrow>{inShopify ? 'Change your stock in Shopify' : 'Change your stock'}</Eyebrow>
        <ul className="mt-2 space-y-1 text-[15px]">
          {sold.map(l => (
            <li key={l.id}>
              {l.soldUnits > 0 ? 'Take off' : 'Put back'} {int(Math.abs(l.soldUnits))} × {nameOf(l)}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-[13px] text-text-2">ThreadWise does not change stock levels.</p>
      </section>

      <Eyebrow>Cost of goods</Eyebrow>
      {tooEarly ? (
        <p className="text-[15px] text-text-2">
          Stock before {shortDate(COST_ENTRIES_FROM)} was restated by hand, so no cost entry is made
          for this report.
        </p>
      ) : (
        <>
          <p className="text-[15px] text-text-2">
            Moves the cost of these units out of stock in your books, dated{' '}
            {shortDate(report.periodEnd)}.
          </p>
          {report.cost && (
            <p role="status" className="text-[15px]">
              {money(report.cost.total, 'GBP', 2)} is recorded.
              {report.cost.stale && (
                <span className="text-destructive">
                  {' '}
                  The report&apos;s figures have changed since: record it again.
                </span>
              )}
            </p>
          )}
          <ul className="divide-y rounded-xl border">
            {sold.map(l => (
              <li key={l.id} className="flex items-center gap-3 px-3.5 py-2.5">
                <span className="min-w-0 flex-1 text-[15px]">
                  {int(l.soldUnits)} × {nameOf(l)}
                  {l.costNote && (
                    <span className="block text-[13px] text-text-2">{l.costNote}</span>
                  )}
                </span>
                <Input
                  aria-label={`Unit cost of ${nameOf(l)}`}
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  placeholder="£"
                  className="w-28 text-right"
                  value={costs[l.id]}
                  onChange={e => setCosts(c => ({ ...c, [l.id]: e.target.value }))}
                />
              </li>
            ))}
          </ul>
          {(record.error ?? remove.error) && (
            <p role="alert" className="text-[14px] text-destructive">
              {record.error ?? remove.error}
            </p>
          )}
          <Button
            disabled={record.busy || !complete || total === 0}
            onClick={() =>
              record.submit({
                intent: 'recordPartnerCost',
                reportId: report.id,
                costs: JSON.stringify(costs),
              })
            }
          >
            {record.busy
              ? 'Recording…'
              : complete
                ? `Record ${money(total, 'GBP', 2)}`
                : 'Enter each unit cost'}
          </Button>
          {report.cost && (
            <Button
              variant="outline"
              disabled={remove.busy}
              onClick={() => remove.submit({ intent: 'removePartnerCost', reportId: report.id })}
            >
              {remove.busy ? 'Removing…' : 'Remove cost entry'}
            </Button>
          )}
        </>
      )}
    </>
  );
}
