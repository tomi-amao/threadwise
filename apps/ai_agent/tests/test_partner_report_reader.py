"""Reading a sales partner's report (services/partner_report_reader.py).

The model is not called: these pin down how files become text and what is made of its answer.
"""

import io

import pytest
from docx import Document
from openpyxl import Workbook

from ai_agent.services.partner_report_reader import (
    MAX_BYTES,
    ReadLine,
    ReadReport,
    ReportReadError,
    build_draft,
    document_content,
    match_size,
    sizes_of,
)

PARTNER = {"name": "Harbour", "report_style": "new_sales", "currency": "GBP"}
PRODUCTS = [
    {"id": "p1", "name": "Tee", "sizes": ["S", "M", "L"]},
    {"id": "p2", "name": "Tote", "sizes": []},
]


def line(**fields):
    base = {"product_as_written": "x", "source_text": "x", "units": 1}
    return ReadLine(**{**base, **fields})


def test_spreadsheet_and_word_become_text():
    book = Workbook()
    book.active.append(["Item", "Size", "Sold"])
    book.active.append(["Tee", "M", 3])
    sheet = io.BytesIO()
    book.save(sheet)
    text = document_content(sheet.getvalue(), "", "march.xlsx")["text"]
    assert "Tee\tM\t3" in text

    document = Document()
    document.add_paragraph("Sold this month:")
    table = document.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text, table.rows[0].cells[1].text = "Tote", "2"
    doc = io.BytesIO()
    document.save(doc)
    text = document_content(doc.getvalue(), "", "march.docx")["text"]
    assert "Sold this month:" in text and "Tote\t2" in text


def test_text_pdf_and_images_are_passed_on():
    assert (
        "sold 2 totes" in document_content(b"sold 2 totes", "text/plain", "m")["text"]
    )
    assert document_content(b"%PDF", "application/pdf", "a.pdf")["type"] == "file"
    assert document_content(b"png", "image/png", "a.png")["type"] == "image_url"


@pytest.mark.parametrize(
    "content,name",
    [(b"", "a.txt"), (b"x" * (MAX_BYTES + 1), "a.txt"), (b"x", "old.xls")],
    # Named, or pytest builds each test's name from its bytes: a 4 MB name stalled CI.
    ids=["empty", "too-big", "old-format"],
)
def test_what_cannot_be_read_is_refused(content, name):
    with pytest.raises(ReportReadError):
        document_content(content, "application/octet-stream", name)


def test_sizes_match_the_products_own_labels():
    variants = [{"attributes": {"Size": "M"}}, {"attributes": {"size": "m"}}, {}]
    assert sizes_of(variants) == ["M"]
    assert match_size("medium", ["S", "M"]) == "M"
    assert match_size("s", ["Small"]) == "Small"
    assert match_size("XL", ["S", "M"]) is None
    assert match_size(None, ["S"]) is None


def test_nothing_is_guessed():
    draft = build_draft(
        ReadReport(
            is_sales_report=True,
            period_end="not a date",
            lines=[
                line(product_number=1, size="medium", units=2, unit_price=20),
                line(product_number=1),
                line(product_number=9, units=None),
                line(product_number=2),
            ],
        ),
        PRODUCTS,
        PARTNER,
    )
    matched, no_size, unknown, tote = draft["lines"]
    assert (matched["product_id"], matched["size"], matched["problems"]) == (
        "p1",
        "M",
        [],
    )
    assert no_size["needs_size"] and no_size["size"] == ""
    assert unknown["product_id"] is None and len(unknown["problems"]) == 2
    assert not tote["needs_size"] and tote["unit_price"] is None
    assert draft["period_end"] is None and draft["warnings"] == []


def test_a_report_that_disagrees_with_the_partner_is_flagged():
    draft = build_draft(
        ReadReport(
            is_sales_report=True,
            currency="zar",
            figures_are="running_total",
            lines=[line(product_number=2)],
        ),
        PRODUCTS,
        PARTNER,
    )
    assert any("ZAR" in w for w in draft["warnings"])
    assert any("running total" in w for w in draft["warnings"])


def test_a_sale_and_a_return_of_the_same_item_make_one_line():
    draft = build_draft(
        ReadReport(
            is_sales_report=True,
            lines=[
                line(product_number=1, size="M", units=2, unit_price=20),
                line(product_number=1, size="medium", units=-1),
                line(product_number=2, units=1, unit_price=10),
                line(product_number=2, units=1, unit_price=12),
            ],
        ),
        PRODUCTS,
        PARTNER,
    )
    tee, tote = draft["lines"]
    assert (tee["units"], tee["unit_price"], tee["problems"]) == (1, 20, [])
    assert tote["units"] == 2 and "two prices" in tote["problems"][0]
