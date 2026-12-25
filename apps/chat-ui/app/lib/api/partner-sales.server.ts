/**
 * Partner (consignment) sales for one collection: reads and writes, all as the signed-in user,
 * so row-level security keeps every row inside their own business.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  REPORT_STYLES,
  itemKey,
  type PartnerReport,
  type PartnerSalesData,
  type ReportStyle,
} from '~/lib/partner-sales';
import type { CollectionActionResult } from './collections-actions.server';
import { fetchAllRows } from './paginate.server';

interface DbPartner {
  id: string;
  name: string;
  report_style: ReportStyle;
  commission_pct: number | string;
  currency: string;
  collection_partner_reports: { count: number }[];
}

interface DbStock {
  id: string;
  partner_id: string;
  kind: 'sent' | 'returned';
  moved_on: string;
  product_name: string;
  size: string;
  quantity: number;
}

interface DbReport {
  id: string;
  partner_id: string;
  period_start: string | null;
  period_end: string;
  commission_pct: number | string;
  currency: string;
  notes: string | null;
}

interface DbSale {
  line_id: string;
  report_id: string;
  product_id: string | null;
  product_name: string;
  size: string;
  reported_units: number;
  sold_units: number | string;
  unit_price: number | string;
  gross_amount: number | string;
  your_amount: number | string;
}

export async function getPartnerSales(
  supabase: SupabaseClient,
  collectionId: string
): Promise<PartnerSalesData> {
  const [partners, stock, reports, sales] = await Promise.all([
    fetchAllRows<DbPartner>('partners', (from, to) =>
      supabase
        .from('sales_partners')
        .select(
          'id, name, report_style, commission_pct, currency, collection_partner_reports(count)'
        )
        .order('name')
        .order('id')
        .range(from, to)
    ),
    fetchAllRows<DbStock>('partner stock', (from, to) =>
      supabase
        .from('collection_partner_stock')
        .select('id, partner_id, kind, moved_on, product_name, size, quantity')
        .eq('collection_id', collectionId)
        .order('moved_on', { ascending: false })
        .order('id')
        .range(from, to)
    ),
    fetchAllRows<DbReport>('partner reports', (from, to) =>
      supabase
        .from('collection_partner_reports')
        .select('id, partner_id, period_start, period_end, commission_pct, currency, notes')
        .eq('collection_id', collectionId)
        .order('period_end', { ascending: false })
        .order('id')
        .range(from, to)
    ),
    fetchAllRows<DbSale>('partner sales', (from, to) =>
      supabase
        .from('collection_partner_sales')
        .select(
          'line_id, report_id, product_id, product_name, size, reported_units, sold_units, unit_price, gross_amount, your_amount'
        )
        .eq('collection_id', collectionId)
        .order('product_name')
        .order('size')
        .order('line_id')
        .range(from, to)
    ),
  ]);

  const byReport = new Map<string, PartnerReport['lines']>();
  for (const s of sales) {
    const lines = byReport.get(s.report_id) ?? [];
    lines.push({
      id: s.line_id,
      productId: s.product_id,
      productName: s.product_name,
      size: s.size,
      reportedUnits: s.reported_units,
      soldUnits: Number(s.sold_units),
      unitPrice: Number(s.unit_price),
      gross: Number(s.gross_amount),
      yours: Number(s.your_amount),
    });
    byReport.set(s.report_id, lines);
  }

  return {
    partners: partners.map(p => ({
      id: p.id,
      name: p.name,
      reportStyle: p.report_style,
      commissionPct: Number(p.commission_pct),
      currency: p.currency,
      hasReports: (p.collection_partner_reports[0]?.count ?? 0) > 0,
    })),
    stock: stock.map(m => ({
      id: m.id,
      partnerId: m.partner_id,
      kind: m.kind,
      movedOn: m.moved_on,
      productName: m.product_name,
      size: m.size,
      quantity: m.quantity,
    })),
    reports: reports.map(r => ({
      id: r.id,
      partnerId: r.partner_id,
      periodStart: r.period_start,
      periodEnd: r.period_end,
      commissionPct: Number(r.commission_pct),
      currency: r.currency,
      notes: r.notes,
      lines: byReport.get(r.id) ?? [],
    })),
  };
}

// ─── Writes ───────────────────────────────────────────────────────────

const fail = (error: string): CollectionActionResult => ({ ok: false, error });
const ok = (message: string, id?: string): CollectionActionResult => ({ ok: true, message, id });
const text = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
const isDay = (raw: string) => /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw));
const MAX_LINES = 200;

export async function savePartner(
  supabase: SupabaseClient,
  entityId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const id = text(form, 'partnerId');
  const name = text(form, 'name');
  if (!name) return fail('Give the partner a name.');
  if (name.length > 120) return fail('Keep the name under 120 characters.');
  const style = text(form, 'reportStyle');
  if (!REPORT_STYLES.some(s => s.value === style)) return fail('Choose how they report sales.');
  const commission = Number(text(form, 'commissionPct') || '0');
  if (!Number.isFinite(commission) || commission < 0 || commission > 100)
    return fail('What they keep is a percentage, from 0 to 100.');
  const currency = (text(form, 'currency') || 'GBP').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return fail('A currency is a three-letter code, such as GBP.');

  const fields = { name, report_style: style, commission_pct: commission, currency };
  const query = id
    ? supabase.from('sales_partners').update(fields).eq('id', id)
    : supabase.from('sales_partners').insert({ entity_id: entityId, ...fields });
  const { data, error } = await query.select('id').maybeSingle();
  if (error) {
    if (error.code === '23505') return fail('You already have a partner with that name.');
    if (error.message.includes('partner_terms_locked'))
      return fail('How they report and their currency are fixed once they have a report.');
    return fail(error.message);
  }
  if (!data) return fail('That partner was not found.');
  return ok(`${name} saved`, data.id);
}

interface Item {
  product_id: string;
  product_name: string;
  size: string;
  count: number;
  price: number;
}

/** The product rows of a report or a stock move, checked, with names read from the database. */
async function readItems(
  supabase: SupabaseClient,
  form: FormData
): Promise<Item[] | CollectionActionResult> {
  let raw: unknown;
  try {
    raw = JSON.parse(text(form, 'lines') || '[]');
  } catch {
    return fail('Those lines could not be read.');
  }
  if (!Array.isArray(raw) || raw.length === 0) return fail('Add at least one product.');
  if (raw.length > MAX_LINES) return fail(`Enter at most ${MAX_LINES} lines at a time.`);

  const rows = raw as { productId?: unknown; size?: unknown; count?: unknown; price?: unknown }[];
  const ids = [...new Set(rows.map(r => String(r?.productId ?? '')).filter(Boolean))];
  const { data, error } = await supabase.from('products').select('id, name').in('id', ids);
  if (error) return fail(error.message);
  const names = new Map((data ?? []).map(p => [p.id as string, p.name as string]));

  const items: Item[] = [];
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const at = `Line ${index + 1}`;
    const productId = String(row?.productId ?? '');
    const productName = names.get(productId);
    if (!productName) return fail(`${at}: choose a product.`);
    const size = String(row?.size ?? '')
      .trim()
      .slice(0, 40);
    const count = Number(String(row?.count ?? '').trim() || NaN);
    if (!Number.isInteger(count) || Math.abs(count) > 1_000_000)
      return fail(`${at}: enter the units as a whole number.`);
    const price = Number(String(row?.price ?? '').trim() || '0');
    if (!Number.isFinite(price) || price < 0)
      return fail(`${at}: the price must be a number, zero or more.`);
    const key = itemKey(productName, size);
    if (seen.has(key)) return fail(`${at}: that product and size is already listed.`);
    seen.add(key);
    items.push({ product_id: productId, product_name: productName, size, count, price });
  }
  return items;
}

