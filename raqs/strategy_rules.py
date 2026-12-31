"""How an adopted strategy is measured and what counts as better (platform design §31): one set of rules per strategy,
owned by the strategy rather than by a study or a loop.

Its first research sets them; only the user changes them, each change a new version with its reason, never an edit of
the old one. Every study of the strategy works under them (the user's improvement studies and its loop's rounds), so a
next version and the version in use are always measured alike. The windows follow one timeline: the trading days since
the version in use's research are data it never saw; the latest stretch of them is the test both versions run on, the
stretch before it is where a new version is searched for, and everything earlier only trains and warms up.
"""

from __future__ import annotations

import json
import time
from typing import Literal

from pydantic import Field

from raqs.contracts import (
    Candidate,
    Measurement,
    Protocol,
    Refusal,
    TaskRequest,
    Value,
    canonical,
    describe_sell_tax,
    digest,
)

# Which recorded uses of a test's dates make it reused (platform design §51): selection looks only; a strategy's
# record followed there is named. v1 counted every tracking run.
EXPOSURE_CHECK = "selection-looks-v2"

WINDOWS = ("train_end", "search_start", "search_end")
ACCEPT = ("accept_start", "accept_end")
# The test is the latest third of the days since the research, and never shorter than this; the search before it is
# never shorter than its minimum either. A shorter test the user asks for is still at least MIN_TEST_ASKED days.
MIN_TEST = 60
MIN_SEARCH = 60
MIN_TEST_ASKED = 40
OBJECTIVES = {
    "excess_return": "after-cost return against the benchmark",
    "net_return": "after-cost return",
    "sharpe": "Sharpe ratio",
}
# What a study of the strategy ranks its trials by, for each objective: over the same days the universe is the same,
# so ranking by return after costs ranks by return against it too.
RANKING = {"excess_return": "net_return", "net_return": "net_return", "sharpe": "sharpe"}
CHANGEABLE = ("measurement", "objective", "drawdown_not_worse", "max_features", "max_turnover")
EPSILON = 1e-9



class Rules(Value):
    """A strategy's evaluator: the data it is measured on, how, and what counts as a better version."""

    family: str = Field(description="A dataset snapshot; each study uses the newest snapshot of its family")
    measurement: dict = Field(description="Protocol fields other than the windows")
    objective: Literal["excess_return", "net_return", "sharpe"] = "excess_return"
    drawdown_not_worse: bool = True
    max_features: int = Field(default=8, ge=1, le=64)
    max_turnover: float | None = Field(default=None, gt=0, le=500, description="Most turnover a year, in multiples of equity traded")


def measurement_of(protocol: Protocol) -> dict:
    return protocol.model_dump(mode="json", exclude={*WINDOWS, *ACCEPT})


def normalized(measurement: dict) -> dict:
    """A measurement as the current protocol reads it: a field the protocol gained after the rules were written takes
    its default, so the rules still equal the measurement of every run measured the same way."""
    return Measurement.model_validate(measurement).model_dump(mode="json")


def better_means(rules: "Rules", against: str = "the version in use") -> str:
    """What counts as better under the rules, in words; `against` is what a configuration is compared with (a question
    line's baseline or controls, §43.9)."""
    return (
        f"higher {OBJECTIVES[rules.objective]} than {against} measured alike"
        + (", with a maximum drawdown no worse" if rules.drawdown_not_worse else "")
        + (f", trading at most {rules.max_turnover:g} times its equity a year, buys plus sells" if rules.max_turnover else "")
    )


def annual_turnover(figures: dict) -> float | None:
    """Turnover a year, in multiples of equity traded, from a run's turnover over its trading days."""
    turnover, days = figures.get("turnover"), figures.get("trading_days")
    return None if turnover is None or not days else turnover * 252 / days


