from datetime import datetime, timezone

from stock_quant.warehouse.partitions import _extract_options


def test_occ_share_class_matches_only_the_correct_underlying():
    expiry = int(datetime(2026, 12, 31, tzinfo=timezone.utc).timestamp())
    capture = {"scope_key": "symbol:BRK-B", "query": {}, "fetched_at": "2026-12-24T12:00:00Z"}
    chain = {"expirationDate": expiry, "calls": [
        {"contractSymbol": root + "261231C00450000", "expiration": expiry, "strike": 450}
        for root in ("BRKB", "BRKA", "OTHER")
    ], "puts": []}
    result = {"underlyingSymbol": "BRK-B", "expirationDates": [expiry], "options": [chain]}
    rows = _extract_options(capture, {"optionChain": {"result": [result]}})
    assert [record["row"].get("contract") for record in rows] == ["BRKB261231C00450000"]
