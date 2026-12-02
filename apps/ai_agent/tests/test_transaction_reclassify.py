"""PATCH /accounting/transactions/{id}: changing a journaled transaction's ledger account.

The drawer sends a real chart of accounts number. Before this was fixed the journal was
"reversed and recreated" on the same account as before: the resolver read the number from
metadata.account_code as a legacy normaliser code (and let expense_category win first), and a
draft journal could not be reversed at all, so nothing changed while the API said it had.

The route runs for real over the journal service's stand-in database (test_journal_types).
"""

from typing import Any, Dict, Optional
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

from ai_agent.api.routes import accounting
from ai_agent.api.routes.accounting import UpdateTransactionRequest, update_transaction
from ai_agent.services import account_mapping as accts

from .test_journal_types import ENTITY, Ledger, lines, run

HEADER = "6000"


@pytest.fixture
def ledger(monkeypatch) -> Ledger:
    ledger = Ledger()
    monkeypatch.setattr(accounting, "journal_service", ledger)
    monkeypatch.setattr(
        "ai_agent.core.supabase_client.get_supabase_client", lambda: ledger.db
    )

    async def get_account_id(number: str, **_k: Any) -> Optional[str]:
        if number == HEADER:
            raise ValueError(f"Account {number} is a header account")
        return None if number == "0000" else f"acct-{number}"

    monkeypatch.setattr(accts, "get_account_id", get_account_id)
    return ledger


def journaled(ledger: Ledger, **metadata: Any) -> UUID:
    """A Shopify subscription the normaliser categorised, journaled to 7070."""
    tid = ledger.txn(
        entity_id=str(ENTITY),
        direction="out",
        transaction_type="payment",
        amount=20,
        description="Shopify",
        counterparty_name="Shopify",
        metadata={"account_code": "6300", "expense_category": "software", **metadata},
    )
    # The route reads the row from the table, the service from txns: one dict for both.
    ledger.db.tables.setdefault("financial_transactions", []).append(
        ledger.txns[str(tid)]
    )
    run(ledger.create_expense_journal(ENTITY, tid))
    return tid


def patch(tid: UUID, **body: Any) -> Dict[str, Any]:
    result: Dict[str, Any] = run(
        update_transaction(
            str(tid), UpdateTransactionRequest(**body), entity_id=str(ENTITY)
        )
    )
    return result


def live_journal(ledger: Ledger, tid: UUID) -> Dict[str, Any]:
    (journal,) = [
        j
        for j in ledger.db.tables["journals"]
        if j["source_id"] == str(tid) and j["status"] != "reversed"
    ]
    return journal


def test_a_posted_journal_moves_to_the_chosen_account(ledger):
    tid = journaled(ledger)
    assert lines(live_journal(ledger, tid))[accts.TECHNOLOGY_SAAS] == (20, 0)

    result = patch(tid, account_code="7090")

    assert result["journal_action"] == "reversed_and_recreated"
    assert lines(live_journal(ledger, tid)) == {
        "7090": (20, 0),
        accts.REVOLUT_GBP: (0, 20),
    }
    assert result["transaction"]["metadata"]["ledger_account"] == "7090"


def test_a_number_that_is_also_a_legacy_code_is_taken_as_it_is(ledger):
    # "6100" is the normaliser's code for 6010 Marketing; chosen here, it means 6100.
    tid = journaled(ledger)
    patch(tid, account_code="6100")
    assert "6100" in lines(live_journal(ledger, tid))


def test_a_draft_journal_is_rewritten_on_the_chosen_account(ledger):
    tid = ledger.txn(
        entity_id=str(ENTITY),
        direction="out",
        transaction_type="payment",
        amount=12,
        description="zqxv",
    )
    ledger.db.tables.setdefault("financial_transactions", []).append(
        ledger.txns[str(tid)]
    )
    draft = run(ledger.create_expense_journal(ENTITY, tid))
    assert draft["status"] == "draft"

    result = patch(tid, account_code="7090")

    assert result["journal_action"] == "recreated"
    journal = live_journal(ledger, tid)
    assert journal["id"] == draft["id"]
    assert journal["status"] == "posted"
    assert lines(journal)["7090"] == (12, 0)


def test_saving_the_same_account_again_leaves_the_journal(ledger):
    tid = journaled(ledger)
    patch(tid, account_code="7090")
    assert patch(tid, account_code="7090")["journal_action"] == "none"


@pytest.mark.parametrize("number", [HEADER, "0000"], ids=["header", "missing"])
def test_an_account_that_cannot_be_posted_to_changes_nothing(ledger, number):
    tid = journaled(ledger)
    before = lines(live_journal(ledger, tid))
    with pytest.raises(HTTPException) as refused:
        patch(tid, account_code=number, description="changed")
    assert refused.value.status_code == 400
    assert lines(live_journal(ledger, tid)) == before
    assert ledger.txns[str(tid)]["description"] == "Shopify"
    assert "ledger_account" not in ledger.txns[str(tid)]["metadata"]


