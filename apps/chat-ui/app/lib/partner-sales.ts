/**
 * Partner (consignment) sales: the types and sums shared by the loader and the page. A partner
 * holds a collection's stock, reports what sold and keeps a commission; the rest is yours.
 */

export const REPORT_STYLES = [
  { value: 'new_sales', label: 'New sales since the last report' },
  { value: 'running_total', label: 'Running total to date' },
] as const;

export type ReportStyle = (typeof REPORT_STYLES)[number]['value'];

export interface SalesPartner {
  id: string;
  name: string;
  reportStyle: ReportStyle;
  commissionPct: number;
  currency: string;
  /** Has a report on any collection, which fixes how they report and in what currency. */
  hasReports: boolean;
}

export interface PartnerStockMove {
  id: string;
  partnerId: string;
  kind: 'sent' | 'returned';
  movedOn: string;
  productName: string;
  size: string;
  quantity: number;
}

export interface PartnerReportLine {
  id: string;
  productId: string | null;
  productName: string;
  size: string;
  reportedUnits: number;
  soldUnits: number;
  unitPrice: number;
  gross: number;
  yours: number;
  /** The product's recorded unit cost in GBP, when there is exactly one. */
  suggestedCost: number | null;
  /** Why there is no suggestion. */
  costNote: string | null;
}

/** Stock before this was restated by hand (the agent's PERPETUAL_COGS_START). */
export const COST_ENTRIES_FROM = '2026-07-31';

export interface ReportCost {
  total: number;
  unitCosts: Record<string, number>;
  /** The units sold are no longer what the entry was worked out from. */
  stale: boolean;
}

export interface PartnerReport {
  id: string;
  partnerId: string;
  periodStart: string | null;
  periodEnd: string;
  commissionPct: number;
  currency: string;
  notes: string | null;
  /** The name of the message or file it was read from, when one was kept. */
  sourceName: string | null;
  lines: PartnerReportLine[];
  /** The cost of goods entry in the books, if one has been recorded. */
  cost: ReportCost | null;
}

/** The largest file a report can be read from: what the app's server accepts. */
export const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** What the agent read from a message or file, for the user to check. */
export interface ReportDraft {
  periodStart: string | null;
  periodEnd: string | null;
  warnings: string[];
  lines: {
    productId: string | null;
    size: string;
    /** The product has sizes and the report's could not be matched. */
    needsSize: boolean;
    units: number | null;
    unitPrice: number | null;
    /** The words the line was read from. */
    source: string;
    problems: string[];
  }[];
}

/** A bank payment from a partner, as far as it counts for this collection. */
export interface PartnerPayment {
  id: string;
  partnerId: string;
  paidOn: string;
  description: string;
  /** In the partner's currency. */
  amount: number;
}

/** A money-in transaction that could be linked as a partner's payment. */
export interface PaymentChoice {
  id: string;
  description: string;
  paidOn: string;
  amount: number;
  currency: string;
  /** How much of it partner payments already count. */
  linked: number;
}

export interface PartnerSalesData {
  partners: SalesPartner[];
  stock: PartnerStockMove[];
  /** Newest first. */
  reports: PartnerReport[];
  /** Newest first. */
  payments: PartnerPayment[];
}

/** One product and size held by one partner. */
export interface HoldingRow {
  productName: string;
  size: string;
  sent: number;
  returned: number;
  sold: number;
  /** Sent less returned and sold. Below zero: more sold than was recorded as sent. */
  remaining: number;
}

export interface PartnerSummary {
  partner: SalesPartner;
  holdings: HoldingRow[];
  sent: number;
  returned: number;
  sold: number;
  remaining: number;
  /** Money by currency: a report keeps the currency it was entered in. */
  money: { currency: string; gross: number; yours: number }[];
  /** In the partner's currency: what they have paid, and your share less that. */
  paid: number;
  owed: number;
}

export const itemKey = (productName: string, size: string) =>
  `${productName.toLowerCase()}|${size.toLowerCase()}`;

const cents = (n: number) => Math.round(n * 100) / 100;

/** One summary per partner who has stock or a report on this collection. */
export function summarisePartners(data: PartnerSalesData): PartnerSummary[] {
  return data.partners.flatMap(partner => {
    const stock = data.stock.filter(m => m.partnerId === partner.id);
    const reports = data.reports.filter(r => r.partnerId === partner.id);
    const payments = data.payments.filter(p => p.partnerId === partner.id);
    if (stock.length === 0 && reports.length === 0 && payments.length === 0) return [];

    const rows = new Map<string, HoldingRow>();
    const row = (productName: string, size: string) => {
      const key = itemKey(productName, size);
      let found = rows.get(key);
      if (!found) {
        found = { productName, size, sent: 0, returned: 0, sold: 0, remaining: 0 };
        rows.set(key, found);
      }
      return found;
    };
    const money = new Map<string, { currency: string; gross: number; yours: number }>();

    for (const move of stock) row(move.productName, move.size)[move.kind] += move.quantity;
    for (const report of reports) {
      const total = money.get(report.currency) ?? {
        currency: report.currency,
        gross: 0,
        yours: 0,
      };
      for (const line of report.lines) {
        row(line.productName, line.size).sold += line.soldUnits;
        total.gross = cents(total.gross + line.gross);
        total.yours = cents(total.yours + line.yours);
      }
      money.set(report.currency, total);
    }

    const holdings = [...rows.values()]
      .map(h => ({ ...h, remaining: h.sent - h.returned - h.sold }))
      .sort((a, b) => a.productName.localeCompare(b.productName) || a.size.localeCompare(b.size));
    const sum = (key: 'sent' | 'returned' | 'sold' | 'remaining') =>
      holdings.reduce((t, h) => t + h[key], 0);

    return [
      {
        partner,
        holdings,
        sent: sum('sent'),
        returned: sum('returned'),
        sold: sum('sold'),
        remaining: sum('remaining'),
        money: [...money.values()],
        paid: cents(payments.reduce((t, p) => t + p.amount, 0)),
        owed: cents(
          (money.get(partner.currency)?.yours ?? 0) - payments.reduce((t, p) => t + p.amount, 0)
        ),
      },
    ];
  });
}
