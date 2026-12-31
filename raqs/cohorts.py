"""The deterministic half of a research team's selection: the nominated candidates of several studies, compared under
the one measurement they share.

Members never rank each other. Each completed study nominated one search backtest; this scores every nomination with
the declared objective, counts every experiment the members ran as a trial, and estimates the selection bias of
picking the best of them. The winner's sealed acceptance evaluation stays a separate, once-only step.
"""

from __future__ import annotations

from raqs.contracts import Refusal, canonical
from raqs.objectives import evaluate
from raqs.research import effective_request
from raqs.selection import analyze, block_interval, paired_confidence, paired_interval, paired_lead

MEASUREMENT = ("dataset", "protocol", "metric", "direction", "objective_function")


def measurement(request) -> str:
    """What makes two studies' scores comparable: data, protocol and objective."""
    body = request.model_dump(mode="json")
    return canonical({key: body.get(key) for key in MEASUREMENT})


# Objectives a paired resample of daily returns can decide, by the metric they rank on.
PAIRED = {"sharpe": "sharpe", "excess_return": "excess_return", "net_return": "net_return", "annual_return": "net_return"}


def daily(receipt: dict) -> dict[str, tuple[float, float]]:
    """A run's daily account return and the benchmark's, by date."""
    found = {}
    rows = receipt.get("daily", [])
    # Sealed cohort fixtures and imported evaluation receipts may carry the
    # already-normalized daily return contract without an account path or a
    # protocol header. Preserve that canonical representation directly.
    if rows and all("net_return" in row for row in rows):
        for row in rows:
            benchmark = row.get("benchmark_return", row.get("bench"))
            found[row["date"]] = (float(row["net_return"]), float(benchmark or 0.0))
        return found
    previous = receipt.get("protocol", {}).get("initial_cash")
    if previous is None:
        raise Refusal("cohort_daily", "A daily receipt needs protocol.initial_cash or normalized net_return rows")
    for row in receipt.get("daily", []):
        found[row["date"]] = ((row["account"] / previous - 1) if previous > 0 else 0.0, row.get("bench") or 0.0)
        previous = row["account"]
    return found


def _paired(leader: dict, other: dict) -> tuple[list[float], list[float], list[float]]:
    """Two runs' daily returns on their common days, with the benchmark's."""
    ours, theirs = daily(leader), daily(other)
    days = sorted(set(ours) & set(theirs))
    return [ours[day][0] for day in days], [theirs[day][0] for day in days], [ours[day][1] for day in days]


def leader_confidence(leader: dict, other: dict, objective: str) -> float | None:
    """How sure it is that the leader beats another member: the share of paired block-bootstrap resamples of their
    common days in which it does, by the objective."""
    return paired_confidence(*_paired(leader, other), objective)


def lead(leader: dict, other: dict, objective: str) -> dict:
    """The leader's lead over another run by the objective, from the same paired resamples of their common days: how
    often it leads, and the range of the lead that 90% of them support."""
    interval = paired_interval(*_paired(leader, other), objective)
    return {"ahead": leader_confidence(leader, other, objective), "difference_interval": list(interval) if interval else None}


def paired(leader: dict, other: dict, objective: str) -> dict | None:
    """The leader's lead over another run on the sessions both recorded, by the objective: the lead observed, the range
    90% of paired block-bootstrap resamples support, how often it leads in them, and which sessions were compared. A
    ranking says who scored higher; a comparison is read from this (C1 on r49: a team's answer gave no common-date
    paired result, so its comparison of two fixed rules read as partial). None without common sessions."""
    ours, theirs = daily(leader), daily(other)
    days = sorted(set(ours) & set(theirs))
    if not days:
        return None
    series = ([ours[day][0] for day in days], [theirs[day][0] for day in days], [ours[day][1] for day in days])
    interval = paired_interval(*series, objective)
    return {
        "objective": objective,
        "sessions": len(days),
        "first": days[0],
        "last": days[-1],
        "lead": paired_lead(*series, objective),
        "interval_90": list(interval) if interval else None,
        "ahead": paired_confidence(*series, objective),
    }


