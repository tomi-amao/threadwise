"""API routes for accounting operations.

Provides endpoints for:
- Chart of accounts management
- Cross-provider duplicate detection
- Invoice matching
- Journal creation (accrual + settlement + expense + purchase + sale)
- Journal listing and reversal
- Invoice ingestion (AI extraction → contacts → invoices)
- Contacts management
"""

import asyncio
import logging
from typing import Any, Dict, List, Literal, Optional, cast
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from ...normalization.utils import extract_rows
from ...services import account_mapping as accts
from ...services import invoice_matching, invoice_split
from ...services.invoice_rules import VALID_STATUSES, InvoiceRuleError
from ...services.invoice_service import DuplicateInvoiceError, invoice_service
from ...services.journal_run_summary import JournalRunNotFound, summarize_journal_run
from ...services.journal_runs import journal_runs
from ...services.journal_service import JournalError, journal_service
from ...services.paypal_cleaning_service import paypal_cleaning_service
from ...services.reconciliation_service import reconciliation_service
from ..deps import entity_guard, owned_invoice, owned_journal, require_internal

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(entity_guard)])
# Machine-only routes (no business in the request) live on their own router.
internal_router = APIRouter(dependencies=[Depends(require_internal)])


# =============================================================================
# REQUEST/RESPONSE SCHEMAS
# =============================================================================


class SeedChartRequest(BaseModel):
    entity_id: str = Field(..., description="Entity ID to seed accounts for")


class AccrueRequest(BaseModel):
    entity_id: str
    payment_ids: Optional[List[str]] = Field(
        None,
        description="Specific payment IDs. If omitted, finds all un-accrued captured payments.",
    )


class ReverseJournalRequest(BaseModel):
    entity_id: str


class PostDraftJournalRequest(BaseModel):
    entity_id: str
    account_id: str = Field(
        ...,
        description="Chart of accounts UUID for the draft journal's miscategorised line",
    )


class DetectDuplicatesRequest(BaseModel):
    entity_id: str


class UpsertContactRequest(BaseModel):
    entity_id: str
    name: str
    contact_type: str = Field(..., description="'supplier', 'customer', or 'both'")
    company_name: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    address_line_1: Optional[str] = None
    city: Optional[str] = None
    country: Optional[str] = None
    tax_number: Optional[str] = None


class UpdateInvoiceStatusRequest(BaseModel):
    entity_id: str = Field(
        ...,
        description="Entity the invoice belongs to — resolves its chart of accounts",
    )
    status: str = Field(
        ...,
        description="New status: DRAFT, OPEN, PAID, PARTIALLY_PAID, OVERDUE, CANCELLED, VOID",
    )
    paid_outside_bank: Optional[Literal["cash", "paid_personally", "other"]] = Field(
        None,
        description="With PAID: paid with no bank transaction behind it, and how",
    )
    note: Optional[str] = Field(
        None, description="A note on a payment outside the bank"
    )


class ExpenseJournalRequest(BaseModel):
    entity_id: str
    transaction_ids: Optional[List[str]] = Field(
        None,
        description="Specific financial transaction IDs. If omitted, finds all un-journaled expense/fee transactions.",
    )


class GenerateAllJournalsRequest(BaseModel):
    entity_id: str = Field(..., description="Entity ID to generate journals for")
    scope: Optional[str] = Field(
        None,
        description="Which journals to create: 'payments', 'transactions', or omit for all",
    )


class CleanPayPalRequest(BaseModel):
    entity_id: str


class ReconcileInvoicesRequest(BaseModel):
    entity_id: str


# =============================================================================
# INVENTORY DISPOSAL (gifts and write-offs)
# =============================================================================


class RecordDisposalRequest(BaseModel):
    entity_id: str = Field(..., description="Entity the inventory item belongs to")
    inventory_item_id: str = Field(..., description="Inventory item being disposed of")
    disposal_type: str = Field(..., description="'GIFT' or 'WRITE_OFF'")
    quantity: float = Field(
        ..., gt=0, description="Units to dispose of, always positive"
    )


@router.post("/inventory/disposal")
async def record_inventory_disposal(request: RecordDisposalRequest):
    """Record a gift or write-off: one dated movement plus its journal.

    Each call adds a new, independently dated disposal — it does not set a
    running total. Call it once per gifting/write-off event.

        GIFT:      DEBIT 6011 Social Media & Influencer / CREDIT inventory
        WRITE_OFF: DEBIT 5070 COGS — Inventory Write-Downs / CREDIT inventory

    The journal is skipped (movement recorded, no ledger entry) for items with
    no cost, or when the resulting date falls before the restated-period
    cutoff.
    """
    if request.disposal_type not in ("GIFT", "WRITE_OFF"):
        raise HTTPException(
            status_code=400, detail="disposal_type must be GIFT or WRITE_OFF"
        )
    try:
        return await journal_service.record_inventory_disposal(
            entity_id=UUID(request.entity_id),
            inventory_item_id=UUID(request.inventory_item_id),
            disposal_type=request.disposal_type,
            quantity=request.quantity,
        )
    except JournalError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Error recording inventory disposal: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# CHART OF ACCOUNTS
# =============================================================================


@router.get("/chart-of-accounts")
async def get_chart_of_accounts(entity_id: str):
    """List all accounts in the chart of accounts for an entity."""
    try:
        accounts = await journal_service.get_chart_of_accounts(UUID(entity_id))
        return {"entity_id": entity_id, "accounts": accounts}
    except Exception as e:
        logger.error(f"Error fetching chart of accounts: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/chart-of-accounts/seed")