def test_a_failed_write_leaves_the_journal_and_the_account_as_they_were(
    ledger, monkeypatch
):
    # As when the database refused the write: the old journal was voided first, so the
    # transaction was left with no journal while the drawer reported a partial success.
    tid = journaled(ledger)
    before = live_journal(ledger, tid)
    before_lines = lines(before)

    async def refuse(**_k: Any) -> Dict[str, Any]:
        raise accounting.JournalError("Failed to create journal: function not found")

    monkeypatch.setattr(ledger, "_create_journal", refuse)

    with pytest.raises(HTTPException) as failed:
        patch(tid, account_code="1034")

    assert failed.value.status_code == 502
    assert "left as they were" in failed.value.detail
    assert live_journal(ledger, tid)["id"] == before["id"]
    assert before["status"] == "posted"
    assert lines(before) == before_lines
    assert "ledger_account" not in ledger.txns[str(tid)]["metadata"]


def test_a_posted_journal_is_replaced_in_place(ledger):
    tid = journaled(ledger)
    old_id = live_journal(ledger, tid)["id"]
    patch(tid, account_code="1034")
    journal = live_journal(ledger, tid)
    assert journal["id"] == old_id and journal["status"] == "posted"
    assert lines(journal)["1034"] == (20, 0)
    assert len(ledger.db.tables["journals"]) == 1


def test_an_invoice_split_is_voided_once_the_new_journal_is_written(ledger):
    tid = journaled(ledger)
    expense = live_journal(ledger, tid)
    expense["status"] = "reversed"  # as apply_invoice_split leaves it
    split = {
        "id": str(uuid4()),
        "entity_id": str(ENTITY),
        "source_type": "financial_transaction",
        "source_id": str(tid),
        "journal_type": "invoice_split",
        "status": "posted",
        "line_items": [],
    }
    ledger.db.tables["journals"].append(split)

    result = patch(tid, account_code="7090")

    assert result["journal_action"] == "reversed_and_recreated"
    assert split["status"] == "reversed"
    journal = live_journal(ledger, tid)
    assert journal["journal_type"] == "expense"
    assert lines(journal)["7090"] == (20, 0)


def stranded(ledger: Ledger) -> UUID:
    """A transaction whose journal was voided, leaving none live (as an earlier failure did)."""
    tid = journaled(ledger)
    live_journal(ledger, tid)["status"] = "reversed"
    return tid


def test_choosing_an_account_with_no_live_journal_journals_it_there(ledger):
    tid = stranded(ledger)
    # What the drawer sends: an account, and "" for a transaction that is not excluded.
    result = patch(tid, account_code="1035", excluded_reason="", re_journal=True)

    assert result["journal_action"] == "created"
    assert result["re_journal_needed"] is False
    journal = live_journal(ledger, tid)
    assert journal["status"] == "posted"
    assert lines(journal) == {"1035": (20, 0), accts.REVOLUT_GBP: (0, 20)}
    assert len(ledger.db.tables["journals"]) == 1  # the voided row, brought back


def test_a_failed_first_journal_puts_the_account_back(ledger, monkeypatch):
    tid = stranded(ledger)

    async def refuse(**_k: Any) -> Dict[str, Any]:
        raise accounting.JournalError("Failed to create journal")

    monkeypatch.setattr(ledger, "_create_journal", refuse)
    with pytest.raises(HTTPException) as failed:
        patch(tid, account_code="1035", excluded_reason="")
    assert failed.value.status_code == 502
    assert "ledger_account" not in ledger.txns[str(tid)]["metadata"]


def test_saving_a_transaction_that_was_never_excluded_does_not_say_it_was(ledger):
    tid = stranded(ledger)
    result = patch(tid, description="Hat brim clip", excluded_reason="")
    assert result["journal_action"] == "none"
    assert result["re_journal_needed"] is False


def test_un_excluding_an_excluded_transaction_offers_a_new_journal(ledger):
    tid = stranded(ledger)
    ledger.txns[str(tid)]["excluded_reason"] = "Duplicate"
    result = patch(tid, excluded_reason="")
    assert result["re_journal_needed"] is True
    assert ledger.txns[str(tid)]["excluded_reason"] is None


def test_choosing_an_account_for_an_excluded_transaction_posts_nothing(ledger):
    tid = stranded(ledger)
    ledger.txns[str(tid)]["excluded_reason"] = "Duplicate"
    result = patch(tid, account_code="1035")
    assert result["journal_action"] == "none"
    assert all(j["status"] == "reversed" for j in ledger.db.tables["journals"])
