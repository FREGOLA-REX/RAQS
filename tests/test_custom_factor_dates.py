"""A causal custom factor is accepted however it types its dates (the test session's check of factor.custom, from the
r24 methods check): a method that parses the day as a UTC timestamp, which it must do to compare it with the
attributes' timezone-aware effective and available times, gives the same values as one that keeps plain dates. The
host takes each streamed day's own rows from the method's answer; when that answer's dates carry a timezone, those
rows must still be found, or every dated value is missing and a causal method reads as lookahead."""

import pytest

from raqs.custom import run_method

PLAIN = '''
def compute(prices, attributes):
    close = prices.pivot(index="date", columns="instrument", values="close")
    momentum = close / close.shift(5) - 1
    relative = momentum.sub(momentum.mean(axis=1), axis=0)
    out = relative.stack().rename("value").reset_index()
    return out[["date", "instrument", "value"]]
'''
UTC = PLAIN.replace("    close = prices.pivot", "    prices = prices.assign(date=pd.to_datetime(prices['date'], utc=True))\n    close = prices.pivot")
NAIVE_TIMESTAMPS = PLAIN.replace("    close = prices.pivot", "    prices = prices.assign(date=pd.to_datetime(prices['date']))\n    close = prices.pivot")


@pytest.mark.parametrize("code", [PLAIN, NAIVE_TIMESTAMPS, UTC], ids=["plain dates", "naive timestamps", "UTC timestamps"])
def test_a_causal_method_is_accepted_whatever_its_dates_type(app, market, code):
    result = run_method(app.datasets, app.store.root, market["id"], "xs_mom", code, "test method")
    assert result["checks"]["causal_execution"]["batch_agrees"]
    assert result["checks"]["causal_execution"]["dates"] == len(market["dates"])