async def seed_chart_of_accounts(request: SeedChartRequest):
    """Seed the standard chart of accounts for an entity."""
    try:
        result = await journal_service.seed_chart_of_accounts(UUID(request.entity_id))
        return result
    except Exception as e:
        logger.error(f"Error seeding chart of accounts: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# LEDGER HEALTH
# =============================================================================


async def _fetch_clearing_top_entries(client, limit: int = 100) -> List[Dict[str, Any]]:
    """Individual posted journal lines against Merchant Clearing (1012),
    largest net amount first, enriched with an order reference where one can
    be derived — directly for order_refund-sourced lines (source_id already
    *is* the order id), and via payments.order_id for payment-sourced
    (accrual) lines. settlement/refund_settlement lines are sourced from a
    single financial_transaction that can represent many orders at once
    (a payout batch, or — for refund_settlement — the cash leg of one
    already-order-linked refund), so they're left keyed on the transaction
    rather than forced into a misleading one-order attribution.
    """
    acct_result = await asyncio.to_thread(
        lambda: client.table("chart_of_accounts")
        .select("id")
        .eq("account_number", "1012")
        .limit(1)
        .execute()
    )
    acct_rows = acct_result.data or []
    if not acct_rows:
        return []
    clearing_account_id = acct_rows[0]["id"]

    entries_result = await asyncio.to_thread(
        lambda: client.table("journal_line_items")
        .select(
            "debit, credit, description, "
            "journals!journal_id(id, journal_type, source_type, source_id, "
            "journal_date, status)"
        )
        .eq("account_id", clearing_account_id)
        .execute()
    )

    entries: List[Dict[str, Any]] = []
    for item in entries_result.data or []:
        j = item.pop("journals", None) or {}
        if j.get("status") != "posted":
            continue
        debit = float(item.get("debit") or 0)
        credit = float(item.get("credit") or 0)
        entries.append(
            {
                "journal_id": j.get("id"),
                "journal_type": j.get("journal_type"),
                "source_type": j.get("source_type"),
                "source_id": j.get("source_id"),
                "journal_date": j.get("journal_date"),
                "description": item.get("description"),
                "debit": debit,
                "credit": credit,
                "net": debit - credit,
            }
        )

    # Cut down to the top N *before* enriching — an active clearing account
    # can easily have 1000+ contributing entries (one per accrual, ever), and
    # enriching every one of them would mean an .in_() filter with 1000+ UUIDs
    # in it, comfortably past PostgREST's URL length limit. Only the entries
    # actually being returned need the extra lookups.
    entries.sort(key=lambda e: abs(e["net"]), reverse=True)
    entries = entries[:limit]

    # Enrich with an order reference: order_refund rows point at an order
    # directly; payment rows (accrual) need one hop through payments.order_id.
    payment_ids = {
        e["source_id"]
        for e in entries
        if e["source_type"] == "payment" and e["source_id"]
    }
    payment_to_order: Dict[str, str] = {}
    if payment_ids:
        pay_result = await asyncio.to_thread(
            lambda: client.table("payments")
            .select("id, order_id")
            .in_("id", list(payment_ids))
            .execute()
        )
        payment_to_order = {
            row["id"]: row["order_id"]
            for row in (pay_result.data or [])
            if row.get("order_id")
        }

    order_ids = set(payment_to_order.values()) | {
        e["source_id"]
        for e in entries
        if e["source_type"] == "order_refund" and e["source_id"]
    }
    order_numbers: Dict[str, str] = {}
    if order_ids:
        order_result = await asyncio.to_thread(
            lambda: client.table("orders")
            .select("id, order_number")
            .in_("id", list(order_ids))
            .execute()
        )
        order_numbers = {
            row["id"]: row.get("order_number") for row in (order_result.data or [])
        }

    for e in entries:
        order_id = None
        if e["source_type"] == "payment":
            order_id = payment_to_order.get(e["source_id"])
        elif e["source_type"] == "order_refund":
            order_id = e["source_id"]
        e["order_id"] = order_id
        e["order_number"] = order_numbers.get(order_id) if order_id else None

    return entries


@internal_router.get("/health-checks")
async def get_accounting_health_checks(include_detail: bool = False):
    """Assertions about ledger and inventory integrity.

    Each check returns a severity:
    - ``fail``  the books are wrong, or an automated process has stopped working
    - ``warn``  a known, accepted gap worth watching
    - ``ok``    clean

    Checks cover: inventory GL vs subledger, journal balancing, sales that left
    stock with no cost recorded, negative stock, untranslated foreign-currency
    lines, movements dated by fallback rather than from a source document, and
    Merchant Clearing's posted balance (should be small and non-negative).

    ``clearing_by_type`` is always included — Merchant Clearing's posted
    balance broken down by the journal_type contributing to it (accrual,
    settlement, refund, refund_settlement, ...), so if the
    ``merchant_clearing_reasonable`` check ever fails, which type is driving
    it is a direct read rather than a guess.

    Pass ``include_detail=true`` to also get: the offending rows for the two
    inventory checks that have them (uncosted sales and negative stock), and
    ``clearing_top_entries`` — the individual posted journal lines against
    Merchant Clearing with the largest net amount, each tagged with its
    source (payment/order_refund/financial_transaction) and, where
    derivable, the order it traces back to.
    """
    try:
        client = journal_service.client

        checks = await asyncio.to_thread(
            lambda: client.table("accounting_health_checks").select("*").execute()
        )
        rows = extract_rows(checks)

        severity_rank = {"fail": 0, "warn": 1, "ok": 2}
        rows.sort(
            key=lambda r: (
                severity_rank.get(r.get("severity") or "", 3),
                r.get("check_name"),
            )
        )

        clearing_by_type = await asyncio.to_thread(
            lambda: client.table("clearing_account_breakdown").select("*").execute()
        )

        result: Dict[str, Any] = {
            "status": (
                "fail"
                if any(r.get("severity") == "fail" for r in rows)
                else "warn" if any(r.get("severity") == "warn" for r in rows) else "ok"
            ),
            "checks": rows,
            "clearing_by_type": extract_rows(clearing_by_type),
        }

        if include_detail:
            uncosted = await asyncio.to_thread(
                lambda: client.table("inventory_uncosted_sales")
                .select("*")
                .order("order_date", desc=True)
                .limit(200)
                .execute()
            )
            negative = await asyncio.to_thread(
                lambda: client.table("inventory_negative_stock").select("*").execute()
            )
            result["uncosted_sales"] = extract_rows(uncosted)
            result["negative_stock"] = extract_rows(negative)
            result["clearing_top_entries"] = await _fetch_clearing_top_entries(client)

        return result
    except Exception as e:
        logger.error(f"Error fetching accounting health checks: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# PAYPAL CLEANING
# =============================================================================


@router.post("/clean-paypal")
async def clean_paypal_transactions(request: CleanPayPalRequest):
    """Run the PayPal transaction cleaning pipeline.

    Groups PayPal transactions, classifies noise vs real economic events,
    excludes internal/conversion noise, calculates FX rates, and matches
    to Revolut transactions. Should be run before journal creation.
    """
    try:
        result = await paypal_cleaning_service.clean_paypal_transactions(
            UUID(request.entity_id)
        )
        return result
    except Exception as e:
        logger.error(f"Error cleaning PayPal transactions: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# CROSS-PROVIDER DETECTION & INVOICE MATCHING
# =============================================================================


@router.post("/reconcile-invoices")
async def reconcile_invoices(request: ReconcileInvoicesRequest):
    """Auto-match open invoices to financial transactions."""
    try:
        result = await reconciliation_service.reconcile_invoice_payments(
            UUID(request.entity_id)
        )
        return result
    except Exception as e:
        logger.error(f"Error reconciling invoices: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/detect-duplicates")
async def detect_duplicates(request: DetectDuplicatesRequest):
    """Detect cross-provider duplicate transactions, enrich, and match invoices.

    Finds transactions that appear in both Revolut and PayPal, enriches
    the Revolut transaction with PayPal details (invoice_id, cart, payer,
    shipping), and auto-updates matching invoice statuses. Invoices post nothing:
    the matched transaction is what is journaled.
    """
    try:
        return await reconciliation_service.detect_cross_provider_duplicates(
            UUID(request.entity_id)
        )
    except Exception as e:
        logger.error(f"Error detecting duplicates: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# JOURNALS
# =============================================================================


@router.post("/journals/accrue")
async def accrue_payments(request: AccrueRequest):
    """Generate accrual journals for captured payments.

    Each accrual journal:
    - DEBIT  Payment Gateway Clearing (1012) = net_amount
    - DEBIT  Bank Charges (8020)             = fee_amount
    - CREDIT Revenue (4020)                  = subtotal - discounts
    - CREDIT Revenue (4020)                  = shipping_total
    - CREDIT Tax Payable (2030)              = tax_total
    """
    try:
        payment_ids = (
            [UUID(pid) for pid in request.payment_ids] if request.payment_ids else None
        )
        result = await journal_service.auto_journal_payments(
            UUID(request.entity_id), payment_ids
        )
        return result
    except JournalError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Error creating accrual journals: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/journals")
async def list_journals(
    entity_id: str,
    journal_type: Optional[str] = None,
    status_filter: Optional[str] = None,
    limit: int = 100,
):
    """List journals with line items."""
    try:
        journals = await journal_service.list_journals(
            UUID(entity_id), journal_type, status_filter, limit
        )
        return {"entity_id": entity_id, "journals": journals, "count": len(journals)}
    except Exception as e:
        logger.error(f"Error listing journals: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/journals/review-summary")
async def get_review_summary(entity_id: str):
    """Return items needing human review after journal generation.

    Returns:
    - ``draft_journals``: Journals marked draft because the automation could
      not confidently categorise the transaction.
    - ``summary``: High-level counts for badge display in the UI.
    """
    try:
        result = await journal_service.get_review_summary(UUID(entity_id))
        return result
    except Exception as e:
        logger.error(f"Error getting review summary: {e}")
        raise HTTPException(status_code=500, detail=str(e))


class SuggestDraftAccountsRequest(BaseModel):
    entity_id: str
    journal_ids: Optional[List[str]] = Field(
        None,
        description="Draft journal ids to suggest for. Omit for all current drafts.",
    )


@router.post("/journals/suggest-accounts")
async def suggest_draft_accounts(request: SuggestDraftAccountsRequest):
    """Advisory-only: ask an LLM to guess the right account for draft
    journals, for the Review tab to pre-fill as a suggestion the user still
    confirms via the normal post-draft action. Never posts anything itself.
    """
    try:
        journal_ids = (
            [UUID(j) for j in request.journal_ids] if request.journal_ids else None
        )
        suggestions = await journal_service.suggest_draft_journal_accounts(
            UUID(request.entity_id), journal_ids
        )
        return {"suggestions": suggestions}
    except Exception as e:
        logger.error(f"Error suggesting draft accounts: {e}")
        raise HTTPException(status_code=500, detail=str(e))


class JournalRunSummaryRequest(BaseModel):
    entity_id: str
    run_id: UUID = Field(..., description="The run, from the generate-all response")
    include_narrative: bool = Field(
        True,
        description="False re-reads the figures only, without calling the model",
    )


@router.get("/journals/runs/active")
async def active_journal_run(entity_id: str):
    """The generation run going now for this business, or null.

    The Generate Journals modal asks on opening, so reopening it during a run shows that
    run's progress instead of offering to start another.
    """
    try:
        return {"run": await journal_runs.get_active_run(UUID(entity_id))}
    except Exception as e:
        logger.error(f"Error reading the active journal run: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/journals/run-summary")
async def journal_run_summary(request: JournalRunSummaryRequest):
    """Summarise the journals one generation run created, for the modal's
    Summary tab: figures computed from the journals, plus a short narrative a
    model writes from those figures only (``narrative`` is null if it fails).
    Read-only.
    """
    try:
        return await summarize_journal_run(
            UUID(request.entity_id),
            request.run_id,
            include_narrative=request.include_narrative,
        )
    except JournalRunNotFound:
        raise HTTPException(status_code=404, detail="Journal run not found")
    except Exception as e:
        logger.error(f"Error summarising journal run: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/journals/{journal_id}/reverse", dependencies=[Depends(owned_journal)])
async def reverse_journal(journal_id: str, request: ReverseJournalRequest):
    """Reverse a posted journal.

    Marks the journal 'reversed', which removes it from all balances (every
    balance consumer filters on status = 'posted'). No counter-journal is
    created — posting one as well would remove the amount twice.

    Journals inside a locked accounting period cannot be reversed and return a
    409 — those figures have been restated and reported.
    """
    try:
        result = await journal_service.reverse_journal(
            UUID(request.entity_id), UUID(journal_id)
        )
        return result
    except JournalError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        # The period-lock trigger raises from Postgres, so it arrives here as a
        # generic error. It is a refusal, not a fault — surface it as 409 with
        # the trigger's own explanation rather than an opaque 500.
        if "Accounting period is locked" in str(e):
            raise HTTPException(status_code=409, detail=str(e))
        logger.error(f"Error reversing journal: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/journals/{journal_id}/post-draft", dependencies=[Depends(owned_journal)])
async def post_draft_journal(journal_id: str, request: PostDraftJournalRequest):
    """Fix a draft journal's account and post it — the Review tab's action.

    Draft journals are always the fallback shape (one line on the
    uncategorised account, one on cash); this repoints the uncategorised
    line at ``account_id`` and marks the journal posted. It does not
    reverse anything first — a draft was never counted in any balance, so
    there's nothing to undo.
    """
    try:
        result = await journal_service.update_draft_journal_account(
            UUID(request.entity_id), UUID(journal_id), UUID(request.account_id)
        )
        return result
    except JournalError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        if "Accounting period is locked" in str(e):
            raise HTTPException(status_code=409, detail=str(e))
        logger.error(f"Error posting draft journal: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# PURCHASE & EXPENSE JOURNALS
# =============================================================================


@router.post("/journals/expense")
async def create_expense_journals(request: ExpenseJournalRequest):
    """Batch-create expense journals for bank transactions.

    Each expense journal:
    - DEBIT  6xxx Expense account (from account_code)  = amount
    - CREDIT 1000/1100 Cash                            = amount

    If transaction_ids omitted, finds all un-journaled expense/fee transactions.
    """
    try:
        txn_ids = (
            [UUID(tid) for tid in request.transaction_ids]
            if request.transaction_ids
            else None
        )
        result = await journal_service.auto_journal_expenses(
            UUID(request.entity_id), txn_ids
        )
        return result
    except JournalError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Error creating expense journals: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/journals/generate-all")
async def generate_all_journals(request: GenerateAllJournalsRequest):
    """Trigger the background journal generation pipeline.

    Creates journals based on the ``scope`` parameter:

    - ``payments`` — accrual journals from captured payments
    - ``transactions`` — settlement, inbound and expense journals from financial transactions
    - omit or ``all`` — run every scope

    Returns immediately once the Inngest event is sent — this does not wait
    for the pipeline to finish. Each of the four steps is independent-on-
    failure (one step erroring doesn't stop the rest) and publishes its own
    progress over the `journals:{entity_id}` realtime channel (see
    /realtime/subscription-token with channel_type="journals"); subscribe to
    that to show live progress instead of polling.
    """
    import inngest as inngest_sdk

    from ...integrations.inngest import get_client

    scope = request.scope or "all"
    if scope not in ("all", "payments", "transactions"):
        raise HTTPException(status_code=422, detail=f"Unknown scope: {scope}")

    run: Optional[Dict[str, Any]] = None
    try:
        run, created = await journal_runs.start_run(UUID(request.entity_id), scope)
        if not created:
            return {
                "entity_id": request.entity_id,
                "run_id": run["id"],
                "scope": run["scope"],
                "status": "already_running",
                "message": "A journal generation run is already going",
            }
        inngest_client = get_client()
        await inngest_client.send(
            inngest_sdk.Event(
                name="accounting/journals.generate.requested",
                data={
                    "entity_id": request.entity_id,
                    "scope": request.scope,
                    "run_id": run["id"],
                },
            )
        )
        return {
            "entity_id": request.entity_id,
            "run_id": run["id"],
            "scope": scope,
            "status": "triggered",
            "message": "Journal generation started in the background",
        }
    except Exception as e:
        logger.error(f"Error triggering journal generation: {e}", exc_info=True)
        if run is not None:
            # Never queued, so nothing else will close it, and it would block the next run.
            await journal_runs.fail_run(run["id"], "The run could not be started.")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# INVOICE INGESTION (AI EXTRACTION PIPELINE)
# =============================================================================


@router.post("/invoices/process")
async def process_invoice(
    entity_id: str = Form(...),
    file: UploadFile = File(...),
    file_path: str = Form(""),
    invoice_type: Optional[str] = Form(None),
):
    """Process an uploaded invoice document end-to-end.

    Steps executed:
    1. Fetch entity context + chart of accounts
    2. AI extracts structured data with entity context (determines SALE/PURCHASE correctly)
    3. Contact upserted (counterparty only, never our own entity)
    4. Invoice record created (source = AI-detected platform e.g. 'paypal', 'revolut')
    5. Invoice line items created (with GL account resolved from chart of accounts)

    The invoice is created as a DRAFT. Invoices never post to the ledger; the
    transaction that pays one is what gets journaled. It is then matched to its payment
    when one transaction carries its number and exact amount (``payment_match``).

    Returns the invoice, contact, line items, extraction summary and payment match. A
    duplicate (the same file, or the same number from the same counterparty) is refused
    with a 409 naming the invoice already held.
    """
    try:
        content = await file.read()
        mime_type = file.content_type or "application/pdf"
        file_name = file.filename or "invoice"

        result = await invoice_service.process_invoice(
            entity_id=UUID(entity_id),
            file_content=content,
            mime_type=mime_type,
            file_name=file_name,
            file_path=file_path,
            invoice_type_override=invoice_type,
        )
        return result
    except DuplicateInvoiceError as e:  # before ValueError: it is a subclass
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))
    except Exception as e:
        logger.error(f"Error processing invoice: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/invoices")
async def list_invoices(
    entity_id: str,
    invoice_type: Optional[str] = None,
    status_filter: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
):
    """List invoices with embedded contact info (newest first, at most 500 per call)."""
    try:
        inv_type = cast(Optional[Literal["SALE", "PURCHASE"]], invoice_type)
        invoices = await invoice_service.list_invoices(
            UUID(entity_id),
            inv_type,
            status_filter,
            max(1, min(limit, 500)),
            max(0, offset),
        )
        return {"entity_id": entity_id, "invoices": invoices, "count": len(invoices)}
    except Exception as e:
        logger.error(f"Error listing invoices: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/invoices/{invoice_id}", dependencies=[Depends(owned_invoice)])
async def get_invoice(invoice_id: str):
    """Get a single invoice with contact and line items."""
    try:
        invoice = await invoice_service.get_invoice(UUID(invoice_id))
        if not invoice:
            raise HTTPException(status_code=404, detail="Invoice not found")
        return invoice
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching invoice: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/invoices/{invoice_id}/status", dependencies=[Depends(owned_invoice)])
async def update_invoice_status(invoice_id: str, request: UpdateInvoiceStatusRequest):
    """Move an invoice through its lifecycle.

    Moves the lifecycle does not allow (see ``invoice_rules``) are refused with a 409.
    Nothing is posted or reversed: invoices are documents, and the money they describe
    reaches the ledger through its transaction. ``paid_outside_bank`` marks a payment
    with no bank transaction behind it (cash, paid personally); refused if a bank payment
    is matched.
    """
    if request.status.upper() not in VALID_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid status. Must be one of {sorted(VALID_STATUSES)}",
        )
    try:
        return await invoice_service.set_invoice_status(
            UUID(request.entity_id),
            UUID(invoice_id),
            request.status,
            paid_outside_bank=request.paid_outside_bank,
            note=request.note,
        )
    except InvoiceRuleError as e:  # before ValueError: it is a subclass
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error updating invoice status: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.delete("/invoices/{invoice_id}", dependencies=[Depends(owned_invoice)])
async def delete_invoice(invoice_id: str, entity_id: str):
    """Delete a draft, cancelled or void invoice, its line items and its stored document.

    Refused (409) for an invoice that is open or paid: void it instead, which keeps
    the record.
    """
    try:
        result = await invoice_service.delete_invoice(UUID(entity_id), UUID(invoice_id))
        return {"success": True, "invoice_id": invoice_id, **result}
    except InvoiceRuleError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error deleting invoice: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# INVOICE PAYMENTS (which transactions settled an invoice)
# =============================================================================


class LinkPaymentRequest(BaseModel):
    entity_id: str
    transaction_id: str = Field(
        ..., description="The financial transaction that paid it"
    )


@router.get(
    "/invoices/{invoice_id}/payment-candidates", dependencies=[Depends(owned_invoice)]
)
async def invoice_payment_candidates(invoice_id: str, entity_id: str):
    """The transactions most likely to be this invoice's payment, best first.

    Each says why it fits (the invoice number on it, the exact amount, the counterparty's
    name, how far from the invoice date) and whether it is ``confident`` (number and exact
    amount). Drafts included. Reads only.
    """
    try:
        candidates = await invoice_matching.candidates_for(
            UUID(entity_id), UUID(invoice_id)
        )
        return {"candidates": candidates}
    except Exception as e:
        logger.error(f"Error finding payment candidates: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/invoices/{invoice_id}/split", dependencies=[Depends(owned_invoice)])
async def invoice_split_proposals(invoice_id: str, entity_id: str):
    """For each payment matched to the invoice: how its journal would be split by the
    invoice's lines (``ready``), or that it already is (``applied``), or why it cannot be
    (``not_journaled``, ``unsupported``). Reads only: nothing is stored until it is applied.
    """
    try:
        proposals = await invoice_split.proposals_for(UUID(entity_id), UUID(invoice_id))
        return {"proposals": proposals}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error working out invoice splits: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


class ApplySplitRequest(BaseModel):
    entity_id: str
    transaction_id: str


@router.post("/invoices/{invoice_id}/split", dependencies=[Depends(owned_invoice)])
async def apply_invoice_split(invoice_id: str, request: ApplySplitRequest):
    """Replace one payment's journal with its split by the invoice, in one step.

    Refused with a 409 when the payment cannot be split, is already split, or is in a locked
    accounting period; 404 when the invoice or transaction is not the business's.
    """
    try:
        return await invoice_split.apply_split(
            UUID(request.entity_id), UUID(invoice_id), UUID(request.transaction_id)
        )
    except InvoiceRuleError as e:  # before ValueError: it is a subclass
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error applying an invoice split: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


@router.delete(
    "/invoices/{invoice_id}/split/{transaction_id}",
    dependencies=[Depends(owned_invoice)],
)
async def undo_invoice_split(invoice_id: str, transaction_id: str, entity_id: str):
    """Take the split off one payment and put its previous journal back."""
    try:
        return await invoice_split.undo_split(
            UUID(entity_id), UUID(invoice_id), UUID(transaction_id)
        )
    except InvoiceRuleError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error undoing an invoice split: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


class MatchInvoicesRequest(BaseModel):
    entity_id: str


@router.post("/invoices/match")
async def match_invoices(request: MatchInvoicesRequest):
    """Match every unlinked upload to its payment, in the background.

    Runs the same pass as after each Revolut or PayPal sync (``invoices/match.requested``):
    automatic links whose transaction has since been excluded are removed, then each
    unlinked upload is linked when its payment is confident and the only one.
    """
    import inngest as inngest_sdk

    from ...integrations.inngest import get_client

    try:
        await get_client().send(
            inngest_sdk.Event(
                name="invoices/match.requested",
                data={"entity_id": request.entity_id},
            )
        )
        return {"entity_id": request.entity_id, "status": "triggered"}
    except Exception as e:
        logger.error(f"Error triggering invoice matching: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/invoices/{invoice_id}/payments", dependencies=[Depends(owned_invoice)])
async def link_invoice_payment(invoice_id: str, request: LinkPaymentRequest):
    """Match a transaction to the invoice as its payment; returns the updated invoice.

    The status then follows what the linked payments cover (paid, part paid). Refused
    with a 409 for a transaction in the wrong direction, left out of the books or already
    paying another invoice, and 404 if the transaction is not the business's. Posts
    nothing: the transaction is journaled on its own.
    """
    try:
        return await invoice_service.link_payment(
            UUID(request.entity_id), UUID(invoice_id), UUID(request.transaction_id)
        )
    except InvoiceRuleError as e:  # before ValueError: it is a subclass
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error linking invoice payment: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.delete(
    "/invoices/{invoice_id}/payments/{transaction_id}",
    dependencies=[Depends(owned_invoice)],
)
async def unlink_invoice_payment(invoice_id: str, transaction_id: str, entity_id: str):
    """Remove a transaction's match to the invoice; returns the updated invoice."""
    try:
        return await invoice_service.unlink_payment(
            UUID(entity_id), UUID(invoice_id), UUID(transaction_id)
        )
    except InvoiceRuleError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error unlinking invoice payment: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# INVOICE UPDATE (EDITABLE FIELDS)
# =============================================================================


class LineItemUpdate(BaseModel):
    """What a line bought: a product (optionally linked), a sample, or neither."""

    line_kind: Optional[Literal["product", "sample", "other"]] = None
    product_id: Optional[str] = Field(
        None, description="A product of this business; only on a 'product' line"
    )


class UpdateInvoiceRequest(BaseModel):
    entity_id: str = Field(..., description="Entity the invoice belongs to")
    invoice_type: Optional[str] = Field(
        None, description="SALE or PURCHASE (only while the invoice is a draft)"
    )
    notes: Optional[str] = Field(None, description="Invoice notes")
    line_item_gl_accounts: Optional[Dict[str, Optional[str]]] = Field(
        None,
        description="Map of line_item_id → gl_account_id (or null to clear)",
    )
    line_items: Optional[Dict[str, LineItemUpdate]] = Field(
        None,
        description=(
            "Map of line_item_id → what the line bought. Shown in the drawer only: "
            "nothing is written to products or stock."
        ),
    )


@router.patch("/invoices/{invoice_id}", dependencies=[Depends(owned_invoice)])
async def update_invoice(invoice_id: str, request: UpdateInvoiceRequest):
    """Update editable invoice fields (type, notes), line GL accounts and what lines bought.

    Financial amounts are immutable through this endpoint.
    """
    valid_types = {"SALE", "PURCHASE"}
    if request.invoice_type and request.invoice_type not in valid_types:
        raise HTTPException(
            status_code=400,
            detail=f"invoice_type must be one of {valid_types}",
        )
    try:
        updates: Dict[str, Any] = {}
        if request.invoice_type is not None:
            updates["invoice_type"] = request.invoice_type
        if request.notes is not None:
            updates["notes"] = request.notes

        return await invoice_service.update_invoice(
            UUID(request.entity_id),
            UUID(invoice_id),
            updates,
            line_item_gl_updates=request.line_item_gl_accounts,
            line_item_updates=(
                {
                    line_id: update.model_dump(exclude_unset=True)
                    for line_id, update in request.line_items.items()
                }
                if request.line_items
                else None
            ),
        )
    except InvoiceRuleError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.error(f"Error updating invoice: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# CONTACTS
# =============================================================================


@router.get("/contacts")
async def list_contacts(entity_id: str, contact_type: Optional[str] = None):
    """List all contacts (suppliers and/or customers) for an entity."""
    try:
        contacts = await invoice_service.list_contacts(UUID(entity_id), contact_type)
        return {"entity_id": entity_id, "contacts": contacts, "count": len(contacts)}
    except Exception as e:
        logger.error(f"Error listing contacts: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/contacts")
async def upsert_contact(request: UpsertContactRequest):
    """Create or update a contact (supplier / customer)."""
    from ...services.invoice_service import ExtractedContact

    valid_types = {"supplier", "customer", "both"}
    if request.contact_type not in valid_types:
        raise HTTPException(
            status_code=400, detail=f"contact_type must be one of {valid_types}"
        )
    try:
        contact_info = ExtractedContact(
            name=request.name,
            company_name=request.company_name,
            email=request.email,
            phone=request.phone,
            address_line_1=request.address_line_1,
            city=request.city,
            country=request.country,
            tax_number=request.tax_number,
        )
        contact = await invoice_service.upsert_contact(
            UUID(request.entity_id),
            contact_info,
            request.contact_type,  # type: ignore[arg-type]
        )
        return contact
    except Exception as e:
        logger.error(f"Error upserting contact: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# =============================================================================
# FINANCIAL TRANSACTIONS
# =============================================================================


class UpdateTransactionRequest(BaseModel):
    description: Optional[str] = None
    counterparty_name: Optional[str] = None
    account_code: Optional[str] = Field(
        None, description="Chart of accounts number e.g. '6020'"
    )
    expense_category: Optional[str] = None
    excluded_reason: Optional[str] = Field(
        None,
        description="Set to a non-empty string to exclude; set to '' or null to un-exclude",
    )
    re_journal: bool = Field(
        True,
        description="If true and account_code changed, reverse existing journal and recreate",
    )


@router.get("/transactions")
async def list_transactions(
    entity_id: str,
    search: Optional[str] = None,
    source: Optional[str] = None,
    direction: Optional[str] = None,
    transaction_type: Optional[str] = None,
    txn_status: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    page: int = 1,
    page_size: int = 50,
):
    """Search and list financial transactions with pagination.

    Supports filtering by source (revolut/paypal), direction (in/out),
    transaction_type, status (active/excluded), and date range.
    Full-text search against description and counterparty_name.
    """
    from ...core.supabase_client import get_supabase_client

    client = get_supabase_client()
    offset = (page - 1) * page_size

    def _query():
        q = (
            client.table("financial_transactions")
            .select(
                "id, entity_id, source, external_transaction_id, amount, currency_code, "
                "base_amount, base_currency_code, fx_rate, "
                "direction, transaction_type, occurred_at, description, counterparty_name, "
                "status, excluded_reason, journalised_at, metadata",
                count="exact",
            )
            .eq("entity_id", entity_id)
        )

        if source:
            q = q.eq("source", source)
        if direction:
            q = q.eq("direction", direction)
        if transaction_type:
            q = q.eq("transaction_type", transaction_type)
        if txn_status == "excluded":
            q = q.not_.is_("excluded_reason", "null")
        elif txn_status == "active":
            q = q.is_("excluded_reason", "null")
        if date_from:
            q = q.gte("occurred_at", date_from)
        if date_to:
            q = q.lte("occurred_at", date_to)
        if search:
            # Supabase ilike OR — we chain two separate filters via .or_()
            q = q.or_(
                f"description.ilike.%{search}%,counterparty_name.ilike.%{search}%"
            )

        return (
            q.order("occurred_at", desc=True)
            .range(offset, offset + page_size - 1)
            .execute()
        )

    try:
        result = await asyncio.to_thread(_query)
        rows = result.data or []
        total_count = result.count or 0
        return {
            "entity_id": entity_id,
            "transactions": rows,
            "total_count": total_count,
            "page": page,
            "page_size": page_size,
            "total_pages": max(1, -(-total_count // page_size)),
        }
    except Exception as e:
        logger.error(f"Error listing transactions: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/transactions/{transaction_id}")
async def get_transaction(transaction_id: str, entity_id: str):
    """Get a single financial transaction with its associated journal and line items.

    Returns the transaction record, the latest associated journal (sourced
    against this transaction), and all journal line items enriched with
    account names from chart_of_accounts.
    """
    from ...core.supabase_client import get_supabase_client

    client = get_supabase_client()

    def _fetch_txn():
        return (
            client.table("financial_transactions")
            .select("*")
            .eq("id", transaction_id)
            .eq("entity_id", entity_id)
            .execute()
        )

    def _fetch_journal():
        return (
            client.table("journals")
            .select("*")
            .eq("entity_id", entity_id)
            .eq("source_type", "financial_transaction")
            .eq("source_id", transaction_id)
            .neq("status", "reversed")
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )

    try:
        txn_result = await asyncio.to_thread(_fetch_txn)
        txn_rows = txn_result.data or []
        if not txn_rows:
            raise HTTPException(status_code=404, detail="Transaction not found")
        txn = txn_rows[0]

        journal_result = await asyncio.to_thread(_fetch_journal)
        journal_rows = journal_result.data or []
        journal = journal_rows[0] if journal_rows else None

        line_items: List[Dict[str, Any]] = []
        if journal:

            def _fetch_line_items():
                return (
                    client.table("journal_line_items")
                    .select(
                        "id, journal_id, account_id, debit, credit, currency, "
                        "description, effective_date, "
                        "chart_of_accounts!account_id(account_number, name, account_type)"
                    )
                    .eq("journal_id", journal["id"])
                    .execute()
                )

            li_result = await asyncio.to_thread(_fetch_line_items)
            raw_items = li_result.data or []
            # Flatten nested account join
            for item in raw_items:
                acct = item.pop("chart_of_accounts", None) or {}
                item["account_number"] = acct.get("account_number")
                item["account_name"] = acct.get("name")
                item["account_type"] = acct.get("account_type")
                line_items.append(item)

            journal["line_items"] = line_items

        return {"transaction": txn, "journal": journal}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching transaction {transaction_id}: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/transactions/{transaction_id}")
async def update_transaction(
    transaction_id: str, request: UpdateTransactionRequest, entity_id: str
):
    """Update a financial transaction and optionally re-journal.

    Editable fields: description, counterparty_name, metadata.account_code,
    metadata.expense_category, excluded_reason.

    account_code is a real chart of accounts number. It is checked (400 if it cannot be
    posted to) and stored as metadata.ledger_account, which the journal uses before any
    guess; metadata.account_code is kept in step for display.

    Re-journaling logic (when re_journal=true):
    - If account_code changes: write the journal on the new account, then void the
      old one if it is a different journal. If the write fails nothing in the
      ledger changes, the account is put back and the response is a 502.
      journal_action is "reversed_and_recreated" for a posted journal and
      "recreated" for a draft. With no live journal (never journaled, or voided),
      a new account journals the transaction there (journal_action "created").
    - re_journal_needed only when a transaction that was excluded is un-excluded.
    - If excluded_reason is set (non-empty): reverse existing journal if present.
    - If excluded_reason is cleared (''/null): offer to recreate journal
      (returns re_journal_needed=true in response for the UI to handle).
    """
    import datetime

    from ...core.supabase_client import get_supabase_client

    client = get_supabase_client()

    def _fetch_txn():
        return (
            client.table("financial_transactions")
            .select("*")
            .eq("id", transaction_id)
            .eq("entity_id", entity_id)
            .execute()
        )

    try:
        txn_result = await asyncio.to_thread(_fetch_txn)
        txn_rows = txn_result.data or []
        if not txn_rows:
            raise HTTPException(status_code=404, detail="Transaction not found")
        txn = txn_rows[0]
        # Read before the update below changes the row.
        was_excluded = bool(txn.get("excluded_reason"))

        # Build update payload
        updates: Dict[str, Any] = {
            "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
        if request.description is not None:
            updates["description"] = request.description
        if request.counterparty_name is not None:
            updates["counterparty_name"] = request.counterparty_name
        if request.excluded_reason is not None:
            # Empty string means un-exclude
            updates["excluded_reason"] = (
                request.excluded_reason if request.excluded_reason else None
            )

        # Merge metadata changes
        old_meta = txn.get("metadata") or {}
        new_meta = dict(old_meta)
        meta_changed = False
        account_code = (request.account_code or "").strip() or None
        # Compared with the account a person last chose, not metadata.account_code:
        # that holds the normaliser's legacy code ("6100" for Marketing, 6010), so a
        # real account number in it would be translated, or ignored, when journaling.
        account_code_changed = account_code is not None and account_code != (
            old_meta.get(accts.LEDGER_ACCOUNT_KEY)
        )

        if account_code is not None and account_code_changed:
            # Refuse an account the journal could not post to before anything changes.
            try:
                account_id = await accts.get_account_id(account_code)
            except ValueError as e:
                raise HTTPException(status_code=400, detail=str(e))
            if account_id is None:
                raise HTTPException(
                    status_code=400, detail=f"There is no account {account_code}."
                )
            new_meta["account_code"] = account_code
            new_meta[accts.LEDGER_ACCOUNT_KEY] = account_code
            meta_changed = True
        if request.expense_category is not None:
            new_meta["expense_category"] = request.expense_category
            meta_changed = True
        if meta_changed:
            updates["metadata"] = new_meta

        def _update_txn():
            return (
                client.table("financial_transactions")
                .update(updates)
                .eq("id", transaction_id)
                .eq("entity_id", entity_id)
                .execute()
            )

        await asyncio.to_thread(_update_txn)

        # Determine re-journaling action
        journal_action = "none"
        new_journal = None
        re_journal_needed = False

        # Find existing active journal for this transaction
        def _find_journal():
            return (
                client.table("journals")
                .select("id, journal_type, status")
                .eq("entity_id", entity_id)
                .eq("source_type", "financial_transaction")
                .eq("source_id", transaction_id)
                .neq("status", "reversed")
                .order("created_at", desc=True)
                .limit(1)
                .execute()
            )

        journal_result = await asyncio.to_thread(_find_journal)
        existing_journal = (journal_result.data or [None])[0]

        being_excluded = (
            request.excluded_reason is not None and request.excluded_reason != ""
        )
        # The drawer sends excluded_reason "" with every save, so it only un-excludes
        # a transaction that was excluded.
        being_unexcluded = (
            request.excluded_reason is not None
            and request.excluded_reason == ""
            and was_excluded
        )
        excluded_after = (
            being_excluded if request.excluded_reason is not None else was_excluded
        )

        def _restore_meta():
            return (
                client.table("financial_transactions")
                .update({"metadata": old_meta})
                .eq("id", transaction_id)
                .eq("entity_id", entity_id)
                .execute()
            )

        if request.re_journal and existing_journal and being_excluded:
            # Reverse the journal since transaction is now excluded
            try:
                await journal_service.reverse_journal(
                    UUID(entity_id), UUID(existing_journal["id"])
                )
                journal_action = "reversed"
            except (JournalError, Exception) as e:
                logger.warning(
                    "Could not reverse journal %s: %s", existing_journal["id"], e
                )
        elif request.re_journal and existing_journal and account_code_changed:
            # Write the journal on the new account first, and only then void the old
            # one: voiding first meant any failure to write left the transaction with
            # no journal at all. force=True because the idempotency check would
            # otherwise hand back the existing journal unchanged. The write is an
            # upsert on (source, journal type), so when the old journal has the same
            # type (the usual case) it is replaced in place, in one database
            # transaction, and there is nothing left to void.
            old_id = str(existing_journal["id"])
            old_status = existing_journal.get("status")
            try:
                new_journal = await journal_service.create_expense_journal(
                    UUID(entity_id), UUID(transaction_id), force=True
                )
            except (JournalError, Exception) as je:
                logger.error(
                    "Could not move transaction %s to account %s: %s",
                    transaction_id,
                    account_code,
                    je,
                )
                await asyncio.to_thread(_restore_meta)
                raise HTTPException(
                    status_code=502,
                    detail=(
                        f"Could not post the journal to {account_code}, so its "
                        f"journal and account were left as they were: {je}"
                    ),
                )
            new_id = str((new_journal or {}).get("id") or "")
            if new_id and new_id != old_id and old_status == "posted":
                # A different journal (an invoice split, say): void the old one, and
                # if that fails void the new one too rather than count it twice.
                try:
                    await journal_service.reverse_journal(UUID(entity_id), UUID(old_id))
                except (JournalError, Exception) as e:
                    logger.error("Could not reverse journal %s: %s", old_id, e)
                    if (new_journal or {}).get("status") == "posted":
                        await journal_service.reverse_journal(
                            UUID(entity_id), UUID(new_id)
                        )
                    await asyncio.to_thread(_restore_meta)
                    raise HTTPException(
                        status_code=502,
                        detail=(
                            "Could not replace the existing journal, so it was "
                            f"left as it was: {e}"
                        ),
                    )
            journal_action = (
                "recreated" if old_status == "draft" else "reversed_and_recreated"
            )

        elif (
            request.re_journal
            and not existing_journal
            and account_code_changed
            and not excluded_after
        ):
            # No live journal (never journaled, or its journal was voided): choosing an
            # account journals it there. force=True because a voided journal for it is
            # still found by the idempotency check; the upsert brings that row back.
            try:
                new_journal = await journal_service.create_expense_journal(
                    UUID(entity_id), UUID(transaction_id), force=True
                )
            except (JournalError, Exception) as je:
                logger.error(
                    "Could not journal transaction %s to account %s: %s",
                    transaction_id,
                    account_code,
                    je,
                )
                await asyncio.to_thread(_restore_meta)
                raise HTTPException(
                    status_code=502,
                    detail=(
                        f"Could not post a journal to {account_code}, so the account "
                        f"was left as it was: {je}"
                    ),
                )
            journal_action = "created"
        elif being_unexcluded and not existing_journal:
            re_journal_needed = True

        # Fetch updated transaction
        updated_result = await asyncio.to_thread(_fetch_txn)
        updated_txn = (updated_result.data or [txn])[0]

        return {
            "transaction": updated_txn,
            "journal_action": journal_action,
            "new_journal": new_journal,
            "re_journal_needed": re_journal_needed,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error updating transaction {transaction_id}: {e}")
        raise HTTPException(status_code=500, detail=str(e))