def evidence(receipt: dict, featured: dict | None = None, objective: str | None = None) -> dict:
    """What a reviewer asks of one run's result, from its own daily record: the range of Sharpe ratios its days support
    (90% of moving-block resamples), how often it stays ahead of the equal-weight universe across paired resamples, its
    net return with costs doubled (each day's execution cost, which receipts record as a share of the previous day's
    equity, charged once more, with the trades held fixed: a first-order estimate), its net and the universe's return
    in each calendar year it covers, the share of its account held in cash (on average and at most), the stretch at the
    start of its window it held only cash, as a long lookback's signal had no value yet, with what the universe did
    meanwhile (`cash_until`: its return and any lead include that stretch), and, beside a featured run, how often the
    featured one stays ahead by the objective."""
    series = daily(receipt)
    days = sorted(series)
    returns = [series[day][0] for day in days]
    bench = [series[day][1] for day in days]
    interval = block_interval(returns)
    # Do not turn an absent historical benchmark into a zero-return reference for this new inference.
    has_reference = bool(days) and all(row.get("bench") is not None for row in receipt.get("daily", []))
    relative_interval = paired_interval(returns, bench, bench, "excess_return") if has_reference else None
    previous, doubled = receipt["protocol"]["initial_cash"], 1.0
    for row in receipt.get("daily", []):
        doubled = (doubled * max(0.0, row["account"] / previous - (row.get("cost") or 0.0))) if previous > 0 else 0.0
        previous = row["account"]
    years: dict[str, list] = {}
    for day in days:
        year = years.setdefault(day[:4], [day, day, 1.0, 1.0])
        year[1] = day
        year[2] *= 1 + series[day][0]
        year[3] *= 1 + series[day][1]
    found = {
        "sharpe_interval": list(interval) if interval else None,
        "ahead_of_universe": paired_confidence(returns, bench, bench, "net_return") if has_reference else None,
        "relative_wealth_return": paired_lead(returns, bench, bench, "excess_return") if has_reference else None,
        "relative_wealth_interval": list(relative_interval) if relative_interval else None,
        "net_return_double_costs": doubled - 1 if days else None,
        "years": [
            {
                "year": key,
                "start": start,
                "end": end,
                "net_return": net - 1,
                "universe_return": (universe - 1) if has_reference else None,
            }
            for key, (start, end, net, universe) in years.items()
        ],
        "definitions": {
            "ahead_of_universe": {
                "unit": "fraction_of_paired_resamples",
                "meaning": "Share of paired moving-block bootstrap resamples of the recorded days in which the strategy's compounded net return exceeds the reference. The denominator is resamples, not observed days or trades. It is not a probability of future profit or outperformance.",
            },
            "sharpe_interval": "Central 90% range of annualized Sharpe across moving-block resamples of the recorded days; not an independent validation or a forecast range.",
            "relative_wealth_return": "Strategy compounded net wealth / recorded benchmark compounded wealth - 1 over the same days; a decimal return, not the percentage-point difference of their returns. Null without a complete recorded benchmark.",
            "relative_wealth_interval": "Central 90% range of that relative-wealth return across 4,000 paired moving-block resamples, block length 5 recorded observations, seed 0. Null with too few days or missing benchmark. Conditional on the saved sample and block choice; not a future-performance range, selection adjustment or independent validation.",
            "net_return_double_costs": "Fixed-trade first-order estimate charging each recorded day's execution cost once more. Orders, fills and allocation are not rerun under doubled costs.",
            "years": "Compounded returns on the recorded portion of each calendar year, which may be incomplete.",
        },
    }
    cash = [row["cash"] / row["account"] for row in receipt.get("daily", []) if row.get("cash") is not None and row.get("account")]
    if cash:
        found["cash_weight"] = {"mean": sum(cash) / len(cash), "max": max(cash)}
    rows = [row for row in receipt.get("daily", []) if row.get("cash") is not None and row.get("account")]
    formed = next((index for index, row in enumerate(rows) if row["cash"] < row["account"] * (1 - 1e-9)), len(rows))
    if formed:
        # Held nothing until then (finding 108: on D1 r24 a 250-day signal sat in cash for nine months and its lead over the
        # universe went unexplained). The date is None when it never held anything.
        first = rows[formed]["date"] if formed < len(rows) else None
        universe = 1.0
        for day in days:
            if first is None or day < first:
                universe *= 1 + series[day][1]
        found["cash_until"] = {
            "date": first,
            "sessions": formed,
            "universe_return": (universe - 1) if has_reference else None,
        }
    if featured is not None and featured is not receipt and objective:
        featured_lead = lead(featured, receipt, objective)
        found["featured_ahead"] = featured_lead["ahead"]
        found["featured_difference"] = featured_lead["difference_interval"]
        found["definitions"]["featured_ahead"] = "Share of paired moving-block resamples of common recorded days in which the featured run beats this run by the selected objective; not a share of observed days or a future probability."
        found["definitions"]["featured_difference"] = "Central 90% range of the featured run's objective lead across those paired resamples."
    return found


