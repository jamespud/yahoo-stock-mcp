from stock_quant.alpha.data.yahoo_stock_adapter import eligible_at


def test_same_evidence_both_readers():
    close_ms = 1_700_000_000_000
    no_evidence = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "none"}
    backfill = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "observed", "backfill": True}
    observed = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "observed"}
    assert eligible_at(no_evidence, close_ms + 300_000) is None
    assert eligible_at(backfill, close_ms) is None
    assert eligible_at(observed, close_ms + 300_000) == close_ms + 300_000
