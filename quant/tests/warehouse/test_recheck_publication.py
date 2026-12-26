from stock_quant.warehouse.partitions import _extract_chart


def test_recheck_exposes_only_paired_minutes_at_the_publication_cutoff():
    t = 1704205800
    cutoff = 1704300000000
    capture = dict(scope_key="symbol:AAPL", fetched_at="2024-01-03T00:00:00Z", run_id="r", capture_id="c",
                   query=dict(interval="1m", period1=t, period2=t+600),
                   recheck={"starts": [t+60], "availableAt": cutoff})
    meta = dict(symbol="AAPL", currency="USD", exchangeName="NMS",
                tradingPeriods=[[dict(start=t, end=t+600)]])
    quote = dict(open=[1]*2, high=[1]*2, low=[1]*2, close=[1]*2, volume=[0]*2)
    result = dict(meta=meta, timestamp=[t, t+60], indicators=dict(quote=[quote]))
    rows = [r["row"] for r in _extract_chart(capture, {"chart": {"result": [result]}})]
    assert [(r["timestampMs"], r["availableAt"]) for r in rows] == [((t+60)*1000, cutoff)]
    assert rows[0]["observedAt"] < cutoff
