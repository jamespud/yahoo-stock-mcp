from pathlib import Path
import runpy

import numpy as np
import pandas as pd
import pytest

from stock_quant.public_data.activity import ACTIVITY, filing_counts

study = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/public-activity-study.py"))


def test_cutoff_includes_available_filing_only_once_and_excludes_left_edge():
    records = pd.DataFrame(dict(cik=["1"] * 4, accessionNumber=list("abcd"),
                                form=["8-K", "8-K/A", "4", "4"],
                                items=["2.02,5.02", "2.02, 8.01,2.02", "", ""],
                                available_date=["2019-12-02", "2020-01-01", "2020-01-02", None]))
    result = filing_counts(records, ["2019-12-01", "2020-01-01", "2020-01-02"])
    assert pd.isna(result.iloc[0].current_30)
    assert result.iloc[1][list(ACTIVITY)].tolist() == [1, 2, 1, 1, 1, 0, 0, 0]
    assert result.iloc[2].ownership_30 == 1
    delayed = filing_counts(records, ["2020-01-08"], delay=7)
    assert delayed.iloc[0].ownership_30 == 0
    with pytest.raises(ValueError, match="duplicate"):
        filing_counts(pd.concat([records, records]), ["2020-01-01"])


def test_future_filing_mutation_preserves_earlier_features():
    rows = pd.DataFrame(dict(cik=["1", "1"], accessionNumber=["a", "b"],
                             available_date=["2020-01-01", "2020-02-01"],
                             form=["10-Q/A", "8-K"], items=["", "5.02"]))
    before = filing_counts(rows, ["2020-01-31"])
    rows.loc[1, "form"] = "4"
    pd.testing.assert_frame_equal(before, filing_counts(rows, ["2020-01-31"]))


def test_late_labels_cannot_change_predictions():
    rng = np.random.default_rng(1)
    months = pd.date_range("2019-01-01", "2020-01-01", freq="MS").repeat(20)
    panel = pd.DataFrame(dict(entry=months, asof=months - pd.Timedelta(days=1),
                              end3=months + pd.DateOffset(months=3), cik=list(range(20)) * 13,
                              r3=rng.normal(size=len(months))))
    for name in study["BASE"] + list(ACTIVITY) + ["lag_" + k for k in ACTIVITY]:
        panel[name] = rng.normal(size=len(months))
    panel.loc[panel.end3 == pd.Timestamp("2020-01-01"), "end3"] = pd.Timestamp("2019-12-31")
    first, fits = study["predict"](panel)
    assert (fits.train_end < fits.cutoff).all()
    panel.loc[panel.end3 >= "2019-12-31", "r3"] = np.nan
    second, _ = study["predict"](panel)
    pd.testing.assert_frame_equal(first[study["NAMES"]], second[study["NAMES"]])


def test_missing_return_does_not_drop_top_pick():
    panel = pd.DataFrame({"entry": ["2020-01-02"] * 11, "end3": ["2020-04-01"] * 11,
                          "symbol": list("ABCDEFGHIJK"), "cik": range(11),
                          "r3": [0.1] * 9 + [0.2, np.nan], "qqq": [0.0] * 11})
    for name in study["NAMES"]:
        panel[name] = range(11)
    row = study["evaluate"](panel).iloc[0]
    assert row.symbols.startswith("K ") and row.missing == 1
    assert row.flat - row.loss == pytest.approx(0.1)


def test_five_year_chains_and_costs():
    dates = pd.date_range("2020-01-01", periods=63, freq="MS")
    data = pd.DataFrame(dict(entry=dates[:-3], end=dates[3:], model="base",
                             missing=0, qqq=0.01, loss=0.01, flat=0.01))
    windows = list(study["windows"](data))
    assert len(windows) == 3 * 2 * 2
    assert windows[0]["end"] == dates[60]
    assert windows[0]["relative"] == pytest.approx((0.999 / 1.001) ** 20 - 1)
    data.loc[3, "entry"] = dates[2]
    with pytest.raises(ValueError, match="broken chain"):
        list(study["windows"](data))


def test_sensitivity_counts_only_distinct_picks_without_excluding_missing_returns():
    compare = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                                 "scripts/public-activity-sensitivity.py"))["compare"]
    frame = pd.DataFrame(dict(entry=["2020-01-02"] * 11, end3=["2020-04-01"] * 11,
                              symbol=list("ABCDEFGHIJK"), cik=range(11), v63=range(11),
                              r3=[0.1] * 10 + [np.nan], qqq=0.0,
                              status3=["observed"] * 10 + ["missing"]))
    monthly, differences = compare({"dynamic": frame, "fixed": frame.iloc[:10]})
    assert monthly.missing.tolist() == [1, 0]
    assert set(differences.symbol) == {"A", "K"}
