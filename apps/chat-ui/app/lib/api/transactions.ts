/**
 * Transactions API Client
 *
 * Client-side service for financial transaction search, detail fetch, and update.
 * Reads go to this app's /api/transactions route, which reads Supabase as the signed-in user
 * (transactions.server.ts). An update can reverse or recreate a journal, so it goes to the
 * AI Agent backend (FastAPI).
 */

import { getApiBaseUrl } from './base-url';
import { agentFetch } from './agent-auth';

// ============================================================================
// Types
// ============================================================================

export type TransactionSource = 'revolut' | 'paypal';
export type TransactionDirection = 'in' | 'out';
export type TransactionType =
  | 'payment'
  | 'transfer'
  | 'expense'
  | 'fee'
  | 'fx_conversion'
  | 'refund'
  | 'funding'
  | 'payout'
  | 'reserve_hold'
  | 'reserve_release'
  | 'other';

export interface FinancialTransaction {
  id: string;
  entity_id: string;
  source: TransactionSource;
  external_transaction_id: string;
  amount: number;
  currency_code: string;
  // GBP equivalent, computed at normalization time from the FX rate in
  // effect when the transaction occurred. Populated for every transaction,
  // including ones already in GBP (where it equals `amount`).
  base_amount: number | null;
  base_currency_code: string | null;
  fx_rate: number | null;
  direction: TransactionDirection;
  transaction_type: TransactionType;
  occurred_at: string;
  description: string | null;
  counterparty_name: string | null;
  status: string | null;
  excluded_reason: string | null;
  journalised_at: string | null;
  metadata: Record<string, unknown> | null;
}

export interface JournalLineItemWithAccount {
  id: string;
  journal_id: string;
  account_id: string;
  account_number: string | null;
  account_name: string | null;
  account_type: string | null;
  debit: number;
  credit: number;
  currency: string;
  description: string | null;
  effective_date: string | null;
}

export interface TransactionJournal {
  id: string;
  entity_id: string;
  journal_date: string;
  journal_type: string;
  description: string | null;
  source_type: string;
  source_id: string;
  status: 'draft' | 'posted' | 'reversed';
  posted_at: string | null;
  reversed_by_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  line_items?: JournalLineItemWithAccount[];
}

export interface ListTransactionsParams {
  search?: string;
  source?: string;
  direction?: string;
  transactionType?: string;
  txnStatus?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}

export interface ListTransactionsResponse {
  entity_id: string;
  transactions: FinancialTransaction[];
  total_count: number;
  page: number;
  page_size: number;
  total_pages: number;
}

/** A file kept with a transaction, such as a Revolut receipt. Opened via attachmentUrl(). */
export interface TransactionAttachment {
  id: string;
  source: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
}

/** One side of a move between the business's own accounts (metadata.legs). */
export interface MoveSide {
  account_id: string;
  /** Negative for the account the money left. */
  amount: number;
  currency: string;
  /** The synced account's name, or null when Revolut does not list it (a merchant account). */
  name: string | null;
}

export interface TransactionDetailResponse {
  transaction: FinancialTransaction;
  journal: TransactionJournal | null;
  /** Absent from responses that predate attachments (the e2e stand-in); treat as none. */
  attachments?: TransactionAttachment[];
  /** For an internal move: where the money went from and to. Absent otherwise. */
  moved?: MoveSide[];
}

export interface UpdateTransactionPayload {
  description?: string;
  counterparty_name?: string;
  account_code?: string;
  expense_category?: string;
  excluded_reason?: string;
  re_journal?: boolean;
}

export interface UpdateTransactionResponse {
  transaction: FinancialTransaction;
  /**
   * 'recreated': a draft journal rewritten in place on the new account (nothing to reverse).
   * 'created': there was no live journal, so choosing an account journaled it there.
   */
  journal_action:
    'none' | 'reversed' | 'reversed_and_recreated' | 'reversed_only' | 'recreated' | 'created';
  new_journal: TransactionJournal | null;
  re_journal_needed: boolean;
}

// ============================================================================
// API Functions
// ============================================================================

/** The route's error message, or the response text if the body is not its JSON. */
async function failure(response: Response, what: string): Promise<Error> {
  const text = await response.text();
  let message = text;
  try {
    message = (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    /* not JSON: keep the text */
  }
  return new Error(`Failed to ${what}: ${message}`);
}

export async function listTransactions(
  params: ListTransactionsParams
): Promise<ListTransactionsResponse> {
  const query = new URLSearchParams();

  if (params.search) query.set('search', params.search);
  if (params.source) query.set('source', params.source);
  if (params.direction) query.set('direction', params.direction);
  if (params.transactionType) query.set('transaction_type', params.transactionType);
  if (params.txnStatus) query.set('txn_status', params.txnStatus);
  if (params.dateFrom) query.set('date_from', params.dateFrom);
  if (params.dateTo) query.set('date_to', params.dateTo);
  if (params.page) query.set('page', String(params.page));
  if (params.pageSize) query.set('page_size', String(params.pageSize));

  const response = await fetch(`/api/transactions?${query}`);
  if (!response.ok) throw await failure(response, 'list transactions');
  return response.json();
}

/** Opens the file: the route checks it is the user's, then redirects to a short-lived link. */
export const attachmentUrl = (attachmentId: string): string =>
  `/api/transactions?${new URLSearchParams({ attachment: attachmentId })}`;

export async function getTransaction(transactionId: string): Promise<TransactionDetailResponse> {
  const query = new URLSearchParams({ id: transactionId });
  const response = await fetch(`/api/transactions?${query}`);
  if (!response.ok) throw await failure(response, 'fetch transaction');
  return response.json();
}

export async function updateTransaction(
  entityId: string,
  transactionId: string,
  payload: UpdateTransactionPayload
): Promise<UpdateTransactionResponse> {
  const baseUrl = getApiBaseUrl();
  const query = new URLSearchParams({ entity_id: entityId });
  const response = await agentFetch(
    `${baseUrl}/accounting/transactions/${transactionId}?${query}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  if (!response.ok) {
    // The agent's reason, e.g. why a journal could not be moved to the chosen account.
    const text = await response.text();
    let message = text;
    try {
      message = (JSON.parse(text) as { detail?: string }).detail ?? text;
    } catch {
      /* not JSON: keep the text */
    }
    throw new Error(message);
  }
  return response.json();
}
