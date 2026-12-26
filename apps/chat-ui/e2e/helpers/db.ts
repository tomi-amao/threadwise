/**
 * Service-role access to the local test database, for reading and restoring state in tests
 * that change data. Refuses to connect to anything but the local stack.
 *
 * This talks to PostgREST with fetch rather than using supabase-js: importing supabase-js into
 * a Playwright test file trips a Node module-loader bug ("Unexpected module status 3").
 */

import { assertLocalSupabase, loadTestEnv, requireEnv } from '../env';

loadTestEnv();
const url = assertLocalSupabase(process.env.SUPABASE_URL);
const key = requireEnv('SUPABASE_SERVICE_ROLE_KEY');

/** Notes on movements written by the stand-in agent, so tests can find and remove them. */
export const STAND_IN_NOTE = 'E2E stand-in disposal';

async function rest<T>(
  method: 'GET' | 'PATCH' | 'DELETE' | 'POST',
  table: string,
  query: string,
  body?: unknown
): Promise<T> {
  const response = await fetch(`${url}/rest/v1/${table}?${query}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${method} ${table}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

export interface ItemRow {
  id: string;
  sku: string;
  unit_cost: number;
  item_type: string;
  product_id: string | null;
}

export async function readItems(): Promise<ItemRow[]> {
  const rows = await rest<(ItemRow & { unit_cost: string | number })[]>(
    'GET',
    'inventory_items',
    'select=id,sku,unit_cost,item_type,product_id'
  );
  return rows.map(r => ({ ...r, unit_cost: Number(r.unit_cost) }));
}

export async function readItemBySku(sku: string): Promise<ItemRow> {
  const items = await readItems();
  const item = items.find(i => i.sku === sku);
  if (!item) throw new Error(`No inventory item with SKU ${sku}`);
  return item;
}

export async function restoreItem(row: ItemRow): Promise<void> {
  await rest('PATCH', 'inventory_items', `id=eq.${row.id}`, {
    unit_cost: row.unit_cost,
    item_type: row.item_type,
    product_id: row.product_id,
  });
}

export async function readProductStatus(id: string): Promise<string> {
  const rows = await rest<{ status: string }[]>('GET', 'products', `id=eq.${id}&select=status`);
  if (!rows[0]) throw new Error(`No product ${id}`);
  return rows[0].status;
}

export async function setProductStatus(id: string, status: string): Promise<void> {
  await rest('PATCH', 'products', `id=eq.${id}`, { status });
}

export async function deleteStandInMovements(): Promise<void> {
  await rest('DELETE', 'inventory_movements', `notes=eq.${encodeURIComponent(STAND_IN_NOTE)}`);
}

// ─── Invoices ─────────────────────────────────────────────────────────

export interface InvoiceSnapshot {
  invoices: {
    id: string;
    status: string;
    notes: string | null;
    invoice_type: string;
    file_path: string | null;
    paid_outside_bank: string | null;
    paid_outside_bank_note: string | null;
  }[];
  lines: {
    id: string;
    gl_account_id: string | null;
    line_kind: string;
    product_id: string | null;
  }[];
  payments: {
    id: string;
    entity_id: string;
    invoice_id: string;
    financial_transaction_id: string;
    amount: number;
    currency_code: string;
    matched_by: string;
  }[];
}

/** The seeded invoices a test may change (the 1,020 bulk ones are never touched). */
export async function snapshotInvoices(): Promise<InvoiceSnapshot> {
  const invoices = await rest<InvoiceSnapshot['invoices']>(
    'GET',
    'invoices',
    'select=id,status,notes,invoice_type,file_path,paid_outside_bank,paid_outside_bank_note&invoice_number=not.like.INV-BULK-*'
  );
  const ids = invoices.map(i => i.id).join(',');
  const lines = await rest<InvoiceSnapshot['lines']>(
    'GET',
    'invoice_line_items',
    `select=id,gl_account_id,line_kind,product_id&invoice_id=in.(${ids})`
  );
  const payments = await rest<InvoiceSnapshot['payments']>(
    'GET',
    'invoice_payments',
    'select=id,entity_id,invoice_id,financial_transaction_id,amount,currency_code,matched_by'
  );
  return { invoices, lines, payments };
}

/** Put every changed invoice and line back, and remove what a test created. */
export async function restoreInvoices(before: InvoiceSnapshot): Promise<void> {
  const now = await snapshotInvoices();
  const was = new Map(before.invoices.map(i => [i.id, i]));
  for (const row of now.invoices) {
    const original = was.get(row.id);
    if (original && JSON.stringify(original) !== JSON.stringify(row)) {
      await rest('PATCH', 'invoices', `id=eq.${row.id}`, {
        status: original.status,
        notes: original.notes,
        invoice_type: original.invoice_type,
        file_path: original.file_path,
        paid_outside_bank: original.paid_outside_bank,
        paid_outside_bank_note: original.paid_outside_bank_note,
      });
      // A document a test added: the file goes too.
      if (row.file_path && row.file_path !== original.file_path) {
        await removeStoredFile('invoices', row.file_path);
      }
    }
  }
  const lineWas = new Map(before.lines.map(l => [l.id, l]));
  for (const line of now.lines) {
    const original = lineWas.get(line.id);
    if (original && JSON.stringify(original) !== JSON.stringify(line)) {
      await rest('PATCH', 'invoice_line_items', `id=eq.${line.id}`, {
        gl_account_id: original.gl_account_id,
        line_kind: original.line_kind,
        product_id: original.product_id,
      });
    }
  }
  // Payment matches: take away the ones a test made, put back the ones it removed.
  const linkWas = new Set(before.payments.map(p => p.id));
  const linkNow = new Set(now.payments.map(p => p.id));
  const added = now.payments.filter(p => !linkWas.has(p.id)).map(p => p.id);
  if (added.length) await rest('DELETE', 'invoice_payments', `id=in.(${added.join(',')})`);
  const removed = before.payments.filter(p => !linkNow.has(p.id));
  if (removed.length) await rest('POST', 'invoice_payments', '', removed);
  // Invoices made by the stand-in agent when a test uploads a file, and its two contacts.
  await rest('DELETE', 'invoices', 'invoice_number=like.E2E-UP-*');
  await rest('DELETE', 'contacts', 'name=in.("Stand-in Supplier Ltd","Stand-in Customer Ltd")');
}

/** How many rows a whole table has, counted by the database (not capped by the page size). */
export async function tableSize(table: string): Promise<number> {
  const response = await fetch(`${url}/rest/v1/${table}?select=*`, {
    method: 'HEAD',
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: 'count=exact' },
  });
  if (!response.ok) throw new Error(`count ${table}: ${response.status}`);
  return Number(response.headers.get('content-range')?.split('/')[1]);
}

/** What one invoice's lines bought, by description: the kind and the linked product's name. */
export async function readLinesBought(
  number: string
): Promise<Record<string, { kind: string; product: string | null }>> {
  const [invoice] = await rest<{ id: string }[]>(
    'GET',
    'invoices',
    `select=id&invoice_number=eq.${encodeURIComponent(number)}`
  );
  const lines = await rest<
    { description: string; line_kind: string; product: { name: string } | null }[]
  >(
    'GET',
    'invoice_line_items',
    `select=description,line_kind,product:product_id(name)&invoice_id=eq.${invoice.id}`
  );
  return Object.fromEntries(
    lines.map(l => [l.description, { kind: l.line_kind, product: l.product?.name ?? null }])
  );
}

async function removeStoredFile(bucket: string, path: string): Promise<void> {
  const response = await fetch(`${url}/storage/v1/object/${bucket}/${path}`, {
    method: 'DELETE',
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`remove ${bucket}/${path}: ${response.status} ${await response.text()}`);
  }
}

/**
 * A throwaway invoice read from a receipt, like the seeded one but safe to delete. Its number
 * starts E2E-UP-, so restoreInvoices removes it if the test does not.
 */
export async function addReceiptInvoice(like: string): Promise<string> {
  const [model] = await rest<{ entity_id: string; counterparty_id: string }[]>(
    'GET',
    'invoices',
    `select=entity_id,counterparty_id&invoice_number=eq.${encodeURIComponent(like)}`
  );
  if (!model) throw new Error(`No invoice ${like}`);
  const number = `E2E-UP-RCPT-${Date.now() % 1_000_000}`;
  await rest('POST', 'invoices', '', {
    entity_id: model.entity_id,
    counterparty_id: model.counterparty_id,
    invoice_number: number,
    invoice_type: 'PURCHASE',
    status: 'PAID',
    currency: 'GBP',
    net_amount: 12,
    tax_amount: 0,
    gross_amount: 12,
    origin: 'revolut_expense',
    external_id: `e2e-receipt-${number}`,
    source: 'revolut',
  });
  return number;
}

export async function readInvoice(
  number: string
): Promise<{ id: string; status: string; notes: string | null; invoice_type: string } | null> {
  const rows = await rest<
    { id: string; status: string; notes: string | null; invoice_type: string }[]
  >(
    'GET',
    'invoices',
    `select=id,status,notes,invoice_type&invoice_number=eq.${encodeURIComponent(number)}`
  );
  return rows[0] ?? null;
}

export async function readLineAccount(invoiceNumber: string, description: string) {
  const invoice = await readInvoice(invoiceNumber);
  if (!invoice) throw new Error(`No invoice ${invoiceNumber}`);
  const rows = await rest<{ gl_account_id: string | null }[]>(
    'GET',
    'invoice_line_items',
    `select=gl_account_id&invoice_id=eq.${invoice.id}&description=eq.${encodeURIComponent(description)}`
  );
  return rows[0]?.gl_account_id ?? null;
}

// ─── Acting as a user (or nobody) ─────────────────────────────────────────────────────────────

const anonKey = requireEnv('SUPABASE_ANON_KEY');

/** The password every seeded user shares (local test database only). */
export const TEST_PASSWORD = requireEnv('E2E_USER_PASSWORD');

/** Sign in through Supabase Auth and return the access token, as the browser would. */
export async function signIn(email: string, password = TEST_PASSWORD): Promise<string> {
  const response = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response.ok) throw new Error(`sign in ${email}: ${response.status}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

export interface Api {
  status: number;
  rows: Record<string, unknown>[];
  /** Exact row count the server reports for the query (what RLS lets this caller see). */
  count: number | null;
}

/**
 * Call the REST API with the public key and, optionally, a user's token: exactly what any
 * browser can do. `token` undefined means not signed in.
 */
export async function api(
  method: 'GET' | 'PATCH' | 'POST' | 'DELETE',
  table: string,
  query = '',
  token?: string,
  body?: unknown
): Promise<Api> {
  const response = await fetch(`${url}/rest/v1/${table}?${query}`, {
    method,
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token ?? anonKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation,count=exact',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let rows: Record<string, unknown>[] = [];
  try {
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed) ? parsed : [];
  } catch {
    /* an error body is not a row */
  }
  const range = response.headers.get('content-range');
  const count = range && /\/(\d+)$/.test(range) ? Number(range.split('/')[1]) : null;
  return { status: response.status, rows, count };
}

/** An inventory item's id by SKU, read with the service role (for tests aiming at another business). */
export async function readItemIdBySku(sku: string): Promise<string> {
  const rows = await rest<{ id: string }[]>(
    'GET',
    'inventory_items',
    `select=id&sku=eq.${encodeURIComponent(sku)}`
  );
  if (!rows[0]) throw new Error(`No inventory item with SKU ${sku}`);
  return rows[0].id;
}

/** Call a database function over the REST API, as anyone with the public key could. */
export async function rpc(
  fn: string,
  args: Record<string, unknown>,
  token?: string
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token ?? anonKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep the text */
  }
  return { status: response.status, body };
}

// ─── Transactions (for tests that leave one out of the reports and put it back) ─────────────────

export interface TxnState {
  id: string;
  status: string;
  excluded_reason: string | null;
  metadata: Record<string, unknown>;
}

export async function readTxn(id: string): Promise<TxnState> {
  const rows = await rest<TxnState[]>(
    'GET',
    'financial_transactions',
    `select=id,status,excluded_reason,metadata&id=eq.${id}`
  );
  if (!rows[0]) throw new Error(`No transaction ${id}`);
  return rows[0];
}

export async function restoreTxn(state: TxnState): Promise<void> {
  await rest('PATCH', 'financial_transactions', `id=eq.${state.id}`, {
    status: state.status,
    excluded_reason: state.excluded_reason,
    metadata: state.metadata,
  });
}

/** Ids of transactions (newest first) whose description matches, read with the service role. */
export async function findTxnIds(description: string, limit = 5): Promise<string[]> {
  const rows = await rest<{ id: string }[]>(
    'GET',
    'financial_transactions',
    `select=id&description=eq.${encodeURIComponent(description)}&order=occurred_at.desc&limit=${limit}`
  );
  return rows.map(r => r.id);
}

// ─── Tax (periods, adjustments and company details a test may change) ───────────────────────────

export interface TaxSnapshot {
  periods: { id: string; status: string; filed_at: string | null }[];
  adjustmentIds: string[];
  entity: {
    id: string;
    company_number: string | null;
    tax_reference: string | null;
    vat_registered: boolean | null;
    vat_number: string | null;
  };
}

export async function snapshotTax(entityName: string): Promise<TaxSnapshot> {
  const [periods, adjustments, entities] = await Promise.all([
    rest<TaxSnapshot['periods']>('GET', 'accounting_periods', 'select=id,status,filed_at'),
    rest<{ id: string }[]>('GET', 'tax_adjustments', 'select=id'),
    rest<TaxSnapshot['entity'][]>(
      'GET',
      'entities',
      `select=id,company_number,tax_reference,vat_registered,vat_number&name=eq.${encodeURIComponent(entityName)}`
    ),
  ]);
  return { periods, adjustmentIds: adjustments.map(a => a.id), entity: entities[0] };
}

export async function restoreTax(before: TaxSnapshot): Promise<void> {
  const keep = new Set(before.adjustmentIds);
  const now = await rest<{ id: string }[]>('GET', 'tax_adjustments', 'select=id');
  for (const row of now) {
    if (!keep.has(row.id)) await rest('DELETE', 'tax_adjustments', `id=eq.${row.id}`);
  }
  for (const p of before.periods) {
    await rest('PATCH', 'accounting_periods', `id=eq.${p.id}`, {
      status: p.status,
      filed_at: p.filed_at,
    });
  }
  const { id, ...fields } = before.entity;
  await rest('PATCH', 'entities', `id=eq.${id}`, fields);
}

/** Read the live tax data the way the app does, for checking what a test wrote. */
export async function readAdjustments(): Promise<
  { id: string; direction: string; amount: number; source: string; description: string }[]
> {
  return rest(
    'GET',
    'tax_adjustments',
    'select=id,direction,amount,source,description&source=eq.manual'
  );
}

export async function readPeriod(label: string) {
  const rows = await rest<{ id: string; status: string }[]>(
    'GET',
    'accounting_periods',
    `select=id,status&label=eq.${encodeURIComponent(label)}`
  );
  return rows[0];
}

export async function readEntityTax(id: string) {
  const rows = await rest<TaxSnapshot['entity'][]>(
    'GET',
    'entities',
    `select=id,company_number,tax_reference,vat_registered,vat_number&id=eq.${id}`
  );
  return rows[0];
}

// ─── Journals (for tests that write, post and reverse journals) ────────────────────────────────

export interface JournalSnapshot {
  journals: { id: string; status: string; posted_at: string | null }[];
  lines: { id: string; account_id: string }[];
}

export async function snapshotJournals(): Promise<JournalSnapshot> {
  const [journals, lines] = await Promise.all([
    rest<JournalSnapshot['journals']>('GET', 'journals', 'select=id,status,posted_at&limit=5000'),
    rest<JournalSnapshot['lines']>('GET', 'journal_line_items', 'select=id,account_id&limit=20000'),
  ]);
  return { journals, lines };
}

/** Put every changed journal and line back, and remove journals a test wrote. */
export async function restoreJournals(before: JournalSnapshot): Promise<void> {
  const now = await snapshotJournals();
  const was = new Map(before.journals.map(j => [j.id, j]));
  for (const j of now.journals) {
    const original = was.get(j.id);
    if (!original) {
      await rest('DELETE', 'journal_line_items', `journal_id=eq.${j.id}`);
      await rest('DELETE', 'journals', `id=eq.${j.id}`);
    } else if (original.status !== j.status || original.posted_at !== j.posted_at) {
      await rest('PATCH', 'journals', `id=eq.${j.id}`, {
        status: original.status,
        posted_at: original.posted_at,
      });
    }
  }
  const lineWas = new Map(before.lines.map(l => [l.id, l.account_id]));
  for (const l of now.lines) {
    if (lineWas.has(l.id) && lineWas.get(l.id) !== l.account_id) {
      await rest('PATCH', 'journal_line_items', `id=eq.${l.id}`, { account_id: lineWas.get(l.id) });
    }
  }
}

/** The journals of the payment matched to an invoice, live ones first (for splits). */
export async function readPaymentJournals(invoiceNumber: string) {
  const [invoice] = await rest<{ id: string }[]>(
    'GET',
    'invoices',
    `select=id&invoice_number=eq.${encodeURIComponent(invoiceNumber)}`
  );
  const [link] = await rest<{ financial_transaction_id: string }[]>(
    'GET',
    'invoice_payments',
    `select=financial_transaction_id&invoice_id=eq.${invoice.id}`
  );
  const journals = await rest<{ id: string; journal_type: string; status: string }[]>(
    'GET',
    'journals',
    `select=id,journal_type,status&source_type=eq.financial_transaction&source_id=eq.${link.financial_transaction_id}`
  );
  return journals.sort((a, b) => Number(a.status === 'reversed') - Number(b.status === 'reversed'));
}

export async function readJournalsByDescription(description: string) {
  return rest<{ id: string; status: string; source_type: string | null }[]>(
    'GET',
    'journals',
    `select=id,status,source_type&description=eq.${encodeURIComponent(description)}`
  );
}

export async function readJournalByDescription(description: string) {
  return (await readJournalsByDescription(description))[0];
}

// ─── Payment matching (an invoice's bank payment) ──────────────────────────────────────────────

export interface BorrowedTxn {
  id: string;
  restore: () => Promise<void>;
}

/**
 * Make an unmatched bank transaction of the given direction look like the payment for an invoice
 * (its amount and counterparty), and hand back how to put it back as it was.
 */
export async function borrowTransaction(
  direction: 'in' | 'out',
  amount: number,
  counterparty: string
): Promise<BorrowedTxn> {
  const rows = await rest<
    {
      id: string;
      amount: number;
      base_amount: number;
      counterparty_name: string | null;
      metadata: Record<string, unknown> | null;
    }[]
  >(
    'GET',
    'financial_transactions',
    `select=id,amount,base_amount,counterparty_name,metadata&direction=eq.${direction}&excluded_reason=is.null&external_transaction_id=like.e2e-txn-*&order=external_transaction_id.desc&limit=40`
  );
  const links = await rest<{ financial_transaction_id: string }[]>(
    'GET',
    'invoice_payments',
    `select=financial_transaction_id&financial_transaction_id=in.(${rows.map(r => r.id).join(',')})`
  );
  const linked = new Set(links.map(l => l.financial_transaction_id));
  const row = rows.find(r => !r.metadata?.invoice_id && !linked.has(r.id));
  if (!row) throw new Error('No unmatched transaction to borrow');
  await rest('PATCH', 'financial_transactions', `id=eq.${row.id}`, {
    amount,
    base_amount: amount,
    counterparty_name: counterparty,
  });
  return {
    id: row.id,
    restore: async () => {
      // A match the test left behind would make the transaction look taken next time.
      await rest('DELETE', 'invoice_payments', `financial_transaction_id=eq.${row.id}`);
      await rest('PATCH', 'financial_transactions', `id=eq.${row.id}`, {
        amount: row.amount,
        base_amount: row.base_amount,
        counterparty_name: row.counterparty_name,
        metadata: row.metadata ?? {},
      });
    },
  };
}

/** The number of the invoice this transaction is matched to as its payment, if any. */
export async function readTxnInvoiceId(id: string): Promise<string | undefined> {
  const rows = await rest<{ invoices: { invoice_number: string } | null }[]>(
    'GET',
    'invoice_payments',
    `select=invoices(invoice_number)&financial_transaction_id=eq.${id}`
  );
  return rows[0]?.invoices?.invoice_number;
}

// ─── Collections (for tests that create, edit and remove them) ─────────────────────────────────

const COLLECTION_TABLES = [
  // Children first, so deleting what a test added never trips a foreign key.
  'collection_partner_payments',
  'collection_partner_report_lines',
  'collection_partner_reports',
  'collection_partner_stock',
  'sales_partners',
  'collection_plan_lines',
  'collection_plan_costs',
  'collection_plans',
  'collection_costs',
  'collection_products',
  'collections',
] as const;

type Row = Record<string, unknown> & { id: string };
export type CollectionSnapshot = Record<(typeof COLLECTION_TABLES)[number], Row[]>;

export async function snapshotCollections(): Promise<CollectionSnapshot> {
  const entries = await Promise.all(
    COLLECTION_TABLES.map(
      async t => [t, await rest<Row[]>('GET', t, 'select=*&limit=5000')] as const
    )
  );
  return Object.fromEntries(entries) as CollectionSnapshot;
}

/** Remove what a test added, put back anything it removed, and restore every row it changed. */
export async function restoreCollections(before: CollectionSnapshot): Promise<void> {
  // Cost entries first: a report with one in the books cannot be deleted.
  await rest('DELETE', 'journals', 'source_type=eq.partner_report_cogs');
  // Delete additions children first, so a foreign key never trips.
  for (const table of COLLECTION_TABLES) {
    const now = await rest<Row[]>('GET', table, 'select=id&limit=5000');
    const had = new Set(before[table].map(r => r.id));
    for (const row of now) if (!had.has(row.id)) await rest('DELETE', table, `id=eq.${row.id}`);
  }
  // Re-insert removals and restore changes, parents first.
  for (const table of [...COLLECTION_TABLES].reverse()) {
    const now = new Map(
      (await rest<Row[]>('GET', table, 'select=*&limit=5000')).map(r => [r.id, r])
    );
    for (const original of before[table]) {
      const row = now.get(original.id);
      if (!row) {
        await rest('POST', table, '', original);
      } else if (JSON.stringify(original) !== JSON.stringify(row)) {
        const { id, ...fields } = original;
        await rest('PATCH', table, `id=eq.${id}`, fields);
      }
    }
  }
}

export async function readCollectionByName(name: string) {
  const rows = await rest<{ id: string; name: string; status: string; slug: string }[]>(
    'GET',
    'collections',
    `select=id,name,status,slug&name=eq.${encodeURIComponent(name)}`
  );
  return rows[0];
}

/** A plan line by its working name, with its stored size split. */
export async function readPlanLineByName(name: string) {
  const rows = await rest<
    {
      product_name: string;
      planned_quantity: number;
      size_quantities: { size: string; quantity: number }[] | null;
    }[]
  >(
    'GET',
    'collection_plan_lines',
    `select=product_name,planned_quantity,size_quantities&product_name=eq.${encodeURIComponent(name)}`
  );
  return rows[0];
}

/** A collection's linked costs as the pages count them (the collection_cost_amounts view). */
export async function readCollectionCosts(collectionId: string) {
  return rest<
    {
      financial_transaction_id: string;
      allocated_amount: number | null;
      amount: number;
      transaction_amount: number;
    }[]
  >(
    'GET',
    'collection_cost_amounts',
    `select=financial_transaction_id,allocated_amount,amount,transaction_amount&collection_id=eq.${collectionId}`
  );
}

export async function countRows(table: string, query: string): Promise<number> {
  return (await rest<unknown[]>('GET', table, `select=id&${query}`)).length;
}

// ─── Sign-up (a user and business a test creates, then removes) ────────────────────────────────

/** Remove a business by name and the auth user with this email, whatever the test got up to. */
export async function deleteSignupUser(email: string, businessName: string): Promise<void> {
  await rest('DELETE', 'entities', `name=eq.${encodeURIComponent(businessName)}`);
  const list = await fetch(`${url}/auth/v1/admin/users?per_page=200`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  const body = (await list.json()) as { users?: { id: string; email: string }[] };
  for (const u of body.users ?? []) {
    if (u.email === email) {
      await fetch(`${url}/auth/v1/admin/users/${u.id}`, {
        method: 'DELETE',
        headers: { apikey: key, Authorization: `Bearer ${key}` },
      });
    }
  }
}

export async function readEntityByName(name: string) {
  const rows = await rest<
    {
      id: string;
      industry: string | null;
      country: string | null;
      employee_count: string | null;
      onboarding_completed: boolean;
    }[]
  >(
    'GET',
    'entities',
    `select=id,industry,country,employee_count,onboarding_completed&name=eq.${encodeURIComponent(name)}`
  );
  return rows[0];
}

// ─── Account (the profile, business details and password a test may change) ─────────────────────

export interface AccountSnapshot {
  entity: {
    id: string;
    name: string;
    industry: string | null;
    employee_count: string | null;
    website: string | null;
    description: string | null;
  };
  userId: string;
  metadata: Record<string, unknown>;
}

async function adminUsers(): Promise<
  { id: string; email: string; user_metadata: Record<string, unknown> }[]
> {
  const res = await fetch(`${url}/auth/v1/admin/users?per_page=200`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  return ((await res.json()) as { users: never[] }).users;
}

export async function snapshotAccount(
  email: string,
  businessName: string
): Promise<AccountSnapshot> {
  const [entities, users] = await Promise.all([
    rest<AccountSnapshot['entity'][]>(
      'GET',
      'entities',
      `select=id,name,industry,employee_count,website,description&name=eq.${encodeURIComponent(businessName)}`
    ),
    adminUsers(),
  ]);
  const user = users.find(u => u.email === email)!;
  return { entity: entities[0], userId: user.id, metadata: user.user_metadata };
}

/** Put the business and the user's metadata back as they were. (Never touches the password: that would sign every session out.) */
export async function restoreAccount(before: AccountSnapshot): Promise<void> {
  const { id, ...fields } = before.entity;
  await rest('PATCH', 'entities', `id=eq.${id}`, fields);
  await fetch(`${url}/auth/v1/admin/users/${before.userId}`, {
    method: 'PUT',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_metadata: before.metadata }),
  });
}

export async function readUserMetadata(email: string) {
  return (await adminUsers()).find(u => u.email === email)?.user_metadata ?? {};
}

/** A confirmed user with no business, for tests that change a password (the seeded user's must stay put). */
export async function createThrowawayUser(email: string, password: string): Promise<string> {
  const res = await fetch(`${url}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!res.ok) throw new Error(`create user: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

// ─── Assistant feedback (thumbs up and down; the review queue) ──────────────────────────────────

/** Ratings written by the panel in a test: the stand-in agent's thread ids start "thread-". */
export async function feedbackRows(): Promise<Record<string, unknown>[]> {
  return rest('GET', 'assistant_feedback', 'select=*&thread_id=like.thread-*');
}

export async function deleteTestFeedback(): Promise<void> {
  await rest('DELETE', 'assistant_feedback', 'thread_id=like.thread-*');
}

export async function insertFeedback(row: Record<string, unknown>): Promise<void> {
  await rest('POST', 'assistant_feedback', '', row);
}

// ─── Transactions ─────────────────────────────────────────────────────

/** The external id of the move addInternalMove writes, so removeInternalMove can find it. */
export const INTERNAL_MOVE_ID = 'e2e-internal-move';

/**
 * A move between the seeded business's two bank accounts, stored as the sync stores one:
 * excluded, flagged internal, with both legs. The newest transaction, so it is the first row.
 */
export async function addInternalMove(amount: number): Promise<string> {
  const accounts = await rest<{ id: string; entity_id: string; external_account_id: string }[]>(
    'GET',
    'bank_accounts',
    'select=id,entity_id,external_account_id&external_account_id=in.(e2e-bank-1,e2e-bank-2)'
  );
  const from = accounts.find(a => a.external_account_id === 'e2e-bank-2');
  const to = accounts.find(a => a.external_account_id === 'e2e-bank-1');
  if (!from || !to) throw new Error('The seeded bank accounts are missing');
  await removeInternalMove();
  const [row] = await rest<{ id: string }[]>('POST', 'financial_transactions', '', {
    entity_id: from.entity_id,
    bank_account_id: from.id,
    source: 'revolut',
    external_transaction_id: INTERNAL_MOVE_ID,
    transaction_type: 'transfer',
    amount,
    base_amount: amount,
    currency_code: 'GBP',
    base_currency_code: 'GBP',
    direction: 'out',
    occurred_at: new Date().toISOString(),
    description: 'Merchant payout to an internal account',
    status: 'excluded',
    excluded_reason: 'Moved between your own Revolut accounts',
    metadata: {
      state: 'completed',
      internal_move: true,
      legs: [
        { account_id: 'e2e-bank-2', amount: -amount, currency: 'GBP' },
        { account_id: 'e2e-bank-1', amount, currency: 'GBP' },
      ],
    },
  });
  return row.id;
}

/** The external id of the merchant payment addMerchantPayment writes. */
export const MERCHANT_PAYMENT_ID = 'e2e-merchant-payment';

/** A Revolut merchant payment with the fee Revolut kept, as the sync stores one. */
export async function addMerchantPayment(amount: number, fee: number): Promise<string> {
  const [account] = await rest<{ id: string; entity_id: string }[]>(
    'GET',
    'bank_accounts',
    'select=id,entity_id&external_account_id=eq.e2e-bank-1'
  );
  if (!account) throw new Error('The seeded bank account is missing');
  await removeInternalMove();
  const [row] = await rest<{ id: string }[]>('POST', 'financial_transactions', '', {
    entity_id: account.entity_id,
    bank_account_id: account.id,
    source: 'revolut',
    external_transaction_id: MERCHANT_PAYMENT_ID,
    transaction_type: 'reserve_release',
    amount,
    base_amount: amount,
    currency_code: 'GBP',
    base_currency_code: 'GBP',
    direction: 'in',
    occurred_at: new Date().toISOString(),
    description: 'Merchant payment',
    status: 'pending',
    metadata: { state: 'completed', fee, fee_currency: 'GBP' },
  });
  return row.id;
}

/** Removes what addInternalMove and addMerchantPayment wrote. */
export async function removeInternalMove(): Promise<void> {
  await rest(
    'DELETE',
    'financial_transactions',
    `external_transaction_id=in.(${INTERNAL_MOVE_ID},${MERCHANT_PAYMENT_ID})`
  );
}

/** Every notification's read state, to put back after a test that marks some read. */
export async function snapshotNotificationReads(): Promise<
  { id: string; read_at: string | null }[]
> {
  return rest<{ id: string; read_at: string | null }[]>(
    'GET',
    'notifications',
    'select=id,read_at&order=id'
  );
}

export async function restoreNotificationReads(
  before: { id: string; read_at: string | null }[]
): Promise<void> {
  for (const row of before) {
    await rest('PATCH', 'notifications', `id=eq.${row.id}`, { read_at: row.read_at });
  }
}