def compare(store, members: list[dict], searched: tuple[str, ...] = (), *, allow_single: bool = False) -> dict:
    """`searched` names studies that searched the same question without a nomination: their experiments count as
    trials too, since picking the best of a search includes the attempts that produced nothing to nominate."""
    if len(members) < (1 if allow_single else 2):
        raise Refusal("cohort_size", "Compare the nominations of at least two studies")
    if len({member["study_id"] for member in members}) != len(members):
        raise Refusal("cohort_size", "Each study contributes one nomination")
    rows = []
    for member in members:
        study_id, run_id = member["study_id"], member["run_id"]
        task = store.task(study_id)
        if (task.get("runtime") or {}).get("replay_of"):
            raise Refusal("cohort_replay", f"{study_id} is a replay for learning; it is compared with the study it replays, never ranked")
        if task["state"] != "completed":
            raise Refusal("cohort_unfinished", f"{study_id} has not finished")
        run = store.db.execute(
            "SELECT * FROM runs WHERE id=? AND task_id=? AND split='search' AND purpose='backtest' AND status='completed'",
            (run_id, study_id),
        ).fetchone()
        if run is None:
            raise Refusal("cohort_candidate", f"{run_id} is not a completed search backtest of {study_id}")
        request = effective_request(store, study_id)
        receipt = store.artifact(run["artifact_id"], task_id=study_id)
        rows.append(
            {
                "study_id": study_id,
                "run_id": run_id,
                "artifact_id": run["artifact_id"],
                "experiments": task["experiments"],
                "request": request,
                "receipt": receipt,
            }
        )
    if len({measurement(row["request"]) for row in rows}) != 1:
        raise Refusal("cohort_measurement", "Members must share dataset, protocol and objective to be compared")
    cohort_trials = sum(row["experiments"] for row in rows) + sum(store.task(study)["experiments"] for study in searched if study not in {row["study_id"] for row in rows})
    from raqs.data import Datasets
    from raqs.studies import family_trial_ledger

    datasets = Datasets(store.root)
    ledger = family_trial_ledger(store, datasets, rows[0]["request"].dataset, split="search")
    trials = max(cohort_trials, int(ledger["total_raw"]))
    untruncated_sharpes = ledger["completed_sharpes"] or None
    ranking = []
    for index, row in enumerate(rows):
        objective = evaluate(row["request"], row["receipt"]["metrics"], row["receipt"].get("risk_audit"))
        ranking.append(
            {
                "study_id": row["study_id"],
                "run_id": row["run_id"],
                "artifact_id": row["artifact_id"],
                "candidate": row["receipt"]["candidate"]["name"],
                "objective": objective,
                "metrics": {key: row["receipt"]["metrics"].get(key) for key in ("net_return", "sharpe", "max_drawdown", "turnover", "ic_mean", "rank_ic_mean") if key in row["receipt"]["metrics"]},
                "order": index,
            }
        )
    ranking.sort(key=lambda item: (not item["objective"]["feasible"], item["objective"]["value"] is None, -(item["objective"]["value"] or 0), item["order"]))
    for rank, item in enumerate(ranking, 1):
        item["rank"] = rank
        del item["order"]
    # A ranking says who scored higher; how sure that is takes the members' daily returns, paired day by day.
    request = rows[0]["request"]
    objective_of = None if request.objective_function else PAIRED.get(request.metric)
    if objective_of and request.direction != "minimize":
        receipts = {row["run_id"]: row["receipt"] for row in rows}
        leader = receipts[ranking[0]["run_id"]]
        for item in ranking[1:]:
            item["leader_confidence"] = leader_confidence(leader, receipts[item["run_id"]], objective_of)
            item["paired"] = paired(leader, receipts[item["run_id"]], objective_of)
    diagnostics = {"status": "unavailable", "code": "selection_samples", "detail": "Too few common observations"}
    # Short search windows cannot hold eight CSCV blocks; fewer, still balanced, blocks are tried and reported.
    if len(rows) == 1:
        diagnostics = {"status": "unavailable", "code": "single_nomination", "detail": "One eligible nomination; no between-candidate selection estimate"}
    for partitions in ((8, 6, 4) if len(rows) > 1 else ()):
        try:
            analysis = analyze(
                [(row["artifact_id"], row["receipt"]) for row in rows],
                {"assumed_independent_trials": max(float(trials), float(len(rows))), "partitions": partitions},
                all_trial_sharpes=untruncated_sharpes,
                n_raw=trials,
                ledger_summary=ledger,
            )
        except Refusal as error:
            diagnostics = {"status": "unavailable", "code": error.code, "detail": error.detail}
            if error.code == "selection_samples":
                continue
            break
        pbo_obj = analysis.get("pbo")
        pbo_val = pbo_obj.get("pbo") if isinstance(pbo_obj, dict) else pbo_obj
        diagnostics = {
            "status": "measured" if pbo_val is not None else "no_identifiable_selection",
            "pbo": pbo_obj,
            "dsr": analysis["dsr"],
            "effective_trials": analysis.get("effective_trials"),
            "n_eff_active": (analysis.get("dsr") or {}).get("n_eff_active"),
            "dsr_active": (analysis.get("dsr") or {}).get("dsr_active"),
            "dsr_active_status": (analysis.get("dsr") or {}).get("dsr_active_status"),
            "gate_basis": analysis.get("gate_basis") or (analysis.get("dsr") or {}).get("gate_basis"),
            "verdict": analysis.get("verdict"),
            "partitions": partitions,
            "cohort_size": analysis["cohort_size"],
            "observations": analysis["observations"],
        }
        break
    winner = ranking[0] if ranking[0]["objective"]["feasible"] and ranking[0]["objective"]["value"] is not None else None
    body = {
        "comparison_version": "cohort-v1",
        "trials": trials,
        "cohort_trials": cohort_trials,
        "ledger_summary": {
            "family_id": ledger["family_id"],
            "total_raw": ledger["total_raw"],
            "unique_candidates": ledger["unique_candidates"],
            "by_status": ledger["by_status"],
        },
        "ranking": ranking,
        "winner": winner and {"study_id": winner["study_id"], "run_id": winner["run_id"]},
        "diagnostics": diagnostics,
        "limitations": [
            "Scores are search-split results. A search ranking by itself establishes no sealed result.",
            "Trials count every experiment the members ran, not only their nominations.",
            *(["Leader confidence is the share of paired block-bootstrap resamples of the members' common search days in which the leader beats that member by the objective; 0.5 means no evidence either way. `paired` gives the lead itself on those days and the range 90% of the resamples support."] if objective_of and request.direction != "minimize" else []),
        ],
    }
    body["artifact_id"] = store.put(body, kind="cohort_selection", scope="shared", refs=[row["artifact_id"] for row in rows])
    return body


