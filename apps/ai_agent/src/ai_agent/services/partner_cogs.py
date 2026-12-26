"""Cost of goods for a partner's consignment sales.

An online order's cost moves from stock to cost of goods sold when the order is journaled. A
partner sale has no order, and the store's stock count, which the user lowers themselves, moves
no money in the books. This posts that entry for one sales report, when the user approves it:

    DEBIT  5005 COGS - Finished Goods Sold  = units sold x unit cost
    CREDIT 1033 Inventory - Finished Goods  = same

(the other way round when returns outnumber sales). No stock quantity is touched. There is one
entry per report: recording again replaces it, and removing it voids it.
"""

import asyncio
import logging
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Dict, List
from uuid import UUID

from ..core.supabase_client import get_supabase_client
from ..normalization.utils import extract_row, extract_rows
from . import account_mapping as accts
from .journal_service import JournalError, journal_service

logger = logging.getLogger(__name__)

SOURCE_TYPE = "partner_report_cogs"


class PartnerCostError(ValueError):
    """The cost cannot be recorded; the text says why, for the user."""


def _client():
    client = get_supabase_client()
    if client is None:
        raise RuntimeError("Database not configured")
    return client


def cost_lines(
    sales: List[Dict[str, Any]], unit_costs: Dict[str, Decimal]
) -> tuple[Decimal, List[Dict[str, Any]]]:
    """The entry's total (negative for net returns) and what it was worked out from."""
    total = Decimal("0")
    lines: List[Dict[str, Any]] = []
    for sale in sales:
        units = int(sale["sold_units"])
        if not units:
            continue
        cost = unit_costs.get(str(sale["line_id"]))
        label = f"{sale['product_name']} {sale['size']}".strip()
        if cost is None or cost <= 0:
            raise PartnerCostError(f"Enter the unit cost of {label}.")
        total += units * cost
        lines.append(
            {
                "line_id": str(sale["line_id"]),
                "item": label,
                "units": units,
                "unit_cost": float(cost),
            }
        )
    return total.quantize(Decimal("0.01"), ROUND_HALF_UP), lines


def _report_and_sales(
    entity_id: UUID, report_id: UUID
) -> tuple[Dict[str, Any], List[Dict[str, Any]]]:
    report = extract_row(
        _client()
        .table("collection_partner_reports")
        .select("id, period_end, sales_partners(name)")
        .eq("id", str(report_id))
        .eq("entity_id", str(entity_id))
        .limit(1)
        .execute()
    )
    if not report:
        raise PartnerCostError("That report was not found.")
    sales = extract_rows(
        _client()
        .table("collection_partner_sales")
        .select("line_id, product_name, size, sold_units")
        .eq("report_id", str(report_id))
        .eq("entity_id", str(entity_id))
        .execute()
    )
    return report, sales


async def record_cost(
    entity_id: UUID, report_id: UUID, unit_costs: Dict[str, Decimal]
) -> Dict[str, Any]:
    """Post (or replace) the report's cost of goods, dated to the end of its period."""
    report, sales = await asyncio.to_thread(_report_and_sales, entity_id, report_id)
    period_end = str(report["period_end"])[:10]
    if period_end < journal_service.PERPETUAL_COGS_START:
        raise PartnerCostError(
            f"Stock before {journal_service.PERPETUAL_COGS_START} was restated by "
            "hand, so recording this cost would count it twice."
        )
    total, lines = cost_lines(sales, unit_costs)
    if not total:
        raise PartnerCostError("There is no cost to record on this report.")

    cogs = await journal_service._get_account_id(entity_id, accts.COGS_FINISHED_GOODS)
    stock = await journal_service._get_account_id(
        entity_id, accts.INVENTORY_FINISHED_GOODS
    )
    if not cogs or not stock:
        raise PartnerCostError(
            f"The chart of accounts needs {accts.COGS_FINISHED_GOODS} and "
            f"{accts.INVENTORY_FINISHED_GOODS}."
        )
    debit, credit = (cogs, stock) if total > 0 else (stock, cogs)
    amount = float(abs(total))
    partner = (report.get("sales_partners") or {}).get("name") or "a partner"
    try:
        journal = await journal_service._create_journal(
            entity_id=entity_id,
            journal_type="adjustment",
            journal_date=period_end,
            description=f"Cost of goods sold by {partner}, to {period_end}",
            source_type=SOURCE_TYPE,
            source_id=report_id,
            status="posted",
            line_items=[
                {
                    "account_id": str(account),
                    "debit": amount if account == debit else 0,
                    "credit": amount if account == credit else 0,
                    "currency": "GBP",
                    "description": "Consignment sales at unit cost",
                }
                for account in (debit, credit)
            ],
            metadata={"total": float(total), "lines": lines},
        )
    except JournalError as exc:
        raise PartnerCostError(str(exc)) from exc
    return {"journal_id": journal["id"], "total": float(total)}


async def remove_cost(entity_id: UUID, report_id: UUID) -> Dict[str, Any]:
    """Void the report's entry, if it has one."""
    row = await asyncio.to_thread(
        lambda: extract_row(
            _client()
            .table("journals")
            .select("id")
            .eq("entity_id", str(entity_id))
            .eq("source_type", SOURCE_TYPE)
            .eq("source_id", str(report_id))
            .eq("status", "posted")
            .limit(1)
            .execute()
        )
    )
    if not row:
        return {"removed": False}
    try:
        await journal_service.reverse_journal(entity_id, UUID(row["id"]))
    except Exception as exc:  # a closed period refuses the change in the database
        logger.info("partner cost could not be reversed: %s", exc)
        raise PartnerCostError(
            "The cost entry could not be removed. Its accounting period may be closed."
        ) from exc
    return {"removed": True}