def shortfalls(rules: "Rules", candidate: dict, baseline: dict, *, objective: bool = True, against: str = "the version in use") -> list[str]:
    """Why `candidate`'s figures are not better than `baseline`'s by the rules; none when they are. `against` names what
    `baseline` measured: the version in use, or a question line's baseline or control. With `objective` false, only the
    constraints: what a configuration must keep whatever else decides it."""
    reasons = []
    if objective:
        named = OBJECTIVES[rules.objective]
        ours, theirs = candidate.get(rules.objective), baseline.get(rules.objective)
        if theirs is None:
            reasons.append(f"{against[:1].upper()}{against[1:]} has no {named} to compare with")
        elif ours is None or ours <= theirs + EPSILON:
            reasons.append(f"Its {named} is not higher than {against}")
    if rules.max_turnover:
        turnover = annual_turnover(candidate)
        if turnover is None:
            reasons.append("Its turnover is missing, so it cannot be shown to keep the turnover limit")
        elif turnover > rules.max_turnover + EPSILON:
            reasons.append(f"It trades {turnover:.1f} times its equity a year, buys plus sells; the rules allow {rules.max_turnover:g}")
    drawdowns = candidate.get("max_drawdown"), baseline.get("max_drawdown")
    if rules.drawdown_not_worse and None in drawdowns:
        reasons.append("A maximum drawdown is missing, so it cannot be shown to be no worse")
    elif rules.drawdown_not_worse and drawdowns[0] < drawdowns[1] - EPSILON:
        reasons.append(f"Its maximum drawdown is worse than {against}")
    return reasons


def merged(base: dict, changes: dict) -> dict:
    """`base` with `changes` laid over it field by field: naming one execution setting keeps the others."""
    result = dict(base)
    for key, value in changes.items():
        result[key] = merged(result[key], value) if isinstance(value, dict) and isinstance(result.get(key), dict) else value
    return result


def described(measurement: dict, *, minimum_basis: str | None = None) -> str:
    """How a strategy is measured, in the reader's words."""
    execution = measurement.get("execution") or {}
    fill = "next close" if execution.get("price") == "next_close" else "next open"
    cost = (measurement.get("fee_bps") or 0) + (measurement.get("slippage_bps") or 0)
    tax = describe_sell_tax(measurement.get("sell_tax", "flat"), measurement.get("sell_tax_bps") or 0)
    benchmark = measurement.get("benchmark") or "the equal-weight universe"
    custom = ", plus a custom cost model written in the study" if measurement.get("custom_costs") else ""
    minimum = measurement.get("min_fee") or 0
    if measurement.get("slippage_tiers"):
        from raqs.slippage import describe_tiers

        sides = f"{measurement.get('fee_bps') or 0:g} bps commission per side and {describe_tiers(measurement['slippage_tiers'], measurement.get('slippage_bps') or 0)}"
    elif minimum:
        sides = f"{measurement.get('fee_bps') or 0:g} bps commission and {measurement.get('slippage_bps') or 0:g} bps cash slippage per side"
    else:
        sides = f"{cost:g} bps per side"
    floor = ""
    if minimum:
        basis = {"commission": "minimum commission", "legacy_combined_charges": "minimum combined cash charge"}.get(minimum_basis, "minimum fee")
        floor = f", {minimum:g} {basis} per fill in account currency"
    return f"{sides}{floor}{custom}, {tax}, fills at the {fill}, benchmarked against {benchmark}"


