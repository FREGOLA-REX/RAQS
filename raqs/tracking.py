"""An adopted strategy's record (platform design §42): one simulated account of its version in use under the strategy's
rules, over every trading day the newest snapshot of its data holds, split at its evidence cutoff (the last data date
whose numbers informed choosing or adopting it). Before the cutoff is in-sample; after it is out-of-sample, the honest
evidence about the version, watched with a decay check. Evaluation only; nothing is traded.

The record is one run through the one backtest entry point, owned by the study that measured the version and kept apart
from it as its own split (`track`): the study's report, selection and trial count read only its search and acceptance
runs. When the user changes the strategy's rules (raqs/strategy_rules.py) the record is measured again under them.
"""

from __future__ import annotations

import json
import math

import numpy as np

from raqs.contracts import AssetContent, Candidate, Protocol, Refusal, canonical, digest

# The decay check waits for this many out-of-sample trading days, and resamples the in-sample days in blocks of this length.
DECAY_DAYS = 60
DECAY_BLOCK = 5
DECAY_RESAMPLES = 2000
# The chart keeps at most this many points of the record.
SERIES_POINTS = 400
METRICS = ("net_return", "gross_return", "sharpe", "max_drawdown", "turnover", "trading_days", "total_execution_cost")


def summary(receipt: dict) -> dict:
    """A run's headline figures, with the benchmark over the same days and the strategy against it as a wealth ratio,
    the way the report shows them: a period the whole market rose in says little without the market beside it."""
    metrics = receipt.get("metrics", {})
    figures = {key: metrics.get(key) for key in METRICS}
    benchmark = None
    for row in receipt.get("daily", []):
        if row.get("bench") is not None:
            benchmark = (1 if benchmark is None else benchmark) * (1 + row["bench"])
    figures["benchmark_return"] = None if benchmark is None else benchmark - 1
    figures["excess_return"] = None if benchmark is None or figures["net_return"] is None else (1 + figures["net_return"]) / benchmark - 1
    return figures


