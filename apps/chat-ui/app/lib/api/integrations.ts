/**
 * Integrations API Service
 *
 * Server-side operations for managing external integrations:
 * - List integrations and their sync status
 * - Trigger sync operations
 * - Get sync statistics
 */

import { getApiBaseUrl } from './base-url';
import { agentFetch } from './agent-auth';

// Integration summary from the API
export interface IntegrationSummary {
  id: string;
  provider: string;
  display_name: string | null;
  external_account_id: string;
  entity_id: string | null;
  sync_status: 'idle' | 'syncing' | 'error' | 'completed';
  sync_error: string | null;
  last_synced_at: string | null;
  entity_name: string | null;
  stats: Record<string, number> | null;
  api_key_status: 'pending' | 'valid' | 'invalid' | 'expired';
  api_key_last_validated_at: string | null;
  api_key_error: string | null;
  failed_events_count: number;
  uncategorized_transactions_count: number;
  // Per-endpoint incremental sync watermark, keyed by endpoint name.
  // Absent/undefined for an endpoint means it has never completed a sync.
  endpoint_sync_state: Record<
    string,
    {
      last_synced_at: string | null;
      last_run_status: 'completed' | 'error' | null;
      last_run_error: string | null;
    }
  > | null;
  /**
   * Revolut only: the Merchant key that syncs the invoices sent from Revolut (the
   * payment_requests endpoint). The agent keeps it as its own row; null until one is added.
   */
  merchant?: MerchantKey | null;
  /** When it was hidden on the Integrations page; null when shown. A hidden one still syncs. */
  hidden_at?: string | null;
  /** How it signs in: a pasted key or token, or the provider's own sign-in (renews itself). */
  auth_method?: 'key' | 'oauth';
}

export interface MerchantKey {
  source_id: string;
  api_key_status: 'pending' | 'valid' | 'invalid' | 'expired';
  api_key_last_validated_at: string | null;
  api_key_error: string | null;
}

export interface SaveMerchantKeyResponse {
  source_id: string;
  status: 'valid' | 'invalid';
  message: string;
}

// Sync trigger response
export interface TriggerSyncResponse {
  source_id: string;
  status: string;
  message: string;
  event_ids: string[];
}

// Normalization trigger response
export interface TriggerNormalizeResponse {
  source_id: string;
  status: string;
  mode: 'hard' | 'soft';
  message: string;
  event_ids: string[];
}

// API key validation response
export interface ValidateApiKeyResponse {
  source_id: string;
  status: 'valid' | 'invalid';
  message: string;
  provider: string;
}

// API key update response
export interface UpdateApiKeyResponse {
  source_id: string;
  status: string;
  message: string;
}

// External source (full details)
export interface ExternalSource {
  id: string;
  entity_id: string | null;
  provider: string;
  external_account_id: string;
  display_name: string | null;
  sync_status: string;
  sync_error: string | null;
  last_synced_at: string | null;
  sync_cursor: string | null;
  created_at: string;
  updated_at: string;
}

// Create external source request
export interface CreateExternalSourceRequest {
  entity_id: string;
  provider: string;
  external_account_id: string;
  display_name?: string;
  api_key: string;
}

/**
 * Fetch the list of all integrations with their status
 *
 * @param entityId - Optional entity ID to filter by user's company
 */
/**
 * The agent could not give the list. `reason`: it did not answer in time (`timeout`), the request
 * never got an answer (`unreachable`), or it answered with an error (`refused`, with `status`).
 */
export class AgentUnavailableError extends Error {
  constructor(
    readonly reason: 'timeout' | 'unreachable' | 'refused',
    readonly status?: number
  ) {
    super(reason === 'refused' ? `The agent answered ${status}` : `The agent is ${reason}`);
    this.name = 'AgentUnavailableError';
  }
}

/** Long enough for the free Render service to wake (about a minute), not for ever. */
export const SUMMARY_TIMEOUT_MS = 90_000;

/**
 * The business's integrations. Throws `AgentUnavailableError` rather than returning an empty list,
 * so the page can tell "nothing connected" from "the server did not answer".
 */
