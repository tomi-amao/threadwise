"""Cost of goods for a partner's sales (services/partner_cogs.py), with the database faked."""

import asyncio
from decimal import Decimal
from uuid import uuid4

import pytest

from ai_agent.services import partner_cogs as module

ENTITY, REPORT = uuid4(), uuid4()


def sale(line_id, units, name="Tee", size="M"):
    return {"line_id": line_id, "sold_units": units, "product_name": name, "size": size}


def costs(**by_line):
    return {line: Decimal(value) for line, value in by_line.items()}


def test_units_times_cost_with_returns_taken_off():
    total, lines = module.cost_lines(
        [sale("a", 2), sale("b", -1), sale("c", 0)], costs(a="20", b="5.50")
    )
    assert total == Decimal("34.50")
    assert [line["line_id"] for line in lines] == ["a", "b"]


def test_a_missing_cost_is_asked_for_not_taken_as_nothing():
    with pytest.raises(module.PartnerCostError, match="unit cost of Tee M"):
        module.cost_lines([sale("a", 1)], {})


def record(monkeypatch, sales, period_end="2026-12-07", **by_line):
    posted = {}

    async def account(entity_id, number):
        return f"account-{number}"

    async def create(**journal):
        posted.update(journal)
        return {"id": "journal-1"}

    report = {"period_end": period_end, "sales_partners": {"name": "Harbour"}}
    monkeypatch.setattr(module, "_report_and_sales", lambda *a: (report, sales))
    monkeypatch.setattr(module.journal_service, "_get_account_id", account)
    monkeypatch.setattr(module.journal_service, "_create_journal", create)
    asyncio.run(module.record_cost(ENTITY, REPORT, costs(**by_line)))
    return posted


def sides(journal):
    return {
        line["account_id"]: (line["debit"], line["credit"])
        for line in journal["line_items"]
    }


def test_the_entry_moves_value_from_stock_to_cost_of_goods(monkeypatch):
    journal = record(monkeypatch, [sale("a", 2)], a="20")
    assert sides(journal) == {"account-5005": (40.0, 0), "account-1033": (0, 40.0)}
    assert journal["journal_date"] == "2026-12-07"
    assert (journal["source_type"], journal["source_id"]) == (
        "partner_report_cogs",
        REPORT,
    )


def test_net_returns_move_it_back(monkeypatch):
    journal = record(monkeypatch, [sale("a", -1)], a="20")
    assert sides(journal) == {"account-1033": (20.0, 0), "account-5005": (0, 20.0)}


def test_the_hand_restated_period_is_left_alone(monkeypatch):
    with pytest.raises(module.PartnerCostError, match="twice"):
        record(monkeypatch, [sale("a", 1)], period_end="2026-07-01", a="20")
