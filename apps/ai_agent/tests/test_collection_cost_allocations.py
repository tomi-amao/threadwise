"""Part of a transaction counting against a collection, as the database enforces it
(migration 20261201000000_collection_cost_allocations).

Against the local Supabase database; skipped when it is not running. Every test works inside a
transaction that is rolled back, so nothing is left behind.
"""

import os
from decimal import Decimal
from typing import Iterator, List, Optional, Tuple

import psycopg2
import psycopg2.errors
import psycopg2.extensions
import pytest

LOCAL_DB = os.environ.get(
    "TEST_DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
)
TRIGGER = "trg_collection_cost_within_transaction"


@pytest.fixture
def db() -> Iterator[psycopg2.extensions.cursor]:
    try:
        conn = psycopg2.connect(LOCAL_DB, connect_timeout=2)
    except psycopg2.OperationalError as exc:
        raise pytest.skip.Exception("local Supabase database is not running") from exc
    cur = conn.cursor()
    cur.execute("select 1 from pg_trigger where tgname = %s", (TRIGGER,))
    if cur.fetchone() is None:
        conn.close()
        pytest.skip(
            "migration 20261201000000_collection_cost_allocations is not applied"
        )
    try:
        yield cur
    finally:
        conn.rollback()
        conn.close()


def _setup(cur) -> Tuple[str, str, Decimal, List[str]]:
    """A business, an outbound transaction no collection counts yet, and two collections."""
    cur.execute(
        "select t.entity_id::text, t.id::text, abs(coalesce(t.base_amount, t.amount)) "
        "from financial_transactions t "
        "where t.direction = 'out' and abs(coalesce(t.base_amount, t.amount)) >= 10 "
        "and not exists (select 1 from collection_costs c "
        "                where c.financial_transaction_id = t.id) "
        "and (select count(*) from collections k where k.entity_id = t.entity_id) >= 2 "
        "order by t.occurred_at limit 1"
    )
    row = cur.fetchone()
    if row is None:
        pytest.skip(
            "the local database has no suitable transaction (run pnpm db:fresh)"
        )
    entity, txn, total = row
    cur.execute(
        "select id::text from collections where entity_id = %s order by created_at limit 2",
        (entity,),
    )
    collections = [r[0] for r in cur.fetchall()]
    return entity, txn, Decimal(total), collections


def _link(
    cur, entity: str, collection: str, txn: str, allocated: Optional[Decimal]
) -> str:
    cur.execute(
        "insert into collection_costs "
        "(entity_id, collection_id, financial_transaction_id, allocated_amount) "
        "values (%s, %s, %s, %s) returning id::text",
        (entity, collection, txn, allocated),
    )
    return str(cur.fetchone()[0])


def _refused(cur, sql: str, params: tuple) -> str:
    cur.execute("savepoint attempt")
    with pytest.raises(psycopg2.errors.CheckViolation) as refused:
        cur.execute(sql, params)
    cur.execute("rollback to savepoint attempt")
    return str(refused.value)


def _view(cur, cost_id: str) -> Tuple[Decimal, Decimal, Decimal, int]:
    cur.execute(
        "select amount, transaction_amount, counted_elsewhere, other_collections "
        "from collection_cost_amounts where id = %s",
        (cost_id,),
    )
    amount, total, elsewhere, others = cur.fetchone()
    return Decimal(amount), Decimal(total), Decimal(elsewhere), int(others)


def test_a_link_counts_the_whole_transaction_unless_given_a_part(db):
    entity, txn, total, (first, second) = _setup(db)
    whole = _link(db, entity, first, txn, None)
    assert _view(db, whole) == (total, total, Decimal(0), 0)

    db.execute("delete from collection_costs where id = %s", (whole,))
    part = _link(db, entity, first, txn, Decimal("4.00"))
    assert _view(db, part)[:2] == (Decimal("4.00"), total)


def test_a_part_cannot_be_more_than_the_transaction(db):
    entity, txn, total, (first, _) = _setup(db)
    message = _refused(
        db,
        "insert into collection_costs "
        "(entity_id, collection_id, financial_transaction_id, allocated_amount) "
        "values (%s, %s, %s, %s)",
        (entity, first, txn, total + Decimal("0.01")),
    )
    assert "more than the transaction" in message


def test_a_part_must_be_above_zero(db):
    entity, txn, _, (first, _) = _setup(db)
    _refused(
        db,
        "insert into collection_costs "
        "(entity_id, collection_id, financial_transaction_id, allocated_amount) "
        "values (%s, %s, %s, 0)",
        (entity, first, txn),
    )


def test_collections_together_cannot_count_more_than_the_transaction(db):
    entity, txn, total, (first, second) = _setup(db)
    sixty = (total * Decimal("0.6")).quantize(Decimal("0.01"))
    mine = _link(db, entity, first, txn, sixty)

    message = _refused(
        db,
        "insert into collection_costs "
        "(entity_id, collection_id, financial_transaction_id, allocated_amount) "
        "values (%s, %s, %s, %s)",
        (entity, second, txn, total * Decimal("0.5")),
    )
    assert "already counted in other collections" in message
    # Nor all of it: the first collection already counts 60%.
    _refused(
        db,
        "insert into collection_costs "
        "(entity_id, collection_id, financial_transaction_id) values (%s, %s, %s)",
        (entity, second, txn),
    )

    rest = _link(db, entity, second, txn, total - sixty)
    assert _view(db, rest) == (total - sixty, total, sixty, 1)
    assert _view(db, mine)[2] == total - sixty


def test_a_transaction_counted_twice_can_be_put_right_but_not_made_worse(db):
    entity, txn, total, (first, second) = _setup(db)
    # Two whole links, as existed before allocations: written past the rule on purpose.
    db.execute(f"alter table collection_costs disable trigger {TRIGGER}")
    a = _link(db, entity, first, txn, None)
    _link(db, entity, second, txn, None)
    db.execute(f"alter table collection_costs enable trigger {TRIGGER}")

    # Lowering one is allowed though the two still add up to more than the transaction...
    half = (total / 2).quantize(Decimal("0.01"))
    db.execute(
        "update collection_costs set allocated_amount = %s where id = %s", (half, a)
    )
    # ...raising it again is not,
    _refused(
        db,
        "update collection_costs set allocated_amount = null where id = %s",
        (a,),
    )
    # and a change that leaves the amount alone (the category, say) still saves.
    db.execute("update collection_costs set cost_type = 'sampling' where id = %s", (a,))