export async function addPartnerStock(
  supabase: SupabaseClient,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const partnerId = text(form, 'partnerId');
  if (!partnerId) return fail('Choose a partner.');
  const kind = text(form, 'kind');
  if (kind !== 'sent' && kind !== 'returned') return fail('Say whether it was sent or returned.');
  const movedOn = text(form, 'movedOn');
  if (!isDay(movedOn)) return fail('Enter the date.');
  const items = await readItems(supabase, form);
  if (!Array.isArray(items)) return items;
  if (items.some(i => i.count < 1)) return fail('Units sent or returned must be 1 or more.');

  const { error } = await supabase.from('collection_partner_stock').insert(
    items.map(i => ({
      entity_id: entityId,
      collection_id: collectionId,
      partner_id: partnerId,
      kind,
      moved_on: movedOn,
      product_id: i.product_id,
      product_name: i.product_name,
      size: i.size,
      quantity: i.count,
    }))
  );
  if (error) return fail(error.message);
  const units = items.reduce((t, i) => t + i.count, 0);
  return ok(`${units} ${units === 1 ? 'unit' : 'units'} recorded as ${kind}`);
}

export async function addPartnerReport(
  supabase: SupabaseClient,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const partnerId = text(form, 'partnerId');
  if (!partnerId) return fail('Choose a partner.');
  const periodEnd = text(form, 'periodEnd');
  if (!isDay(periodEnd)) return fail('Enter the date the report runs to.');
  const periodStart = text(form, 'periodStart');
  if (periodStart && !isDay(periodStart)) return fail('Enter the start as a date.');
  if (periodStart && periodStart > periodEnd) return fail('The report ends before it starts.');
  const items = await readItems(supabase, form);
  if (!Array.isArray(items)) return items;

  const { data: partner, error: partnerError } = await supabase
    .from('sales_partners')
    .select('report_style')
    .eq('id', partnerId)
    .maybeSingle();
  if (partnerError) return fail(partnerError.message);
  if (!partner) return fail('That partner was not found.');
  if (partner.report_style === 'running_total' && items.some(i => i.count < 0))
    return fail('A running total cannot be below zero.');

  const { data, error } = await supabase.rpc('add_partner_report', {
    p_collection_id: collectionId,
    p_partner_id: partnerId,
    p_period_start: periodStart || null,
    p_period_end: periodEnd,
    p_notes: text(form, 'notes') || null,
    p_lines: items.map(({ count, price, ...i }) => ({ ...i, units: count, unit_price: price })),
  });
  if (error) {
    return fail(
      error.code === '23505'
        ? 'There is already a report from this partner to that date. Delete it first to replace it.'
        : error.message
    );
  }
  return ok('Sales report added', data as string);
}

async function removeFrom(
  supabase: SupabaseClient,
  table: 'collection_partner_reports' | 'collection_partner_stock',
  collectionId: string,
  id: string,
  message: string
): Promise<CollectionActionResult> {
  const { data, error } = await supabase
    .from(table)
    .delete()
    .eq('id', id)
    .eq('collection_id', collectionId)
    .select('id');
  if (error) return fail(error.message);
  if (!data || data.length === 0) return fail('That was not found on this collection.');
  return ok(message);
}

export const removePartnerReport = (
  supabase: SupabaseClient,
  collectionId: string,
  form: FormData
) =>
  removeFrom(
    supabase,
    'collection_partner_reports',
    collectionId,
    text(form, 'reportId'),
    'Report deleted'
  );

export const removePartnerStock = (
  supabase: SupabaseClient,
  collectionId: string,
  form: FormData
) =>
  removeFrom(
    supabase,
    'collection_partner_stock',
    collectionId,
    text(form, 'moveId'),
    'Entry removed'
  );
