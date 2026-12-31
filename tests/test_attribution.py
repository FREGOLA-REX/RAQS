import numpy as np
import pandas as pd
import pytest

from raqs.attribution import attribute


def test_industry_tilts_average_over_every_day_and_keep_a_suspended_holdings_industry():
    """An industry held on a third of the days weighs a third of its daily share, not all of it, and a holding with no
    bar on a day (suspended) keeps its industry instead of becoming "Unknown"."""
    rng = np.random.default_rng(7)
    dates = [f"2024-01-{day + 1:02d}" for day in range(30)]
    industries = {"T0": "Banks", "T1": "Banks", "T2": "Mining", "T3": "Mining", "T4": "Retail", "T5": "Retail", "T6": "Rare"}
    rows, pool = [], []
    for i, day in enumerate(dates):
        for code, industry in industries.items():
            if code == "T0" and i == 15:
                continue  # suspended: no bar, still held
            rows.append({"date": day, "instrument": code, "close": 10 * (1 + rng.normal(0, 0.01)) ** (i + 1)})
            # The only stock of its industry leaves the universe after the tenth day.
            pool.append({"date": day, "instrument": code, "industry": industry, "eligible": code != "T6" or i < 10})
    positions = [{"date": day, "stocks": {"T0": {"weight": 0.5}, **({"T6": {"weight": 0.5}} if i < 10 else {"T2": {"weight": 0.5}})}} for i, day in enumerate(dates)]
    daily = [{"date": day, "return": 0.0, "cost": 0.0} for day in dates]
    result = attribute({"positions": positions, "daily": daily}, pd.DataFrame(rows), pd.DataFrame(pool))
    tilts = {row["industry"]: row for row in result["industries"]}
    assert "Unknown" not in tilts
    days = len(dates) - 1  # the last day has no next return to attribute
    assert tilts["Rare"]["portfolio"] == pytest.approx(0.5 * 10 / days)
    assert tilts["Banks"]["portfolio"] == pytest.approx(0.5)
    assert sum(row["portfolio"] for row in result["industries"]) == pytest.approx(1.0)
