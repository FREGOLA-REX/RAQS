"""Automatic research (platform design §32, §43.9): the host's side. One search core with two entry points: an adopted
strategy, or a question line, a question searched on its own measurement against a baseline it names, with starting
ideas to try first. What follows says "the version in use"; for a question line that is its baseline, and its
conclusion records the best configuration's one test instead of proposing a version.

A strategy's automatic research is a switch with default settings. Each campaign is one budgeted, continuous piece of
work. Starting one fixes the data snapshot, the search period and the test (the latest stretch of the strategy's
timeline, §31). Rounds follow one another: each is one study the Strategy Researcher runs from a parent the engine
draws from the campaign's archive (its strongest configurations and the best of each direction, after AlphaEvolve) in
a direction a bandit allots (after R&D-Agent(Q)). Settling a round scores every configuration it measured by
cross-validation: the search period is cut into consecutive blocks and the configuration is compared, block by block,
with the version in use measured alike; only a consistent improvement that keeps the rules' constraints qualifies. The
campaign finishes when its budget is spent, progress stalls or the user asks. Then the best qualifying configuration and
the version in use run once on the test, which nothing in the campaign saw, and only a version better there under the
strategy's rules is proposed, with the selection-bias diagnostics beside it. The engine owns campaigns, rounds, scores,
archive and the gate; the Studio schedules them; the agent chooses what to try and can touch neither the rules nor the
gate.
"""

from __future__ import annotations

import json
import math
import random
import re
import time
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator

from raqs.contracts import AssetContent, Budget, Protocol, Refusal, TaskRequest, Value, canonical, digest
from raqs.strategies import described
from raqs.strategy_rules import ACCEPT, MIN_TEST, RANKING, WINDOWS, better_means, measurement_of, shortfalls
from raqs.strategy_rules import described as measured_as
from raqs.tracking import parts

RESEARCHER = "agent-strategy-researcher"
# Rounds that fail in a row before a campaign stops: something outside the search is wrong.
FAILURES_TO_STOP = 3
# One round's time at most; the campaign's own time can cut it shorter.
ROUND_SECONDS = 1800
# An engine record's handle, as tools take it: an artifact or a run, with any selector after it.
HANDLE = re.compile(r"(art|run)-[0-9a-f]{24}")
# Time kept out of the rounds for the final validation, at least (§222); a round shorter than the minimum is not begun.
FINAL_RESERVE_SECONDS = 300
MIN_ROUND_SECONDS = 300
# How many of the strongest configurations the finish measures as now before choosing, when they were measured under
# other rules or by another engine (§223).
FINALISTS = 3
# The share of rounds that start from one of the strongest configurations rather than the best of the round's direction.
ELITE_SHARE = 0.7
# A configuration qualifies when it beats the version in use on at least this share of the search period's blocks.
CONSISTENCY = 0.6
# A campaign's best is proposed when it beats the version in use on the test in at least this share of paired block
# bootstrap resamples of the test's returns. This stability threshold is not a general false-discovery guarantee.
# Where it comes from and the specific null simulations tested: platform design §32.9.
CONFIRMATION = 0.9
ENDED = ("completed", "failed", "budget_exhausted", "cancelled")
TIME_BUDGET = "The total active-time limit includes model preparation, handoffs, numerical runs and final validation. Pausing holds the next round; time stops counting after the current round settles. At expiry, running work is interrupted and completed evidence is preserved. If final validation is incomplete, no new version is proposed."


# A question line's id, how many starting ideas its first round tries, and how many controls a better configuration must
# each beat. A question's measurement is its protocol and its goal its objective; the rest of its rules are these.
LINE = "line-"
MAX_IDEAS = 4
MAX_CONTROLS = 2
QUESTION_RULES = ("drawdown_not_worse", "max_features", "max_turnover")


def titled(question: str) -> str:
    """A question line's name: the question's first sentence, cut at a word when longer than a title."""
    first = re.split(r"(?<=[?.!])\s", question.strip(), maxsplit=1)[0]
    return first if len(first) <= 120 else first[:119].rsplit(" ", 1)[0] + "…"


def for_reading(status: dict) -> dict:
    """A status as an agent reads it (improvement_status): what decides, nothing bulky. A round keeps its result, its
    reasons, its study and how many configurations it measured (their definitions are in its study); the five leaders
    and the best keep the figures that decide and their scores, without the block series; earlier looks at the test
    are counted by kind; figures are given to four decimals. The campaign's outcome, its test figures included, is
    otherwise whole."""
    deciding = ("net_return", "excess_return", "max_drawdown", "turnover", "sharpe")

    def rounded(value):
        if isinstance(value, float):
            return round(value, 4)
        if isinstance(value, list):
            return [rounded(item) for item in value]
        if isinstance(value, dict):
            return {key: rounded(item) for key, item in value.items()}
        return value

    def score(cv: dict | None) -> dict | None:
        return None if not cv else {"mean": cv.get("mean"), "lower": cv.get("lower"), "wins": cv.get("wins"), "blocks": len(cv.get("blocks") or [])}

    def entry(item: dict | None) -> dict | None:
        if not item:
            return item
        kept = {key: item[key] for key in ("round", "described", "direction", "constraints", "qualified") if key in item}
        kept["figures"] = {key: (item.get("figures") or {}).get(key) for key in deciding}
        return {**kept, "cv": score(item.get("cv")), **({"versus": [{"name": other["name"], "cv": score(other.get("cv"))} for other in item["versus"]]} if item.get("versus") else {})}

    def round_of(item: dict) -> dict:
        outcome = item.get("outcome")
        brief = {"result": outcome.get("result"), "reasons": outcome.get("reasons"), "measured": len(outcome.get("tried") or [])} if outcome else None
        return {**{key: item.get(key) for key in ("id", "index", "direction", "state", "study_id")}, "parent": (item.get("parent") or {}).get("described"), "outcome": brief}

    campaign = status.get("campaign")
    if campaign:
        outcome = campaign.get("outcome")
        campaign = {**campaign, "rounds": [round_of(item) for item in campaign.get("rounds") or []], "leaders": [entry(item) for item in (campaign.get("leaders") or [])[:5]], "best": entry(campaign.get("best")), "outcome": {**outcome, "best": entry(outcome.get("best"))} if outcome else outcome}
    looks = status.get("test_looks") or []
    kinds: dict[str, int] = {}
    for look in looks:
        kinds[look.get("kind") or "other"] = kinds.get(look.get("kind") or "other", 0) + 1
    return rounded({**status, "campaign": campaign, "test_looks": {"count": len(looks), "by_kind": kinds}})


def beaten(names: list[str]) -> str:
    """What a question's configurations must beat, in words: its baseline, or each of its controls."""
    return f"the baseline ({names[0]})" if len(names) == 1 else f"each control ({' and '.join(names)})"


def equal_weight(dataset: dict) -> dict:
    """The default baseline of a question: every stock of the universe in equal weight, rebalanced every 20 sessions."""
    return {"name": "Equal-weight universe", "expression": "close*0", "top_k": max(1, min(200, len(dataset["instruments"]))), "rebalance_every": 20}


# Where a round may look for a better version, in the order untried ones are offered.
DIRECTIONS = {
    "holdings": "Holdings and rebalancing: how many names, how often, and buffers that cut needless turnover.",
    "signal": "The signal itself: its lookback, a second factor, or how factors combine into one score.",
    "costs": "Cost awareness: trade less where costs eat the edge, with rebalance thresholds or turnover limits.",
    "composition": "Preprocessing and composition: winsorizing, standardizing, neutralizing, weighting several factors.",
    "construction": "Portfolio construction: weighting schemes and limits on positions, industries or turnover.",
}
Direction = Literal["holdings", "signal", "costs", "composition", "construction"]


class CampaignSettings(Value):
    """How the strategy's automatic research runs, which the user may change without changing what it measures."""

    experiments: int = Field(default=120, ge=20, le=600, description="Backtests one campaign may run in all")
    hours: float = Field(default=6, ge=0.5, le=48, description=TIME_BUDGET)
    round_experiments: int = Field(default=12, ge=4, le=60, description="Backtests one round may run; it may also screen signals with half as many factor diagnostics")
    patience: int = Field(default=4, ge=2, le=20, description="Rounds in a row without a better configuration before it finishes")
    directions: tuple[Direction, ...] = tuple(DIRECTIONS)
    after: Literal["stop", "fresh_test"] = Field(default="fresh_test", description="When a campaign ends: stop, or start the next once newer data gives a test nothing has seen")
    agent: str = RESEARCHER

    @field_validator("directions")
    @classmethod
    def some_directions(cls, value):
        if not value:
            raise ValueError("Allow at least one direction")
        return tuple(dict.fromkeys(value))


def settings_of(stored: str | dict) -> CampaignSettings:
    """Stored settings as they read now. Loops set before campaigns kept a cadence and per-round minutes; their budget
    per round and their agent carry over, a manual cadence means stopping after a campaign."""
    body = json.loads(stored) if isinstance(stored, str) else dict(stored)
    if "cadence" in body:
        body = {"round_experiments": max(4, body.get("round_experiments", 12)), "agent": body.get("agent", RESEARCHER), "after": "stop" if body["cadence"] == "manual" else "fresh_test"}
    return CampaignSettings.model_validate(body)


