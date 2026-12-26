/**
 * Partner (consignment) sales for one collection: reads and writes, all as the signed-in user,
 * so row-level security keeps every row inside their own business.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  MAX_SOURCE_BYTES,
  REPORT_STYLES,
  itemKey,
  type PartnerReport,
  type PartnerReportLine,
  type PartnerSalesData,
  type PaymentChoice,
  type ReportDraft,
  type ReportStyle,
} from '~/lib/partner-sales';
import { getServerSupabaseClient } from '~/lib/supabase';
import type { CollectionActionResult } from './collections-actions.server';
import { AgentError, callAgent, jsonInit } from './invoices.server';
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
  source_name: string | null;
}

interface DbPayment {
  id: string;
  partner_id: string;
  amount: number | string;
  financial_transactions: {
    occurred_at: string;
    description: string | null;
    counterparty_name: string | null;
  } | null;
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
  const [partners, stock, reports, sales, payments] = await Promise.all([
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
        .select(
          'id, partner_id, period_start, period_end, commission_pct, currency, notes, source_name'
        )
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
    fetchAllRows<DbPayment>('partner payments', (from, to) =>
      supabase
        .from('collection_partner_payments')
        .select(
          'id, partner_id, amount, financial_transactions(occurred_at, description, counterparty_name)'
        )
        .eq('collection_id', collectionId)
        .order('created_at', { ascending: false })
        .order('id')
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
      suggestedCost: null,
      costNote: null,
    });
    byReport.set(s.report_id, lines);
  }

  const [costs] = await Promise.all([
    readReportCosts(
      supabase,
      reports.map(r => r.id)
    ),
    suggestUnitCosts(supabase, [...byReport.values()].flat()),
  ]);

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
      sourceName: r.source_name,
      lines: byReport.get(r.id) ?? [],
      cost: reportCost(costs.get(r.id), byReport.get(r.id) ?? []),
    })),
    payments: payments
      .map(p => ({
        id: p.id,
        partnerId: p.partner_id,
        paidOn: p.financial_transactions?.occurred_at.slice(0, 10) ?? '',
        description:
          p.financial_transactions?.counterparty_name ||
          p.financial_transactions?.description ||
          'Bank payment',
        amount: Number(p.amount),
      }))
      .sort((a, b) => b.paidOn.localeCompare(a.paidOn)),
  };
}

// ─── Cost of goods ────────────────────────────────────────────────────

const COST_SOURCE = 'partner_report_cogs';

interface CostEntry {
  total: number;
  lines: { line_id: string; units: number; unit_cost: number }[];
}

/** The posted cost entry of each report that has one. */
async function readReportCosts(supabase: SupabaseClient, reportIds: string[]) {
  const found = new Map<string, CostEntry>();
  if (reportIds.length === 0) return found;
  const { data, error } = await supabase
    .from('journals')
    .select('source_id, metadata')
    .eq('source_type', COST_SOURCE)
    .eq('status', 'posted')
    .in('source_id', reportIds);
  if (error) throw new Error(`Failed to load cost entries: ${error.message}`);
  for (const row of data ?? []) found.set(row.source_id as string, row.metadata as CostEntry);
  return found;
}

function reportCost(entry: CostEntry | undefined, lines: PartnerReportLine[]) {
  if (!entry) return null;
  const then = entry.lines
    .map(l => `${l.line_id}:${l.units}`)
    .sort()
    .join();
  const now = lines
    .filter(l => l.soldUnits !== 0)
    .map(l => `${l.id}:${l.soldUnits}`)
    .sort()
    .join();
  return {
    total: Number(entry.total),
    unitCosts: Object.fromEntries(entry.lines.map(l => [l.line_id, l.unit_cost])),
    stale: then !== now,
  };
}

/**
 * Fill each line's unit cost from the product's stock records, matched to the size sold. Only
 * when they agree: two costs for one line are left for the user to choose between.
 */
