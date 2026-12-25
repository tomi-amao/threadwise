"""Consignment sales: reading a partner's report into a draft.

The report itself is saved by the app, as the signed-in user, once they have checked the draft.
"""

import logging
from typing import Any, Dict
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile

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