def sealed(store, studies: list[str]) -> dict:
    """Fixed rules compared on the sealed window, each evaluated there once: every study's acceptance result, and the
    first study's lead over each other one on their common sealed sessions. The order is the search ranking's, so the
    lead reads as whether the search leader stays ahead out of sample. Nothing is selected here: the rules were fixed
    before any look, and each is reported."""
    if len(studies) < 2 or len(set(studies)) != len(studies):
        raise Refusal("cohort_size", "Compare the sealed results of at least two different studies")
    rows = []
    for study_id in studies:
        run = store.db.execute("SELECT * FROM runs WHERE task_id=? AND split='accept' AND status='completed'", (study_id,)).fetchone()
        if run is None:
            raise Refusal("cohort_sealed", f"{study_id} has no sealed evaluation")
        rows.append({"study_id": study_id, "artifact_id": run["artifact_id"], "request": effective_request(store, study_id), "receipt": store.artifact(run["artifact_id"], task_id=study_id, acceptance=True)})
    if len({measurement(row["request"]) for row in rows}) != 1:
        raise Refusal("cohort_measurement", "Members must share dataset, protocol and objective to be compared")
    request = rows[0]["request"]
    objective_of = (None if request.objective_function else PAIRED.get(request.metric)) or "net_return"
    from raqs.selection import holm_bonferroni_adjust, paired_block_bootstrap_p_value

    def _sealed_pair(first_receipt: dict, second_receipt: dict) -> dict:
        base = paired(first_receipt, second_receipt, objective_of)
        s1, s2 = daily(first_receipt), daily(second_receipt)
        common_days = sorted(set(s1) & set(s2))
        if len(common_days) >= 10:
            boot = paired_block_bootstrap_p_value(
                [s1[d][0] for d in common_days],
                [s2[d][0] for d in common_days],
                benchmark_returns=[s2[d][1] for d in common_days],
                objective=objective_of,
                draws=20_000,
                seed=0,
            )
            base = {**base, "bootstrap_20k": boot}
        return base

    pairs = [
        {"first": first["study_id"], "second": second["study_id"], "paired": _sealed_pair(first["receipt"], second["receipt"])}
        for index, first in enumerate(rows)
        for second in rows[index + 1 :]
    ]
    leader_pairs = [pair for pair in pairs if pair["first"] == rows[0]["study_id"]]
    # Preserve full family size m = len(leader_pairs) in Holm-Bonferroni (W3V5-Q-P1-02):
    # NEVER drop p_value=None (e.g. baseline_ruined / insufficient common days) pairs and shrink m;
    # plug conservative p=1.0 and disclose all_computable=False + uncomputable_pairs.
    any_bootstrap = any(isinstance((pair.get("paired") or {}).get("bootstrap_20k"), dict) for pair in leader_pairs)
    holm_summary = None
    if leader_pairs and any_bootstrap:
        conservative_pvals: list[float] = []
        uncomputable_pairs: list[dict] = []
        for pair in leader_pairs:
            boot = (pair.get("paired") or {}).get("bootstrap_20k")
            if isinstance(boot, dict) and boot.get("p_value") is not None:
                conservative_pvals.append(float(boot["p_value"]))
            else:
                conservative_pvals.append(1.0)
                uncomputable_pairs.append({
                    "second": pair["second"],
                    "reason": (boot.get("reason") or boot.get("status") or "insufficient_common_days") if isinstance(boot, dict) else "insufficient_common_days",
                })
        # Strictly preserve global M_max=5 cap (CODEX §14.17): never widen m_max above 5!
        holm_summary = holm_bonferroni_adjust(conservative_pvals, alpha=0.05, m_max=5)
        holm_summary["all_computable"] = len(uncomputable_pairs) == 0
        holm_summary["uncomputable_pairs"] = uncomputable_pairs
    by_other = {pair["second"]: pair["paired"] for pair in leader_pairs}
    members = [
        {
            "study_id": row["study_id"],
            "artifact_id": row["artifact_id"],
            "candidate": row["receipt"]["candidate"]["name"],
            "metrics": {key: row["receipt"]["metrics"].get(key) for key in ("net_return", "sharpe", "max_drawdown", "turnover") if key in row["receipt"]["metrics"]},
            **({"paired": by_other[row["study_id"]]} if index else {}),
        }
        for index, row in enumerate(rows)
    ]
    body = {
        "comparison_version": "cohort-sealed-v2",
        "members": members,
        "pairs": pairs,
        **({"holm_bonferroni": holm_summary} if holm_summary is not None else {}),
        "limitations": [
            "Each rule was evaluated once on the sealed window; the rules were fixed before any result, so reporting every one selects nothing.",
            "Each pair uses its common sealed sessions, a 90% paired block-bootstrap interval, and 20,000-draw Holm-Bonferroni FWER control.",
        ],
    }
    body["artifact_id"] = store.put(body, kind="cohort_sealed", scope="shared", refs=[row["artifact_id"] for row in rows])
    return body