async function suggestUnitCosts(supabase: SupabaseClient, lines: PartnerReportLine[]) {
  const ids = [...new Set(lines.flatMap(l => (l.productId ? [l.productId] : [])))];
  if (ids.length === 0) return;
  const [items, products] = await Promise.all([
    supabase
      .from('inventory_items')
      .select('product_id, variant_external_id, unit_cost')
      .in('product_id', ids),
    supabase.from('products').select('id, variants').in('id', ids),
  ]);
  if (items.error) throw new Error(`Failed to load unit costs: ${items.error.message}`);
  if (products.error) throw new Error(`Failed to load products: ${products.error.message}`);

  type Variant = { external_id?: string; attributes?: Record<string, unknown> };
  const variantsOf = new Map(
    (products.data ?? []).map(p => [
      p.id as string,
      (Array.isArray(p.variants) ? p.variants : []) as Variant[],
    ])
  );
  for (const line of lines) {
    if (!line.productId) continue;
    const size = line.size.toLowerCase();
    const sized = new Set(
      (variantsOf.get(line.productId) ?? [])
        .filter(v =>
          Object.entries(v.attributes ?? {}).some(
            ([key, value]) => key.toLowerCase() === 'size' && String(value).toLowerCase() === size
          )
        )
        .map(v => v.external_id)
    );
    const all = (items.data ?? []).filter(i => i.product_id === line.productId);
    const matched = all.filter(i => sized.has(i.variant_external_id as string));
    const costs = [
      ...new Set(
        (matched.length ? matched : all).map(i => Number(i.unit_cost)).filter(cost => cost > 0)
      ),
    ].sort((a, b) => a - b);
    if (costs.length === 1) line.suggestedCost = costs[0];
    else
      line.costNote = costs.length
        ? `Costs differ: ${costs.map(c => `£${c.toFixed(2)}`).join(', ')}`
        : 'No cost recorded for this product';
  }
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
      return fail(
        'How they report is fixed once they have a report, and their currency once they have a report or payment.'
      );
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
  form: FormData,
  { priced = false } = {}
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
    const rawPrice = String(row?.price ?? '').trim();
    if (priced && !rawPrice) return fail(`${at}: enter the price it sold for.`);
    const price = Number(rawPrice || '0');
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
  const items = await readItems(supabase, form, { priced: true });
  if (!Array.isArray(items)) return items;
  const source = sourceOf(form);
  if (source && source.size > MAX_SOURCE_BYTES) return fail('That file is over the 4 MB limit.');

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
  const reportId = data as string;
  if (source && !(await keepSource(supabase, reportId, source))) {
    return ok('Sales report added, but the original could not be saved', reportId);
  }
  return ok('Sales report added', reportId);
}

// ─── The message or file a report came from ───────────────────────────

const BUCKET = 'partner-reports';

function sourceOf(form: FormData): File | null {
  const file = form.get('source');
  return file instanceof File && file.size > 0 ? file : null;
}

const hashOf = async (file: File) =>
  createHash('sha256')
    .update(new Uint8Array(await file.arrayBuffer()))
    .digest('hex');

/**
 * Store the original beside a report the user has just created. Storage takes the service key;
 * the row is updated as the user, so only their own report can point at it.
 */
async function keepSource(supabase: SupabaseClient, reportId: string, file: File) {
  const { data: report } = await supabase
    .from('collection_partner_reports')
    .select('entity_id')
    .eq('id', reportId)
    .maybeSingle();
  if (!report) return false;
  const safeName = file.name.replace(/[^\w.-]+/g, '_').slice(-80) || 'report';
  const path = `${report.entity_id}/${reportId}/${safeName}`;
  const storage = getServerSupabaseClient().storage.from(BUCKET);
  const { error } = await storage.upload(path, new Uint8Array(await file.arrayBuffer()), {
    contentType: file.type || 'application/octet-stream',
  });
  if (error) {
    console.error('Partner report original was not stored:', error.message);
    return false;
  }
  const { error: updateError } = await supabase
    .from('collection_partner_reports')
    .update({
      source_path: path,
      source_name: file.name.slice(0, 200),
      source_sha256: await hashOf(file),
    })
    .eq('id', reportId);
  if (updateError) await storage.remove([path]);
  return !updateError;
}

/** A short-lived link to a report's original, or null when the user has no such report. */
export async function partnerSourceUrl(supabase: SupabaseClient, reportId: string) {
  const { data } = await supabase
    .from('collection_partner_reports')
    .select('source_path, source_name')
    .eq('id', reportId)
    .maybeSingle();
  if (!data?.source_path) return null;
  const signed = await getServerSupabaseClient()
    .storage.from(BUCKET)
    .createSignedUrl(data.source_path, 60, { download: data.source_name ?? true });
  return signed.data?.signedUrl ?? null;
}