export async function getIntegrationsSummary(entityId?: string): Promise<IntegrationSummary[]> {
  const baseUrl = getApiBaseUrl();
  const params = entityId ? `?entity_id=${entityId}` : '';

  let response: Response;
  try {
    response = await agentFetch(`${baseUrl}/integrations/summary${params}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
    });
  } catch (error) {
    // A server that is down or still starting fails the browser's CORS preflight (the host's own
    // error reply has no CORS headers), so all the browser reports is "Failed to fetch".
    const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
    throw new AgentUnavailableError(timedOut ? 'timeout' : 'unreachable');
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    console.error('Failed to fetch integrations:', response.status, errorText);
    throw new AgentUnavailableError('refused', response.status);
  }

  return await response.json();
}

/**
 * Trigger a sync for an integration
 *
 * @param sourceId - The external source ID to sync
 * @param endpoint - Optional specific endpoint to sync (e.g., 'products', 'orders')
 * @param includeDrafts - Shopify only: also sync draft products (left out by default)
 */
export async function triggerSync(
  sourceId: string,
  endpoint?: string,
  forceFull?: boolean,
  includeDrafts?: boolean
): Promise<TriggerSyncResponse | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      // force_full=false (default) fetches only records updated since each
      // endpoint's last successful sync; true re-fetches full history.
      body: JSON.stringify({
        endpoint,
        force_full: forceFull ?? false,
        include_drafts: includeDrafts ?? false,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to trigger sync:', response.status, errorText);
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(errorText);
        detail = parsed.detail || detail;
      } catch {
        /* not JSON: keep the HTTP status as the message */
      }
      throw new Error(detail);
    }

    return await response.json();
  } catch (error) {
    console.error('Error triggering sync:', error);
    throw error;
  }
}

/**
 * Create a new external source connection
 */
export async function createExternalSource(
  request: CreateExternalSourceRequest
): Promise<ExternalSource | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to create external source:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error creating external source:', error);
    return null;
  }
}

/**
 * The link behind "Connect with Zoho" on the Integrations page.
 *
 * Unlike every other provider, Zoho Calendar isn't connected by submitting
 * a form to createExternalSource — it needs real user-consent OAuth. A link
 * can't carry the user's token, so it points at the app's own route, which asks
 * the agent (as the user) for the consent URL and redirects to it. The agent
 * builds the actual authorize URL (scopes, client_id, signed state).
 */
export const ZOHO_CALENDAR_CONNECT_PATH = '/api/integrations/zoho/connect';

/**
 * Revolut Business sign-in. The connect route takes `client_id` plus either `source_id` (sign an
 * existing Revolut integration in, keeping its data) or `account` and `name` (a new one), asks
 * the agent as the user for the consent URL, and redirects to Revolut. Revolut comes back to the
 * callback route, which finishes the sign-in as the user. The certificate route downloads the
 * public certificate the business uploads in Revolut.
 */
export const REVOLUT_CONNECT_PATH = '/api/integrations/revolut/connect';
export const REVOLUT_CERTIFICATE_PATH = '/api/integrations/revolut/certificate';

export interface RevolutSetup {
  /** False when this server has no Revolut key, so the sign-in is not offered. */
  configured: boolean;
  /** The redirect URI to save in Revolut Business beside the certificate. */
  redirect_uri: string | null;
}

/** Whether Revolut sign-in is offered, and the redirect URI to give Revolut. */
export async function getRevolutSetup(): Promise<RevolutSetup | null> {
  try {
    const response = await agentFetch(`${getApiBaseUrl()}/oauth/revolut/setup`);
    if (!response.ok) return null;
    return (await response.json()) as RevolutSetup;
  } catch {
    return null;
  }
}

/**
 * Validate the API key for an integration
 *
 * Tests the API key by making a request to the provider's API.
 * Updates the api_key_status in the database.
 *
 * @param sourceId - The external source ID to validate
 */
export async function validateApiKey(sourceId: string): Promise<ValidateApiKeyResponse | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/validate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to validate API key:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error validating API key:', error);
    return null;
  }
}

/**
 * Update the API key for an integration
 *
 * Stores the new key securely in Vault and resets validation status.
 *
 * @param sourceId - The external source ID to update
 * @param apiKey - The new API key
 */
export async function updateApiKey(
  sourceId: string,
  apiKey: string
): Promise<UpdateApiKeyResponse | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/api-key`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ api_key: apiKey }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to update API key:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error updating API key:', error);
    return null;
  }
}

/**
 * Add or replace the Revolut Merchant key of a Revolut integration. The agent stores it in
 * Vault and checks it straight away, so the response says whether Revolut accepted it.
 *
 * @param sourceId - The Revolut integration's source ID
 * @param apiKey - The Merchant secret key
 */
export async function saveMerchantKey(
  sourceId: string,
  apiKey: string
): Promise<SaveMerchantKeyResponse | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/merchant-key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey }),
    });

    if (!response.ok) {
      console.error('Failed to save Merchant key:', response.status, await response.text());
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error saving Merchant key:', error);
    return null;
  }
}

/** Remove a Revolut integration's Merchant key. Invoices already synced stay. */
export async function removeMerchantKey(sourceId: string): Promise<boolean> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/merchant-key`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      console.error('Failed to remove Merchant key:', response.status, await response.text());
    }
    return response.ok;
  } catch (error) {
    console.error('Error removing Merchant key:', error);
    return false;
  }
}

/**
 * Trigger normalization for a source (the "Load Data" action)
 *
 * Processes synced raw events into canonical models (customers, orders, products, etc.)
 * Progress is streamed via Inngest Realtime on the normalization channel.
 *
 * @param sourceId - The external source ID to normalize
 * @param mode - 'soft' (default, only pending) or 'hard' (reset everything and reprocess)
 * @param batchSize - Number of events per batch (default 100)
 */
export async function triggerNormalization(
  sourceId: string,
  mode: 'hard' | 'soft' = 'soft',
  batchSize: number = 100
): Promise<TriggerNormalizeResponse | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/normalize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode, batch_size: batchSize }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to trigger normalization:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error triggering normalization:', error);
    return null;
  }
}

/**
 * Trigger reprocessing of failed events for a source
 *
 * @param sourceId - Optional source ID to filter failed events
 * @param limit - Maximum number of failed events to reprocess (default 100)
 */
export async function reprocessFailedEvents(
  sourceId?: string,
  limit: number = 100
): Promise<{ status: string; message: string } | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const body = sourceId ? { source_id: sourceId, limit } : { limit };

    const response = await agentFetch(`${baseUrl}/normalization/reprocess-failed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to trigger reprocessing:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error triggering reprocessing:', error);
    return null;
  }
}

