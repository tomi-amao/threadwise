"""Consignment sales: reading a partner's report into a draft, and its cost of goods.

The report itself is saved by the app, as the signed-in user, once they have checked the draft.
The cost entry is posted here, because only the agent writes to the ledger.
"""

import logging
from decimal import Decimal
from typing import Any, Dict
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from ...services import partner_cogs
from ...services import partner_report_reader as reader
from ..deps import CurrentUser, assert_owned, entity_guard

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(entity_guard)])


@router.post("/read")
async def read_partner_report(
    user: CurrentUser,
    entity_id: UUID = Form(...),
    collection_id: UUID = Form(...),
    partner_id: UUID = Form(...),
    file: UploadFile = File(...),
) -> Dict[str, Any]:
    """A draft of a partner's sales report from a file or pasted text. Writes nothing."""
    await assert_owned(user, "collections", str(collection_id))
    content = await file.read(reader.MAX_BYTES + 1)
    try:
        return await reader.read_report(
            entity_id,
            collection_id,
            partner_id,
            content,
            file.content_type or "",
            file.filename or "report",
        )
    except reader.ReportReadError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        logger.error("Error reading a partner report: %s", exc, exc_info=True)
        raise HTTPException(
            status_code=502, detail="That could not be read just now. Try again."
        ) from exc


class CostRequest(BaseModel):
    entity_id: UUID
    # Report line id to the cost of one unit, as the user approved it.
    unit_costs: Dict[str, Decimal]


@router.post("/reports/{report_id}/cost")
async def record_report_cost(
    report_id: UUID, request: CostRequest, user: CurrentUser
) -> Dict[str, Any]:
    """Post the report's cost of goods sold. Moves no stock."""
    await assert_owned(user, "collection_partner_reports", str(report_id))
    try:
        return await partner_cogs.record_cost(
            request.entity_id, report_id, request.unit_costs
        )
    except partner_cogs.PartnerCostError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/reports/{report_id}/cost")
async def remove_report_cost(
    report_id: UUID, entity_id: UUID, user: CurrentUser
) -> Dict[str, Any]:
    """Void the report's cost entry."""
    await assert_owned(user, "collection_partner_reports", str(report_id))
    try:
        return await partner_cogs.remove_cost(entity_id, report_id)
    except partner_cogs.PartnerCostError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