class Tracking:
    def __init__(self, app):
        self.app = app
        self.store = app.store

    def basis(self, strategy_id: str) -> dict:
        """What a strategy is followed against: its version in use and the run that measured it."""
        active = self.app.assets.active(strategy_id)
        if active["asset"]["kind"] != "strategy":
            raise Refusal("tracking_kind", "Only strategies are tracked")
        version = active["version"]
        run = adopted = None
        # Resolve the LATEST adoption of `version` (handles A -> B -> A reactivation via latest activation/decided timestamp).
        activations = [
            ev
            for ev in self.app.assets.activations(asset_id=strategy_id)
            if ev.get("version") == version and ev.get("proposal_id")
        ]
        ordered_proposal_ids: list[str] = []
        for ev in reversed(activations):
            pid = ev["proposal_id"]
            if pid and pid not in ordered_proposal_ids:
                ordered_proposal_ids.append(pid)
        proposals = list(
            self.store.db.execute(
                "SELECT id, body, refs FROM proposals WHERE asset_id=? AND state='adopted' ORDER BY COALESCE(decided, created) DESC, created DESC",
                (strategy_id,),
            ).fetchall()
        )
        by_id = {row["id"]: row for row in proposals}
        ordered_proposals = [by_id[pid] for pid in ordered_proposal_ids if pid in by_id] + [
            row for row in proposals if row["id"] not in set(ordered_proposal_ids)
        ]
        for proposal in ordered_proposals:
            if digest(AssetContent.model_validate(json.loads(proposal["body"])["asset"])) != version:
                continue
            for ref in json.loads(proposal["refs"]):
                run = self.store.db.execute("SELECT * FROM runs WHERE artifact_id=? AND status='completed' AND purpose='backtest'", (ref,)).fetchone()
                if run is not None:
                    adopted = {"id": proposal["id"], "refs": json.loads(proposal["refs"])}
                    break
            if run is not None:
                break
        if run is None:
            raise Refusal("tracking_basis", "This strategy has no measured run to follow")
        return {"strategy": strategy_id, "version": version, "name": active["asset"]["name"], "candidate": active["asset"]["content"], "run": dict(run), "proposal": adopted}

    def cutoff(self, strategy_id: str, basis: dict | None = None) -> dict:
        """The version's evidence cutoff: the last data date whose numbers informed choosing or adopting it. The latest of
        its study's search end; the study's holdout end, when its holdout check ran on this version; and the end of the
        test its adoption was decided on (the comparison with the version it replaced, or an automatic research run's
        one look), read from the comparison the adoption carries. Derived from records that never change."""
        basis = basis or self.basis(strategy_id)
        run = basis["run"]
        researched = Protocol.model_validate_json(run["protocol"])
        found = [{"kind": "search", "date": researched.search_end}]
        accepted = self.store.db.execute(
            "SELECT 1 FROM runs WHERE task_id=? AND split='accept' AND status='completed' AND candidate=?", (run["task_id"], run["candidate"])
        ).fetchone()
        if accepted is not None:
            found.append({"kind": "holdout", "date": researched.accept_end})
        proposal = basis.get("proposal") or {}
        refs = list(proposal.get("refs", []))
        stored = self.store.db.execute("SELECT artifact FROM strategy_comparisons WHERE proposal=?", (proposal.get("id"),)).fetchone() if proposal else None
        if stored is not None:
            refs.append(stored["artifact"])
        tests = []
        for ref in dict.fromkeys(refs):
            try:
                body = self.store.artifact(ref)
            except Refusal:
                continue
            window = (body.get("test") or {}).get("window") if isinstance(body, dict) else None
            if window:
                tests.append(window[1])
        if tests:
            found.append({"kind": "comparison", "date": max(tests)})
        # AQR-DEEP-R-Q10: Across A -> B -> A rollbacks (`kind == 'rollback'`), `assets._rollback_version` records
        # `proposal_id=None`. Never allow rolling back to an earlier version to dial the OOS cutoff backwards into
        # days already observed during B's adoption/comparison/monitoring history!
        all_activations = self.app.assets.activations(asset_id=strategy_id)
        has_rollback = any(ev.get("kind") == "rollback" for ev in all_activations)
        if has_rollback:
            prior_dates: list[str] = []
            for prop_row in self.store.db.execute(
                "SELECT id, refs FROM proposals WHERE asset_id=? AND state='adopted'",
                (strategy_id,),
            ):
                p_refs = list(json.loads(prop_row["refs"]))
                comp = self.store.db.execute(
                    "SELECT artifact FROM strategy_comparisons WHERE proposal=?",
                    (prop_row["id"],),
                ).fetchone()
                if comp is not None:
                    p_refs.append(comp["artifact"])
                for p_ref in dict.fromkeys(p_refs):
                    p_run = self.store.db.execute(
                        "SELECT protocol, task_id, candidate FROM runs WHERE artifact_id=? AND status='completed'",
                        (p_ref,),
                    ).fetchone()
                    if p_run is not None:
                        p_proto = Protocol.model_validate_json(p_run["protocol"])
                        prior_dates.append(p_proto.search_end)
                        p_acc = self.store.db.execute(
                            "SELECT 1 FROM runs WHERE task_id=? AND split='accept' AND status='completed' AND candidate=?",
                            (p_run["task_id"], p_run["candidate"]),
                        ).fetchone()
                        if p_acc is not None:
                            prior_dates.append(p_proto.accept_end)
                    try:
                        p_body = self.store.artifact(p_ref)
                    except Refusal:
                        continue
                    p_win = (p_body.get("test") or {}).get("window") if isinstance(p_body, dict) else None
                    if p_win:
                        prior_dates.append(str(p_win[1]))
            if prior_dates:
                found.append({"kind": "rollback_floor", "date": max(prior_dates)})
        return {"date": max(item["date"] for item in found), "from": found}

    def status(self, strategy_id: str) -> dict:
        """Where the strategy stands under its rules: the record of its version in use over all the data, split at the
        version's evidence cutoff, with the decay check; `stale` when newer data or changed rules call for measuring it
        again."""
        from raqs.strategy_rules import described, measurement_of

        basis = self.basis(strategy_id)
        run = basis["run"]
        studied = self.app.datasets.metadata(run["dataset"])
        newest_id = self.app.datasets.latest(run["dataset"])
        newest = self.app.datasets.metadata(newest_id)
        researched = Protocol.model_validate_json(run["protocol"])
        rules_key, rules = self.app.strategy_rules.current(strategy_id)
        protocol = self._protocol(rules, researched)
        cutoff = self.cutoff(strategy_id, basis)
        window = [newest["dates"][0], newest["dates"][-1]]
        found = self._measured(run["task_id"], basis["candidate"], rules.measurement, newest_id, window)
        record = None
        if found is not None:
            # The record's figures read only its daily account and protocol: the light copy, not the full receipt with
            # its per-instrument tables, which every listing of strategies would otherwise parse again.
            receipt = self.store.artifact_light(found["artifact_id"], task_id=run["task_id"])
            record = {
                "run": found["run"],
                "artifact_id": found["artifact_id"],
                "dataset": found["dataset"],
                "window": found["window"],
                "engine": found["engine"],
                "at": found["at"],
                "parts": parts(receipt, cutoff["date"]),
                "decay": decay(receipt, cutoff["date"]),
                "series": series(receipt),
                **({"internal_reconciliation": receipt["internal_reconciliation"]} if receipt.get("internal_reconciliation") is not None else {}),
                **({"delisting_settlements": receipt["delisting_settlements"]} if receipt.get("delisting_settlements") is not None else {}),
            }
        # The version in use as the user counts versions, oldest first, and when it was adopted.
        made = list(reversed(self.app.assets.history(strategy_id)["versions"]))
        number = next(index for index, item in enumerate(made, 1) if item["version"] == basis["version"])
        matching_activations = [
            ev for ev in self.app.assets.activations(asset_id=strategy_id) if ev.get("version") == basis["version"]
        ]
        adopted_at = matching_activations[-1]["at"] if matching_activations else made[number - 1]["created"]
        return {
            "strategy": strategy_id,
            "name": basis["name"],
            "version": basis["version"],
            "number": number,
            "adopted": adopted_at,
            "study": run["task_id"],
            "projects": self.app.projects.of("study", run["task_id"]),
            "simulated": studied["source"].get("kind") == "simulated",
            "data": {"studied": run["dataset"], "studied_end": studied["end"], "studied_instruments": len(studied["instruments"]), "newest": newest_id, "newest_end": newest["end"], "newest_instruments": len(newest["instruments"])},
            # The record is measured under the strategy's rules in force; `measured_again` when they differ from the
            # study's own, so even its in-sample figures are not the study's.
            "rules": {"digest": rules_key, "described": described(rules.measurement), "measured_again": measurement_of(researched) != rules.measurement, "objective": rules.objective},
            "cutoff": cutoff,
            "out_of_sample_days": sum(1 for day in newest["dates"] if day > cutoff["date"]),
            "record": record,
            "protocol": protocol.model_dump(mode="json"),
            # Newer data than the record covers, or rules the record was not measured under.
            "stale": record is None,
        }

    def update(self, strategy_id: str, cancelled=lambda: False) -> dict:
        """Measure the record again when the newest data or the rules in force call for it: one run over every
        trading day of the newest snapshot."""
        status = self.status(strategy_id)
        if not status["stale"]:
            return status
        basis = self.basis(strategy_id)
        newest = self.app.datasets.metadata(status["data"]["newest"])
        self.app.engine.run(
            basis["run"]["task_id"],
            status["data"]["newest"],
            Protocol.model_validate(status["protocol"]),
            Candidate.model_validate(basis["candidate"]),
            split="track",
            window=(newest["dates"][0], newest["dates"][-1]),
            # Following the version in use: its record is read, nothing is chosen from it (platform design §51).
            look="monitoring",
            cancelled=cancelled,
        )
        after = self.status(strategy_id)
        if after["stale"]:
            raise Refusal("tracking_unmatched", "The record was measured, but its run does not match the rules in force; this is a platform fault, not something to retry")
        return after

    def list(self) -> list[dict]:
        """Every adopted strategy with where it stands; one that cannot be followed says why."""
        items = []
        for asset in self.app.assets.list():
            if asset["kind"] != "strategy":
                continue
            try:
                items.append(self.status(asset["id"]))
            except Refusal as refusal:
                items.append({"strategy": asset["id"], "name": asset["name"], "unavailable": refusal.detail})
        return items

    @staticmethod
    def _protocol(rules, researched: Protocol) -> Protocol:
        """The strategy's measurement over its research windows: what its record uses."""
        return Protocol.model_validate({**rules.measurement, **{key: getattr(researched, key) for key in ("train_end", "search_start", "search_end", "accept_start", "accept_end")}})

    def _measured(self, study_id: str, candidate: dict, measurement: dict, dataset: str, window: list) -> dict | None:
        """The latest tracking run of `candidate` on `window` of `dataset`, measured under `measurement`."""
        from raqs.strategy_rules import measurement_of

        for row in self.store.db.execute(
            "SELECT * FROM runs WHERE task_id=? AND split='track' AND status='completed' AND candidate=? AND dataset=? ORDER BY created DESC",
            (study_id, canonical(Candidate.model_validate(candidate)), dataset),
        ).fetchall():
            if json.loads(row["window"]) != list(window) or measurement_of(Protocol.model_validate_json(row["protocol"])) != measurement:
                continue
            light = self.store.artifact_light(row["artifact_id"], task_id=study_id)
            return {"run": row["id"], "artifact_id": row["artifact_id"], "dataset": row["dataset"], "window": list(window), "engine": light.get("versions", {}).get("source"), "at": row["created"]}
        return None