/**
 * Delete an external source and all associated data
 *
 * Cascades: raw events, Vault API key, source record.
 *
 * @param sourceId - The external source ID to delete
 */
export async function deleteExternalSource(
  sourceId: string
): Promise<{ source_id: string; status: string; events_deleted: number } | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Failed to delete external source:', response.status, errorText);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error deleting external source:', error);
    return null;
  }
}

/**
 * Hide an integration on the Integrations page, or show it again. Only the page changes: it
 * stays connected and keeps syncing. Returns the new hidden_at, or undefined on failure.
 */
export async function setIntegrationHidden(
  sourceId: string,
  hidden: boolean
): Promise<string | null | undefined> {
  const baseUrl = getApiBaseUrl();
  try {
    const response = await agentFetch(`${baseUrl}/integrations/sources/${sourceId}/hidden`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden }),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { hidden_at: string | null };
    return body.hidden_at;
  } catch (error) {
    console.error('Error hiding integration:', error);
    return undefined;
  }
}

// =============================================================================
// INCOMPLETE TRANSACTIONS
// =============================================================================

export interface IncompleteTransaction {
  id: string;
  source: string;
  external_transaction_id: string;
  transaction_type: string;
  amount: number;
  currency_code: string;
  direction: string;
  occurred_at: string;
  description: string | null;
  counterparty_name: string | null;
  metadata: Record<string, unknown> | null;
}

export interface IncompleteTransactionsResponse {
  transactions: IncompleteTransaction[];
  total_count: number;
}

export interface ChartOfAccountsEntry {
  id: string;
  account_number: string;
  name: string;
  account_type: string;
  normal_balance: string;
  is_header: boolean;
  department: string | null;
  tax_code: string | null;
  status: string;
}

export interface AISuggestion {
  transaction_id: string;
  suggested_account_number: string | null;
  suggested_expense_category: string | null;
  confidence: number;
  reasoning: string | null;
}

/**
 * Get incomplete transactions (missing chart_of_accounts assignment)
 */
export async function getIncompleteTransactions(
  sourceId?: string,
  limit: number = 50,
  offset: number = 0
): Promise<IncompleteTransactionsResponse | null> {
  const baseUrl = getApiBaseUrl();
  const params = new URLSearchParams();
  if (sourceId) params.set('source_id', sourceId);

  params.set('limit', limit.toString());
  params.set('offset', offset.toString());

  try {
    const response = await agentFetch(`${baseUrl}/integrations/transactions/incomplete?${params}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      console.error('Failed to fetch incomplete transactions:', response.status);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error fetching incomplete transactions:', error);
    return null;
  }
}

/**
 * Assign an account_number to a transaction (stored in metadata)
 */
export async function updateTransactionCategory(
  transactionId: string,
  accountNumber: string
): Promise<{ status: string } | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(
      `${baseUrl}/integrations/transactions/${transactionId}/category`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_number: accountNumber }),
      }
    );

    if (!response.ok) {
      console.error('Failed to update transaction category:', response.status);
      return null;
    }

    return await response.json();
  } catch (error) {
    console.error('Error updating transaction category:', error);
    return null;
  }
}

/**
 * Get AI-suggested categories for transactions
 */
export async function aiCategorizeTransactions(
  transactionIds: string[]
): Promise<AISuggestion[] | null> {
  const baseUrl = getApiBaseUrl();

  try {
    const response = await agentFetch(`${baseUrl}/integrations/transactions/ai-categorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction_ids: transactionIds }),
    });

    if (!response.ok) {
      console.error('Failed to get AI categories:', response.status);
      return null;
    }

    const data = await response.json();
    return data.suggestions;
  } catch (error) {
    console.error('Error getting AI categories:', error);
    return null;
  }
}

/**
 * Get chart of accounts entries
 */
export async function getChartOfAccounts(accountType?: string): Promise<ChartOfAccountsEntry[]> {
  const baseUrl = getApiBaseUrl();
  const params = new URLSearchParams();
  if (accountType) params.set('account_type', accountType);

  try {
    const response = await agentFetch(`${baseUrl}/integrations/chart-of-accounts?${params}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      console.error('Failed to fetch chart of accounts:', response.status);
      return [];
    }

    return await response.json();
  } catch (error) {
    console.error('Error fetching chart of accounts:', error);
    return [];
  }
}