def ensure_tables(store) -> None:
    """Rules bodies by digest (shared: two strategies measured alike have the same rules), each strategy's rules in
    force, and its history: one row per change, with its reason, even back to rules it had before."""
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS strategy_rules_versions (
      digest TEXT PRIMARY KEY, strategy TEXT NOT NULL, body TEXT NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL,
      created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS strategy_rules (strategy TEXT PRIMARY KEY, rules TEXT NOT NULL, updated REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS strategy_rules_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, strategy TEXT NOT NULL, digest TEXT NOT NULL, reason TEXT NOT NULL,
      source TEXT NOT NULL, created REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS strategy_rules_changes_by_strategy ON strategy_rules_changes(strategy, created);
    CREATE TABLE IF NOT EXISTS strategy_comparisons (
      proposal TEXT PRIMARY KEY, artifact TEXT NOT NULL, rules TEXT NOT NULL, created REAL NOT NULL);
    """)
    # Before the history had rows of its own, each version row stood for the change that first made it; a strategy
    # whose rules matched another's had no row. Once: every version row becomes a change, and rules in force with no
    # change behind them were set by the strategy's research.
    if store.db.execute("SELECT 1 FROM strategy_rules_changes LIMIT 1").fetchone() is None:
        store.db.execute("INSERT INTO strategy_rules_changes(strategy, digest, reason, source, created) SELECT strategy, digest, reason, source, created FROM strategy_rules_versions ORDER BY created")
        store.db.execute(
            "INSERT INTO strategy_rules_changes(strategy, digest, reason, source, created) SELECT r.strategy, r.rules, 'Set by its research', 'research', r.updated FROM strategy_rules r "
            "WHERE NOT EXISTS (SELECT 1 FROM strategy_rules_changes c WHERE c.strategy=r.strategy AND c.digest=r.rules)"
        )
    store.db.commit()


def format_insufficient_windows_message(
    unseen_days: int,
    studied_end: str,
    min_search: int,
    test_days: int,
) -> str:
    """Single canonical strategy-windows waiting message parsed cleanly by Studio i18n (UX-POLISH-05)."""
    return (
        f"{unseen_days} trading days since the research (its data ended {studied_end[:10]}): "
        f"too few to search on at least {min_search} and hold out {test_days} as the test. "
        "Bring the data up to date, start the search earlier, or ask for a shorter test."
    )


class StrategyRules:
    def __init__(self, app):
        self.app = app
        self.store = app.store
        ensure_tables(self.store)

    # The rules

    def measured(self, strategy_id: str) -> bool:
        """Whether the strategy has rules to follow: set already, or a run that measured its version in use. One never
        measured (installed or kept without a study) is measured first by the next study of it, which sets them."""
        if self.store.db.execute("SELECT 1 FROM strategy_rules WHERE strategy=?", (strategy_id,)).fetchone():
            return True
        try:
            self.app.tracking.basis(strategy_id)
        except Refusal as error:
            if error.code != "tracking_basis":
                raise
            return False
        return True

    def current(self, strategy_id: str) -> tuple[str, Rules]:
        """The rules in force and their digest; on first use, the measurement the version in use's research used."""
        row = self.store.db.execute("SELECT rules FROM strategy_rules WHERE strategy=?", (strategy_id,)).fetchone()
        if row is not None:
            return row["rules"], self.get(row["rules"])
        basis = self.app.tracking.basis(strategy_id)
        studied = Protocol.model_validate_json(basis["run"]["protocol"])
        rules = self._settled(Rules(family=basis["run"]["dataset"], measurement=measurement_of(studied)))
        key = self._keep(strategy_id, rules, "Set by its research", "research")
        self.store.db.execute("INSERT OR IGNORE INTO strategy_rules VALUES(?,?,?)", (strategy_id, key, time.time()))
        self.store.db.commit()
        row = self.store.db.execute("SELECT rules FROM strategy_rules WHERE strategy=?", (strategy_id,)).fetchone()
        return row["rules"], self.get(row["rules"])

    def set_for_line(self, line_id: str, rules: Rules, reason: str) -> str:
        """A question line's rules, set when its automatic research starts (§43.9); later changes are the user's, as for
        a strategy."""
        key = self._keep(line_id, self._settled(rules), reason, "user")
        self.store.db.execute("INSERT OR IGNORE INTO strategy_rules VALUES(?,?,?)", (line_id, key, time.time()))
        return key

    def get(self, key: str) -> Rules:
        row = self.store.db.execute("SELECT body FROM strategy_rules_versions WHERE digest=?", (key,)).fetchone()
        if row is None:
            raise Refusal("evaluator_changed", "The strategy's rules are missing")
        body = json.loads(row["body"])
        if digest(body) != key:
            raise Refusal("evaluator_changed", "The strategy's stored rules no longer match what was set; only the user changes them, as new rules")
        rules = Rules.model_validate(body)
        return rules.model_copy(update={"measurement": normalized(rules.measurement)})

    def view(self, strategy_id: str, against: str = "the version in use") -> dict:
        """The rules as the strategy's page shows them: what they are in words, and every change with its reason."""
        key, rules = self.current(strategy_id)
        rows = self.store.db.execute("SELECT digest, reason, source, created FROM strategy_rules_changes WHERE strategy=? ORDER BY created DESC, id DESC", (strategy_id,)).fetchall()
        # The latest change to the rules in force is the one in force; an earlier change to the same rules is history.
        latest = next((index for index, row in enumerate(rows) if row["digest"] == key), None)
        history = [{"digest": row["digest"], "reason": row["reason"], "source": row["source"], "created": row["created"], "in_force": index == latest} for index, row in enumerate(rows)]
        return {
            "strategy": strategy_id,
            "digest": key,
            **rules.model_dump(mode="json"),
            "described": described(rules.measurement),
            "better_means": better_means(rules, against),
            "history": history,
        }

    def change(self, strategy_id: str, changes: dict, reason: str, source: str = "user") -> dict:
        """The user's change to how the strategy is measured: a new version of its rules, in force for every later
        study and for following the version in use, which is measured again under them. The data is not part of it:
        measuring on other data is another strategy."""
        if not reason.strip():
            raise Refusal("rules_reason", "Say why the rules change")
        unknown = sorted(set(changes) - set(CHANGEABLE))
        if unknown:
            raise Refusal("rules_field", f"Not something a strategy's rules change: {unknown}. Measuring on other data is another strategy; save it as a separate one")
        named = sorted(set(changes.get("measurement") or {}) & {*WINDOWS, *ACCEPT})
        if named:
            raise Refusal("rules_field", f"The rules hold no windows ({', '.join(named)}); each study's windows follow the strategy's timeline")
        key, rules = self.current(strategy_id)
        changed = self._settled(Rules.model_validate({**rules.model_dump(), **{name: value for name, value in changes.items() if name != "measurement"}, "measurement": merged(rules.measurement, changes.get("measurement") or {})}))
        if changed == rules:
            raise Refusal("rules_unchanged", "These are the rules in force already")
        new = digest(changed.model_dump(mode="json"))
        self._keep(strategy_id, changed, reason.strip(), source)
        self.store.db.execute("INSERT OR REPLACE INTO strategy_rules VALUES(?,?,?)", (strategy_id, new, time.time()))
        self.store.db.commit()
        return self.view(strategy_id)

    # The timeline

    def windows(self, strategy_id: str, *, search_start: str | None = None, test_days: int | None = None) -> dict:
        """Where a study of the strategy searches and what it holds out, on the newest snapshot of its data: the test
        is the latest stretch of the days since the version in use's research, the search the stretch before it.
        `search_start` may reach further back and `test_days` shorten or lengthen the test; what that touches is said."""
        _, rules = self.current(strategy_id)
        basis = self.app.tracking.basis(strategy_id)
        studied = self.app.datasets.metadata(basis["run"]["dataset"])
        research = Protocol.model_validate_json(basis["run"]["protocol"])
        dataset = self.app.datasets.latest(rules.family)
        dates = self.app.datasets.metadata(dataset)["dates"]
        unseen = [day for day in dates if day > studied["end"]]
        if test_days is not None and test_days < MIN_TEST_ASKED:
            raise Refusal("strategy_windows", f"A test of {test_days} trading days measures too little; use at least {MIN_TEST_ASKED}")
        test = test_days or max(MIN_TEST, len(unseen) // 3)
        start = search_start or (unseen[0] if unseen else None)
        if search_start is not None and search_start not in dates:
            raise Refusal("strategy_windows", f"{search_start} is not a trading day of the data")
        searched = [day for day in dates if start is not None and start <= day and len(unseen) > test and day < unseen[len(unseen) - test]]
        if len(unseen) <= test or len(searched) < MIN_SEARCH:
            raise Refusal(
                "strategy_windows",
                format_insufficient_windows_message(len(unseen), studied["end"], MIN_SEARCH, test),
            )
        first = dates.index(searched[0])
        notes = []
        if searched[0] <= studied["end"]:
            notes.append(f"The search starts {searched[0][:10]}, inside the data the version in use was researched on; those days were seen when it was chosen.")
            if searched[0] <= research.accept_end and searched[-1] >= research.accept_start:
                notes.append(f"It also covers the version in use's own holdout ({research.accept_start[:10]} to {research.accept_end[:10]}), which then no longer counts as unseen for it.")
        return {
            "dataset": dataset,
            "train_end": dates[first - 1] if first > 0 else None,
            "search_start": searched[0],
            "search_end": searched[-1],
            "accept_start": unseen[len(unseen) - test],
            "accept_end": unseen[-1],
            "since_research": [unseen[0], unseen[-1]],
            "search_days": len(searched),
            "test_days": test,
            "notes": notes,
        }

    def protocol(self, strategy_id: str, windows: dict) -> Protocol:
        _, rules = self.current(strategy_id)
        return Protocol.model_validate({**rules.measurement, **{key: windows[key] for key in (*WINDOWS, *ACCEPT)}})

    def admit(self, request: TaskRequest, strategy_id: str) -> None:
        """A study of one adopted strategy works under the strategy's rules: its data, its measurement, and a test that
        is the latest stretch of the days since the version in use's research, after the search."""
        _, rules = self.current(strategy_id)
        family = self.app.datasets.family(rules.family)
        if request.dataset not in family or request.dataset != self.app.datasets.latest(rules.family):
            raise Refusal("strategy_rules", "A study of this strategy runs on the newest snapshot of the strategy's data; another dataset is another strategy")
        if measurement_of(request.protocol) != rules.measurement:
            raise Refusal(
                "strategy_rules",
                f"A study of this strategy measures it the way the strategy is measured ({described(rules.measurement)}). "
                "Change the strategy's rules on its page (the version in use is measured again), or study the idea as a separate strategy",
            )
        if (request.metric, request.direction) != (RANKING[rules.objective], "maximize"):
            raise Refusal("strategy_rules", f"A study of this strategy ranks its trials by what its rules call better ({OBJECTIVES[rules.objective]}); draft the study again")
        dates = self.app.datasets.metadata(request.dataset)["dates"]
        p = request.protocol
        studied_end = self.app.datasets.metadata(self.app.tracking.basis(strategy_id)["run"]["dataset"])["end"]
        if p.accept_end != dates[-1] or p.accept_start <= studied_end:
            raise Refusal("strategy_windows", "The test is the latest stretch of the days since the version in use's research; draft the study again to get its windows")

    # Comparing versions

    def compare(self, proposal_id: str, cancelled=lambda: False) -> dict:
        """Measure a waiting next version again beside the version in use under the rules in force: for a proposal
        measured under earlier rules, or before proposals carried both periods."""
        proposal = self.app.assets.proposal(proposal_id)
        asset = proposal["body"]["asset"]
        if asset["kind"] != "strategy" or proposal["parent"] is None:
            raise Refusal("comparison_kind", "Only a strategy's next version is compared with the version in use")
        measured = self.measure(
            proposal["asset_id"],
            proposal["task_id"],
            proposal["parent"],
            asset["content"],
            cancelled,
            allow_rule_remeasure=True,
        )
        self.record(proposal_id, measured)
        return measured

    def measure(self, strategy_id: str, study_id: str, parent_version: str, content: dict, cancelled=lambda: False, *, reuse=False, baseline: dict | None = None, allow_rule_remeasure: bool = False) -> dict:
        """A next version beside the version it improves, measured alike under the strategy's rules: on the study's
        search period, where it was chosen, and on its test after it, which the choice never saw. The study's own
        search runs serve when they were measured the same way; every other run is evaluation, kept apart from the
        study's trials, and counts as a look at its days."""
        from raqs.provenance import source_version
        from raqs.research import effective_request
        from raqs.strategies import configuration
        from raqs.tracking import summary

        key, rules = self.current(strategy_id)
        request = effective_request(self.store, study_id)
        study = request.protocol
        windows = {"train_end": study.train_end, "search_start": study.search_start, "search_end": study.search_end, "accept_start": study.accept_start, "accept_end": study.accept_end}
        protocol = Protocol.model_validate({**rules.measurement, **windows})
        versions = {
            # A question's baseline stands where a strategy's version in use does (§43.9).
            "in_use": Candidate.model_validate(baseline if baseline is not None else self.app.assets.resolve(f"{strategy_id}@{parent_version}")["asset"]["content"]),
            "candidate": Candidate.model_validate(content),
        }
        same = measurement_of(study) == rules.measurement
        engine_version = source_version()
        shape = configuration(content)
        previous_rows = list(
            self.store.db.execute(
                "SELECT c.artifact FROM strategy_comparisons c JOIN proposals p ON p.id=c.proposal "
                "WHERE p.task_id=? AND p.asset_id=? AND p.parent=? ORDER BY c.created DESC",
                (study_id, strategy_id, parent_version),
            )
        )
        prior_same_candidate_comparison = False
        for row in previous_rows:
            body = self.store.artifact(row["artifact"])
            if reuse and (body.get("rules"), body.get("engine_version"), body.get("candidate_configuration"), body.get("dataset"), body.get("exposure_check")) == (key, engine_version, shape, request.dataset, EXPOSURE_CHECK):
                return {**body, "artifact_id": row["artifact"]}
            if (
                allow_rule_remeasure
                and body.get("candidate_configuration") == shape
                and body.get("dataset") == request.dataset
            ):
                prior_same_candidate_comparison = True
        # Unconditionally enforce holdout budget & search-contamination fence on BOTH reuse=True and compare() (W3-RQ2-P0-02 / W3-RQ3-P0-04 / W3-RQ4-P0-02).
        budget = self.app.studies.require_holdout_budget(
            request.dataset,
            (study.accept_start, study.accept_end),
            exclude=study_id,
        )
        own_prior_looks = 0
        cmp_run_ids: set[str] = set()
        for cmp_row in self.store.db.execute(
            "SELECT id FROM artifacts WHERE task_id=? AND kind='strategy_comparison'", (study_id,)
        ).fetchall():
            try:
                cmp_body = self.store.artifact(cmp_row["id"])
                win = (cmp_body.get("test") or {}).get("window")
            except Exception:
                cmp_body, win = {}, None
            if (
                isinstance(win, list)
                and len(win) == 2
                and win[0] <= study.accept_end
                and study.accept_start <= win[1]
            ):
                own_prior_looks += 1
                if (
                    allow_rule_remeasure
                    and cmp_body.get("strategy") == strategy_id
                    and cmp_body.get("version_in_use") == parent_version
                    and cmp_body.get("candidate_configuration") == shape
                    and cmp_body.get("dataset") == request.dataset
                ):
                    prior_same_candidate_comparison = True
                test_part = cmp_body.get("test") or {}
                for side in ("candidate", "in_use"):
                    side_part = test_part.get(side)
                    rid = (side_part.get("run") or side_part.get("run_id")) if isinstance(side_part, dict) else None
                    if rid:
                        cmp_run_ids.add(str(rid))
        for run_row in self.store.db.execute(
            "SELECT id, split, purpose, protocol, window, look FROM runs WHERE task_id=? AND split IN ('accept','track') AND status='completed'",
            (study_id,),
        ).fetchall():
            if str(run_row["id"]) in cmp_run_ids:
                continue
            if run_row["split"] == "accept":
                acc_proto = json.loads(run_row["protocol"])
                a_start, a_end = acc_proto.get("accept_start"), acc_proto.get("accept_end")
                if a_start and a_end and a_start <= study.accept_end and study.accept_start <= a_end:
                    own_prior_looks += 1
            elif run_row["split"] == "track" and run_row["purpose"] == "backtest" and run_row["look"] == "selection":
                t_win = json.loads(run_row["window"]) if run_row["window"] else None
                if isinstance(t_win, list) and len(t_win) == 2 and t_win[0] <= study.accept_end and study.accept_start <= t_win[1]:
                    own_prior_looks += 1
        if int(budget["m_holdout"]) + own_prior_looks >= int(budget["m_max"]):
            raise Refusal(
                "holdout_budget_exhausted",
                f"Holdout budget exhausted: {int(budget['m_holdout'])} external + {own_prior_looks} own sealed comparison(s) already reached M_max={int(budget['m_max'])}.",
            )
        # Unconditionally enforce require_unused_acceptance unless compare() re-measures the exact same
        # candidate configuration already compared for this study/dataset (blocking distinct-candidate repeat looks: W3-RQ4-P0-02).
        if not prior_same_candidate_comparison:
            self.app.studies.require_unused_acceptance(study_id, study.accept_start, study.accept_end)
        searched = self.store.db.execute(
            "SELECT * FROM runs WHERE task_id=? AND split='search' AND status='completed' AND purpose='backtest' ORDER BY created DESC", (study_id,)
        ).fetchall()
        found: dict[str, dict] = {"search": {}, "test": {}}
        refs = []
        # Freeze the exposure history before evaluating either version. Earlier tracking of the original and earlier
        # candidates from this same study can inform a new choice too; neither is exempt from the data's history.
        looks = self.app.studies.holdout_uses(request.dataset, (study.accept_start, study.accept_end))
        # The version in use's own record, followed on these days, is named and spends nothing (§51).
        followed = self.app.studies.holdout_uses(request.dataset, (study.accept_start, study.accept_end), monitoring=True)
        for name, candidate in versions.items():
            shape = configuration(candidate.model_dump(mode="json"))
            for period, window in (("search", (study.search_start, study.search_end)), ("test", (study.accept_start, study.accept_end))):
                row = next((item for item in searched if configuration(json.loads(item["candidate"])) == shape), None) if period == "search" and same else None
                if row is not None and self.store.artifact_light(row["artifact_id"], task_id=study_id).get("versions", {}).get("source") != engine_version:
                    row = None
                if row is not None:
                    run = {"run_id": row["id"], "artifact_id": row["artifact_id"]}
                else:
                    run = self.app.engine.run(study_id, request.dataset, protocol, candidate, split="track", window=window, cancelled=cancelled)
                receipt = self.store.artifact_light(run["artifact_id"], task_id=study_id)
                found[period][name] = {"run": run["run_id"], "artifact": run["artifact_id"], **summary(receipt)}
                refs.append(run["artifact_id"])
        body = {
            "strategy": strategy_id,
            "version_in_use": parent_version,
            "study": study_id,
            "rules": key,
            "engine_version": engine_version,
            "exposure_check": EXPOSURE_CHECK,
            "candidate_configuration": configuration(content),
            "measured": described(rules.measurement),
            "dataset": request.dataset,
            "search": {"window": [study.search_start, study.search_end], **found["search"]},
            "test": {"window": [study.accept_start, study.accept_end], **found["test"], "earlier_looks": looks, **({"followed": followed} if followed else {})},
            "benchmark": protocol.benchmark or "equal-weight universe of the study's instruments, its daily return compounded over the same days",
            "benchmark_name": protocol.benchmark or "the equal-weight universe",
            "excess_return": "(1 + net_return) / (1 + benchmark_return) - 1",
        }
        return {**body, "artifact_id": self.store.put(body, kind="strategy_comparison", task_id=study_id, refs=refs)}

    def record(self, proposal_id: str, measured: dict) -> None:
        self.store.db.execute("INSERT OR REPLACE INTO strategy_comparisons VALUES(?,?,?,?)", (proposal_id, measured["artifact_id"], measured["rules"], time.time()))
        self.store.db.commit()

    def comparison(self, proposal: dict) -> dict | None:
        """The latest comparison of a strategy proposal, whether it was made under the rules in force, and, when it was,
        the rules' verdict on the test: the evidence, since the new version was chosen on the search."""
        if proposal.get("parent_version") is None or not self.measured(proposal["asset_id"]):
            return None
        row = self.store.db.execute("SELECT artifact, rules FROM strategy_comparisons WHERE proposal=?", (proposal["id"],)).fetchone()
        try:
            current, rules = self.current(proposal["asset_id"])
        except Refusal:
            current = rules = None
        if row is None:
            return {"current": False, "missing": True}
        from raqs.provenance import source_version

        body = self.store.artifact(row["artifact"])
        reasons = []
        if row["rules"] != current:
            reasons.append("The strategy's measurement rules changed.")
        if body.get("engine_version") != source_version():
            reasons.append("The comparison was not measured with the current calculation version.")
        if body.get("exposure_check") != EXPOSURE_CHECK:
            reasons.append("The earlier comparison did not count the recorded uses of these dates as the rules in force do.")
        measured = {**body, "artifact_id": row["artifact"], "current": not reasons, "stale_reasons": reasons}
        test = measured.get("test") or {}
        if measured["current"] and "candidate" in test and "in_use" in test:
            reasons = shortfalls(rules, test["candidate"], test["in_use"])
            measured["verdict"] = {"period": "validation" if test.get("earlier_looks") else "test", "better": not reasons, "reasons": reasons, "better_means": better_means(rules), "previously_measured": bool(test.get("earlier_looks"))}
        return measured

    def annotate(self, items: list[dict]) -> list[dict]:
        """Proposals as the user decides on them: a strategy's next version with its comparison beside it."""
        return [{**item, "comparison": self.comparison(item)} if item["asset"]["kind"] == "strategy" else item for item in items]

    # Internals

    def _settled(self, rules: Rules) -> Rules:
        """Rules whose measurement is the full, validated protocol it makes, written out once."""
        dates = self.app.datasets.metadata(self.app.datasets.latest(rules.family))["dates"]
        if len(dates) < 4:
            raise Refusal("rules_data", "The strategy's data is too short to measure on")
        return rules.model_copy(update={"measurement": normalized(rules.measurement)})

    def _keep(self, strategy_id: str, rules: Rules, reason: str, source: str, created: float | None = None) -> str:
        """Keep the rules' body (once, by digest) and the strategy's change to them (every time)."""
        body = rules.model_dump(mode="json")
        key = digest(body)
        at = time.time() if created is None else created
        self.store.db.execute("INSERT OR IGNORE INTO strategy_rules_versions VALUES(?,?,?,?,?,?)", (key, strategy_id, canonical(body), reason, source, at))
        self.store.db.execute("INSERT INTO strategy_rules_changes(strategy, digest, reason, source, created) VALUES(?,?,?,?,?)", (strategy_id, key, reason, source, at))
        return key

    def migrate(self) -> None:
        """Loops kept their own rules (charters) with fixed windows; the rules are the strategy's now and the windows
        follow its timeline. Each loop's charter becomes its strategy's rules (the latest one in force), rounds keep the
        rules they ran under. Running it again changes nothing."""
        tables = {row["name"] for row in self.store.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "improvement_charters" not in tables:
            return
        moved = {}
        with self.store.transaction():
            for row in self.store.db.execute("SELECT * FROM improvement_charters ORDER BY created").fetchall():
                body = {key: value for key, value in json.loads(row["body"]).items() if key not in WINDOWS}
                moved[row["digest"]] = self._keep(row["strategy"], Rules.model_validate(body), row["reason"], "user", row["created"])
            columns = {row["name"] for row in self.store.db.execute("PRAGMA table_info(improvement_loops)")}
            if "charter" in columns:
                for loop in self.store.db.execute("SELECT strategy, charter, updated FROM improvement_loops").fetchall():
                    if loop["charter"] in moved:
                        self.store.db.execute("INSERT OR REPLACE INTO strategy_rules VALUES(?,?,?)", (loop["strategy"], moved[loop["charter"]], loop["updated"]))
                self.store.db.execute("ALTER TABLE improvement_loops DROP COLUMN charter")
            rounds = {row["name"] for row in self.store.db.execute("PRAGMA table_info(improvement_rounds)")}
            if "charter" in rounds:
                self.store.db.execute("ALTER TABLE improvement_rounds RENAME COLUMN charter TO rules")
                for old, new in moved.items():
                    self.store.db.execute("UPDATE improvement_rounds SET rules=? WHERE rules=?", (new, old))
            self.store.db.execute("DROP TABLE improvement_charters")