// ─── Reading a message or file into a draft ───────────────────────────

interface AgentDraft {
  period_start: string | null;
  period_end: string | null;
  warnings: string[];
  lines: {
    product_id: string | null;
    size: string;
    needs_size: boolean;
    units: number | null;
    unit_price: number | null;
    source: string;
    problems: string[];
  }[];
}

export async function readPartnerReport(
  supabase: SupabaseClient,
  token: string,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const partnerId = text(form, 'partnerId');
  const source = sourceOf(form);
  if (!partnerId) return fail('Choose a partner.');
  if (!source) return fail('Paste their message or choose a file.');
  if (source.size > MAX_SOURCE_BYTES) return fail('That file is over the 4 MB limit.');

  const body = new FormData();
  body.set('entity_id', entityId);
  body.set('collection_id', collectionId);
  body.set('partner_id', partnerId);
  body.set('file', source, source.name);

  let read: AgentDraft;
  try {
    read = await callAgent<AgentDraft>('/partner-sales/read', token, { method: 'POST', body });
  } catch (error) {
    if (error instanceof AgentError) return fail(error.message);
    throw error;
  }

  const warnings = [...read.warnings];
  const { data: earlier } = await supabase
    .from('collection_partner_reports')
    .select('period_end')
    .eq('collection_id', collectionId)
    .eq('source_sha256', await hashOf(source))
    .limit(1);
  if (earlier?.length) {
    warnings.unshift(
      `This has been entered before, on the report to ${earlier[0].period_end}. Adding it again would count it twice.`
    );
  }

  const draft: ReportDraft = {
    periodStart: read.period_start,
    periodEnd: read.period_end,
    warnings,
    lines: read.lines.map(l => ({
      productId: l.product_id,
      size: l.size,
      needsSize: l.needs_size,
      units: l.units,
      unitPrice: l.unit_price,
      source: l.source,
      problems: l.problems,
    })),
  };
  return { ok: true, message: 'Read it: check the lines below', draft };
}

async function removeFrom(
  supabase: SupabaseClient,
  table: 'collection_partner_reports' | 'collection_partner_stock' | 'collection_partner_payments',
  collectionId: string,
  id: string,
  message: string
): Promise<CollectionActionResult> {
  const { data, error } = await supabase
    .from(table)
    .delete()
    .eq('id', id)
    .eq('collection_id', collectionId)
    .select('*');
  if (error) {
    return fail(
      error.message.includes('partner_report_has_cost')
        ? 'Remove the cost entry before deleting this report.'
        : error.message
    );
  }
  // The row was theirs to delete, so its stored original goes with it.
  const path = (data?.[0] as { source_path?: string | null } | undefined)?.source_path;
  if (path) await getServerSupabaseClient().storage.from(BUCKET).remove([path]);
  if (!data || data.length === 0) return fail('That was not found on this collection.');
  return ok(message);
}

/** The report on this collection, as the user sees it, before the agent is asked about it. */
async function ownReport(supabase: SupabaseClient, collectionId: string, reportId: string) {
  const { data } = await supabase
    .from('collection_partner_reports')
    .select('id')
    .eq('id', reportId)
    .eq('collection_id', collectionId)
    .maybeSingle();
  return !!data;
}

const dropCost = (token: string, entityId: string, reportId: string) =>
  callAgent<{ removed: boolean }>(
    `/partner-sales/reports/${encodeURIComponent(reportId)}/cost?entity_id=${encodeURIComponent(entityId)}`,
    token,
    { method: 'DELETE' }
  );

export async function removePartnerReport(
  supabase: SupabaseClient,
  token: string,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const reportId = text(form, 'reportId');
  // A recorded cost is reversed first: the database refuses to delete the report otherwise.
  if ((await readReportCosts(supabase, [reportId])).size) {
    if (!(await ownReport(supabase, collectionId, reportId)))
      return fail('That was not found on this collection.');
    try {
      await dropCost(token, entityId, reportId);
    } catch (error) {
      if (error instanceof AgentError) return fail(error.message);
      throw error;
    }
  }
  return removeFrom(
    supabase,
    'collection_partner_reports',
    collectionId,
    reportId,
    'Report deleted'
  );
}