def running_seconds(root) -> float:
    """The platform's running time, in seconds (studio/src/clock.ts): wall time less the time the Studio was recorded
    down, read from the Studio's own record, so a campaign's allowance counts as a work unit's does (§222). Without
    a record (the engine on its own, a test) it is wall time."""
    try:
        offline = float(json.loads((Path(root) / "running-clock.json").read_text())["offline"]) / 1000
    except (OSError, ValueError, KeyError, TypeError):
        offline = 0.0
    return time.time() - offline


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS improvement_loops (
      strategy TEXT PRIMARY KEY, settings TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
      conversation TEXT, created REAL NOT NULL, updated REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS improvement_campaigns (
      id TEXT PRIMARY KEY, strategy TEXT NOT NULL, number INTEGER NOT NULL, rules TEXT NOT NULL,
      parent_version TEXT NOT NULL, dataset TEXT NOT NULL, windows TEXT NOT NULL, settings TEXT NOT NULL,
      state TEXT NOT NULL, reason TEXT, baseline TEXT, best TEXT, started REAL NOT NULL, ended REAL, outcome TEXT,
      UNIQUE(strategy, number));
    CREATE TABLE IF NOT EXISTS improvement_rounds (
      id TEXT PRIMARY KEY, strategy TEXT NOT NULL, number INTEGER NOT NULL, rules TEXT NOT NULL,
      parent_version TEXT NOT NULL, direction TEXT NOT NULL, trigger TEXT NOT NULL, dataset TEXT NOT NULL,
      state TEXT NOT NULL, study_id TEXT, outcome TEXT, created REAL NOT NULL, settled REAL, windows TEXT,
      UNIQUE(strategy, number));
    """)
    # A question searched by automatic research (§43.9): its windows, baseline and starting ideas are fixed when it
    # starts; its rules are kept like a strategy's, under its id.
    store.db.execute("""
    CREATE TABLE IF NOT EXISTS question_lines (
      id TEXT PRIMARY KEY, question TEXT NOT NULL, windows TEXT NOT NULL, baseline TEXT NOT NULL, ideas TEXT NOT NULL,
      project TEXT, conversation TEXT, created REAL NOT NULL)""")
    columns = {row["name"] for row in store.db.execute("PRAGMA table_info(improvement_rounds)")}
    # Rounds claimed before windows followed the timeline carry none; rounds before campaigns belong to none.
    for column in ("windows", "campaign", "parent"):
        if column not in columns:
            store.db.execute(f"ALTER TABLE improvement_rounds ADD COLUMN {column} TEXT")
    campaign_columns = {row["name"] for row in store.db.execute("PRAGMA table_info(improvement_campaigns)")}
    if "elapsed_seconds" not in campaign_columns:
        with store.transaction():
            store.db.execute("ALTER TABLE improvement_campaigns ADD COLUMN elapsed_seconds REAL NOT NULL DEFAULT 0")
            store.db.execute("ALTER TABLE improvement_campaigns ADD COLUMN clock_started REAL")
            now = time.time()
            # Preserve the old recorded round intervals; unrecorded historical gaps cannot be reconstructed.
            for campaign in store.db.execute("SELECT * FROM improvement_campaigns").fetchall():
                rounds = store.db.execute("SELECT created, settled FROM improvement_rounds WHERE campaign=?", (campaign["id"],)).fetchall()
                elapsed = sum(max(0, (r["settled"] or campaign["ended"] or now) - r["created"]) for r in rounds)
                running = campaign["state"] in ("running", "finishing") or (campaign["state"] == "paused" and any(r["settled"] is None for r in rounds))
                store.db.execute("UPDATE improvement_campaigns SET elapsed_seconds=?, clock_started=? WHERE id=?", (elapsed, now if running else None, campaign["id"]))
    if "clock_basis" not in {row["name"] for row in store.db.execute("PRAGMA table_info(improvement_campaigns)")}:
        with store.transaction():
            store.db.execute("ALTER TABLE improvement_campaigns ADD COLUMN clock_basis TEXT")
            # A clock started on wall time keeps the time it has counted: moved by the downtime recorded so far, it
            # neither grants nor takes any (§222).
            offline = time.time() - running_seconds(store.root)
            store.db.execute("UPDATE improvement_campaigns SET clock_started=clock_started-? WHERE clock_started IS NOT NULL", (offline,))
            store.db.execute("UPDATE improvement_campaigns SET clock_basis='running'")
    for row in store.db.execute("SELECT strategy, settings FROM improvement_loops").fetchall():
        if "cadence" in json.loads(row["settings"]):
            store.db.execute("UPDATE improvement_loops SET settings=? WHERE strategy=?", (canonical(settings_of(row["settings"])), row["strategy"]))
    store.db.commit()


def compact(candidate: dict) -> dict:
    """A strategy definition without its name and without settings left at their defaults, except what names it: the
    signal, the holdings and the rebalancing. Exact, and short enough to list what a campaign measured."""
    from raqs.contracts import Candidate

    spec = Candidate.model_validate(candidate)
    kept = spec.model_dump(mode="json", exclude_defaults=True, exclude={"name"})
    return {"expression": spec.expression, "top_k": spec.top_k, "rebalance_every": spec.rebalance_every, **kept}


def screening(backtests: int) -> int:
    """Factor diagnostics a round may run to screen signals, besides its backtests: half as many, at least two."""
    return max(2, backtests // 2)


def budget_words(budget: dict) -> str:
    """A round's budget in words; rounds claimed before screening had its own allowance give experiments only."""
    if "backtests" not in budget:
        return f"{budget['experiments']} experiments"
    return f"{budget['backtests']} backtests and up to {budget['screening']} factor diagnostics to screen signals ({budget['experiments']} experiments in the study)"


def signal_of(candidate: dict) -> str:
    """A strategy definition's signal: its expression and any further features, as written."""
    extra = candidate.get("extra_features") or []
    return " + ".join([candidate.get("expression") or "", *extra])


def engine_of(receipt: dict) -> str | None:
    """The engine version a run was measured with."""
    return (receipt.get("versions") or {}).get("source")


def series(receipt: dict) -> dict[str, tuple[float, float]]:
    """A run's daily account return and the benchmark's, by date."""
    previous = receipt["protocol"]["initial_cash"]
    found = {}
    for row in receipt.get("daily", []):
        found[row["date"]] = ((row["account"] / previous - 1) if previous > 0 else 0.0, row.get("bench") or 0.0)
        previous = row["account"]
    return found


class Improvement:
    def __init__(self, app):
        self.app = app
        self.store = app.store
        ensure_tables(self.store)

    # The strategy's automatic research

    def draft(self, strategy_id: str, *, settings: dict | None = None, changes: dict | None = None) -> dict:
        """What starting automatic research would set, without starting it: the user starts it from this."""
        chosen = self._settings(strategy_id, settings)
        windows = self._windows_or_reason(strategy_id)
        active = self._active(strategy_id)
        return {
            "strategy": strategy_id,
            "name": self._name(strategy_id),
            "rules": self.app.strategy_rules.view(strategy_id),
            "changes": changes or {},
            "windows": windows,
            "test_looks": self._test_looks(strategy_id, windows) if "dataset" in windows else [],
            "settings": chosen.model_dump(mode="json"),
            "directions": DIRECTIONS,
            "running": self.campaign(active["id"]) if active else None,
            # A version earlier automatic research proposed that still waits for the user: starting again is theirs to
            # choose, and the new campaign compares with the version in use, not with it.
            "waiting": self._waiting(strategy_id),
            "request": {"settings": chosen.model_dump(mode="json"), "changes": changes or {}},
            "meaning": "A draft for the user to start; nothing runs until they do. Its goal and constraints are the strategy's rules: changes named here change them for every later study of it.",
            "time_budget": TIME_BUDGET,
        }

    def start(self, strategy_id: str, *, settings: dict | None = None, changes: dict | None = None, reason: str = "") -> dict:
        """Start a campaign: the user's act, or the next one once newer data gives a fresh test (which waits while a version
        it proposed waits for the user). Changes to the goal or constraints named here are a new version of the
        strategy's rules, made before anything is measured."""
        if self._active(strategy_id):
            raise Refusal("campaign_running", "Automatic research is already under way on this strategy; finish or stop it first")
        if changes:
            try:
                self.app.strategy_rules.change(strategy_id, changes, reason or "Set when starting automatic research")
            except Refusal as error:
                if error.code != "rules_unchanged":
                    raise
        chosen = self._settings(strategy_id, settings)
        try:
            parent = self.app.assets.active(strategy_id)
        except Refusal as error:
            raise Refusal("campaign_strategy", "The strategy is not in use, so there is nothing to improve") from error
        rules, _ = self.app.strategy_rules.current(strategy_id)
        windows = self._campaign_windows(strategy_id)
        now = time.time()
        if self.store.db.execute("SELECT 1 FROM improvement_loops WHERE strategy=?", (strategy_id,)).fetchone():
            self.store.db.execute("UPDATE improvement_loops SET settings=?, state='on', reason=NULL, updated=? WHERE strategy=?", (canonical(chosen), now, strategy_id))
        else:
            self.store.db.execute("INSERT INTO improvement_loops VALUES(?,?,?,?,?,?,?)", (strategy_id, canonical(chosen), "on", None, None, now, now))
        number = 1 + (self.store.db.execute("SELECT MAX(number) FROM improvement_campaigns WHERE strategy=?", (strategy_id,)).fetchone()[0] or 0)
        key = "campaign-" + digest({"strategy": strategy_id, "number": number})[:16]
        self.store.db.execute(
            "INSERT INTO improvement_campaigns(id,strategy,number,rules,parent_version,dataset,windows,settings,state,reason,baseline,best,started,ended,outcome,elapsed_seconds,clock_started,clock_basis) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running')",
            (key, strategy_id, number, rules, parent["version"], windows["dataset"], canonical(windows), canonical(chosen), "running", None, None, None, now, None, None, 0, running_seconds(self.store.root)),
        )
        self.store.db.commit()
        return self.status(strategy_id)

    # A question line (§43.9)

    def draft_line(self, question: str, request: TaskRequest, *, objective: str | None = None, changes: dict | None = None, baseline: dict | str | None = None, ideas: tuple = (), settings: dict | None = None, project: str | None = None, conversation: str | None = None) -> dict:
        """What starting automatic research on a question would set, without starting it: the measurement and windows
        of a study draft of it (`request`), what counts as better (the objective, and `changes` to the constraints a
        strategy's rules would hold), the baseline it must beat (an adopted strategy's version in use, a candidate, or
        the equal-weight universe) and up to MAX_IDEAS starting ideas, which its first round measures beside the
        baseline. The user starts it from this."""
        from raqs.contracts import Candidate, validate_execution
        from raqs.strategies import configuration
        from raqs.strategy_rules import MIN_SEARCH, MIN_TEST_ASKED, Rules

        if not question.strip():
            raise Refusal("line_question", "Say the question the search is for, in the user's words")
        protocol = request.protocol
        meta = self.app.datasets.metadata(request.dataset)
        changes = dict(changes or {})
        # The same words as a strategy's changes: an objective named among them is the question's objective.
        asked = changes.pop("objective", None)
        if asked and objective and asked != objective:
            raise Refusal("rules_field", f"Two objectives were given, {objective} and {asked} in changes; name one")
        objective = asked or objective or "excess_return"
        unknown = sorted(set(changes) - set(QUESTION_RULES))
        if unknown:
            raise Refusal("rules_field", f"A question is measured as its protocol says; its rules change only its objective and {', '.join(QUESTION_RULES)}, not {', '.join(unknown)}")
        try:
            rules = Rules(family=request.dataset, measurement=measurement_of(protocol), objective=objective, **changes)
        except ValueError as error:
            raise Refusal("rules_field", f"These rules cannot hold: {str(error)[:300]}") from error
        # Only what differs from the defaults is a change: a question named with its defaults spelled out is the same line.
        changes = {key: getattr(rules, key) for key in QUESTION_RULES if getattr(rules, key) != Rules.model_fields[key].default}
        dates = meta["dates"]
        searched = [day for day in dates if protocol.search_start <= day <= protocol.search_end]
        tested = [day for day in dates if protocol.accept_start <= day <= protocol.accept_end]
        if len(searched) < MIN_SEARCH or len(tested) < MIN_TEST_ASKED:
            raise Refusal("line_windows", f"The search has {len(searched)} trading days and the test {len(tested)}: a campaign needs at least {MIN_SEARCH} to search on and {MIN_TEST_ASKED} to test once")
        windows = {"dataset": request.dataset, **{key: getattr(protocol, key) for key in (*WINDOWS, *ACCEPT)}, "search_days": len(searched), "test_days": len(tested), "notes": []}
        # What a better configuration must beat: one baseline, or up to MAX_CONTROLS controls when the question asks to
        # beat each of them ("either one alone"); the first is the baseline the rounds start from.
        named = baseline if isinstance(baseline, list) else [baseline]
        if not 1 <= len(named) <= MAX_CONTROLS:
            raise Refusal("line_baseline", f"Name the baseline, or up to {MAX_CONTROLS} controls a better configuration must each beat")
        controls = []
        for item in named:
            if isinstance(item, str):
                try:
                    kept = self.app.assets.active(item)
                except Refusal as error:
                    raise Refusal("line_baseline", f"{item} is not an adopted strategy; name one, give a candidate, or leave the baseline to the equal-weight universe") from error
                controls.append({"candidate": kept["asset"]["content"], "strategy": item, "version": kept["version"], "name": kept["asset"]["name"]})
            else:
                candidate = item or equal_weight(meta)
                controls.append({"candidate": candidate, "name": candidate.get("name") or "The baseline"})
        found = []
        for item in (*(control["candidate"] for control in controls), *ideas):
            try:
                candidate = Candidate.model_validate(item)
                validate_execution(candidate, protocol)
            except Refusal:
                raise
            except ValueError as error:
                raise Refusal("line_candidate", f"{item.get('name', 'A starting idea') if isinstance(item, dict) else 'A starting idea'} is not a valid candidate: {str(error)[:400]}") from error
            found.append(candidate.model_dump(mode="json"))
        for control, candidate in zip(controls, found, strict=False):
            control["candidate"] = candidate
        ideas = found[len(controls):]
        base = {**controls[0], **({"others": controls[1:]} if len(controls) > 1 else {})}
        if not ideas or len(ideas) > MAX_IDEAS:
            raise Refusal("line_ideas", f"Give 1 to {MAX_IDEAS} starting ideas: the ways of answering the question the first round measures")
        shapes = [configuration(item) for item in found]
        if len(set(shapes)) != len(shapes):
            raise Refusal("line_ideas", "Each starting idea differs from the controls and from the others, and the controls differ: a control is beaten, not tried")
        chosen = settings_of({**(settings or {}), "after": "stop"})
        request_body = {"question": question.strip(), "dataset": request.dataset, "protocol": protocol.model_dump(mode="json"), "objective": objective, "changes": changes, "baseline": base, "ideas": ideas, "settings": chosen.model_dump(mode="json"), "project": project, "conversation": conversation}
        # The same question on the same terms is the same line, however its baseline was named.
        line = LINE + digest({**{key: request_body[key] for key in ("question", "dataset", "protocol", "objective", "ideas")}, "baseline": [control["candidate"] for control in controls], **({"changes": changes} if changes else {})})[:16]
        timeframe = (meta["source"].get("clock") or {}).get("timeframe", "day")
        schedule = rules.measurement.get("rebalance_schedule")
        looks = self.app.studies.holdout_uses(request.dataset, (protocol.accept_start, protocol.accept_end), titled=False)
        followed = self.app.studies.holdout_uses(request.dataset, (protocol.accept_start, protocol.accept_end), titled=False, monitoring=True)
        return {
            "line": line,
            "name": titled(question),
            "rules": {**rules.model_dump(mode="json"), "described": measured_as(rules.measurement), "better_means": better_means(rules, beaten([control["name"] for control in controls]))},
            "windows": windows,
            "test_looks": looks,
            **({"test_followed": followed} if followed else {}),
            "baseline": {"name": base["name"], "described": described(base["candidate"], timeframe, rebalance_schedule=schedule), **({"strategy": base["strategy"]} if "strategy" in base else {})},
            "controls": [{"name": control["name"], "described": described(control["candidate"], timeframe, rebalance_schedule=schedule)} for control in controls],
            "ideas": [{"name": item["name"], "described": described(item, timeframe, rebalance_schedule=schedule)} for item in ideas],
            "settings": chosen.model_dump(mode="json"),
            "directions": DIRECTIONS,
            "running": self.campaign(self._active(line)["id"]) if self._active(line) else None,
            "request": request_body,
            "meaning": "A draft for the user to start; nothing runs until they do. It searches round after round against the baseline and looks at the test once, when it finishes; it proposes no version: keeping its best is the user's, with strategy_save.",
            "time_budget": TIME_BUDGET,
        }

    def start_line(self, body: dict) -> dict:
        """Start a campaign on a question, from its draft: the user's act. A question started again with the same draft
        is the same line, and gets its next campaign once the last one ended."""
        from raqs.strategy_rules import Rules

        protocol = Protocol.model_validate(body["protocol"])
        request = TaskRequest.model_validate({"objective": body["question"], "dataset": body["dataset"], "protocol": protocol.model_dump(mode="json"), "auto_fields": [], "budget": Budget().model_dump()})
        # The controls as the user saw them on the card: their exact candidates, still named as they were drafted.
        named = body.get("baseline") if isinstance(body.get("baseline"), dict) and "candidate" in body["baseline"] else None
        drafted = [named, *named.get("others", [])] if named else None
        draft = self.draft_line(body["question"], request, objective=body.get("objective", "excess_return"), changes=body.get("changes"), baseline=[control["candidate"] for control in drafted] if drafted else body.get("baseline"), ideas=tuple(body.get("ideas") or ()), settings=body.get("settings"), project=body.get("project"), conversation=body.get("conversation"))
        line = draft["line"]
        if self._active(line):
            raise Refusal("campaign_running", "Automatic research on this question is already under way")
        now = time.time()
        stored = draft["request"]
        names = lambda control, given: {**control, **{key: given[key] for key in ("name", "strategy", "version") if given and key in given}}  # noqa: E731
        stored_controls = [stored["baseline"], *stored["baseline"].get("others", [])]
        kept = [names({key: value for key, value in control.items() if key != "others"}, given) for control, given in zip(stored_controls, drafted or [None] * len(stored_controls), strict=False)]
        baseline = {**kept[0], **({"others": kept[1:]} if len(kept) > 1 else {})}
        with self.store.transaction():
            if not self.store.db.execute("SELECT 1 FROM question_lines WHERE id=?", (line,)).fetchone():
                self.store.db.execute(
                    "INSERT INTO question_lines VALUES(?,?,?,?,?,?,?,?)",
                    (line, stored["question"], canonical(draft["windows"]), canonical(baseline), canonical(stored["ideas"]), stored["project"], stored["conversation"], now),
                )
                self.app.strategy_rules.set_for_line(line, Rules.model_validate({key: value for key, value in draft["rules"].items() if key not in ("described", "better_means")}), "Set when automatic research started on the question")
            chosen = settings_of(stored["settings"])
            if self.store.db.execute("SELECT 1 FROM improvement_loops WHERE strategy=?", (line,)).fetchone():
                self.store.db.execute("UPDATE improvement_loops SET settings=?, state='on', reason=NULL, updated=? WHERE strategy=?", (canonical(chosen), now, line))
            else:
                self.store.db.execute("INSERT INTO improvement_loops VALUES(?,?,?,?,?,?,?)", (line, canonical(chosen), "on", None, None, now, now))
            rules, _ = self.app.strategy_rules.current(line)
            windows = self._campaign_windows(line)
            number = 1 + (self.store.db.execute("SELECT MAX(number) FROM improvement_campaigns WHERE strategy=?", (line,)).fetchone()[0] or 0)
            key = "campaign-" + digest({"strategy": line, "number": number})[:16]
            self.store.db.execute(
                "INSERT INTO improvement_campaigns(id,strategy,number,rules,parent_version,dataset,windows,settings,state,reason,baseline,best,started,ended,outcome,elapsed_seconds,clock_started,clock_basis) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running')",
                (key, line, number, rules, digest(self._line(line)["baseline"]["candidate"]), windows["dataset"], canonical(windows), canonical(chosen), "running", None, None, None, now, None, None, 0, running_seconds(self.store.root)),
            )
        return self.status(line)

    def found(self, round_id: str, run_id: str | None = None) -> dict | None:
        """The configuration a question's search found, when this round's study measured it and its campaign concluded
        so: what the user may keep as a new strategy, with the conclusion's note. None for anything else."""
        row = self._round_row(round_id)
        if row is None or not row["campaign"] or not self._line(row["strategy"]):
            return None
        campaign = self._campaign_row(row["campaign"])
        outcome = json.loads(campaign["outcome"]) if campaign["outcome"] else {}
        if campaign["state"] != "done" or outcome.get("result") != "found" or outcome.get("study") != row["study_id"] or run_id not in (None, outcome.get("run")):
            return None
        return {"run": outcome["run"], "note": outcome["note"], **({"measurement": outcome["measurement"]} if outcome.get("measurement") else {})}

    def _line(self, subject: str) -> dict | None:
        """A question line's stored definition, or None for a strategy."""
        if not subject.startswith(LINE):
            return None
        row = self.store.db.execute("SELECT * FROM question_lines WHERE id=?", (subject,)).fetchone()
        if row is None:
            raise Refusal("line_missing", subject)
        baseline = json.loads(row["baseline"])
        primary = {key: value for key, value in baseline.items() if key != "others"}
        return {"id": row["id"], "question": row["question"], "windows": json.loads(row["windows"]), "baseline": primary, "controls": [primary, *baseline.get("others", [])], "ideas": json.loads(row["ideas"]), "project": row["project"], "conversation": row["conversation"], "created": row["created"]}

    def _in_use(self, subject: str, version: str) -> dict:
        """What a campaign compares against: the strategy's version it started from, or the question's baseline."""
        line = self._line(subject)
        return line["baseline"]["candidate"] if line else self.app.assets.resolve(f"{subject}@{version}")["asset"]["content"]

    def configure(self, strategy_id: str, settings: dict | None = None, state: str | None = None) -> dict:
        """Budget, patience, directions and what happens after: for later campaigns and the one under way. Pausing holds
        the next round; stopping ends the campaign without looking at its test."""
        loop = self._loop(strategy_id)
        merged = settings_of({**json.loads(loop["settings"]), **(settings or {})})
        if state not in (None, "on", "paused", "stopped"):
            raise Refusal("campaign_state", "Automatic research is turned on, paused or stopped")
        now = time.time()
        self.store.db.execute(
            "UPDATE improvement_loops SET settings=?, state=COALESCE(?, state), reason=CASE WHEN ? IS NULL THEN reason ELSE NULL END, updated=? WHERE strategy=?",
            (canonical(merged), state, state, now, strategy_id),
        )
        active = self._active(strategy_id)
        if active:
            if settings:
                self.store.db.execute("UPDATE improvement_campaigns SET settings=? WHERE id=?", (canonical(merged), active["id"]))
            if state == "paused" and active["state"] == "running":
                self.store.db.execute("UPDATE improvement_campaigns SET state='paused' WHERE id=?", (active["id"],))
                if not self._open_in(active["id"]):
                    self._clock(active["id"], False)
            elif state == "on" and active["state"] == "paused":
                self.store.db.execute("UPDATE improvement_campaigns SET state='running' WHERE id=?", (active["id"],))
                self._clock(active["id"], True)
            elif state == "stopped":
                self._end(active["id"], "stopped", "Stopped by you", {"result": "stopped", "reasons": ["Stopped by you; completed evidence is preserved and no new version is proposed"]})
        self.store.db.commit()
        if active and settings:
            self._check(active["id"])
        return self.status(strategy_id)

    def finish_now(self, strategy_id: str) -> dict:
        """The user asks the campaign under way to finish: its best configuration is tested now."""
        active = self._active(strategy_id)
        if not active:
            raise Refusal("campaign_missing", "No automatic research is under way on this strategy")
        if active["state"] != "finishing":
            self.store.db.execute("UPDATE improvement_campaigns SET state='finishing', reason=? WHERE id=?", ("You asked to finish now", active["id"]))
            self._clock(active["id"], True)
            self.store.db.commit()
        return self.status(strategy_id)

    def attach(self, strategy_id: str, conversation: str) -> None:
        """The conversation the rounds run in, which the Studio opens with the executing agent."""
        self.store.db.execute("UPDATE improvement_loops SET conversation=?, updated=? WHERE strategy=?", (conversation, time.time(), strategy_id))
        self.store.db.commit()

    # Campaigns

    def campaign(self, campaign_id: str) -> dict:
        row = self._campaign_row(campaign_id)
        settings = settings_of(row["settings"])
        rounds = [self.round(item["id"]) for item in self.store.db.execute("SELECT id FROM improvement_rounds WHERE campaign=? ORDER BY number", (campaign_id,))]
        used = self._used(campaign_id)
        archive = self._archive(row) if row["state"] in ("running", "paused", "finishing") else self._scored_archive(row)
        ranked = sorted((entry for entry in archive if entry["cv"]), key=lambda entry: entry["cv"]["lower"], reverse=True)
        outcome = json.loads(row["outcome"]) if row["outcome"] else None
        windows = json.loads(row["windows"])
        # Looks at its test's days by other work, before it started or while it ran up to its finish: a test with any is a
        # check on days seen before (§222). Its own rounds' measurement is its one look, not an earlier one; a
        # strategy's record followed there chose nothing, so it is not one either (§51).
        own = {item["study_id"] for item in rounds if item.get("study_id")}
        earlier = [use for use in self.app.studies.holdout_uses(windows["dataset"], (windows["accept_start"], windows["accept_end"]), before=row["ended"], titled=False) if use["study_id"] not in own]
        if outcome and outcome.get("proposal_id"):
            # What the user did with the version it proposed: waiting (draft), adopted, rejected or superseded.
            outcome["decision"] = self.app.assets.proposal(outcome["proposal_id"])["state"]
        return {
            "id": row["id"],
            "strategy": row["strategy"],
            "number": row["number"],
            "state": row["state"],
            "reason": row["reason"],
            "windows": windows,
            "earlier_looks": len(earlier),
            "settings": settings.model_dump(mode="json"),
            "used": {"experiments": used["experiments"], "seconds": used["seconds"], "rounds": len(rounds)},
            "deadline": self.deadline(campaign_id),
            "baseline": json.loads(row["baseline"]) if row["baseline"] else None,
            "best": json.loads(row["best"]) if row["best"] else None,
            "leaders": [self._public(entry) for entry in ranked[:8]],
            "tried": len(archive),
            "directions": self._direction_stats(campaign_id, settings),
            "rounds": rounds,
            "rules": row["rules"],
            "objective": self.app.strategy_rules.get(row["rules"]).objective,
            "started": row["started"],
            "ended": row["ended"],
            "outcome": outcome,
        }

    def conclude(self, campaign_id: str) -> dict:
        """Finish a campaign, once: its best qualifying configuration and the version in use run on the test, which
        nothing in the campaign saw; a version better there under the strategy's rules and in at least CONFIRMATION
        of paired block resamples is proposed for the user to adopt. With nothing qualifying the test is not touched
        and stays fresh."""
        from raqs.capabilities.workspace import propose_saved_strategy
        from raqs.context import WorkspaceContext

        row = self._campaign_row(campaign_id)
        if row["state"] in ("done", "stopped"):
            return self.campaign(campaign_id)
        if row["state"] != "finishing":
            raise Refusal("campaign_state", "A campaign is concluded once it is finishing")
        if self._open_in(campaign_id):
            raise Refusal("campaign_round_open", "Its last round is still under way")
        if self.expired(campaign_id):
            return self._time_limit(campaign_id)
        strategy = row["strategy"]
        line = self._line(strategy)
        rules_key, rules = self.app.strategy_rules.current(strategy)
        stopping = lambda: self._campaign_row(campaign_id)["state"] in ("done", "stopped") or self.expired(campaign_id)  # noqa: E731
        try:
            refreshed = self._refresh(campaign_id, stopping)
        except Refusal:
            if self._campaign_row(campaign_id)["state"] in ("done", "stopped"):
                return self.campaign(campaign_id)
            if self.expired(campaign_id):
                return self._time_limit(campaign_id)
            raise
        row = self._campaign_row(campaign_id)
        archive = self._archive(row)
        qualified = sorted((entry for entry in archive if entry["qualified"]), key=lambda entry: entry["cv"]["lower"], reverse=True)
        outcome = {"why": row["reason"], "tried": len(archive), "diagnostics": self._diagnostics(row, archive, qualified[0] if qualified else None), **({"remeasured": refreshed} if refreshed else {})}
        if not qualified:
            outcome.update(
                result="nothing_qualified",
                abstain_no_edge=True,
                terminal_status="abstain_no_edge",
                reasons=[f"No configuration beat {self._against(strategy)} consistently across the search period under the {'question' if line else 'strategy'}'s rules; this campaign did not run its final validation test"],
            )
            return self._end(campaign_id, "done", row["reason"], outcome)
        best = qualified[0]
        # 3-state multiple-testing gate:
        # BOTH `adverse` AND `uncomputable` MUST short-circuit BEFORE touching the once-only sealed OOS test
        # window so zero `accept` split backtests run, zero `test_looks` are consumed, and no `outcome["test"]` leaks.
        diag = outcome.get("diagnostics") or {}
        distinct_configs = int(diag.get("configurations") if diag.get("configurations") is not None else len(archive))
        raw_trials_seen = int(diag.get("trials_raw") if diag.get("trials_raw") is not None else diag.get("trials") or 0)
        if diag.get("status") == "adverse" or (
            diag.get("status") == "uncomputable" and (distinct_configs >= 2 or raw_trials_seen >= 2)
        ):
            mt_reasons = list(diag.get("reasons") or ())
            if diag.get("status") == "uncomputable":
                block_reasons = [
                    mt_reasons[0]
                    if mt_reasons
                    else "Multiple-testing diagnostics are uncomputable across multi-trial search; abstaining without consuming sealed OOS holdout"
                ]
                outcome.update(
                    best=self._public(best),
                    result="abstain_no_edge",
                    abstain_no_edge=True,
                    terminal_status="abstain_no_edge",
                    reasons=block_reasons,
                )
            else:
                adverse_reasons = [
                    mt_reasons[0]
                    if mt_reasons
                    else "Multiple-testing diagnostics flagged elevated overfitting or selection-luck risk"
                ]
                outcome.update(
                    best=self._public(best),
                    result="not_confirmed",
                    abstain_no_edge=True,
                    terminal_status="abstain_no_edge",
                    reasons=adverse_reasons,
                )
            if line:
                outcome["against"] = self._against(strategy)
            return self._end(campaign_id, "done", row["reason"], outcome)
        # sealed OOS D-4 fail-closed holdout budget check before touching sealed OOS test window.
        camp_windows = json.loads(row["windows"])
        holdout_budget = self.app.studies.require_holdout_budget(
            row["dataset"],
            (camp_windows["accept_start"], camp_windows["accept_end"]),
            exclude=best.get("study"),
        )
        from raqs.selection import geometric_alpha_spending, holm_bonferroni_adjust

        look_index = int(holdout_budget["m_holdout"]) + 1
        alpha_spending = geometric_alpha_spending(
            look_index, alpha=0.05, delta=0.70, m_max=int(holdout_budget["m_max"])
        )
        outcome["alpha_spending"] = alpha_spending
        # The same campaign clock includes final validation; it may not silently borrow another worker allowance.
        try:
            measured = self.app.strategy_rules.measure(strategy, best["study"], row["parent_version"], best["candidate"], lambda: self._campaign_row(campaign_id)["state"] in ("done", "stopped") or self.expired(campaign_id), **({"baseline": line["baseline"]["candidate"]} if line else {}))
        except Refusal:
            if self._campaign_row(campaign_id)["state"] in ("done", "stopped"):
                return self.campaign(campaign_id)
            if self.expired(campaign_id):
                return self._time_limit(campaign_id)
            raise
        if self._campaign_row(campaign_id)["state"] in ("done", "stopped"):
            return self.campaign(campaign_id)
        if self.expired(campaign_id):
            return self._time_limit(campaign_id)
        test = measured["test"]
        reasons = shortfalls(rules, test["candidate"], test["in_use"], against=self._baseline_named(strategy))
        confidence, primary_boot = self._confidence_with_bootstrap(test, best["study"], rules.objective)
        if primary_boot is not None:
            outcome["bootstrap_20k"] = primary_boot
        # A question's other controls run once on the test too, and are each beaten there, or nothing is found.
        versus = []
        control_pvals: list[float] = []
        uncomputable_controls: list[str] = []
        bootstrap_required = type(self)._confidence is _DEFAULT_CONFIDENCE
        if primary_boot and primary_boot.get("p_value") is not None:
            control_pvals.append(float(primary_boot["p_value"]))
        elif bootstrap_required or primary_boot is not None:
            uncomputable_controls.append(self._baseline_named(strategy))
        for control in (line["controls"][1:] if line else []):
            figures = self._test_run(best["study"], control["candidate"], rules, lambda: self._campaign_row(campaign_id)["state"] in ("done", "stopped") or self.expired(campaign_id))
            against, ctrl_boot = self._confidence_with_bootstrap({"candidate": test["candidate"], "in_use": figures}, best["study"], rules.objective)
            if ctrl_boot and ctrl_boot.get("p_value") is not None:
                control_pvals.append(float(ctrl_boot["p_value"]))
            elif bootstrap_required or ctrl_boot is not None:
                uncomputable_controls.append(control["name"])
            versus.append({"name": control["name"], "figures": figures, "confidence": against, **({"bootstrap_20k": ctrl_boot} if ctrl_boot else {})})
            reasons += shortfalls(rules, test["candidate"], figures, against=control["name"])
            confidence = None if confidence is None or against is None else min(confidence, against)
        if uncomputable_controls:
            reasons.append(
                "Formal 20,000-draw paired block bootstrap was uncomputable for: " + ", ".join(uncomputable_controls)
            )
        if control_pvals:
            fwer_alpha = float(alpha_spending["look_alpha"])
            holm = holm_bonferroni_adjust(control_pvals, alpha=fwer_alpha, m_max=5)
            outcome["holm_bonferroni"] = holm
            if not all(holm["rejected"]):
                reasons.append(
                    "Holdout superiority did not survive formal 20,000-draw paired block bootstrap / Holm-Bonferroni FWER adjustment"
                )
        if not reasons and (confidence is None or confidence < CONFIRMATION):
            reasons = [
                "It was better on the test, but too few days to tell"
                if confidence is None
                else f"It was better on the test, but ahead in only {confidence * 100:.2f}% of paired block resamples of the test returns; proposing a version requires at least {round(CONFIRMATION * 100)}%"
            ]
        outcome.update(best=self._public(best), test={"window": test["window"], "in_use": test["in_use"], "candidate": test["candidate"], "confidence": confidence, "confidence_basis": "Share of paired five-observation block-bootstrap resamples in which the candidate is ahead; not its probability of future outperformance.", **({"baseline": line["controls"][0]["name"]} if line else {}), **({"controls": versus} if versus else {})}, comparison=measured["artifact_id"])
        if line:
            outcome["against"] = self._against(strategy)
        if reasons:
            outcome.update(result="not_confirmed", reasons=reasons)
            return self._end(campaign_id, "done", row["reason"], outcome)
        if self.expired(campaign_id):
            return self._time_limit(campaign_id)
        if line:
            # A question proposes no version: its best configuration and its one test are the result; keeping it as a
            # strategy is the user's, from its study's run (strategy_save).
            outcome.update(result="found", study=best["study"], run=best["run"], measurement=measured["artifact_id"], note=self._note(best, outcome["diagnostics"], confidence, self._baseline_named(strategy)), rules=rules_key)
            return self._end(campaign_id, "done", row["reason"], outcome)
        context = WorkspaceContext(self.store, self.app.datasets, self.app.assets, self.app.registry, self.app)
        try:
            saved = propose_saved_strategy(context, best["study"], best["run"], note=self._note(best, outcome["diagnostics"], confidence), measured=measured)
        except Refusal as error:
            outcome.update(result="failed", reasons=[error.detail])
            return self._end(campaign_id, "done", row["reason"], outcome)
        if not saved.get("proposal_id") or saved.get("state") == "rejected":
            outcome.update(result="failed", reasons=[saved.get("note") or "The candidate could not be proposed"])
            return self._end(campaign_id, "done", row["reason"], outcome)
        outcome.update(result="proposed", proposal_id=saved["proposal_id"], rules=rules_key)
        return self._end(campaign_id, "done", row["reason"], outcome)

    # Rounds

    def claim(self, strategy_id: str) -> dict:
        """The campaign's next round: the open one if there is one. Its parent and direction are drawn here."""
        active = self._active(strategy_id)
        if not active:
            raise Refusal("campaign_missing", "No automatic research is under way on this strategy")
        open_round = self._open_in(active["id"])
        if open_round:
            return {**self.round(open_round["id"]), "existing": True}
        self._check(active["id"])
        row = self._campaign_row(active["id"])
        if row["state"] != "running":
            raise Refusal("campaign_" + row["state"], row["reason"] or f"The campaign is {row['state']}")
        rules_key, rules = self.app.strategy_rules.current(strategy_id)
        row = self._follow_rules(row, rules_key, rules)
        settings = settings_of(row["settings"])
        archive = self._archive(row)
        index = 1 + len(self._rounds_in(row["id"]))
        direction = self._direction(row["id"], settings)
        parent, inspirations = self._parent(row, index, direction, archive)
        budget = self._round_budget(row, settings, self._used(row["id"]))
        if budget["seconds"] < MIN_ROUND_SECONDS:
            # What is left goes to testing the best once, rather than to a round the test would then have no time for.
            why = "Its time left is kept for the final test"
            self.store.db.execute("UPDATE improvement_campaigns SET state='finishing', reason=? WHERE id=?", (why, row["id"]))
            self.store.db.commit()
            raise Refusal("campaign_finishing", why)
        number = 1 + (self.store.db.execute("SELECT MAX(number) FROM improvement_rounds WHERE strategy=?", (strategy_id,)).fetchone()[0] or 0)
        key = "round-" + digest({"strategy": strategy_id, "number": number})[:16]
        self.store.db.execute(
            "INSERT OR IGNORE INTO improvement_rounds(id, strategy, number, rules, parent_version, direction, trigger, dataset, state, study_id, outcome, created, settled, windows, campaign, parent) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (key, strategy_id, number, rules_key, row["parent_version"], direction, "campaign", row["dataset"], "open", None, None, time.time(), None, row["windows"], row["id"], canonical({"parent": parent, "inspirations": inspirations, "index": index, "budget": budget})),
        )
        self.store.db.commit()
        return self.round(key)

    def round(self, round_id: str) -> dict:
        row = self._round_row(round_id)
        if row is None:
            raise Refusal("round_missing", round_id)
        study = row["study_id"]
        lineage = json.loads(row["parent"]) if row["parent"] else {}
        return {
            "id": row["id"],
            "strategy": row["strategy"],
            "campaign": row["campaign"],
            "index": lineage.get("index"),
            "number": row["number"],
            "direction": row["direction"],
            "parent": {key: lineage["parent"].get(key) for key in ("kind", "described", "direction", "round", "cv")} if lineage.get("parent") else None,
            "trigger": row["trigger"],
            "dataset": row["dataset"],
            "parent_version": row["parent_version"],
            "state": row["state"],
            "study_id": study,
            "study_state": self.store.task(study)["state"] if study else None,
            "outcome": json.loads(row["outcome"]) if row["outcome"] else None,
            "windows": json.loads(row["windows"]) if row["windows"] else None,
            # The digest of the rules it ran under: a round under earlier rules says so.
            "rules": row["rules"],
            "created": row["created"],
            "settled": row["settled"],
        }

    def round_of(self, study_id: str) -> dict | None:
        """The round a study is, with its strategy's name; none for a study outside every campaign."""
        row = self.store.db.execute("SELECT id FROM improvement_rounds WHERE study_id=?", (study_id,)).fetchone()
        if row is None:
            return None
        found = self.round(row["id"])
        campaign = self.store.db.execute("SELECT number FROM improvement_campaigns WHERE id=?", (found["campaign"],)).fetchone() if found["campaign"] else None
        return {**found, "name": self._name(found["strategy"]), "campaign_number": campaign["number"] if campaign else None}

    def dispatched(self, round_id: str) -> dict:
        """The round's brief reached the executing agent."""
        self.store.db.execute("UPDATE improvement_rounds SET state='dispatched' WHERE id=? AND state='open'", (round_id,))
        self.store.db.commit()
        return self.round(round_id)

    def brief(self, round_id: str) -> dict:
        """What the executing agent starts a round from: the version in use and its standing, the rules, the parent to
        vary and configurations to learn from, the leaders and everything tried so far, the direction and the budget."""
        item = self.round(round_id)
        strategy = item["strategy"]
        row = self._round_row(round_id)
        campaign = self._campaign_row(row["campaign"])
        rules = self.app.strategy_rules.get(row["rules"])
        settings = settings_of(campaign["settings"])
        lineage = json.loads(row["parent"])
        line = self._line(strategy)
        content = self._in_use(strategy, item["parent_version"])
        timeframe = (self.app.datasets.metadata(item["dataset"])["source"].get("clock") or {}).get("timeframe", "day")
        schedule = rules.measurement.get("rebalance_schedule")
        windows = json.loads(row["windows"])
        archive = self._archive(campaign)
        ranked = sorted((entry for entry in archive if entry["cv"]), key=lambda entry: entry["cv"]["lower"], reverse=True)
        standing, withheld = None, []
        if line is None:
            # The version in use's record reaches the researcher only up to the day before the test: a test contribution
            # must not come back through an aggregate return.
            status = self.app.tracking.status(strategy)
            record = status.get("record")
            standing = parts(self.store.artifact(record["artifact_id"], task_id=status["study"]), status["cutoff"]["date"], until=windows["accept_start"]) if record else None
            withheld = [f"the record from {windows['accept_start'][:10]} on"] if record and record["window"][1] >= windows["accept_start"] else []
        used = self._used(campaign["id"])
        brief = {
            "round": round_id,
            "index": lineage["index"],
            "campaign": campaign["number"],
            "campaign_id": campaign["id"],
            "strategy": {"id": strategy, "name": self._name(strategy), "version_in_use": compact(content), "described": described(content, timeframe, rebalance_schedule=schedule)},
            # A question's search: its question and baseline, and on its first round the starting ideas to measure.
            "question": {
                "text": line["question"],
                "baseline": line["baseline"]["name"],
                "controls": [{"name": control["name"], "described": described(control["candidate"], timeframe, rebalance_schedule=schedule)} for control in line["controls"][1:]],
                # Measured in the round that first can, as the baseline is: until then nothing qualifies.
                "unmeasured": [{"name": name, "candidate": compact(next(control["candidate"] for control in line["controls"] if control["name"] == name))} for name, receipt, _ in self._controls(campaign) if receipt is None],
                "ideas": [compact(idea) for idea in line["ideas"]] if lineage["index"] == 1 else [],
            } if line else None,
            "standing": standing,
            "withheld": withheld,
            "baseline": json.loads(campaign["baseline"]).get("figures") if campaign["baseline"] else None,
            "rules": {
                "data": item["dataset"],
                "windows": {key: windows[key] for key in WINDOWS},
                "test": [windows["accept_start"], windows["accept_end"]],
                "measured": measured_as(rules.measurement),
                "better_means": better_means(rules, self._against(strategy)),
                "max_features": rules.max_features,
                "max_turnover": rules.max_turnover,
                "blocks": self._blocks_text(windows, self._against(strategy)),
            },
            "parent": lineage["parent"],
            "inspirations": lineage["inspirations"],
            "leaders": [
                {**self._public(entry), "described": described(entry["candidate"], timeframe, rebalance_schedule=schedule)}
                for entry in ranked[:6]
            ],
            "tried": [{"candidate": compact(entry["candidate"]), "round": entry["round"], **({"canonical_digest": entry["canonical_digest"]} if entry.get("canonical_digest") else {})} for entry in archive],
            "similar_history": self._similar_history(lineage["parent"]["candidate"], archive, item["dataset"]),
            "dedup_summary": self._dedup_summary(archive, item["dataset"]),
            "direction": {"name": item["direction"], "meaning": DIRECTIONS[item["direction"]]},
            "budget": {**lineage["budget"], "campaign_left": max(0, settings.experiments - used["experiments"]), "campaign_seconds_left": max(0, settings.hours * 3600 - used["seconds"])},
            "time_budget": TIME_BUDGET,
            "signals": self._signals(archive, content),
        }
        brief["overlaps"] = self._overlaps(strategy, item["dataset"], windows)
        # Contextual prose is a read view; preserve the original archived definitions and descriptions.
        for entry in [brief["parent"], *brief["inspirations"]]:
            if entry:
                entry["described"] = described(entry["candidate"], timeframe, rebalance_schedule=schedule)
        brief["summary"] = self._summary(brief, rules.measurement, timeframe)
        brief["handoff"] = self._handoff(brief)
        return brief

    def study_request(self, round_id: str, objective: str) -> dict:
        """A round's study request: the campaign's data and windows under the strategy's rules, the round's parent as the
        starting candidate run first, the round's budget. The executing agent writes only the objective."""
        item = self.round(round_id)
        self.check_round(round_id)
        if item["state"] not in ("open", "dispatched"):
            raise Refusal("round_state", f"Round {item['index'] or item['number']} is {item['state']}; its study is already set")
        return self._expected(round_id, objective)

    def _expected(self, round_id: str, objective: str) -> dict:
        """The request a round's study must be, as admission and settlement both compare it."""
        item = self.round(round_id)
        row = self._round_row(round_id)
        rules = self.app.strategy_rules.get(row["rules"])
        windows = json.loads(row["windows"])
        protocol = Protocol.model_validate({**rules.measurement, **{key: windows[key] for key in (*WINDOWS, *ACCEPT)}})
        budget = json.loads(row["parent"])["budget"]
        return {
            "objective": objective,
            "dataset": item["dataset"],
            "protocol": protocol.model_dump(mode="json"),
            "asset_ids": [] if self._line(item["strategy"]) else [f"{item['strategy']}@{item['parent_version']}"],
            "initial_candidate": json.loads(row["parent"])["parent"]["candidate"],
            "budget": Budget(experiments=budget["experiments"], wall_seconds=budget["seconds"]).model_dump(),
            "auto_fields": [],
            "metric": RANKING[rules.objective],
            "direction": "maximize",
            "research_mode": "strategy",
            "round": round_id,
        }

    def admit(self, request: TaskRequest, bound: list[dict]) -> None:
        """A study claiming a round must be that round's study: one per round, on the campaign's data and windows under
        the strategy's rules, the round's parent run first, within the round's budget."""
        self.check_round(request.round)
        item = self.round(request.round)
        if item["state"] not in ("open", "dispatched") or self.store.db.execute(
            "SELECT 1 FROM tasks WHERE json_extract(request,'$.round')=?", (request.round,)
        ).fetchone():
            raise Refusal("round_taken", f"Round {item['index'] or item['number']} already has its study")
        expected = TaskRequest.model_validate(self._expected(request.round, request.objective))
        mismatched = [
            name
            for name, ours, theirs in (
                ("data", expected.dataset, request.dataset),
                ("windows and measurement", measurement_of(expected.protocol) | {k: getattr(expected.protocol, k) for k in (*WINDOWS, *ACCEPT)}, measurement_of(request.protocol) | {k: getattr(request.protocol, k) for k in (*WINDOWS, *ACCEPT)}),
                ("bound strategy", [f"{a['id']}@{a['version']}" for a in bound], list(expected.asset_ids)),
                ("starting candidate", expected.initial_candidate.model_dump() if expected.initial_candidate else None, request.initial_candidate.model_dump() if request.initial_candidate else None),
            )
            if ours != theirs
        ]
        if request.budget.experiments > expected.budget.experiments or request.budget.wall_seconds > expected.budget.wall_seconds:
            mismatched.append("budget")
        if request.auto_fields or (request.metric, request.direction) != (expected.metric, expected.direction):
            mismatched.append("ranking")
        if mismatched:
            raise Refusal("evaluator_frozen", f"A round's study follows the strategy's rules and the campaign's windows; this one differs in {', '.join(mismatched)}. Draft it with the round")

    def bind(self, round_id: str, study_id: str) -> None:
        self.store.db.execute("UPDATE improvement_rounds SET study_id=?, state='running' WHERE id=? AND study_id IS NULL", (study_id, round_id))
        self.store.db.commit()

    def find_canonical_duplicate(
        self,
        round_id: str,
        candidate,
        *,
        study_id: str | None = None,
        dataset: str | None = None,
        protocol=None,
        custom_methods: dict | None = None,
        objective_methods: list[dict] | None = None,
    ) -> dict | None:
        """Locate an already-completed, still-fresh canonically equivalent search backtest in this round's
        campaign so execution can avoid spending experiment budget on algebraic rewrites (P2-C1-01 / MCA-RC1V2-01).

        Separates `same_study` hits (handles owned by the caller's study, safe to reuse) from `cross_round`
        archive hits (foreign study handles, never returned/leaked; callers must refuse without spending budget).
        Any freshness mismatch (code version, dataset/attributes SHA, full protocol, custom/objective methods,
        or dataset/ancestor cache revocation epoch) returns None so the candidate re-runs cleanly.
        """
        from raqs import provenance
        from raqs.compute_cache import revocation_epoch
        from raqs.contracts import Candidate
        from raqs.custom_methods import named as named_custom_methods
        from raqs.research import effective_request
        from raqs.strategies import canonical_candidate_digest, configuration
        from raqs.universe import numerical_fields

        row = self.store.db.execute("SELECT * FROM improvement_rounds WHERE id=?", (round_id,)).fetchone()
        if row is None:
            return None
        campaign = self._campaign_row(row["campaign"])
        rules = self.app.strategy_rules.get(row["rules"])
        measured = digest(rules.measurement)
        cand_dict = candidate.model_dump() if hasattr(candidate, "model_dump") else dict(candidate)
        cand_shape = configuration(cand_dict)
        in_use_cand = self._in_use(campaign["strategy"], campaign["parent_version"])
        if cand_shape == configuration(in_use_cand):
            return None
        line = self._line(campaign["strategy"])
        if line:
            other_shapes = {configuration(control["candidate"]) for control in line["controls"][1:]}
            if cand_shape in other_shapes:
                return None

        active_study_id = study_id or row["study_id"]
        eff_req = None
        if active_study_id and (dataset is None or protocol is None or custom_methods is None or objective_methods is None):
            try:
                eff_req = effective_request(self.store, active_study_id)
            except Exception:
                eff_req = None
        target_dataset = dataset or (getattr(eff_req, "dataset", None) if eff_req is not None else None) or campaign["dataset"]
        target_proto_obj = protocol if protocol is not None else (getattr(eff_req, "protocol", None) if eff_req is not None else None)
        target_protocol_canon = (
            canonical(Protocol.model_validate(target_proto_obj.model_dump() if hasattr(target_proto_obj, "model_dump") else target_proto_obj).model_dump())
            if target_proto_obj is not None
            else None
        )
        if objective_methods is None:
            objective_methods = self.app.engine._custom_objective(active_study_id) if active_study_id else []
        if custom_methods is None:
            if active_study_id:
                measured_custom = [("objective", term["method"]) for term in objective_methods] + (
                    [("costs", target_proto_obj.custom_costs.method)]
                    if target_proto_obj is not None and getattr(target_proto_obj, "custom_costs", None)
                    else []
                )
                custom_methods = self.app.engine._custom_methods(
                    Candidate.model_validate(cand_dict), active_study_id, measured_custom
                )
            else:
                custom_methods = {}

        code_ver = provenance.source_version()
        target_custom_canon = canonical(custom_methods or {})
        target_obj_canon = canonical(objective_methods or [])
        current_meta = self.app.datasets.metadata(target_dataset)
        current_dataset_sha = current_meta.get("sha256")
        search_cutoff = getattr(target_proto_obj, "search_end", None) if target_proto_obj is not None else None
        if search_cutoff:
            from raqs.evidence import sanitize_dataset_metadata_for_cutoff

            san_attr_meta, _, _ = sanitize_dataset_metadata_for_cutoff(
                self.app.datasets,
                target_dataset,
                str(search_cutoff),
                region=getattr(target_proto_obj, "region", None),
                require_nonempty=False,
            )
            current_attributes_canon = canonical(san_attr_meta.get("attributes"))
        else:
            current_attributes_canon = canonical(current_meta.get("attributes"))

        lineage_ids: list[str] = [target_dataset]
        seen_ds = {target_dataset}
        cur_ds = target_dataset
        while True:
            try:
                ds_meta = self.app.datasets.metadata(cur_ds)
            except Exception:
                break
            derived = (ds_meta.get("source") or {}).get("derived")
            nxt = derived.get("from") if isinstance(derived, dict) else None
            if not nxt or nxt in seen_ds:
                break
            seen_ds.add(nxt)
            lineage_ids.append(str(nxt))
            cur_ds = str(nxt)
        current_lineage_epochs = {ds_id: revocation_epoch(self.store.root, ds_id) for ds_id in lineage_ids}

        def _prior_job_request(prior_run_id: str) -> dict | None:
            job_root = self.store.root / "jobs" / prior_run_id
            if not job_root.is_dir():
                return None
            attempts = []
            for p in job_root.glob("attempt-*"):
                suffix = p.name.split("-", 1)[-1]
                if suffix.isdigit() and (p / "request.json").is_file():
                    attempts.append((int(suffix), p / "request.json"))
            if not attempts:
                return None
            attempts.sort(key=lambda item: item[0], reverse=True)
            try:
                return json.loads(attempts[0][1].read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None

        def _entry_is_fresh(prior_run_id: str, artifact_id: str, owner_study_id: str | None) -> bool:
            try:
                receipt = self.store.artifact_light(artifact_id, task_id=owner_study_id)
            except Exception:
                return False
            if engine_of(receipt) != code_ver:
                return False
            if receipt.get("dataset") != target_dataset:
                return False
            if canonical(receipt.get("attributes")) != current_attributes_canon:
                return False
            if target_protocol_canon is not None:
                try:
                    prior_proto_canon = canonical(Protocol.model_validate(receipt.get("protocol")).model_dump())
                except Exception:
                    return False
                if prior_proto_canon != target_protocol_canon:
                    return False
            telemetry = receipt.get("telemetry") or {}
            if telemetry.get("dataset_sha256") is not None and telemetry.get("dataset_sha256") != current_dataset_sha:
                return False
            recorded_epochs = telemetry.get("lineage_revocation_epochs")
            if isinstance(recorded_epochs, dict):
                if recorded_epochs != current_lineage_epochs:
                    return False
            elif any(ep > 0 for ep in current_lineage_epochs.values()):
                prov_key = telemetry.get("provider_cache_key")
                manifest_path = (
                    self.store.root / "cache" / "providers" / str(prov_key) / "manifest.json"
                    if prov_key
                    else None
                )
                try:
                    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path and manifest_path.is_file() else None
                except (OSError, ValueError):
                    manifest = None
                manifest_epochs = ((manifest or {}).get("key_inputs") or {}).get("lineage_revocation_epochs")
                if not isinstance(manifest_epochs, dict) or manifest_epochs != current_lineage_epochs:
                    return False
            prior_req = _prior_job_request(prior_run_id)
            if prior_req is not None:
                if prior_req.get("code_version") != code_ver:
                    return False
                if prior_req.get("dataset") != target_dataset:
                    return False
                if target_protocol_canon is not None:
                    try:
                        req_proto_canon = canonical(Protocol.model_validate(prior_req.get("protocol")).model_dump())
                    except Exception:
                        return False
                    if req_proto_canon != target_protocol_canon:
                        return False
                if canonical(prior_req.get("custom_methods") or {}) != target_custom_canon:
                    return False
                if canonical(prior_req.get("objective_methods") or []) != target_obj_canon:
                    return False
            else:
                if custom_methods or objective_methods:
                    return False
                if (receipt.get("protocol") or {}).get("custom_costs"):
                    return False
                if any(str(k).startswith("custom:") for k in (receipt.get("metrics") or {})):
                    return False
                try:
                    if named_custom_methods(Candidate.model_validate(receipt.get("candidate") or {})):
                        return False
                except Exception:
                    return False
            return True

        pit_fields = numerical_fields(self.app.datasets.pit_attributes(target_dataset))
        target_digest = canonical_candidate_digest(cand_dict, fields=pit_fields)
        # 1) Check completed search backtests in the caller's own study first (handles owned by this study).
        if active_study_id and row["study_id"] == active_study_id:
            for run_row in self.store.db.execute(
                "SELECT id, artifact_id, candidate FROM runs WHERE task_id=? AND split='search' AND status='completed' AND purpose='backtest' ORDER BY created DESC, rowid DESC",
                (active_study_id,),
            ).fetchall():
                try:
                    prior_cand = json.loads(run_row["candidate"])
                    if canonical_candidate_digest(prior_cand, fields=pit_fields) == target_digest and _entry_is_fresh(
                        run_row["id"], run_row["artifact_id"], active_study_id
                    ):
                        return {
                            "scope": "same_study",
                            "run_id": run_row["id"],
                            "artifact_id": run_row["artifact_id"],
                            "study_id": active_study_id,
                            "round": row["number"],
                        }
                except Exception:
                    continue
        # 2) Check settled campaign archive entries under the exact same measurement and freshness checks.
        #    For cross-round hits, only intercept non-verbatim canonical/algebraic rewrites (`cand_shape != entry_shape`)
        #    so explicit verbatim cross-round replays (e.g. §222 C06 running a prior round's custom method in a later
        #    round, `test_campaign_boundaries.py`) execute cleanly in the caller's own study with owned handles while
        #    `settle()` still deduplicates verbatim repeats at archive level.
        for entry in reversed(self._entries(campaign["id"])):
            if entry.get("measured") != measured:
                continue
            if self._stale(entry, measured, code_ver):
                continue
            owner_study = entry.get("study")
            entry_shape = entry.get("configuration") or configuration(entry["candidate"])
            if owner_study != active_study_id and cand_shape == entry_shape:
                continue
            entry_digest = entry.get("canonical_digest") or canonical_candidate_digest(entry["candidate"], fields=pit_fields)
            if entry_digest == target_digest and entry.get("run") and entry.get("artifact"):
                if not _entry_is_fresh(entry["run"], entry["artifact"], owner_study):
                    continue
                scope = "same_study" if (active_study_id and owner_study == active_study_id) else "cross_round"
                return {
                    "scope": scope,
                    "run_id": entry["run"],
                    "artifact_id": entry["artifact"],
                    "study_id": owner_study,
                    "round": entry.get("round"),
                }
        return None

    def settle(self, round_id: str) -> dict:
        """Settle a round whose study has ended, once: every configuration it measured enters the campaign's archive
        with its cross-validated score against the version in use; the round improved the campaign when it found a
        better qualifying configuration than any before. Whatever stops it is the round's recorded result, never an
        error that holds the campaign."""
        from raqs.candidates import summary as describe
        from raqs.research import effective_request
        from raqs.strategies import canonical_candidate_digest, configuration
        from raqs.tracking import summary
        from raqs.universe import numerical_fields

        item = self.round(round_id)
        if item["state"] == "settled":
            return item
        study_id = item["study_id"]
        if not study_id:
            raise Refusal("round_no_study", f"Round {item['index'] or item['number']} has no study yet")
        task = self.store.task(study_id)
        if task["state"] not in ENDED:
            raise Refusal("round_running", f"Round {item['index'] or item['number']}'s study is {task['state']}")
        row = self._round_row(round_id)
        campaign = self._campaign_row(row["campaign"])
        rules = self.app.strategy_rules.get(row["rules"])
        measured = digest(rules.measurement)
        in_use = configuration(self._in_use(item["strategy"], item["parent_version"]))
        line = self._line(item["strategy"])
        # A question's other controls, measured alike as its baseline is, so every configuration is scored against each.
        others = {configuration(control["candidate"]): control["name"] for control in (line["controls"][1:] if line else [])}
        verdict = ((task["answer"] or {}).get("report") or {}).get("verdict")
        before = self._best_lower(campaign)
        outcome = {"result": "no_gain", "reasons": [], "verdict": verdict, "experiments": task["experiments"], "tried": []}
        effective = effective_request(self.store, study_id)
        expected = TaskRequest.model_validate(self._expected(round_id, effective.objective)).protocol
        if measurement_of(effective.protocol) | {k: getattr(effective.protocol, k) for k in (*WINDOWS, *ACCEPT)} != measurement_of(expected) | {k: getattr(expected, k) for k in (*WINDOWS, *ACCEPT)}:
            outcome.update(result="rejected", reasons=["The study's measurement differs from the strategy's rules"])
            return self._closed(round_id, campaign["id"], outcome)
        # A repeat is the same configuration (or semantically equivalent canonical expression) under the same measurement:
        # after the rules change, measuring an earlier configuration again is how the campaign gets it back (§223).
        pit_fields = numerical_fields(self.app.datasets.pit_attributes(item["dataset"]))
        existing_entries = [entry for entry in self._entries(campaign["id"]) if entry["measured"] == measured]
        known = {entry["configuration"] for entry in existing_entries}
        known_canonical = {
            entry.get("canonical_digest") or canonical_candidate_digest(entry["candidate"], fields=pit_fields)
            for entry in existing_entries
        }
        in_use_canonical = canonical_candidate_digest(self._in_use(item["strategy"], item["parent_version"]), fields=pit_fields)
        receipts = {}
        for run_row in self.store.db.execute(
            "SELECT * FROM runs WHERE task_id=? AND split='search' AND status='completed' AND purpose='backtest' ORDER BY created", (study_id,)
        ).fetchall():
            receipt = self.store.artifact_light(run_row["artifact_id"], task_id=study_id)
            shape = configuration(receipt["candidate"])
            canon_shape = canonical_candidate_digest(receipt["candidate"], fields=pit_fields)
            if shape == in_use:
                # The version in use measured alike: the campaign's baseline, once per measurement.
                baseline = json.loads(campaign["baseline"]) if campaign["baseline"] else None
                if baseline is None or baseline["measured"] != measured:
                    carried = {name: control for name, control in (baseline or {}).get("controls", {}).items() if control["measured"] == measured}
                    self.store.db.execute(
                        "UPDATE improvement_campaigns SET baseline=? WHERE id=?",
                        (canonical({"run": run_row["id"], "artifact": run_row["artifact_id"], "study": study_id, "measured": measured, "engine": engine_of(receipt), "figures": summary(receipt), **({"controls": carried} if carried else {})}), campaign["id"]),
                    )
                    campaign = self._campaign_row(campaign["id"])
                continue
            if shape in others:
                baseline = json.loads(campaign["baseline"]) if campaign["baseline"] else None
                if baseline is not None and baseline["measured"] == measured and baseline.get("controls", {}).get(others[shape], {}).get("measured") != measured:
                    baseline.setdefault("controls", {})[others[shape]] = {"run": run_row["id"], "artifact": run_row["artifact_id"], "study": study_id, "measured": measured, "engine": engine_of(receipt), "figures": summary(receipt)}
                    self.store.db.execute("UPDATE improvement_campaigns SET baseline=? WHERE id=?", (canonical(baseline), campaign["id"]))
                    campaign = self._campaign_row(campaign["id"])
                continue
            if shape in known or canon_shape in known_canonical or canon_shape == in_use_canonical:
                outcome["repeated"] = outcome.get("repeated", 0) + 1
                if shape not in known:
                    outcome["canonical_repeated"] = outcome.get("canonical_repeated", 0) + 1
                continue
            known.add(shape)
            known_canonical.add(canon_shape)
            receipts[run_row["id"]] = receipt
            outcome["tried"].append(
                {
                    "round": item["index"],
                    "run": run_row["id"],
                    "artifact": run_row["artifact_id"],
                    "study": study_id,
                    "configuration": shape,
                    "canonical_digest": canon_shape,
                    "candidate": receipt["candidate"],
                    "summary": describe(receipt["candidate"]),
                    "described": described(receipt["candidate"], (self.app.datasets.metadata(item["dataset"])["source"].get("clock") or {}).get("timeframe", "day"), rebalance_schedule=rules.measurement.get("rebalance_schedule")),
                    "direction": item["direction"],
                    "parent": (json.loads(row["parent"])["parent"] or {}).get("described"),
                    "figures": summary(receipt),
                    "compliant": (receipt.get("risk_audit") or {}).get("compliant"),
                    "measured": measured,
                    "engine": engine_of(receipt),
                    "scores": {},
                }
            )
        if not campaign["baseline"]:
            outcome.update(result="failed", reasons=["The version in use was not measured, so nothing can be compared"])
            return self._closed(round_id, campaign["id"], outcome)
        baseline = json.loads(campaign["baseline"])
        base_receipt = self.store.artifact_light(baseline["artifact"], task_id=baseline["study"])
        controls = self._controls(campaign)
        for entry in outcome["tried"]:
            entry["scores"][row["rules"]] = self._score(entry, receipts[entry["run"]], base_receipt, baseline, rules, controls, self._baseline_named(item["strategy"]))
        if not outcome["tried"] and task["state"] != "completed":
            outcome.update(result="failed", reasons=[f"The study ended {task['state'].replace('_', ' ')} without measuring an alternative"])
        elif not outcome["tried"]:
            outcome["reasons"] = ["Everything it measured was measured before in this campaign"] if outcome.get("repeated") else ["It measured no alternative to its starting point"]
        self._close(round_id, outcome)
        after = self._best_lower(self._campaign_row(campaign["id"]))
        if outcome["result"] == "no_gain" and after is not None and (before is None or after > before):
            outcome["result"] = "improved"
            self.store.db.execute("UPDATE improvement_rounds SET outcome=? WHERE id=?", (canonical(outcome), round_id))
            self.store.db.commit()
        self._check(campaign["id"])
        return self.round(round_id)

    def fail(self, round_id: str, reason: str) -> dict:
        """A round that could not run: its agent's work ended without a study, or the study cannot finish."""
        if not reason.strip():
            raise Refusal("round_reason", "Say why the round failed")
        item = self.round(round_id)
        if item["state"] == "settled":
            return item
        return self._closed(round_id, item["campaign"], {"result": "failed", "reasons": [reason], "tried": []})

    def researching(self, ctx) -> dict | None:
        """The campaign whose research a call belongs to, with the day its test starts, or None (§222). A round's study
        names its round; the researcher's conversation and the work it hands out call from the conversation the loop
        runs in. What such a call may read of records stops where the test starts; a backtest is bounded already."""
        round_id = getattr(getattr(ctx, "request", None), "round", None)
        if round_id:
            row = self._round_row(round_id)
            campaign = self._campaign_row(row["campaign"]) if row is not None and row["campaign"] else None
        else:
            origin = getattr(ctx, "origin", None) or {}
            who = {str(value) for value in (origin.get("user"), origin.get("conversation")) if value}
            loops = [row["strategy"] for row in self.store.db.execute("SELECT strategy, conversation FROM improvement_loops WHERE conversation IS NOT NULL") if str(row["conversation"]) in who]
            campaign = next((found for found in map(self._active, loops) if found is not None), None)
        if campaign is None:
            return None
        windows = json.loads(campaign["windows"])
        return {"strategy": campaign["strategy"], "campaign": campaign["id"], "dataset": windows["dataset"], "test_start": windows["accept_start"], "search_end": windows["search_end"]}

    def require_search_visible(self, ctx, sealed: bool) -> None:
        """One refusal for final evidence or measurements outside the campaign's search scope."""
        inside = self.researching(ctx) if sealed else None
        if inside:
            raise Refusal("campaign_test", f"During automatic research, only search evidence before the sealed test starting {inside['test_start']} is available")

    def seal(self, arguments: dict, ctx) -> None:
        """Fence direct, embedded, and malformed references to non-search evidence in registered tools."""
        inside = self.researching(ctx)
        if not inside:
            return
        malformed_handle = re.compile(r"(?<![A-Za-z0-9_-])(?:art|run)-[0-9a-f]{24}[A-Za-z0-9_-]+")

        def handles(value):
            if isinstance(value, str):
                if malformed_handle.search(value):
                    raise Refusal("invalid_handle", "Malformed artifact/run handle with trailing characters")
                for found in HANDLE.finditer(value):
                    yield found.group(0)
            elif isinstance(value, dict):
                for key, item in value.items():
                    yield from handles(key)
                    yield from handles(item)
            elif isinstance(value, (list, tuple)):
                for item in value:
                    yield from handles(item)

        named = set(handles(arguments))
        if not named:
            return
        tracked = any(
            self.store.db.execute(
                "SELECT 1 FROM artifacts WHERE id=? AND (scope IN ('accept','track') OR kind IN ('strategy_comparison','cohort_sealed','published_study_report','experience_transcript','replay','rerun'))",
                (ref,),
            ).fetchone()
            if ref.startswith("art-")
            else self.store.db.execute("SELECT 1 FROM runs WHERE id=? AND split IN ('accept','track')", (ref,)).fetchone()
            for ref in named
        )
        if tracked:
            raise Refusal("campaign_test", f"During automatic research, only search evidence before the sealed test starting {inside['test_start']} is available")

    def round_studies(self, strategy_id: str) -> list[str]:
        """The studies the strategy's rounds ran, first first."""
        return [row["study_id"] for row in self.store.db.execute("SELECT study_id FROM improvement_rounds WHERE strategy=? AND study_id IS NOT NULL ORDER BY number", (strategy_id,))]

    def guard_learning(self, request) -> None:
        """Learning rewards what held up on later data, never what a search found: rounds and the conversation they run
        in teach through outcomes(), not as studies or transcripts to learn from."""
        rounds = [task for task in request.source_tasks if self.store.db.execute("SELECT 1 FROM improvement_rounds WHERE study_id=?", (task,)).fetchone()]
        conversations = {row["conversation"] for row in self.store.db.execute("SELECT conversation FROM improvement_loops WHERE conversation IS NOT NULL")}
        captured = []
        for ref in request.feedback_refs:
            try:
                source = self.store.artifact(ref).get("source") or {}
            except Refusal:
                continue
            if str(source.get("conversation")) in conversations:
                captured.append(ref)
        if rounds or captured:
            raise Refusal("round_source", "Automatic research teaches through how it went and how its versions did on later data (improvement_outcomes), not as studies or conversations to learn from")

    # Views

    def status(self, strategy_id: str) -> dict:
        """The strategy's automatic research as its page shows it: on or off, its settings, the campaign under way or
        the last one, earlier campaigns, and rounds from before campaigns."""
        active = self._active(strategy_id)
        if active:
            self._check(active["id"])
        loop = self.store.db.execute("SELECT * FROM improvement_loops WHERE strategy=?", (strategy_id,)).fetchone()
        windows = self._windows_or_reason(strategy_id)
        campaigns = [row["id"] for row in self.store.db.execute("SELECT id FROM improvement_campaigns WHERE strategy=? ORDER BY number DESC", (strategy_id,))]
        earlier = [self.round(row["id"]) for row in self.store.db.execute("SELECT id FROM improvement_rounds WHERE strategy=? AND campaign IS NULL ORDER BY number DESC", (strategy_id,))]
        line = self._line(strategy_id)
        return {
            "strategy": strategy_id,
            "kind": "question" if line else "strategy",
            **({"question": {"text": line["question"], "baseline": line["baseline"]["name"], "controls": [control["name"] for control in line["controls"][1:]], "against": self._against(strategy_id), "ideas": [idea["name"] for idea in line["ideas"]], "origin": line["conversation"]}} if line else {}),
            "name": self._name(strategy_id),
            "project": self._project(strategy_id),
            "state": loop["state"] if loop else "off",
            "reason": loop["reason"] if loop else None,
            "conversation": loop["conversation"] if loop else None,
            "rules": self.app.strategy_rules.view(strategy_id, self._against(strategy_id)),
            "settings": self._settings(strategy_id).model_dump(mode="json"),
            "time_budget": TIME_BUDGET,
            "windows": windows,
            "test_looks": self._test_looks(strategy_id, windows) if "dataset" in windows else [],
            "campaign": self.campaign(campaigns[0]) if campaigns else None,
            "campaigns": [self._outline(key) for key in campaigns[1:]],
            "earlier_rounds": earlier,
            "next": self._start_due(strategy_id),
        }

    def list(self) -> list[dict]:
        """Every strategy with automatic research, with what the Studio needs to schedule it: the campaign under way and
        its open round, whether a round can be claimed, and whether a new campaign is due."""
        items = []
        for loop in self.store.db.execute("SELECT * FROM improvement_loops ORDER BY created").fetchall():
            strategy = loop["strategy"]
            settings = settings_of(loop["settings"])
            active = self._active(strategy)
            if active:
                self._check(active["id"])
                active = self._active(strategy)
            campaign = None
            if active:
                open_round = self._open_in(active["id"])
                campaign = {
                    "id": active["id"],
                    "number": active["number"],
                    "state": active["state"],
                    "open_round": self.round(open_round["id"]) if open_round else None,
                    "agent": settings_of(active["settings"]).agent,
                    "deadline": self.deadline(active["id"]),
                    "last_round": next((row["id"] for row in reversed(self._rounds_in(active["id"]))), None),
                }
            line = self._line(strategy)
            items.append(
                {
                    "strategy": strategy,
                    # What it improves: an adopted strategy, or a question, whose search was asked for in `origin`.
                    "kind": "question" if line else "strategy",
                    **({"origin": line["conversation"]} if line else {}),
                    "name": self._name(strategy),
                    "state": loop["state"],
                    "conversation": loop["conversation"],
                    "agent": settings.agent,
                    "project": self._project(strategy),
                    "campaign": campaign,
                    "next": self._start_due(strategy),
                }
            )
        return items

    def outcomes(self) -> list[dict]:
        """What learning (RSI) may read of automatic research: process facts, and how versions it produced did on data
        after their research. Search-period figures never appear: rewarding them would train a better overfitter."""
        items = []
        for loop in self.store.db.execute("SELECT strategy FROM improvement_loops ORDER BY created").fetchall():
            strategy = loop["strategy"]
            campaigns = [json.loads(row["outcome"]) for row in self.store.db.execute("SELECT outcome FROM improvement_campaigns WHERE strategy=? AND outcome IS NOT NULL ORDER BY number", (strategy,))]
            rounds = [json.loads(row["outcome"]) for row in self.store.db.execute("SELECT outcome FROM improvement_rounds WHERE strategy=? AND state='settled'", (strategy,))]
            active = self.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (strategy,)).fetchone()
            produced = []
            for outcome in campaigns:
                if not outcome.get("proposal_id"):
                    continue
                record = self.app.assets.proposal(outcome["proposal_id"])
                version = digest(AssetContent.model_validate(record["body"]["asset"]))
                tracked = None
                # Only the version in use is followed on later data; that is the result that counts.
                if record["state"] == "adopted" and active is not None and active["version"] == version:
                    status = self.app.tracking.status(strategy)
                    after = (status.get("record") or {}).get("parts", {}).get("out_of_sample")
                    if after:
                        tracked = {"window": [after["start"], after["end"]], "metrics": after}
                produced.append({"decision": record["state"], "after_research": tracked})
            items.append(
                {
                    "strategy": strategy,
                    "campaigns": {
                        result: sum(1 for outcome in campaigns if outcome["result"] == result)
                        for result in ("proposed", "not_confirmed", "nothing_qualified", "abstain_no_edge", "stopped", "failed")
                    },
                    "rounds": len(rounds),
                    "rounds_abstained": sum(
                        1 for outcome in rounds if outcome.get("result") == "abstain_no_edge" or outcome.get("abstain_no_edge")
                    ),
                    "rules_kept": all(outcome["result"] != "rejected" for outcome in rounds),
                    "produced": produced,
                }
            )
        return items

    # Internals: settings, rows and windows

    def _settings(self, strategy_id: str, settings: dict | None = None) -> CampaignSettings:
        row = self.store.db.execute("SELECT settings FROM improvement_loops WHERE strategy=?", (strategy_id,)).fetchone()
        stored = settings_of(row["settings"]).model_dump(mode="json") if row else {}
        return settings_of({**stored, **(settings or {})})

    def _name(self, strategy_id: str) -> str:
        line = self._line(strategy_id)
        if line:
            return titled(line["question"])
        row = self.store.db.execute("SELECT body FROM assets WHERE id=? ORDER BY active DESC, created DESC LIMIT 1", (strategy_id,)).fetchone()
        return json.loads(row["body"])["name"] if row else strategy_id

    def _project(self, strategy_id: str) -> str | None:
        """The research line the strategy came from: the conversation of its automatic research lives there."""
        line = self._line(strategy_id)
        if line:
            return line["project"]
        try:
            study = self.app.tracking.basis(strategy_id)["run"]["task_id"]
        except Refusal:
            return None
        projects = self.app.projects.of("study", study)
        return projects[0] if projects else None

    def _campaign_windows(self, strategy_id: str) -> dict:
        """The windows a campaign uses now: the strategy's timeline, with the test moved onto the latest days no work has
        looked at when earlier looks reach into it and at least MIN_TEST fresh days follow them; the days looked at
        before then join the search. A question's windows are the ones its draft fixed."""
        line = self._line(strategy_id)
        if line:
            return line["windows"]
        windows = self.app.strategy_rules.windows(strategy_id)
        looks = self._test_looks(strategy_id, windows)
        if not looks:
            return windows
        seen = max(use["overlap"][1] for use in looks)
        fresh = [day for day in self.app.datasets.metadata(windows["dataset"])["dates"] if day > seen]
        if len(fresh) < MIN_TEST:
            return windows
        try:
            return self.app.strategy_rules.windows(strategy_id, test_days=len(fresh))
        except Refusal:
            return windows

    def _windows_or_reason(self, strategy_id: str) -> dict:
        """The windows a campaign would use now, or why there are none yet."""
        try:
            return self._campaign_windows(strategy_id)
        except Refusal as error:
            if error.code == "tracking_basis":
                return {"waiting": "Nothing has measured the version in use yet; a study of it comes first"}
            if error.code in ("asset_missing", "tracking_kind"):
                return {"waiting": "The strategy is not in use, so there is nothing to improve"}
            if error.code != "strategy_windows":
                raise
            return {"waiting": error.detail}

    def _test_looks(self, strategy_id: str, windows: dict) -> list[dict]:
        """Earlier looks at the days a campaign would test on. Following any strategy's record there chose nothing, so
        it is no such look: one rule for campaigns and every other study (§51)."""
        return self.app.studies.holdout_uses(windows["dataset"], (windows["accept_start"], windows["accept_end"]), titled=False)

    def _overlaps(self, strategy_id: str, dataset: str, windows: dict) -> str:
        """Earlier out-of-sample looks at the search period by other work (holdout checks, tracking of other strategies),
        in words. Searches are not such looks, and neither is anything this strategy's own automatic research ran."""
        own = {*([] if self._line(strategy_id) else [self.app.tracking.basis(strategy_id)["run"]["task_id"]]), *self.round_studies(strategy_id)}
        found = [*self.app.studies.holdout_uses(dataset, (windows["search_start"], windows["search_end"]), titled=False), *self.app.studies.holdout_uses(dataset, (windows["search_start"], windows["search_end"]), titled=False, monitoring=True)]
        uses = [use for use in found if use["study_id"] not in own and use["kind"] != "search"]
        kinds = sorted({{"tracking": "tracking", "factor_tracking": "factor readings", "measurement": "versions measured side by side"}.get(use["kind"], "holdout checks") for use in uses})
        return " and ".join(kinds)

    def _start_due(self, strategy_id: str) -> dict:
        """Whether the next campaign should start by itself: after one has run, when the user asked for that, nothing
        waits for their decision, and newer data gives a test no work has looked at."""
        loop = self.store.db.execute("SELECT * FROM improvement_loops WHERE strategy=?", (strategy_id,)).fetchone()
        if loop is None:
            return {"due": False, "why": "Automatic research is off"}
        if loop["state"] != "on":
            return {"due": False, "why": f"Automatic research is {loop['state']}"}
        if self._active(strategy_id):
            return {"due": False, "why": "A campaign is under way"}
        if self._line(strategy_id):
            return {"due": False, "why": "A question's search starts when you start it"}
        if settings_of(loop["settings"]).after != "fresh_test":
            return {"due": False, "why": "The next campaign starts when you start it"}
        if not self.store.db.execute("SELECT 1 FROM improvement_campaigns WHERE strategy=?", (strategy_id,)).fetchone():
            return {"due": False, "why": "The first campaign starts when you start it"}
        why = self.unattended(strategy_id)
        if why:
            return {"due": False, "why": why}
        return {"due": True, "why": "Newer data gives a test nothing has looked at"}

    def unattended(self, strategy_id: str) -> str | None:
        """Why a campaign no person asked for now must wait, or None (§222): one starting by itself, or on a schedule's
        request, neither reuses a test window work has looked at nor starts while a better version waits for the user.
        A person may start one anyway, told when its test was looked at (§32.4)."""
        if self._waiting(strategy_id):
            return "A better version waits for your decision"
        windows = self._windows_or_reason(strategy_id)
        if "waiting" in windows:
            return windows["waiting"]
        if self._test_looks(strategy_id, windows):
            return f"Waiting for newer data: a fresh test needs {MIN_TEST} trading days no work has looked at"
        return None

    def _waiting(self, strategy_id: str) -> list[str]:
        """Next versions automatic research proposed that wait for the user's decision; a question proposes none."""
        if self._line(strategy_id):
            return []
        studies = set(self.round_studies(strategy_id))
        return [waiting for waiting in self.app.assets.waiting(strategy_id) if self.app.assets.proposal(waiting)["task_id"] in studies]

    def _loop(self, strategy_id: str):
        row = self.store.db.execute("SELECT * FROM improvement_loops WHERE strategy=?", (strategy_id,)).fetchone()
        if row is None:
            raise Refusal("loop_missing", "Automatic research has not been started on this strategy")
        return row

    def _campaign_row(self, campaign_id: str):
        row = self.store.db.execute("SELECT * FROM improvement_campaigns WHERE id=?", (campaign_id,)).fetchone()
        if row is None:
            raise Refusal("campaign_missing", campaign_id)
        return row

    def _active(self, strategy_id: str):
        return self.store.db.execute("SELECT * FROM improvement_campaigns WHERE strategy=? AND state IN ('running','paused','finishing') ORDER BY number DESC LIMIT 1", (strategy_id,)).fetchone()

    def _round_row(self, round_id: str):
        return self.store.db.execute("SELECT * FROM improvement_rounds WHERE id=?", (round_id,)).fetchone()

    def _rounds_in(self, campaign_id: str) -> list:
        return self.store.db.execute("SELECT * FROM improvement_rounds WHERE campaign=? ORDER BY number", (campaign_id,)).fetchall()

    def _open_in(self, campaign_id: str):
        return self.store.db.execute("SELECT * FROM improvement_rounds WHERE campaign=? AND state!='settled' ORDER BY number DESC LIMIT 1", (campaign_id,)).fetchone()

    def _used(self, campaign_id: str) -> dict:
        """Search backtests and active campaign time, including preparation, handoffs and final validation.
        A pause between rounds does not count; a round already under way continues to use its allowance."""
        campaign = self._campaign_row(campaign_id)
        experiments = 0
        seconds = campaign["elapsed_seconds"] + (max(0, running_seconds(self.store.root) - campaign["clock_started"]) if campaign["clock_started"] is not None else 0)
        for row in self._rounds_in(campaign_id):
            if row["study_id"]:
                experiments += self.store.db.execute("SELECT COUNT(*) FROM runs WHERE task_id=? AND purpose='backtest'", (row["study_id"],)).fetchone()[0]
        return {"experiments": experiments, "seconds": seconds}

    def _clock(self, campaign_id: str, running: bool) -> None:
        """One durable active-time ledger; pauses, resumes and restarts never grant a fresh allowance."""
        if running:
            self.store.db.execute("UPDATE improvement_campaigns SET clock_started=? WHERE id=? AND clock_started IS NULL", (running_seconds(self.store.root), campaign_id))
        else:
            self.store.db.execute("UPDATE improvement_campaigns SET elapsed_seconds=elapsed_seconds+MAX(0,?-clock_started), clock_started=NULL WHERE id=? AND clock_started IS NOT NULL", (running_seconds(self.store.root), campaign_id))

    def deadline(self, campaign_id: str) -> float | None:
        row = self._campaign_row(campaign_id)
        if row["clock_started"] is None:
            return None
        return row["clock_started"] + settings_of(row["settings"]).hours * 3600 - row["elapsed_seconds"]

    def expired(self, campaign_id: str) -> bool:
        deadline = self.deadline(campaign_id)
        return deadline is not None and running_seconds(self.store.root) >= deadline

    def round_stopped(self, round_id: str) -> bool:
        row = self._round_row(round_id)
        if not row["campaign"]:  # Historical rounds predate campaign budgets.
            return False
        campaign = self._campaign_row(row["campaign"])
        return campaign["state"] in ("done", "stopped") or self.expired(campaign["id"])

    def check_round(self, round_id: str) -> None:
        if self.round_stopped(round_id):
            raise Refusal("campaign_time_limit", "The automatic research ended or used its total time allowance; no more research execution is admitted")

    def _time_limit(self, campaign_id: str) -> dict:
        reason = "Its total research time is used up"
        return self._end(campaign_id, "done", reason, {"result": "time_limit", "reasons": ["Completed evidence is preserved, but final validation was not completed within the time allowance. No new version is proposed."]})

    def _round_budget(self, campaign, settings: CampaignSettings, used: dict) -> dict:
        """A round's backtests, what is left of the campaign's at most, and an allowance for screening signals with
        factor diagnostics before backtesting them, so screening does not eat the backtests."""
        left = max(1, settings.experiments - used["experiments"])
        seconds = max(1, min(ROUND_SECONDS, int(settings.hours * 3600 - used["seconds"] - self._final_reserve(campaign["id"]))))
        backtests = min(settings.round_experiments, left)
        return {"experiments": min(backtests + screening(backtests), 200), "backtests": backtests, "screening": screening(backtests), "seconds": seconds}

    def _finish_runs(self, campaign_id: str) -> int:
        """The backtests the finish will run: the best and the baseline on the test, a question's other controls there,
        and what it measures as now before choosing (§223)."""
        from raqs.provenance import source_version

        row = self._campaign_row(campaign_id)
        _, rules = self.app.strategy_rules.current(row["strategy"])
        measured, engine = digest(rules.measurement), source_version()
        line = self._line(row["strategy"])
        controls = len(line["controls"]) - 1 if line else 0
        finalists = self._finalists(row, measured, engine)
        baseline = json.loads(row["baseline"]) if row["baseline"] else None
        again = 1 + controls if (finalists or self._entries(campaign_id)) and (baseline is None or self._stale(baseline, measured, engine)) else 0
        return 2 + controls + len(finalists) + again

    def _final_reserve(self, campaign_id: str) -> float:
        """The time the final validation needs, kept out of every round: the longest backtest the campaign has measured,
        once for each backtest the finish runs, and at least five minutes."""
        longest = 0.0
        for row in self._rounds_in(campaign_id):
            if not row["study_id"]:
                continue
            started = {}
            for event in self.store.events(row["study_id"], kinds=("experiment_started", "experiment_completed")):
                run = event["body"].get("run_id")
                if event["kind"] == "experiment_started":
                    started[run] = event["created"]
                elif run in started:
                    longest = max(longest, event["created"] - started[run])
        return max(FINAL_RESERVE_SECONDS, self._finish_runs(campaign_id) * longest)

    # Internals: the archive and its scores

    def _entries(self, campaign_id: str) -> list[dict]:
        entries = []
        for row in self._rounds_in(campaign_id):
            if row["state"] == "settled":
                entries += json.loads(row["outcome"]).get("tried", [])
        return entries

    def _archive(self, campaign) -> list[dict]:
        """The campaign's configurations under the rules in force, each scored against the baseline: scored when they were
        measured, and again, without running anything, after the goal or constraints changed. Configurations measured
        under other costs or execution are not comparable and stay out."""
        rules_key, rules = self.app.strategy_rules.current(campaign["strategy"])
        measured = digest(rules.measurement)
        baseline = json.loads(campaign["baseline"]) if campaign["baseline"] else None
        if baseline is None or baseline["measured"] != measured:
            return [{**entry, "cv": None, "constraints": [], "qualified": False} for entry in self._entries(campaign["id"]) if entry["measured"] == measured]
        base_receipt = None
        controls = self._controls(campaign)
        seen = sorted(name for name, receipt, _ in controls if receipt is not None)
        found = []
        for row in self._rounds_in(campaign["id"]):
            if row["state"] != "settled":
                continue
            outcome = json.loads(row["outcome"])
            changed = False
            for entry in outcome.get("tried", []):
                if entry["measured"] != measured:
                    continue
                # Scored again, without running anything, under new rules or once another control was measured.
                kept = entry["scores"].get(rules_key)
                if kept is None or kept.get("controls_seen", []) != seen or kept.get("against", baseline["run"]) != baseline["run"]:
                    base_receipt = base_receipt or self.store.artifact_light(baseline["artifact"], task_id=baseline["study"])
                    entry["scores"][rules_key] = self._score(entry, self.store.artifact_light(entry["artifact"], task_id=entry["study"]), base_receipt, baseline, rules, controls, self._baseline_named(campaign["strategy"]))
                    changed = True
                found.append({**entry, **entry["scores"][rules_key]})
            if changed:
                self.store.db.execute("UPDATE improvement_rounds SET outcome=? WHERE id=?", (canonical(outcome), row["id"]))
        self.store.db.commit()
        return found

    def _stale(self, run: dict | None, measured: str, engine: str) -> bool:
        """Whether a measured configuration (an archive entry or the baseline) was measured otherwise than now: under
        another measurement, or by another version of the engine."""
        if run is None or run.get("measured") != measured:
            return True
        made = run.get("engine") or engine_of(self.store.artifact_light(run["artifact"], task_id=run["study"]))
        return made != engine

    def _finalists(self, campaign, measured: str, engine: str) -> list[dict]:
        """The configurations the choice could fall on that are not measured as now: the campaign's strongest by their
        latest score, whichever measurement scored them, each once, one already measured as now standing for itself."""
        latest = lambda entry: (list(entry["scores"].values())[-1].get("cv") or {}).get("lower") if entry["scores"] else None  # noqa: E731
        current = {entry["configuration"] for entry in self._entries(campaign["id"]) if not self._stale(entry, measured, engine)}
        pool, seen = [], set()
        for entry in sorted(self._entries(campaign["id"]), key=lambda entry: (latest(entry) is not None, latest(entry) or 0.0), reverse=True):
            if entry["configuration"] in seen:
                continue
            seen.add(entry["configuration"])
            pool.append(entry)
        return [entry for entry in pool[:FINALISTS] if entry["configuration"] not in current]

    def _refresh(self, campaign_id: str, cancelled) -> int:
        """Before the choice, the finalists and the baseline (a question's other controls with it) are measured as now
        (§223, §32): after the rules' costs or execution changed, or the engine did, their receipts belong to another
        measurement. Each runs again on the search period in the study that measured it, as a tracking run over the
        search window (`strategy_rules.measure` does the same), so it adds no trial and no look at the test; an identical
        rerun confirms the earlier one (§173). Returns how many runs it made."""
        from raqs.contracts import Candidate
        from raqs.provenance import source_version
        from raqs.tracking import summary

        row = self._campaign_row(campaign_id)
        rules_key, rules = self.app.strategy_rules.current(row["strategy"])
        measured, engine = digest(rules.measurement), source_version()
        finalists = self._finalists(row, measured, engine)
        baseline = json.loads(row["baseline"]) if row["baseline"] else None
        if not finalists and not (baseline and self._stale(baseline, measured, engine) and self._entries(campaign_id)):
            return 0
        windows = json.loads(row["windows"])
        protocol = Protocol.model_validate({**rules.measurement, **{key: windows[key] for key in (*WINDOWS, *ACCEPT)}})
        search = (protocol.search_start, protocol.search_end)
        made = 0

        def measure(study: str, candidate: dict) -> dict:
            nonlocal made
            run = self.app.engine.run(study, row["dataset"], protocol, Candidate.model_validate(candidate), split="track", window=search, cancelled=cancelled)
            made += 1
            receipt = self.store.artifact_light(run["artifact_id"], task_id=study)
            return {"run": run["run_id"], "artifact": run["artifact_id"], "study": study, "measured": measured, "engine": engine_of(receipt), "figures": summary(receipt)}

        if baseline is None or self._stale(baseline, measured, engine):
            home = baseline["study"] if baseline else (finalists[0]["study"] if finalists else None)
            if home is None:
                return 0
            fresh = measure(home, self._in_use(row["strategy"], row["parent_version"]))
            line = self._line(row["strategy"])
            controls = {}
            for control in (line["controls"][1:] if line else []):
                kept = (baseline or {}).get("controls", {}).get(control["name"])
                controls[control["name"]] = kept if kept and not self._stale(kept, measured, engine) else measure(kept["study"] if kept else home, control["candidate"])
            baseline = {**fresh, **({"controls": controls} if controls else {})}
            # Committed at once: the next run's transaction rolls back a write left open (Store.transaction).
            self.store.db.execute("UPDATE improvement_campaigns SET baseline=?, rules=? WHERE id=?", (canonical(baseline), rules_key, campaign_id))
            self.store.db.commit()
        for entry in finalists:
            fresh = measure(entry["study"], entry["candidate"])
            for round_row in self._rounds_in(campaign_id):
                if round_row["state"] != "settled":
                    continue
                outcome = json.loads(round_row["outcome"])
                for kept in outcome.get("tried", []):
                    if kept["run"] == entry["run"]:
                        # Measured as now in place, one entry per configuration: `run` stays the study's search run, which
                        # a proposal or a kept result names; the receipt its scores read is the new one.
                        kept["earlier"] = [*kept.get("earlier", []), {key: kept.get(key) for key in ("artifact", "measured", "engine")}]
                        kept.update({key: fresh[key] for key in ("artifact", "measured", "engine", "figures")}, remeasured_by=fresh["run"], scores={})
                        self.store.db.execute("UPDATE improvement_rounds SET outcome=? WHERE id=?", (canonical(outcome), round_row["id"]))
                        self.store.db.commit()
        return made

    def _scored_archive(self, campaign) -> list[dict]:
        """A finished campaign's archive as it was scored under the rules it finished with."""
        outcome = json.loads(campaign["outcome"]) if campaign["outcome"] else {}
        rules_key = outcome.get("rules") or campaign["rules"]
        return [{**entry, **entry["scores"].get(rules_key, {"cv": None, "constraints": [], "qualified": False})} for entry in self._entries(campaign["id"])]

    def _score(self, entry: dict, receipt: dict, base_receipt: dict, baseline: dict, rules, controls: tuple | list = (), against: str = "the version in use") -> dict:
        """One configuration against the version in use (`against`, in words) under the rules: block by block over the
        search period, and its constraints over the whole of it. A question's other controls (name, receipt, figures)
        are each beaten the same way, or it does not qualify; one not measured yet holds it back until it is."""
        import numpy as np

        from raqs.selection import block_comparison

        def blocks(theirs_receipt):
            ours, theirs = series(receipt), series(theirs_receipt)
            days = sorted(set(ours) & set(theirs))
            if len(days) < 60:
                return None
            return block_comparison(np.array([ours[day][0] for day in days]), np.array([theirs[day][0] for day in days]), np.array([theirs[day][1] for day in days]), rules.objective, days)

        cv = blocks(base_receipt)
        constraints = shortfalls(rules, entry["figures"], baseline["figures"], objective=False, against=against)
        versus = []
        for name, control_receipt, figures in controls:
            if control_receipt is None:
                constraints.append(f"Not measured beside {name} yet, the other control")
                continue
            other = blocks(control_receipt)
            versus.append({"name": name, "cv": other})
            if not (other and other["mean"] is not None and other["mean"] > 0 and other["wins"] >= CONSISTENCY):
                constraints.append(f"It does not beat {name} consistently across the search period")
            constraints += shortfalls(rules, entry["figures"], figures, objective=False, against=name)
        if entry["summary"]["feature_count"] > rules.max_features:
            constraints.append(f"It uses {entry['summary']['feature_count']} features; the rules allow {rules.max_features}")
        if entry["compliant"] is False:
            constraints.append("It breaks the portfolio limits")
        qualified = bool(cv and cv["mean"] is not None and cv["mean"] > 0 and cv["wins"] >= CONSISTENCY and not constraints)
        return {"cv": cv, "constraints": constraints, "qualified": qualified, "against": baseline["run"], **({"versus": versus, "controls_seen": sorted(item["name"] for item in versus)} if controls else {})}

    def _controls(self, campaign) -> list[tuple[str, dict | None, dict | None]]:
        """A question's other controls as the campaign measured them under its measurement: each with its search-period
        receipt and figures, or None while it is not measured yet. None for a strategy."""
        line = self._line(campaign["strategy"])
        if not line or len(line["controls"]) < 2:
            return []
        baseline = json.loads(campaign["baseline"]) if campaign["baseline"] else {}
        found = []
        for control in line["controls"][1:]:
            kept = baseline.get("controls", {}).get(control["name"])
            if kept and kept["measured"] == baseline.get("measured"):
                found.append((control["name"], self.store.artifact_light(kept["artifact"], task_id=kept["study"]), kept["figures"]))
            else:
                found.append((control["name"], None, None))
        return found

    def _best_lower(self, campaign) -> float | None:
        """The campaign's best qualifying configuration's lower bound, kept as its leader for the page."""
        qualified = [entry for entry in self._archive(campaign) if entry["qualified"]]
        leader = max(qualified, key=lambda entry: entry["cv"]["lower"]) if qualified else None
        self.store.db.execute("UPDATE improvement_campaigns SET best=? WHERE id=?", (canonical(self._public(leader)) if leader else None, campaign["id"]))
        self.store.db.commit()
        return leader["cv"]["lower"] if leader else None

    def _public(self, entry: dict | None) -> dict | None:
        """An archive entry as the page and the researcher read it, without its stored receipts' handles."""
        if entry is None:
            return None
        return {key: entry.get(key) for key in ("round", "described", "direction", "parent", "figures", "cv", "versus", "constraints", "qualified")}

    def _follow_rules(self, campaign, rules_key: str, rules):
        """The campaign under the rules in force: after a change of costs or execution the version in use is measured
        again (the next round starts from it), since nothing measured before is comparable."""
        if campaign["rules"] == rules_key:
            return campaign
        before = self.app.strategy_rules.get(campaign["rules"])
        updates = {"rules": rules_key}
        if before.measurement != rules.measurement:
            updates["baseline"] = None
        self.store.db.execute(f"UPDATE improvement_campaigns SET {', '.join(f'{key}=?' for key in updates)} WHERE id=?", (*updates.values(), campaign["id"]))
        self.store.db.commit()
        return self._campaign_row(campaign["id"])

    def _signals(self, archive: list[dict], in_use: dict) -> dict[str, int]:
        """The signals the campaign has measured, as written, with how many configurations of each, the version in use's
        first: what the researcher reads to see which mechanisms are still untried."""
        found = {signal_of(in_use): 1}
        for entry in archive:
            key = signal_of(entry["candidate"])
            found[key] = found.get(key, 0) + 1
        return found

    def _similar_history(self, candidate: dict, archive: list[dict], dataset: str, *, limit: int = 3) -> list[dict]:
        """Nearest prior trials to the round's starting point so the researcher avoids repeating equivalent ideas."""
        from raqs.strategies import find_similar_candidates
        from raqs.universe import numerical_fields

        if not archive:
            return []
        pit_fields = numerical_fields(self.app.datasets.pit_attributes(dataset))
        matches = find_similar_candidates(candidate, archive, limit=limit, fields=pit_fields)
        return [
            {
                key: item[key]
                for key in ("similarity", "exact_duplicate", "round", "described", "direction", "qualified", "cv_mean", "cv_lower", "constraints")
            }
            for item in matches
        ]

    def _dedup_summary(self, archive: list[dict], dataset: str) -> dict:
        """Canonical expression diversity summary across the campaign archive."""
        from raqs.strategies import canonical_candidate_digest
        from raqs.universe import numerical_fields

        pit_fields = numerical_fields(self.app.datasets.pit_attributes(dataset))
        digests = {
            entry.get("canonical_digest") or canonical_candidate_digest(entry["candidate"], fields=pit_fields)
            for entry in archive
        }
        return {"archive_entries": len(archive), "unique_canonical_candidates": len(digests)}

    def _against(self, subject: str) -> str:
        """What a campaign's configurations are measured against, in words."""
        line = self._line(subject)
        return beaten([control["name"] for control in line["controls"]]) if line else "the version in use"

    def _baseline_named(self, subject: str) -> str:
        """The baseline in words: the version in use, or a question's first control, where its rounds start."""
        line = self._line(subject)
        return beaten([line["controls"][0]["name"]]) if line else "the version in use"

    def _blocks_text(self, windows: dict, against: str = "the version in use") -> str:
        from raqs.selection import BLOCK_DAYS, MAX_BLOCKS, MIN_BLOCKS

        return f"the search period is cut into {MIN_BLOCKS} to {MAX_BLOCKS} consecutive blocks of about {BLOCK_DAYS} trading days; a configuration qualifies when it beats {against} on average and in at least {CONSISTENCY:.0%} of the blocks, and keeps the constraints over the whole period; the lower bound (average less one standard error) ranks them"

    # Internals: rounds, parents and directions

    def _parent(self, campaign, index: int, direction: str, archive: list[dict]) -> tuple[dict, list[dict]]:
        """Where a round starts, drawn with a seed the round fixes: mostly one of the three strongest configurations
        (weighted 3:2:1; the qualifying ones, or while none qualifies those ahead of the version in use on average),
        else the best of the round's direction that is ahead on average; the version in use while there is no baseline
        or nothing is ahead of it. Inspirations are the best of other directions."""
        from raqs.candidates import summary as describe
        from raqs.strategies import configuration

        in_use = self._in_use(campaign["strategy"], campaign["parent_version"])
        measurement = self.app.strategy_rules.get(campaign["rules"]).measurement
        timeframe = (self.app.datasets.metadata(campaign["dataset"])["source"].get("clock") or {}).get("timeframe", "day")
        start = {"kind": "in_use", "candidate": in_use, "summary": describe(in_use), "described": described(in_use, timeframe, rebalance_schedule=measurement.get("rebalance_schedule")), "configuration": configuration(in_use), "direction": None, "round": None, "cv": None}
        ranked = sorted((entry for entry in archive if entry["cv"] and entry["cv"]["mean"] is not None), key=lambda entry: entry["cv"]["lower"], reverse=True)
        if not campaign["baseline"] or not ranked:
            return start, []
        rng = random.Random(int(digest({"campaign": campaign["id"], "round": index})[:12], 16))
        ahead = [entry for entry in ranked if entry["cv"]["mean"] > 0]
        elites = ([entry for entry in ahead if entry["qualified"]] or ahead)[:3]
        niche = next((entry for entry in ahead if entry["direction"] == direction), None)
        chosen = None
        if elites and (niche is None or rng.random() < ELITE_SHARE):
            chosen = rng.choices(elites, weights=[3, 2, 1][: len(elites)])[0]
        elif niche is not None:
            chosen = niche
        parent = start if chosen is None else {"kind": "archive", **{key: chosen[key] for key in ("candidate", "summary", "described", "configuration", "direction", "round", "cv")}, "versus": chosen.get("versus")}
        others = {}
        for entry in ranked:
            if entry["configuration"] != parent["configuration"] and entry["direction"] not in others and entry["direction"] != (chosen or {}).get("direction"):
                others[entry["direction"]] = entry
        inspirations = [{**{key: entry[key] for key in ("candidate", "described", "direction", "round", "cv")}, "versus": entry.get("versus")} for entry in list(others.values())[:3]]
        return parent, inspirations

    def _direction(self, campaign_id: str, settings: CampaignSettings) -> str:
        """Untried allowed directions first; then UCB1 over each direction's share of rounds that improved the campaign."""
        allowed = list(settings.directions)
        counts = {name: 0 for name in allowed}
        gains = {name: 0 for name in allowed}
        for row in self._rounds_in(campaign_id):
            if row["state"] != "settled" or row["direction"] not in counts:
                continue
            result = json.loads(row["outcome"])["result"]
            if result == "failed":
                continue
            counts[row["direction"]] += 1
            gains[row["direction"]] += result == "improved"
        untried = [name for name in allowed if counts[name] == 0]
        if untried:
            return untried[0]
        total = sum(counts.values())
        return max(allowed, key=lambda name: (gains[name] / counts[name] + math.sqrt(2 * math.log(total) / counts[name]), -allowed.index(name)))

    def _direction_stats(self, campaign_id: str, settings: CampaignSettings) -> list[dict]:
        stats = {name: {"direction": name, "rounds": 0, "improved": 0, "allowed": name in settings.directions} for name in DIRECTIONS}
        for row in self._rounds_in(campaign_id):
            if row["state"] == "settled":
                stats[row["direction"]]["rounds"] += 1
                stats[row["direction"]]["improved"] += json.loads(row["outcome"])["result"] == "improved"
        return list(stats.values())

    def _trailing(self, campaign_id: str, results: set[str], skipping: frozenset[str] = frozenset()) -> int:
        """How many of the last settled rounds in a row ended in `results`; rounds in `skipping` are passed over."""
        count = 0
        for row in reversed([row for row in self._rounds_in(campaign_id) if row["state"] == "settled"]):
            result = json.loads(row["outcome"])["result"]
            if result in skipping:
                continue
            if result not in results:
                break
            count += 1
        return count

    def _check(self, campaign_id: str) -> None:
        """Whether a running campaign should finish (budget, time, patience) or stop (rounds keep failing, or the version
        in use changed, so its baseline no longer stands for it)."""
        row = self._campaign_row(campaign_id)
        if row["state"] not in ("running", "paused", "finishing"):
            return
        if self.expired(campaign_id):
            self.store.db.execute("UPDATE improvement_campaigns SET state='finishing', reason=? WHERE id=?", ("Its total research time is used up", campaign_id))
            self.store.db.commit()
            open_round = self._open_in(campaign_id)
            if open_round and open_round["study_id"]:
                self.app.studies.stop(open_round["study_id"], "budget_exhausted", "Its automatic research used its total time allowance")
            return
        if row["state"] == "finishing":
            return
        settings = settings_of(row["settings"])
        try:
            in_use = row["parent_version"] if self._line(row["strategy"]) else self.app.assets.active(row["strategy"])["version"]
        except Refusal:
            in_use = None
        if in_use != row["parent_version"]:
            self._end(campaign_id, "stopped", "The version in use changed, so the campaign's comparison no longer stands", {"result": "stopped", "reasons": ["The version in use changed before its test"]})
            return
        if self._trailing(campaign_id, {"failed"}) >= FAILURES_TO_STOP:
            last = json.loads(self._rounds_in(campaign_id)[-1]["outcome"])["reasons"]
            self._end(campaign_id, "stopped", f"The last {FAILURES_TO_STOP} rounds failed: {last[0] if last else 'see the rounds'}", {"result": "failed", "reasons": last})
            return
        used = self._used(campaign_id)
        why = None
        if used["experiments"] >= settings.experiments:
            why = f"Its budget of {settings.experiments} backtests is spent"
        # A failed round tells nothing about gain: patience passes over it rather than starting again (§222).
        elif self._trailing(campaign_id, {"no_gain", "rejected", "abstain_no_edge"}, frozenset({"failed"})) >= settings.patience:
            why = f"No better configuration was found in the last {settings.patience} rounds"
        if why:
            self.store.db.execute("UPDATE improvement_campaigns SET state='finishing', reason=? WHERE id=?", (why, campaign_id))
            self._clock(campaign_id, True)
            self.store.db.commit()

    def _close(self, round_id: str, outcome: dict) -> dict:
        self.store.db.execute("UPDATE improvement_rounds SET state='settled', outcome=?, settled=? WHERE id=? AND state!='settled'", (canonical(outcome), time.time(), round_id))
        campaign = self._round_row(round_id)["campaign"]
        if campaign and self._campaign_row(campaign)["state"] == "paused":
            self._clock(campaign, False)
        self.store.db.commit()
        return self.round(round_id)

    def _closed(self, round_id: str, campaign_id: str | None, outcome: dict) -> dict:
        """A round settled early, with whatever that means for its campaign."""
        self._close(round_id, outcome)
        if campaign_id:
            self._check(campaign_id)
        return self.round(round_id)

    def _end(self, campaign_id: str, state: str, reason: str | None, outcome: dict) -> dict:
        """End a campaign. A stopped one takes its round under way with it: the round's study is cancelled, so it
        spends nothing more, and the round closes without counting."""
        if state == "stopped":
            open_round = self._open_in(campaign_id)
            if open_round:
                if open_round["study_id"]:
                    self.app.studies.stop(open_round["study_id"], "cancelled", "Its automatic research was stopped")
                self._close(open_round["id"], {"result": "failed", "reasons": ["Its automatic research was stopped"], "tried": []})
        self._clock(campaign_id, False)
        self.store.db.execute("UPDATE improvement_campaigns SET state=?, reason=?, outcome=?, ended=? WHERE id=?", (state, reason, canonical(outcome), time.time(), campaign_id))
        self.store.db.commit()
        return self.campaign(campaign_id)

    def _outline(self, campaign_id: str) -> dict:
        row = self._campaign_row(campaign_id)
        outcome = json.loads(row["outcome"]) if row["outcome"] else {}
        return {"id": row["id"], "number": row["number"], "state": row["state"], "reason": row["reason"], "started": row["started"], "ended": row["ended"], "result": outcome.get("result"), "rounds": len(self._rounds_in(campaign_id))}

    # Internals: the conclusion's diagnostics and words

    def _diagnostics(self, campaign, archive: list[dict], best: dict | None) -> dict:
        """Structured 3-state multiple-testing diagnostics:
        - Pulls ALL tested trials from the immutable full-family `trial_ledger` (`N_raw`, incl. failed/cancelled/abandoned).
        - Eliminates survivor truncation by including ALL measured campaign runs (not just surviving `cv` entries)
          and ALL completed/below-threshold family Sharpe summaries for cross-trial Sharpe dispersion.
        - Estimates correlation-adjusted effective independent trials `N_eff` via Shannon spectral entropy effective rank.
        - Computes Purged & Embargoed CSCV/PBO (`purge_bars = max(1, horizon)`, `embargo_bars`) and Untruncated DSR.
        - Emits authoritative 3-state `status`: `measured_ok` | `adverse` | `uncomputable`.
        """
        import numpy as np

        from raqs.selection import (
            cscv,
            deflated_sharpe,
            effective_independent_trials,
            multiple_testing_verdict,
        )

        rules = self.app.strategy_rules.current(campaign["strategy"])[1]
        rounds = [row for row in self._rounds_in(campaign["id"]) if row["study_id"]]
        legacy_trials = (
            self.app.studies.trials(rounds[-1]["study_id"])["total"] + self.store.task(rounds[-1]["study_id"])["experiments"]
            if rounds
            else 0
        )
        ledger = self.app.studies.trial_ledger(dataset=campaign["dataset"], split="search")
        trials_raw = max(legacy_trials, ledger["total_raw"])
        ledger_summary = {
            "family_id": ledger["family_id"],
            "total_raw": ledger["total_raw"],
            "unique_candidates": ledger["unique_candidates"],
            "by_status": ledger["by_status"],
        }
        horizon = max(1, int((rules.measurement or {}).get("horizon") or 1))
        baseline = json.loads(campaign["baseline"]) if campaign["baseline"] else None

        # Eliminate survivor truncation: collect ALL completed search runs in the campaign's archive (not only those
        # with `entry["cv"]`), plus any additional completed search backtests from the campaign's rounds.
        all_entries: list[dict] = []
        seen_configs: set[str] = set()
        for entry in archive:
            cfg = entry.get("configuration")
            if cfg and cfg not in seen_configs and entry.get("artifact"):
                seen_configs.add(cfg)
                all_entries.append(entry)
        from raqs.strategies import configuration as cfg_of

        in_use_cfg = cfg_of(self._in_use(campaign["strategy"], campaign["parent_version"]))
        for round_row in rounds:
            for r in self.store.db.execute(
                "SELECT id, artifact_id, candidate FROM runs WHERE task_id=? AND split='search' AND status='completed' AND purpose='backtest' ORDER BY created",
                (round_row["study_id"],),
            ).fetchall():
                try:
                    cfg = cfg_of(json.loads(r["candidate"]))
                except Exception:
                    continue
                if cfg == in_use_cfg or (baseline and r["id"] == baseline.get("run")):
                    continue
                if cfg not in seen_configs and r["artifact_id"]:
                    seen_configs.add(cfg)
                    all_entries.append({"configuration": cfg, "artifact": r["artifact_id"], "study": round_row["study_id"]})

        if baseline is None or len(all_entries) < 2:
            verdict = multiple_testing_verdict(
                pbo=None,
                pbo_status="insufficient_configurations",
                deflated_sharpe_prob=None,
                dsr_status="insufficient_configurations",
                trials_raw=trials_raw,
                trials_effective=None,
                n_eff_status="uncomputable",
                purge_bars=horizon,
                embargo_bars=0,
            )
            return {
                "trials": trials_raw,
                "trials_raw": trials_raw,
                "assumed_independent_trials": float(trials_raw),
                "trials_effective": None,
                "effective_trials_used": None,
                "n_eff_status": "uncomputable",
                "pbo": None,
                "pbo_status": "insufficient_configurations",
                "deflated_sharpe": None,
                "dsr_status": "insufficient_configurations",
                "configurations": len(all_entries),
                "purge_bars": horizon,
                "embargo_bars": 0,
                "dispersion_source": "insufficient_configurations",
                "ledger_summary": ledger_summary,
                **{
                    k: verdict[k]
                    for k in ("status", "claims_robustness", "proof_required", "gate_action", "reasons", "thresholds")
                },
            }

        receipts = [
            self.store.artifact_light(baseline["artifact"], task_id=baseline["study"]),
            *(self.store.artifact_light(entry["artifact"], task_id=entry["study"]) for entry in all_entries),
        ]
        found = [series(receipt) for receipt in receipts]
        days = sorted(set.intersection(*(set(item) for item in found)))
        if len(days) < 12:
            verdict = multiple_testing_verdict(
                pbo=None,
                pbo_status="insufficient_common_days",
                deflated_sharpe_prob=None,
                dsr_status="insufficient_common_days",
                trials_raw=trials_raw,
                trials_effective=None,
                n_eff_status="uncomputable",
                purge_bars=horizon,
                embargo_bars=0,
            )
            return {
                "trials": trials_raw,
                "trials_raw": trials_raw,
                "assumed_independent_trials": float(trials_raw),
                "trials_effective": None,
                "effective_trials_used": None,
                "n_eff_status": "uncomputable",
                "pbo": None,
                "pbo_status": "insufficient_common_days",
                "deflated_sharpe": None,
                "dsr_status": "insufficient_common_days",
                "configurations": len(all_entries),
                "purge_bars": horizon,
                "embargo_bars": 0,
                "dispersion_source": "insufficient_common_days",
                "ledger_summary": ledger_summary,
                **{
                    k: verdict[k]
                    for k in ("status", "claims_robustness", "proof_required", "gate_action", "reasons", "thresholds")
                },
            }

        perf = (rules.measurement or {}).get("performance") or {}
        rf_annual = float(perf.get("risk_free_annual", 0.0))
        annualization = float(perf.get("annualization", 252))
        rf_daily = (1.0 + rf_annual) ** (1.0 / annualization) - 1.0

        excess = rules.objective != "sharpe"
        raw_matrix = np.array([[item[day][0] for item in found] for day in days], dtype=float)
        excess_matrix = raw_matrix - rf_daily
        cscv_matrix = np.array(
            [
                [
                    item[day][0] - (item[day][1] if rules.objective == "excess_return" else (rf_daily if not excess else 0.0))
                    for item in found
                ]
                for day in days
            ],
            dtype=float,
        )
        statistic = "sharpe" if not excess else "mean"
        partitions = 8 if len(days) >= 80 else 4
        embargo_bars = max(1, round(0.01 * len(days))) if len(days) >= 60 else 0
        try:
            pbo_res = cscv(
                cscv_matrix,
                {
                    "statistic": statistic,
                    "partitions": partitions,
                    "min_per_partition": 5,
                    "purge_bars": horizon,
                    "embargo_bars": embargo_bars,
                },
            )
            pbo = pbo_res["pbo"]
            pbo_status = str(pbo_res["status"])
        except Refusal as exc:
            pbo = None
            pbo_status = exc.code

        n_eff_info = effective_independent_trials(excess_matrix, n_raw=max(trials_raw, excess_matrix.shape[1]))
        n_eff = n_eff_info.get("n_eff")
        n_eff_status = str(n_eff_info.get("status") or "uncomputable")

        # sealed OOS D-2 (AQR-DEEP-R-Q08): compute same-matrix active excess (`cands - base[:, None]` when >= 2
        # candidates exist, or `raw - bench[:, None]` when 1 candidate + baseline with benchmark) to remove shared
        # market Beta before computing `N_eff_active` and `DSR_active`.
        selected_col = None
        if best is not None:
            selected_col = next(
                (1 + i for i, entry in enumerate(all_entries) if entry["configuration"] == best["configuration"]),
                None,
            )
        dsr_res = deflated_sharpe(
            excess_matrix,
            all_trial_sharpes=ledger["completed_sharpes"] if len(ledger["completed_sharpes"]) >= 2 else None,
            n_raw=max(trials_raw, excess_matrix.shape[1]),
            n_eff=n_eff,
            mean_offdiag_corr=n_eff_info.get("mean_offdiag_corr"),
            selected_column=selected_col,
        )
        probability = dsr_res.get("probability") if (best is not None and selected_col is not None) else None
        dsr_status = str(dsr_res.get("status") or "uncomputable") if best is not None else "no_selected_candidate"

        from raqs.selection import VALID_DSR_STATUSES

        # sealed OOS D-3: Unified benchmark-relative active-excess (r_p - r_b) across the full search matrix
        # so shared market beta never inflates N_eff or DSR; falls back to baseline-relative only when
        # benchmark returns are absent or degenerate.
        active_matrix = None
        active_selected_col = None
        bench_col = np.array([found[0][day][1] for day in days], dtype=float)
        has_non_degenerate_benchmark = bool(np.all(np.isfinite(bench_col)) and float(np.std(bench_col)) > 1e-12)
        if has_non_degenerate_benchmark:
            active_matrix = raw_matrix - bench_col[:, None]
            active_selected_col = selected_col
        elif raw_matrix.shape[1] >= 3:
            active_matrix = raw_matrix[:, 1:] - raw_matrix[:, :1]
            active_selected_col = (selected_col - 1) if (selected_col is not None and selected_col >= 1) else None
        n_eff_active = None
        n_eff_active_status = "uncomputable"
        dsr_active = None
        dsr_active_status = "no_selected_candidate" if best is None else "uncomputable"
        active_dispersion_source = None
        if active_matrix is not None and active_matrix.shape[1] >= 2:
            active_n_raw = max(trials_raw, active_matrix.shape[1])
            n_eff_act_info = effective_independent_trials(active_matrix, n_raw=active_n_raw)
            n_eff_active = n_eff_act_info.get("n_eff")
            n_eff_active_status = str(n_eff_act_info.get("status") or "uncomputable")
            # Keep same-unit active-excess IR dispersion computed directly from `active_matrix`
            # (never mixing total-return ledger Sharpes into active IR units, and honestly labeling
            # `dispersion_source='cohort_matrix'`) while preserving full untruncated `active_n_raw`.
            dsr_act_res = deflated_sharpe(
                active_matrix,
                all_trial_sharpes=None,
                n_raw=active_n_raw,
                n_eff=n_eff_active,
                mean_offdiag_corr=n_eff_act_info.get("mean_offdiag_corr"),
                selected_column=active_selected_col,
            )
            active_dispersion_source = dsr_act_res.get("dispersion_source")
            dsr_active = dsr_act_res.get("probability") if (best is not None and active_selected_col is not None) else None
            dsr_active_status = str(dsr_act_res.get("status") or "uncomputable") if best is not None else "no_selected_candidate"

        # Fail closed when a non-degenerate benchmark exists: gate strictly on active_excess
        # and NEVER silently fall back to total_excess when active_excess DSR is uncomputable.
        use_active_for_gate = has_non_degenerate_benchmark or (
            n_eff_active_status == "measured"
            and dsr_active_status in VALID_DSR_STATUSES
            and dsr_active is not None
        )
        gate_dsr = dsr_active if use_active_for_gate else probability
        gate_dsr_status = dsr_active_status if use_active_for_gate else dsr_status
        gate_n_eff = n_eff_active if use_active_for_gate else n_eff
        gate_n_eff_status = n_eff_active_status if use_active_for_gate else n_eff_status

        verdict = multiple_testing_verdict(
            pbo=pbo,
            pbo_status=pbo_status,
            deflated_sharpe_prob=gate_dsr,
            dsr_status=gate_dsr_status,
            trials_raw=max(trials_raw, excess_matrix.shape[1]),
            trials_effective=gate_n_eff,
            n_eff_status=gate_n_eff_status,
            purge_bars=horizon,
            embargo_bars=embargo_bars,
        )
        return {
            "trials": max(trials_raw, excess_matrix.shape[1]),
            "trials_raw": max(trials_raw, excess_matrix.shape[1]),
            "assumed_independent_trials": dsr_res.get("assumed_independent_trials"),
            "trials_effective": n_eff,
            "effective_trials_used": dsr_res.get("effective_trials_used"),
            "n_eff_status": n_eff_status,
            "n_eff_active": n_eff_active,
            "n_eff_active_status": n_eff_active_status,
            "dsr_active": dsr_active,
            "dsr_active_status": dsr_active_status,
            "active_dispersion_source": active_dispersion_source,
            "gate_basis": "active_excess" if use_active_for_gate else "total_excess",
            "pbo": pbo,
            "pbo_status": pbo_status,
            "deflated_sharpe": probability,
            "dsr_status": dsr_status,
            "configurations": len(all_entries),
            "purge_bars": horizon,
            "embargo_bars": embargo_bars,
            "dispersion_source": active_dispersion_source if use_active_for_gate else dsr_res.get("dispersion_source"),
            "ledger_summary": ledger_summary,
            **{
                k: verdict[k]
                for k in ("status", "claims_robustness", "proof_required", "blocks_oos", "abstain_no_edge", "gate_action", "reasons", "thresholds")
                if k in verdict
            },
        }

    def _test_run(self, study_id: str, candidate: dict, rules, cancelled) -> dict:
        """One control of a question run once on the test, as `strategy_rules.measure` runs the baseline there: an
        evaluation of the study, kept apart from its trials and counted as a look at the test's days."""
        from raqs.contracts import Candidate
        from raqs.research import effective_request
        from raqs.tracking import summary

        request = effective_request(self.store, study_id)
        study = request.protocol
        protocol = Protocol.model_validate({**rules.measurement, **{key: getattr(study, key) for key in (*WINDOWS, *ACCEPT)}})
        run = self.app.engine.run(study_id, request.dataset, protocol, Candidate.model_validate(candidate), split="track", window=(study.accept_start, study.accept_end), cancelled=cancelled)
        return {"run": run["run_id"], "artifact": run["artifact_id"], **summary(self.store.artifact_light(run["artifact_id"], task_id=study_id))}

    def _confidence_with_bootstrap(self, test: dict, study: str, objective: str) -> tuple[float | None, dict | None]:
        """Formal 20,000-draw paired block bootstrap confidence and null p-value on the sealed test window."""
        if type(self)._confidence is not _DEFAULT_CONFIDENCE:
            return self._confidence(test, study, objective), None
        from raqs.selection import paired_block_bootstrap_p_value, paired_confidence

        ours = series(self.store.artifact_light(test["candidate"]["artifact"], task_id=study))
        theirs = series(self.store.artifact_light(test["in_use"]["artifact"], task_id=study))
        days = sorted(set(ours) & set(theirs))
        cand_r = [ours[day][0] for day in days]
        base_r = [theirs[day][0] for day in days]
        bench_r = [theirs[day][1] for day in days]
        conf = paired_confidence(cand_r, base_r, bench_r, objective, draws=20_000)
        boot = paired_block_bootstrap_p_value(cand_r, base_r, benchmark_returns=bench_r, objective=objective, draws=20_000)
        return conf, boot

    def _confidence(self, test: dict, study: str, objective: str) -> float | None:
        """How sure the one look at the test is: a 20,000-draw paired block bootstrap of both versions' daily returns."""
        conf, _ = self._confidence_with_bootstrap(test, study, objective)
        return conf

    def _note(self, best: dict, diagnostics: dict, confidence: float, against: str = "the version in use") -> str:
        """`against` is the baseline in words; a question's other controls follow with their own blocks."""

        def won(name: str, cv: dict) -> str:
            return f"{name} in {round(cv['wins'] * len(cv['blocks']))} of {len(cv['blocks'])} blocks"

        better = won(against, best["cv"]) + "".join(f" and than {won(item['name'], item['cv'])}" for item in best.get("versus") or [] if item.get("cv"))
        trials_raw = diagnostics.get("trials_raw", diagnostics.get("trials", 0))
        is_active = diagnostics.get("gate_basis") == "active_excess"
        trials_eff = diagnostics.get("n_eff_active") if is_active else diagnostics.get("trials_effective")
        reported_dsr = diagnostics.get("dsr_active") if is_active else diagnostics.get("deflated_sharpe")
        dsr_label = "active-excess Sharpe" if is_active else "Sharpe"
        eff_note = f" ({trials_eff:.1f} effective independent)" if trials_eff is not None else ""
        status = diagnostics.get("status")
        robustness_caveat = (
            " Multiple-testing robustness could not be computed cleanly; additional independent proof is required."
            if status == "uncomputable"
            else ""
        )
        parts = [
            f"Chosen by cross-validation on the search period: better than {better}.",
            f"Then better on the test, which nothing in the search saw, in {confidence * 100:.2f}% of paired block resamples of its recorded returns.",
            f"Allowing for {trials_raw} raw trials{eff_note} on this line of research"
            + (f", the chance its {dsr_label} beats what luck alone gives is {reported_dsr * 100:.0f}%" if reported_dsr is not None else "")
            + (f"; the purged CSCV probability that the campaign's choice was overfit is {diagnostics['pbo'] * 100:.0f}%" if diagnostics.get("pbo") is not None else "")
            + "."
            + robustness_caveat,
        ]
        return " ".join(parts)

    def _summary(self, brief: dict, measurement: dict, timeframe: str) -> str:
        """The round's brief as the user reads it in the conversation: words and figures, no ids or field names."""

        def pct(value):
            return "—" if value is None else f"{'+' if value > 0 else '−' if value < 0 else ''}{abs(value) * 100:.2f}%"

        question = brief.get("question")
        names = [question["baseline"], *(control["name"] for control in question.get("controls", []))] if question else []
        against = ("the baseline" + f" ({names[0]})" if len(names) == 1 else f"each control ({' and '.join(names)})") if question else "the version in use"

        def scored(entry):
            # Against the baseline, and a question's other controls each with their own figures.
            def blocks(name, cv):
                if not cv or cv.get("mean") is None:
                    return f"not yet compared with {name}"
                return f"{pct(cv['mean'])} a block on average against {name}, better in {round(cv['wins'] * len(cv['blocks']))} of {len(cv['blocks'])} blocks"

            if not entry.get("cv") or entry["cv"].get("mean") is None:
                return "not scored yet"
            return "; ".join([blocks(names[0] if question else "the version in use", entry["cv"]), *(blocks(item["name"], item.get("cv")) for item in entry.get("versus") or [])])

        rules = brief["rules"]
        parent = brief["parent"]
        lines = (
            [f"Round {brief['index']} of automatic research on the question \"{question['text']}\" (campaign {brief['campaign']}).", f"Baseline, what a better configuration must beat: {question['baseline']}, {brief['strategy']['described']}."]
            + [f"Also a control it must beat: {control['name']}, {control['described']}." for control in question.get("controls", [])]
            if question
            else [f"Round {brief['index']} of automatic research on \"{brief['strategy']['name']}\" (campaign {brief['campaign']}).", f"Version in use: {brief['strategy']['described']}."]
        )
        for name, part in (("Before the date its selection stopped seeing data", (brief["standing"] or {}).get("in_sample")), ("After it, up to the test", (brief["standing"] or {}).get("out_of_sample"))):
            if part:
                lines.append(f"{name} ({part['start'][:10]} to {part['end'][:10]}) it returned {pct(part['net_return'])} after costs, {pct(part['excess_return'])} against the equal-weight universe.")
        if brief["baseline"]:
            lines.append(f"On this search period it returns {pct(brief['baseline'].get('net_return'))} after costs, {pct(brief['baseline'].get('excess_return'))} against the universe, with a maximum drawdown of {pct(brief['baseline'].get('max_drawdown'))}.")
        start = ("the baseline" if question else "the version in use") if parent["kind"] == "in_use" else f"{parent['described']} (round {parent['round']}; {scored(parent)})"
        lines += [
            "",
            f"Start from: {start}.",
            f"Direction: {brief['direction']['meaning']}",
            f"This campaign searches {rules['windows']['search_start'][:10]} to {rules['windows']['search_end'][:10]}; {rules['test'][0][:10]} to {rules['test'][1][:10]} is the test, looked at once when the campaign finishes. Do not read or use results on those dates.",
            f"Measured with {rules['measured']}; better means {rules['better_means']}; at most {rules['max_features']} features. Scoring: {rules['blocks']}.",
            f"Budget: {budget_words(brief['budget'])}; up to {brief['budget']['seconds'] / 60:.1f} minutes per numerical run, within {brief['budget']['campaign_seconds_left'] / 60:.1f} minutes left in the campaign. {brief['budget']['campaign_left']} backtests left.",
            "Signals measured so far in this campaign: " + "; ".join(f"{signal} ({count} configuration{'s' if count != 1 else ''})" for signal, count in brief["signals"].items()) + ".",
        ]
        if brief.get("withheld"):
            lines.append("Figures covering the test's dates are left out of this brief.")
        if brief["overlaps"]:
            lines.append(f"Note: other work already used days of this search period as an out-of-sample check ({brief['overlaps']}); results on those days are not independent evidence.")
        if question and question.get("unmeasured"):
            lines += ["", "Not measured yet, so nothing qualifies until it is: " + "; ".join(control["name"] for control in question["unmeasured"]) + ". Measure it as defined in this round."]
        if question and question["ideas"]:
            lines += ["", f"This first round measures the question's starting ideas, each against {against}:"] + [f"- {described(idea, timeframe, rebalance_schedule=measurement.get('rebalance_schedule'))}" for idea in question["ideas"]]
        if brief["inspirations"]:
            lines += ["", "Other directions' best so far:"] + [f"- {entry['described']} ({entry['direction']}, round {entry['round']}; {scored(entry)})" for entry in brief["inspirations"]]
        if brief["leaders"]:
            lines += ["", "Leaders so far:"] + [f"- {entry['described']} (round {entry['round']}; {scored(entry)}{'' if entry['qualified'] else '; does not qualify: ' + (entry['constraints'][0] if entry['constraints'] else 'not consistent enough')})" for entry in brief["leaders"]]
        return "\n".join(lines)

    def _handoff(self, brief: dict) -> str:
        """What the executing agent's fresh context starts from: the user's brief, then the exact definitions it works
        with and how to start the round's study."""
        question = brief.get("question")
        lines = [brief["summary"], brief["time_budget"], "", f"Exact definition of {'the baseline' if question else 'the version in use'}: {json.dumps(brief['strategy']['version_in_use'], ensure_ascii=False)}"]
        for control in (question or {}).get("unmeasured") or []:
            lines.append(f"Exact definition of the control {control['name']}, to measure as defined: {json.dumps(control['candidate'], ensure_ascii=False)}")
        for index, idea in enumerate((question or {}).get("ideas") or [], 1):
            lines.append(f"Exact definition of starting idea {index}: {json.dumps(idea, ensure_ascii=False)}")
        if brief["parent"]["kind"] != "in_use":
            lines.append(f"Exact definition of this round's starting point: {json.dumps(compact(brief['parent']['candidate']), ensure_ascii=False)}")
        for entry in brief["inspirations"]:
            lines.append(f"Exact definition of {entry['direction']}'s best: {json.dumps(compact(entry['candidate']), ensure_ascii=False)}")
        if brief["tried"]:
            lines.append("Already measured in this campaign (do not repeat them):")
            lines += [f"- {json.dumps(entry['candidate'], ensure_ascii=False)}" for entry in brief["tried"][-40:]]
        dedup = brief.get("dedup_summary") or {}
        if dedup.get("archive_entries"):
            lines.append(
                f"Canonical search diversity so far: {dedup.get('unique_canonical_candidates', 0)} unique canonical candidates across {dedup.get('archive_entries', 0)} archived entries (algebraically equivalent rewrites are intercepted and reused without advancing the search)."
            )
        similar = brief.get("similar_history") or []
        if similar:
            lines.append("Nearest prior trials to this round's starting point (avoid repeating equivalent mechanisms):")
            for item in similar:
                sim_pct = f"{float(item['similarity']) * 100:.0f}%"
                tag = "exact canonical duplicate" if item.get("exact_duplicate") else f"similarity {sim_pct}"
                qual = "qualified" if item.get("qualified") else "unqualified"
                cv_note = f", cv_mean={item['cv_mean']:+.4f}" if item.get("cv_mean") is not None else ""
                lines.append(
                    f"- Round {item.get('round')} ({item.get('direction')}, {tag}, {qual}{cv_note}): {item.get('described')}"
                )
        lines += [
            "",
            ("Measure each starting idea as defined, then vary the most promising in the direction given. " if question and question["ideas"] else "")
            + "Vary the starting point in the direction given, or in another the record argues for (say why); for a new signal, check its diagnostics before spending backtests on it. "
            f"Start the round's study with study_draft round=\"{brief['round']}\" and your objective, then work_start it; the rules fill its data, windows, measurement and budget and run the starting point first. "
            "The campaign scores every configuration you measure across the search period's blocks; a single strong block does not qualify.",
        ]
        return "\n".join(lines)


_DEFAULT_CONFIDENCE = Improvement._confidence
