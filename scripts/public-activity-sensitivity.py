"""Post-hoc universe sensitivity for the volatility control. Run after public-activity-study.py."""
import argparse
from pathlib import Path
import runpy

import numpy as np
import pandas as pd

from stock_quant.public_data.http import require

study = runpy.run_path(str(Path(__file__).with_name("public-activity-study.py")))


def pools(folder):
    sample, _ = study["cohort"](folder)
    all_rows = pd.read_parquet(folder / "panel.parquet")
    data = all_rows.loc[all_rows.strict].copy()
    data["cik"] = data.cik.astype("Int64").astype("string").str.zfill(10)
    initial = data.loc[data["asof"] == "2016-12-30", ["symbol", "cik"]]
    fixed = initial.dropna()
    data = data[(data.entry >= "2020-01-01") & (data.status3 != "pending")].copy()
    with np.load(folder / "inputs.npz", allow_pickle=False) as inputs:
        first, qqq = inputs["first"], inputs["P"][:, 0]
        data["qqq"] = qqq[first[data.i + 3]] / qqq[first[data.i]] - 1
    data["entry"] = pd.to_datetime(data.entry)
    data["end3"] = pd.to_datetime(data.end3)
    require(not data.duplicated(["entry", "symbol"]).any(), "duplicate price row")
    return {
        "sample": data.merge(sample, on=["cik", "symbol"], validate="m:1"),
        "outside": data.merge(fixed[~fixed.cik.isin(sample.cik)], on=["cik", "symbol"], validate="m:1"),
        "fixed": data.merge(fixed, on=["cik", "symbol"], validate="m:1"),
        "initial_names": data.merge(initial[["symbol"]], on="symbol", validate="m:1"),
        "initial_cik": data[data.cik.isin(fixed.cik)],
        "dynamic": data,
        "dynamic_cik": data[data.cik.notna()],
    }


def compare(groups):
    results, holdings = [], []
    for name, data in groups.items():
        for day, group in data.groupby("entry"):
            require(len(group) >= 10 and np.isfinite(group.v63).all(), "insufficient universe")
            top = group.sort_values(["v63", "cik", "symbol"], ascending=[False, True, True]).head(10)
            results.append(dict(model=name, entry=day, end=top.end3.iloc[0], qqq=top.qqq.iloc[0],
                                n=len(group), missing=top.r3.isna().sum(), loss=top.r3.fillna(-1).mean(),
                                flat=top.r3.fillna(0).mean(), picks=" ".join(top.symbol)))
            if name in ("dynamic", "fixed"):
                holdings.append(top[["entry", "symbol", "v63", "r3", "status3"]].assign(pool=name))
    all_picks = pd.concat(holdings, ignore_index=True)
    different = all_picks.loc[~all_picks.duplicated(["entry", "symbol"], keep=False)]
    return pd.DataFrame(results), different


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("foundation", type=Path)
    parser.add_argument("primary", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    monthly, differences = compare(pools(args.foundation))
    windows = pd.DataFrame(study["windows"](monthly))
    reference = pd.read_csv(args.primary / "windows.csv")
    require(np.allclose(windows[windows.model == "sample"].relative,
                        reference[reference.model == "volatility"].relative), "control replay mismatch")
    args.output.mkdir(parents=True)
    windows.to_csv(args.output / "windows.csv", index=False)
    monthly.to_csv(args.output / "monthly.csv", index=False)
    differences.to_csv(args.output / "different-picks.csv", index=False)
    print(windows[windows.policy == "loss"].groupby(["model", "bps"]).relative.agg(["median", "min", "max"]))
    print(differences.groupby("pool").r3.agg(["size", "mean", "min", "max"]))


if __name__ == "__main__":
    main()