export async function recordPartnerCost(
  supabase: SupabaseClient,
  token: string,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const reportId = text(form, 'reportId');
  if (!(await ownReport(supabase, collectionId, reportId)))
    return fail('That report was not found.');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text(form, 'costs') || '{}') as Record<string, unknown>;
  } catch {
    return fail('Those costs could not be read.');
  }
  const unitCosts = Object.fromEntries(
    Object.entries(raw)
      .map(([line, cost]) => [line, Number(cost)] as const)
      .filter(([, cost]) => Number.isFinite(cost) && cost > 0)
  );
  try {
    await callAgent(
      `/partner-sales/reports/${encodeURIComponent(reportId)}/cost`,
      token,
      jsonInit('POST', { entity_id: entityId, unit_costs: unitCosts })
    );
  } catch (error) {
    if (error instanceof AgentError) return fail(error.message);
    throw error;
  }
  return ok('Cost recorded');
}

export async function removePartnerCost(
  supabase: SupabaseClient,
  token: string,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const reportId = text(form, 'reportId');
  if (!(await ownReport(supabase, collectionId, reportId)))
    return fail('That report was not found.');
  try {
    await dropCost(token, entityId, reportId);
  } catch (error) {
    if (error instanceof AgentError) return fail(error.message);
    throw error;
  }
  return ok('Cost entry removed');
}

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

export const removePartnerPayment = (
  supabase: SupabaseClient,
  collectionId: string,
  form: FormData
) =>
  removeFrom(
    supabase,
    'collection_partner_payments',
    collectionId,
    text(form, 'paymentId'),
    'Payment unlinked'
  );

// ─── Linking a payment ────────────────────────────────────────────────

/** Money in that could be a partner's payment, newest first, found by payer, text or amount. */
export async function searchPartnerPayments(
  supabase: SupabaseClient,
  query: string
): Promise<PaymentChoice[]> {
  let q = supabase
    .from('financial_transactions')
    .select('id, description, counterparty_name, amount, currency_code, occurred_at')
    .eq('direction', 'in')
    .is('excluded_reason', null)
    .order('occurred_at', { ascending: false })
    .limit(25);
  const term = query.trim().replace(/[%,()]/g, ' ');
  if (term) {
    const asNumber = Number(term.replace(/[£$€]/g, ''));
    const matches = `description.ilike.%${term}%,counterparty_name.ilike.%${term}%`;
    q = q.or(
      Number.isFinite(asNumber) && /\d/.test(term) ? `amount.eq.${asNumber},${matches}` : matches
    );
  }
  const { data, error } = await q;
  if (error) throw new Error(`Failed to search transactions: ${error.message}`);
  const rows = data ?? [];

  const { data: links } = await supabase
    .from('collection_partner_payments')
    .select('financial_transaction_id, amount')
    .in(
      'financial_transaction_id',
      rows.map(r => r.id)
    );
  const linked = new Map<string, number>();
  for (const l of links ?? []) {
    const id = l.financial_transaction_id as string;
    linked.set(id, (linked.get(id) ?? 0) + Number(l.amount));
  }

  return rows.map(r => ({
    id: r.id as string,
    description: (r.counterparty_name || r.description || 'Transaction') as string,
    paidOn: String(r.occurred_at).slice(0, 10),
    amount: Number(r.amount),
    currency: String(r.currency_code).trim(),
    linked: linked.get(r.id as string) ?? 0,
  }));
}

export async function addPartnerPayment(
  supabase: SupabaseClient,
  entityId: string,
  collectionId: string,
  form: FormData
): Promise<CollectionActionResult> {
  const partnerId = text(form, 'partnerId');
  if (!partnerId) return fail('Choose a partner.');
  const transactionId = text(form, 'transactionId');
  if (!transactionId) return fail('Choose the payment.');
  const amount = Number(text(form, 'amount') || NaN);
  if (!Number.isFinite(amount) || amount <= 0) return fail('Enter how much of it they paid.');

  const { error } = await supabase.from('collection_partner_payments').insert({
    entity_id: entityId,
    collection_id: collectionId,
    partner_id: partnerId,
    financial_transaction_id: transactionId,
    amount,
  });
  if (error) {
    if (error.code === '23505') return fail('That payment is already linked here.');
    if (error.message.includes('partner_payment_over_transaction'))
      return fail('That is more than is left of the payment.');
    if (error.message.includes('partner_payment_not_money_in'))
      return fail('Only money received can be linked.');
    return fail(error.message);
  }
  return ok('Payment linked');
}