def _figures(rows: list[dict], opening: float, annualization: int, risk_free_annual: float = 0.0) -> dict | None:
    """One stretch of an account: its return, the benchmark's over the same days and the account against it (as a
    wealth ratio), risk-free-adjusted Sharpe, deepest drawdown and charges."""
    if not rows:
        return None
    equity = [opening] + [float(row["account"]) for row in rows]
    returns = np.array([(equity[i + 1] / equity[i] - 1) if equity[i] > 0 else 0.0 for i in range(len(rows))])
    rf_daily = (1.0 + float(risk_free_annual)) ** (1.0 / max(1, int(annualization))) - 1.0
    excess_rf = returns - rf_daily
    net = (equity[-1] / equity[0] - 1) if equity[0] > 0 else 0.0
    benchmark = math.prod(1 + float(row["bench"]) for row in rows) - 1 if all(row.get("bench") is not None for row in rows) else None
    peak, deepest = equity[0], 0.0
    for value in equity:
        peak = max(peak, value)
        deepest = min(deepest, (value / peak - 1) if peak > 0 else 0.0)
    spread = float(excess_rf.std(ddof=1)) if len(excess_rf) > 1 else 0.0
    return {
        "start": rows[0]["date"],
        "end": rows[-1]["date"],
        "trading_days": len(rows),
        "net_return": net,
        "benchmark_return": benchmark,
        "excess_return": None if benchmark is None else (1 + net) / (1 + benchmark) - 1,
        "sharpe": float(excess_rf.mean() / spread * math.sqrt(annualization)) if spread > 0 else None,
        "max_drawdown": deepest,
        # daily[].cost is a daily cost rate (cost / prev_equity); convert back to account currency matching audit.py:213.
        "total_execution_cost": float(sum(equity[i] * float(row.get("cost") or 0.0) for i, row in enumerate(rows))),
    }


