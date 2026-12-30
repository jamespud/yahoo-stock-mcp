"""Reproduce the fixed, exploratory SEC activity comparison on foundation-v1 data."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

from stock_quant.public_data import activity
from stock_quant.public_data.http import require
from stock_quant.public_data.snapshot import read, sync, verify

BASE = ["m21", "m126", "v63", "high", "beta", "shock", "quality"]
ADDED = list(activity.ACTIVITY)
NAMES = ["volatility", "base", "edgar", "lag7"]
PARENTS = {
    "panel.parquet": "e810d844840c685c97b72d807cacba41f68c4605391e2d6c61f84f05d4a4d655",
    "inputs.npz": "92d5a5b531705881ad24b3233aec19fb2792e3e9723f8e707ad13bb7c3e5d476",
}


def sha(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def cohort(folder):
    for name, expected in PARENTS.items():
        require(sha(folder / name) == expected, f"unexpected foundation-v1 input: {name}")
    panel = pd.read_parquet(folder / "panel.parquet")
    panel = panel[panel.strict & panel.cik.notna()].copy()
    panel["cik"] = panel.cik.astype(int).astype(str).str.zfill(10)
    seed = panel.loc[panel["asof"] == "2016-12-30", ["symbol", "cik"]].copy()
    seed["key"] = seed.cik.map(lambda c: hashlib.sha256(f"public-v1/{c}".encode()).hexdigest())
    sample = seed.sort_values(["key", "symbol"]).drop_duplicates("cik").head(100)
    require(len(sample) == 100, "initial pool too small")
    rows = panel[panel.entry >= "2017-01-01"].merge(sample, on=["cik", "symbol"], validate="m:1")
    for field in ("asof", "entry", "end3"):
        rows[field] = pd.to_datetime(rows[field])
    require((rows.known.isna() | (rows.known <= rows["asof"])).all(), "late financial field")
    require((rows.reported < rows["asof"]).all(), "financial control reported too late")
    with np.load(folder / "inputs.npz", allow_pickle=False) as inputs:
        prices, first = inputs["P"], inputs["first"]
        dates = pd.DatetimeIndex(inputs["dates"])
        require(inputs["symbols"][0] == "QQQ", "unexpected benchmark")
        rows = rows[rows.status3 != "pending"].copy()
        start = first[rows.i]
        end = first[rows.i + 3]
        require((dates[start - 1] == rows["asof"]).all() and (dates[start] == rows.entry).all()
                and (dates[end] == rows.end3).all(), "misaligned dates")
        observed = rows.status3.eq("observed").to_numpy()
        j = rows.j.to_numpy()[observed]
        returns = prices[end[observed], j] / prices[start[observed], j] - 1
        require(np.allclose(returns, rows.r3[observed]), "label reconstruction failed")
        rows["qqq"] = prices[end, 0] / prices[start, 0] - 1
    require(np.isfinite(rows.qqq).all() and not rows.duplicated(["cik", "entry"]).any(), "invalid panel")
    require(rows.status3.isin(["observed", "settle"]).equals(rows.r3.notna()), "invalid label status")
    return sample, rows[["symbol", "cik", "asof", "entry", "end3", "status3", "r3", "qqq", *BASE]]


def prepare(folder, store, download):
    sample, rows = cohort(folder)
    parts, sources = [], {}
    for i in range(0, len(sample), 10):
        keys = sample.cik.iloc[i:i + 10].tolist()
        root = store / f"part-{i // 10:02}"
        if download and not root.exists():
            plan = dict(datasets=["submissions"], ciks=keys, settlements=[], volumes=[],
                        years=[], vintages=[], series=[], through="2026-12-30")
            sync(root, plan, resume=True)
        manifest = verify(root)
        require(manifest["plan"]["ciks"] == keys, "wrong issuer batch")
        sources[root.name] = sha(root / "manifest.json")
        for cik in keys:
            history = read(root, "submissions", key=cik)
            require(set(history.cik) == {cik}, "wrong issuer")
            panel = rows[rows.cik == cik].set_index("asof").sort_index()
            normal = activity.filing_counts(history, panel.index)
            delayed = activity.filing_counts(history, panel.index, delay=7).add_prefix("lag_")
            parts.append(panel.join(normal).join(delayed).reset_index())
    return pd.concat(parts, ignore_index=True), sources


def rank(frame, key):
    ranks = frame.groupby(key).rank(pct=True)
    return ranks - ranks.groupby(key).transform("mean")


def fit(x, y, train, test):
    design = x.loc[train].to_numpy()
    weights = np.linalg.solve(design.T @ design + 10 * np.eye(design.shape[1]),
                              design.T @ y.loc[train].to_numpy())
    return x.loc[test].to_numpy() @ weights, weights


def predict(panel):
    """Never use realized label availability to form current-month ranks or select names."""
    delayed = ["lag_" + k for k in ADDED]
    data = panel.dropna(subset=BASE + ADDED + delayed).sort_values(["entry", "cik"]).copy()
    x = rank(data[BASE + ADDED + delayed], data.entry)
    out, fits = [], []
    models = {"base": BASE, "edgar": BASE + ADDED, "lag7": BASE + delayed}
    for month in sorted(data.loc[data.entry.dt.year >= 2020, "entry"].unique()):
        test = data.entry == month
        cutoff, = data.loc[test, "asof"].unique()
        train = (data.end3 < cutoff) & data.r3.notna()
        target = rank(data.loc[train, ["r3"]], data.entry[train]).r3
        predictions = data.loc[test].copy()
        require(len(predictions) >= 10 and train.sum() > 100, "insufficient cohort")
        predictions["volatility"] = predictions.v63
        for name, columns in models.items():
            predictions[name], weights = fit(x[columns], target, train, test)
            fits.append(dict(entry=month, model=name, train_rows=int(train.sum()),
                             train_end=data.loc[train, "end3"].max(), cutoff=cutoff,
                             **dict(zip(columns, weights, strict=True))))
        out.append(predictions)
    return pd.concat(out, ignore_index=True), pd.DataFrame(fits)


def evaluate(predictions):
    stats = []
    for entry, group in predictions.groupby("entry"):
        valid = group.dropna(subset=["r3"])
        for name in NAMES:
            top = group.sort_values([name, "cik"], ascending=[False, True]).head(10)
            stats.append(dict(entry=entry, end=group.end3.iloc[0], model=name, n=len(group),
                              valid=len(valid), ic=valid[name].rank().corr(valid.r3.rank()),
                              missing=top.r3.isna().sum(), qqq=group.qqq.iloc[0],
                              loss=top.r3.fillna(-1).mean(), flat=top.r3.fillna(0).mean(),
                              symbols=" ".join(top.symbol)))
    return pd.DataFrame(stats)


def compare(monthly):
    wide = monthly.pivot(index="entry", columns="model", values="ic")
    require(np.isfinite(wide.to_numpy()).all(), "missing rank correlation")
    rng = np.random.default_rng(20261230)
    n = len(wide)
    blocks = rng.integers(0, n, size=(5000, (n + 11) // 12))
    idx = ((blocks[:, :, None] + np.arange(12)) % n).reshape(5000, -1)[:, :n]
    metrics = []
    for name in NAMES:
        diff = (wide[name] - wide.base).to_numpy()
        low, high = np.quantile(diff[idx].mean(axis=1), [.025, .975])
        sub = monthly[monthly.model == name]
        metrics.append(dict(model=name, months=n, ic=wide[name].mean(), delta=diff.mean(),
                            low=low, high=high, positive_months=int((diff > 0).sum()),
                            missing=int(sub.missing.sum()), quarterly_excess=(sub.loss - sub.qqq).mean()))
    return pd.DataFrame(metrics)


def windows(monthly):
    for name, group in monthly.groupby("model"):
        for start in range(len(group) - 57):
            window = group.iloc[start:start + 60:3]
            require(len(window) == 20 and (window.end.iloc[:-1].to_numpy()
                                          == window.entry.iloc[1:].to_numpy()).all(), "broken chain")
            benchmark = (1 + window.qqq).prod()
            for bps in (10, 25):
                cost = bps / 10000
                for policy in ("loss", "flat"):
                    wealth = ((1 + window[policy]) * (1 - cost) / (1 + cost)).prod()
                    yield dict(model=name, start=window.entry.iloc[0], end=window.end.iloc[-1],
                               bps=bps, policy=policy, missing=window.missing.sum(),
                               wealth=wealth, qqq=benchmark, relative=wealth / benchmark - 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("foundation", type=Path)
    parser.add_argument("store", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--download", action="store_true", help="download missing SEC batches")
    args = parser.parse_args()
    if args.output.exists():
        raise FileExistsError(args.output)
    panel, inputs = prepare(args.foundation, args.store, args.download)
    require(not panel.duplicated(["entry", "cik"]).any(), "overlapping issuer batches")
    for col in ("last_visible", "lag_last_visible"):
        require((panel[col].isna() | (panel[col] <= panel["asof"])).all(), "future SEC observation")
    predictions, fits = predict(panel)
    monthly = evaluate(predictions)
    summary = compare(monthly)
    periods = pd.DataFrame(windows(monthly))
    args.output.mkdir(parents=True)
    for name, frame in (("features", panel), ("predictions", predictions)):
        frame.to_parquet(args.output / f"{name}.parquet", index=False)
    annual = monthly.groupby([monthly.entry.dt.year.rename("year"), "model"]).agg(
        months=("entry", "size"), ic=("ic", "mean"), missing=("missing", "sum"),
        top10=("loss", "mean"), qqq=("qqq", "mean")).reset_index()
    coverage = panel.groupby(panel.entry.dt.year.rename("year")).agg(
        rows=("cik", "size"), issuers=("cik", "nunique"), priced=("r3", "count"),
        filings=("last_visible", "count"), delayed=("lag_last_visible", "count")).reset_index()
    annual.to_csv(args.output / "annual.csv", index=False)
    coverage.to_csv(args.output / "coverage.csv", index=False)
    for name, frame in (("fits", fits), ("monthly", monthly), ("summary", summary), ("windows", periods)):
        frame.to_csv(args.output / f"{name}.csv", index=False)
    record = dict(status="exploratory", panel=PARENTS, submissions=inputs, study=sha(Path(__file__)),
                  features=sha(Path(activity.__file__)), numpy=np.__version__, pandas=pd.__version__,
                  files={f.name: sha(f) for f in sorted(args.output.iterdir())})
    (args.output / "evidence.json").write_text(json.dumps(record, indent=2))
    print(summary.to_string(index=False))
    print(periods.groupby(["model", "policy", "bps"]).relative.agg(["count", "median", "min", "max"]))


if __name__ == "__main__":
    main()
