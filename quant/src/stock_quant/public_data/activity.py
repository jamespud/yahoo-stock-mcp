"""Issuer-level filing counts at historical NY end-of-day decision dates."""
import numpy as np
import pandas as pd

from .http import require

ACTIVITY = ("current_30", "current_90", "earnings_30", "management_90",
            "other_90", "ownership_30", "late_365", "amendments_365")


def filing_counts(filings, cutoffs, *, delay=0):
    """One CIK at a time. Input must be complete Submissions, not capped document samples."""
    require(isinstance(delay, int) and delay >= 0, "invalid additional lag")
    require(filings.cik.nunique() == 1 and filings.cik.notna().all(), "expected one issuer")
    require(not filings.accessionNumber.duplicated().any(), "duplicate filing")
    days = pd.DatetimeIndex(cutoffs)
    require(not days.hasnans and days.tz is None and days.equals(days.normalize()), "invalid decision dates")
    available = pd.to_datetime(filings.available_date) + pd.Timedelta(days=delay)
    forms = filings.form
    current = forms.isin(["8-K", "8-K/A"])
    items = filings["items"].fillna("").str.replace(" ", "").str.split(",")

    def item(code):
        return current & items.map(lambda codes: code in codes)

    groups = (
        current, current, item("2.02"), item("5.02"), item("8.01"),
        forms.isin(["4", "4/A"]), forms.isin(["NT 10-K", "NT 10-Q"]),
        forms.isin(["10-K/A", "10-Q/A"]),
    )
    out = pd.DataFrame(index=days)
    for name, mask in zip(ACTIVITY, groups, strict=True):
        width = int(name.rsplit("_", 1)[1])
        events = pd.DatetimeIndex(available[mask].dropna()).sort_values()
        # Count each accession once inside (cutoff - width, cutoff].
        right = events.searchsorted(days, side="right")
        left = events.searchsorted(days - pd.Timedelta(days=width), side="right")
        out[name] = right - left
    known = pd.DatetimeIndex(available.dropna()).sort_values()
    positions = known.searchsorted(days, side="right")
    out["last_visible"] = known.insert(0, pd.NaT).take(positions)
    # No observable history is different from an observed issuer with no recent activity.
    out.loc[positions == 0, list(ACTIVITY)] = np.nan
    return out
