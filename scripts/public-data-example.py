"""Join local Yahoo bars to a public snapshot for retrospective diagnostics only."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3

import pandas as pd

from stock_quant.public_data.snapshot import read


def panel(root, stocks, symbol, second=None):
    with closing(sqlite3.connect(stocks.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        bars = pd.read_sql_query("""
            SELECT b.trade_date AS date, b.adj_close FROM daily_bars b
            JOIN instruments i ON i.id=b.instrument_id
            WHERE i.symbol=? AND b.source='yahoo' ORDER BY b.trade_date
        """, db, params=(symbol,))
    if bars.empty or bars.date.duplicated().any():
        raise ValueError("expected one Yahoo series for the symbol")
    bars["date"] = pd.to_datetime(bars.date).dt.date
    bars["adj_close"] = pd.to_numeric(bars.adj_close, errors="raise")
    bars["return_decimal"] = bars.adj_close.pct_change(fill_method=None)
    vol = read(root, "cboe").pivot(index="date", columns="series", values="close")
    factors = read(root, "french").set_index("date").drop(columns="available_date")
    # Same-day diagnostics, no backfilling missing market or factor dates.
    frame = bars.set_index("date").join(vol[["VIX", "VIX3M", "VXN"]]).join(factors)
    frame["vix_slope_ratio"] = frame.VIX / frame.VIX3M.where(frame.VIX3M > 0)
    frame["excess_decimal"] = frame.return_decimal - frame.rf
    if second:
        mom = read(second, "momentum").set_index("date").mom
        effr = read(second, "effr").set_index("date").percent.rename("effr_percent")
        real = read(second, "real_yields").pivot(index="date", columns="tenor", values="percent")
        frame = frame.join([mom, effr, real["10YEAR"].rename("real_10y_percent")])
    return frame


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("stocks", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--symbol", default="QQQ")
    parser.add_argument("--second", type=Path, help="snapshot containing momentum, EFFR and real yields")
    args = parser.parse_args()
    frame = panel(args.snapshot, args.stocks, args.symbol, args.second)
    with args.output.open("x") as handle:
        frame.to_csv(handle)
    print(len(frame), "bars,", len(frame.dropna()), "complete rows,", frame.index.min(), frame.index.max())