def parts(receipt: dict, cutoff: str, until: str | None = None) -> dict:
    """A record split at the evidence cutoff: in-sample (days up to it), out-of-sample (days after it) and the whole.
    `until` leaves out that day and every later one (what a reader who must not see them is given)."""
    rows = [row for row in receipt.get("daily", []) if until is None or row["date"] < until]
    opening = float(receipt.get("protocol", {}).get("initial_cash") or (rows[0]["account"] if rows else 1.0))
    perf = receipt.get("protocol", {}).get("performance", {}) or {}
    annualization = int(perf.get("annualization") or 252)
    risk_free_annual = float(perf.get("risk_free_annual") or 0.0)
    before = [row for row in rows if row["date"] <= cutoff]
    after = [row for row in rows if row["date"] > cutoff]
    return {
        "in_sample": _figures(before, opening, annualization, risk_free_annual),
        "out_of_sample": _figures(after, float(before[-1]["account"]) if before else opening, annualization, risk_free_annual),
        "whole": _figures(rows, opening, annualization, risk_free_annual),
    }


def _causal_hac_cusum(inside: np.ndarray, outside: np.ndarray, outside_dates: list[str], *, k_sigma: float = 0.5, threshold: float = 4.0) -> dict:
    """Strictly causal one-sided downward HAC-standardized CUSUM on out-of-sample excess returns using ONLY in-sample
    mean and Newey-West long-run standard deviation (AQR-DEEP-R-Q10)."""
    n_in = len(inside)
    if n_in < 20 or len(outside) == 0:
        return {"status": "insufficient_history", "statistic": None, "threshold": threshold, "triggered": False, "breach_date": None, "long_run_std": None}
    mu_in = float(np.mean(inside))
    centered = inside - mu_in
    max_lag = min(int(math.floor(4.0 * ((n_in / 100.0) ** (2.0 / 9.0)))), max(1, n_in // 4))
    gamma0 = float(np.dot(centered, centered) / n_in)
    lr_var = gamma0
    for lag in range(1, max_lag + 1):
        weight = 1.0 - lag / (max_lag + 1.0)
        cov = float(np.dot(centered[lag:], centered[:-lag]) / n_in)
        lr_var += 2.0 * weight * cov
    lr_std = float(math.sqrt(max(lr_var, 1e-16)))
    if not np.isfinite(lr_std) or lr_std <= 1e-12:
        return {"status": "degenerate_variance", "statistic": None, "threshold": threshold, "triggered": False, "breach_date": None, "long_run_std": None}
    c_val = 0.0
    max_c = 0.0
    breach_date = None
    for idx, x_t in enumerate(outside):
        z_drop = (mu_in - float(x_t)) / lr_std
        c_val = max(0.0, c_val + z_drop - k_sigma)
        if c_val > max_c:
            max_c = c_val
        if breach_date is None and c_val >= threshold:
            breach_date = outside_dates[idx] if idx < len(outside_dates) else None
    return {
        "status": "measured",
        "statistic": round(float(c_val), 6),
        "peak_statistic": round(float(max_c), 6),
        "threshold": float(threshold),
        "triggered": breach_date is not None,
        "breach_date": breach_date,
        "long_run_std": round(lr_std, 8),
    }


def decay(receipt: dict, cutoff: str, seed: int = 0) -> dict:
    """Where the out-of-sample stretch falls against what the in-sample one implies: its return against the benchmark
    beside the 5th to 95th percentile of the in-sample days' returns against the benchmark, resampled in blocks over a
    stretch of the same length, plus a strictly causal HAC CUSUM detector. Below the 5th percentile is the warning;
    nothing before DECAY_DAYS out-of-sample days."""
    rows = [row for row in receipt.get("daily", []) if row.get("bench") is not None]
    opening = float(receipt.get("protocol", {}).get("initial_cash") or 1.0)
    equity = [opening] + [float(row["account"]) for row in rows]
    excess = np.array([((equity[i + 1] / equity[i]) if equity[i] > 0 else 1.0) / (1 + float(row["bench"])) - 1 for i, row in enumerate(rows)])
    in_mask = [row["date"] <= cutoff for row in rows]
    out_mask = [row["date"] > cutoff for row in rows]
    inside = excess[in_mask] if len(rows) else excess
    outside = excess[out_mask] if len(rows) else excess
    outside_dates = [row["date"] for row, keep in zip(rows, out_mask) if keep]
    cusum = _causal_hac_cusum(inside, outside, outside_dates)
    if len(outside) < DECAY_DAYS:
        return {"status": "too_few_days", "days": int(len(outside)), "needed": DECAY_DAYS, "cusum": cusum, "recommended_action": "retire" if cusum.get("triggered") else "none"}
    if len(inside) < max(DECAY_DAYS, DECAY_BLOCK * 4):
        return {"status": "too_little_history", "days": int(len(outside)), "in_sample_days": int(len(inside)), "cusum": cusum, "recommended_action": "none"}
    blocks = math.ceil(len(outside) / DECAY_BLOCK)
    starts = np.random.default_rng(seed).integers(0, len(inside) - DECAY_BLOCK + 1, size=(DECAY_RESAMPLES, blocks))
    paths = inside[(starts[:, :, None] + np.arange(DECAY_BLOCK)).reshape(DECAY_RESAMPLES, -1)[:, : len(outside)]]
    resampled = np.prod(1 + paths, axis=1) - 1
    low, high = (float(value) for value in np.percentile(resampled, [5, 95]))
    observed = float(np.prod(1 + outside) - 1)
    position = "below" if observed < low else "above" if observed > high else "within"
    action = "retire" if (position == "below" and cusum.get("triggered")) else ("review_deweight" if (position == "below" or cusum.get("triggered")) else "none")
    return {"status": "measured", "days": int(len(outside)), "observed": observed, "range": [low, high], "position": position, "cusum": cusum, "recommended_action": action}


def series(receipt: dict) -> list[dict]:
    """The record's account and the benchmark, each as a multiple of where it started, for the chart: every day, or
    evenly spaced days when there are more than SERIES_POINTS (the last day always kept)."""
    rows = receipt.get("daily", [])
    opening = float(receipt.get("protocol", {}).get("initial_cash") or (rows[0]["account"] if rows else 1.0))
    benchmark, points = 1.0, []
    for row in rows:
        benchmark *= 1 + float(row.get("bench") or 0.0)
        points.append({"date": row["date"], "strategy": float(row["account"]) / opening, "benchmark": benchmark})
    step = max(1, math.ceil(len(points) / SERIES_POINTS))
    kept = points[::step]
    return kept if not points or kept[-1] is points[-1] else [*kept, points[-1]]
