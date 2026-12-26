from stock_quant.warehouse.partitions import _extract_chart


def test_minute_comparison_needs_a_complete_window_and_excludes_the_closing_print():
    start = 1704205800
    capture = dict(scope_key="symbol:AAPL", fetched_at="2024-01-03T00:00:00Z", run_id="r", capture_id="c",
                   query=dict(interval="1m", period1=start, period2=start+121))
    meta = dict(symbol="AAPL", currency="USD", exchangeName="NMS",
                tradingPeriods=[[dict(start=start, end=start+120)]])
    quote = dict(open=[1]*3, high=[1]*3, low=[1]*3, close=[1]*3, volume=[0]*3)
    result = dict(meta=meta, timestamp=[start, start+60, start+120], indicators=dict(quote=[quote]))

    def rows():
        return [r["row"] for r in _extract_chart(capture, {"chart": {"result": [result]}})]

    assert len(rows()) == 2
    assert all(r["comparisonEligible"] and r["captureId"] == "c" for r in rows())
    capture["query"]["period2"] = start+61
    assert [r["comparisonEligible"] for r in rows()] == [True, False]
    result["timestamp"][1] = start
    assert not any(r["comparisonEligible"] for r in rows())
