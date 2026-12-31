"""Read-only financial strategy views over the existing asset and experiment owners."""

from __future__ import annotations

import json

from raqs.assets import Assets
from raqs.contracts import Candidate, RebalanceSpec, digest


def configuration(candidate):
    """Display names and the words describing inputs do not change execution; no semantic equivalence is inferred."""
    # Materialize defaults, then validate every field as an explicit value. A
    # sparse view and a full DTO must not get different IDs from 63 versus 63.0.
    spec = Candidate.model_validate(Candidate.model_validate(candidate).model_dump())
    body = spec.model_dump(exclude={"name", "describes"})
    for processor in body["processing"]:
        if not processor.get("features"):
            processor.pop("features", None)
    defaults = Candidate(name="defaults", expression="$close").model_dump()
    # Preserve existing financial configuration IDs when new optional methods are unused.
    for key in ("transforms", "regression", "composition", "portfolio", "signal_units"):
        if body[key] == defaults[key]:
            body.pop(key)
    # A refit without a usable direction used to stop the run, so the default policy changes no completed result.
    if body.get("composition", {}).get("no_direction_policy") == "equal":
        body["composition"].pop("no_direction_policy")
    return digest(body)


def canonical_candidate_digest(candidate, *, fields=None) -> str:
    """Semantic deduplication digest over canonicalized expressions + normalized candidate hyperparameters.

    Unlike `configuration()`, this canonicalizes expression ASTs (whitespace, `$` prefix, commutative `+`/`*`,
    `1.0` vs `1`) so equivalent nominations collide cleanly before spending backtest budget.
    """
    from raqs.expressions import FIELDS, canonical_expression

    spec = Candidate.model_validate(Candidate.model_validate(candidate).model_dump())
    body = spec.model_dump(exclude={"name", "describes"})
    known_fields = FIELDS | set(fields or ())
    try:
        body["expression"] = canonical_expression(spec.expression, known_fields)
    except Exception:
        body["expression"] = spec.expression.strip()
    extras = []
    for expr in spec.extra_features:
        try:
            extras.append(canonical_expression(expr, known_fields))
        except Exception:
            extras.append(expr.strip())
    # If processing steps or fixed composition weights do not reference positional indices, extra_features order is commutative.
    positional = bool(
        (spec.composition.kind == "fixed" and spec.composition.weights)
        or any(getattr(step, "features", ()) for step in spec.processing)
    )
    body["extra_features"] = extras if positional else sorted(extras)
    for processor in body["processing"]:
        if not processor.get("features"):
            processor.pop("features", None)
    defaults = Candidate(name="defaults", expression="$close").model_dump()
    for key in ("transforms", "regression", "composition", "portfolio", "signal_units"):
        if body[key] == defaults[key]:
            body.pop(key)
    if body.get("composition", {}).get("no_direction_policy") == "equal":
        body["composition"].pop("no_direction_policy")
    return digest(body)


def candidate_similarity(left: dict, right: dict, *, fields=None) -> float:
    """Weighted structural similarity in `[0, 1]` between two candidate specifications."""
    from raqs.expressions import FIELDS, expression_tokens

    known_fields = FIELDS | set(fields or ())

    def _tokens(cand: dict) -> dict[str, int]:
        merged: dict[str, int] = {}
        exprs = [cand.get("expression") or "", *(cand.get("extra_features") or ())]
        for expr in exprs:
            if not expr:
                continue
            try:
                toks = expression_tokens(str(expr), known_fields)
            except Exception:
                toks = {f"raw:{str(expr).strip()}": 1}
            for k, v in toks.items():
                merged[k] = merged.get(k, 0) + v
        merged[f"model:{cand.get('model', 'factor')}"] = 1
        top_k = cand.get("top_k", 3)
        merged[f"top_k_bucket:{'concentrated' if top_k <= 3 else ('mid' if top_k <= 10 else 'broad')}"] = 1
        rebal = cand.get("rebalance_every", 1)
        merged[f"rebal_bucket:{'fast' if rebal <= 3 else ('weekly' if rebal <= 10 else 'slow')}"] = 1
        for proc in cand.get("processing") or ():
            if isinstance(proc, dict) and proc.get("kind"):
                merged[f"proc:{proc['kind']}"] = merged.get(f"proc:{proc['kind']}", 0) + 1
        return merged

    a, b = _tokens(left), _tokens(right)
    if not a or not b:
        return 0.0
    keys = set(a) | set(b)
    inter = sum(min(a.get(k, 0), b.get(k, 0)) for k in keys)
    union = sum(max(a.get(k, 0), b.get(k, 0)) for k in keys)
    return float(inter / union) if union > 0 else 0.0


def find_similar_candidates(candidate: dict, history: list[dict], *, limit: int = 3, min_similarity: float = 0.25, fields=None) -> list[dict]:
    """Retrieve the most structurally similar historical trials for nomination guidance and duplicate avoidance."""
    target_digest = canonical_candidate_digest(candidate, fields=fields)
    scored = []
    for entry in history:
        other = entry.get("candidate")
        if not isinstance(other, dict):
            continue
        other_digest = entry.get("canonical_digest") or canonical_candidate_digest(other, fields=fields)
        exact = other_digest == target_digest
        sim = 1.0 if exact else candidate_similarity(candidate, other, fields=fields)
        if sim < min_similarity and not exact:
            continue
        scored.append(
            {
                "similarity": round(sim, 4),
                "exact_duplicate": exact,
                "canonical_digest": other_digest,
                "round": entry.get("round"),
                "described": entry.get("described"),
                "direction": entry.get("direction"),
                "qualified": entry.get("qualified"),
                "cv_mean": (entry.get("cv") or {}).get("mean"),
                "cv_lower": (entry.get("cv") or {}).get("lower"),
                "constraints": list(entry.get("constraints") or ())[:2],
                "candidate": other,
            }
        )
    scored.sort(key=lambda item: (item["exact_duplicate"], item["similarity"], item.get("cv_lower") or -1e9), reverse=True)
    return scored[:limit]


def method_differences(candidate: dict, reference: dict, daily: bool) -> list[str]:
    """The fields in which a candidate's method differs from a reference's, after writing their schedules alike: no
    schedule means every `rebalance_every` bars, and on daily bars a session schedule is that bar schedule. Only for
    comparing two methods; a configuration's identity is unchanged."""

    def method(value: dict) -> dict:
        # Its name and the words describing its features are labels, not its method (a member that added describes
        # was refused as running another baseline, C1 on r47).
        body = Candidate.model_validate(Candidate.model_validate(value).model_dump()).model_dump(exclude={"name", "describes"})
        schedule = body.pop("rebalance") or {"unit": "bar", "every": body["rebalance_every"]}
        schedule = {**RebalanceSpec().model_dump(), **schedule}
        if daily and schedule["unit"] == "session":
            schedule["unit"] = "bar"
        body["rebalance_every"] = schedule["every"] if schedule["unit"] == "bar" else body["rebalance_every"]
        body["schedule"] = schedule
        return body

    ours, theirs = method(candidate), method(reference)
    return sorted(key for key in ours.keys() | theirs.keys() if ours.get(key) != theirs.get(key))


def _features(candidate: dict) -> int:
    """How many features the signal reads: a full definition lists them, a summary counts them."""
    extra = candidate.get("extra_features")
    return len(extra) + 1 if isinstance(extra, (list, tuple)) else candidate.get("feature_count", 1)


def _nth(number: int) -> str:
    return f"{number}{'th' if 10 <= number % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(number % 10, 'th')}"


def cadence(candidate: dict, timeframe: str, *, rebalance_schedule: dict | None = None) -> str:
    """When it trades: the study measurement owns a declared shared schedule."""
    spec = rebalance_schedule if rebalance_schedule is not None else candidate.get("rebalance")
    if not spec:
        every = candidate.get("rebalance_every") or 1
        name = "trading day" if timeframe == "day" else "bar"
        return f"rebalanced every {name}" if every == 1 else f"rebalanced every {every} {name}s"
    unit, every, offset = spec.get("unit", "bar"), spec.get("every", 1), spec.get("session_offset", 0)
    if unit == "dates":
        words = f"rebalanced on {len(spec.get('dates') or ())} listed dates"
    elif unit in {"bar", "session", "minute", "hour"}:
        name = {"bar": "trading day" if timeframe == "day" else "bar", "session": "trading day", "minute": "minute", "hour": "hour"}[unit]
        words = f"rebalanced every {name}" if every == 1 else f"rebalanced every {every} {name}s"
        if offset and unit in {"bar", "session"}:
            words += f", the cycle starting {offset} {name}{'' if offset == 1 else 's'} in"
    else:
        period = unit if every == 1 else f"{every} {unit}s"
        if spec.get("anchor") == "last":
            day = "last trading day" if offset >= 0 else f"{_nth(1 - offset)} trading day from the end"
        else:
            day = f"{_nth(offset + 1)} trading day"
        words = f"rebalanced every {period} on its {day}"
    if spec.get("time"):
        words += f" at {spec['time']}"
    if spec.get("condition"):
        words += f" when {spec['condition']}"
    return words


def cadence_short(candidate: dict) -> str:
    """When a strategy trades, as a name or a table shows it: "every 10 sessions, offset 4", "monthly, last session"."""
    spec = candidate.get("rebalance")
    if not spec:
        every = candidate.get("rebalance_every") or 1
        return "daily" if every == 1 else f"every {every} sessions"
    unit, every, offset = spec.get("unit", "bar"), spec.get("every", 1), spec.get("session_offset", 0)
    if unit == "dates":
        words = f"on {len(spec.get('dates') or ())} listed dates"
    elif unit in {"bar", "session"}:
        words = ("daily" if every == 1 else f"every {every} sessions") + (f", offset {offset}" if offset else "")
    elif unit in {"minute", "hour"}:
        words = f"every {unit}" if every == 1 else f"every {every} {unit}s"
    else:
        period = {"week": "weekly", "month": "monthly", "quarter": "quarterly", "year": "yearly"}[unit] if every == 1 else f"every {every} {unit}s"
        if spec.get("anchor") == "last":
            day = "last session" if offset >= 0 else f"{_nth(1 - offset)} session from the end"
        else:
            day = "first session" if offset == 0 else f"session {offset + 1}"
        words = f"{period}, {day}"
    return words + (f" when {spec['condition']}" if spec.get("condition") else "")


def processing(candidate: dict) -> str | None:
    """What is done to the features across stocks each day, in order, before they combine. A step's scope is named
    only when it leaves some features out."""
    every, steps = list(range(_features(candidate))), []
    for step in candidate.get("processing") or ():
        kind = step.get("kind")
        words = {
            "winsorize": f"winsorized at the {step.get('quantile', 0.01):.0%} tails",
            "zscore": "z-scored",
            "robust_zscore": "robust z-scored",
            "rank": "ranked",
            "gaussian_rank": "rank-normalized",
            "industry_rank": "ranked within industry",
            "mad_clip": f"clipped at {step.get('threshold', 3):g} median absolute deviations",
            "neutralize": f"neutralized to {', '.join(field.replace('_', ' ') for field in step.get('fields') or ())}"
            + ("" if step.get("strength", 1) == 1 else f" at strength {step['strength']:g}"),
            "custom": "processed by a custom step written in the study",
        }.get(kind, str(kind))
        features = sorted(step.get("features") or ())
        scoped = features and features != every
        steps.append(words + (f" (feature {', '.join(str(index + 1) for index in features)})" if scoped else ""))
    for transform in candidate.get("transforms") or ():
        kind = transform.get("kind")
        components = transform.get("components")
        steps.append({"pca": f"reduced to {components} principal components" if components else "rotated to principal components", "orthogonal": "orthogonalized in order", "whiten": "whitened", "zca": "ZCA-whitened", "custom": "transformed by a custom step written in the study"}.get(kind, str(kind)))
    return f"{', then '.join(steps)} across stocks each day" if steps else None


def combination(candidate: dict, count: int) -> str | None:
    """How several features become one signal, in words; None when the first feature alone is the signal."""
    model = candidate.get("model", "factor")
    if model == "ridge":
        return f"predicted from the {count} features by ridge regression"
    if model == "regression":
        algorithm = (candidate.get("regression") or {}).get("algorithm", "ridge")
        if algorithm == "custom":
            return f"predicted from the {count} features by a custom model written in the study"
        name = {"ols": "OLS", "pls": "PLS", "lightgbm": "LightGBM"}.get(algorithm, algorithm.replace("_", " "))
        return f"predicted from the {count} features by {name} regression"
    spec = candidate.get("composition") or {}
    kind = spec.get("kind", "first")
    if kind == "first" or count < 2:
        return None
    if kind == "equal":
        return f"the average of the {count} features"
    if kind == "fixed":
        return f"the {count} features at fixed weights {', '.join(f'{weight:g}' for weight in spec.get('weights', ()))}"
    if kind == "custom":
        return f"the {count} features weighted by a custom method written in the study, from the {spec.get('lookback', 63)} latest days whose forward returns are complete, refit every {spec.get('refit_every', 5)} trading days"
    # icir_ratio weighs each feature by its own IC ratio; icir is one joint fit over the IC covariance.
    estimate = {
        "ic": "weighted by their mean IC",
        "icir_ratio": "each weighted by its mean IC over its IC volatility",
        "icir": "weighted to maximize their combined mean IC relative to its volatility",
        "icir_net_cost": "weighted by net-of-cost ICIR after turnover and trading-cost drag",
    }.get(kind, f"combined by {kind}")
    decay = f", recent days counting more (half-life {spec['half_life']:g} days)" if spec.get("half_life") else ""
    window = f"the {spec.get('lookback', 63)} latest days whose forward returns are complete{decay}, refit every {spec.get('refit_every', 5)} trading days"
    nonnegative = spec.get("nonnegative", True)
    empty = "no feature's mean IC is positive" if nonnegative else "the ICs give no direction"
    fallback = {"equal": f"equal weights at a refit where {empty}", "hold": f"the previous weights kept at a refit where {empty}", "raise": f"the run stops at a refit where {empty}"}
    return f"the {count} features {estimate}, estimated on {window}{', no negative weights' if nonnegative else ''}; {fallback[spec.get('no_direction_policy', 'equal')]}"


def construction(candidate: dict, timeframe: str = "day", *, rebalance_schedule: dict | None = None) -> str:
    """How a strategy is built beside its formulas, in words: how its features are processed and combine, what it holds
    and when it trades."""
    count = _features(candidate)
    portfolio = (candidate.get("portfolio") or {}).get("kind", "top_k")
    top = f"the top {candidate['top_k']}" if candidate.get("top_k") else "the top names"
    holdings = {
        "top_k": f"{top} at equal weight",
        "min_variance": f"{top} weighted for minimum variance",
        "mean_variance": f"{top} weighted by expected return, risk and turnover",
        "erc": f"{top} weighted for equal risk contribution",
        "hrp": f"{top} weighted by hierarchical risk parity",
        "herc": f"{top} weighted by hierarchical equal risk contribution",
        "black_litterman": f"{top} weighted by Black-Litterman posterior return and risk",
        "dynamic_mpo": f"{top} weighted by multi-period dynamic turnover and impact control",
        "robust_mvo": f"{top} weighted by ellipsoidal robust mean-variance",
        "custom": f"a custom method written in the study allocates among {top}",
    }.get(portfolio, f"{top}, {portfolio.replace('_', ' ')}")
    among = "among the stocks a custom method written in the study keeps each day" if candidate.get("universe") else None
    parts = [among, processing(candidate), combination(candidate, count), holdings, cadence(candidate, timeframe, rebalance_schedule=rebalance_schedule)]
    return "; ".join(part for part in parts if part)


def described(candidate: dict, timeframe: str = "day", *, rebalance_schedule: dict | None = None) -> str:
    """A strategy definition, or a summary of one, in words: its signal and its construction."""
    expression = candidate.get("expression") or (candidate.get("first_features") or ["—"])[0]
    count = _features(candidate)
    return f"signal {expression}{f' with {count - 1} more' if count > 1 else ''}; {construction(candidate, timeframe, rebalance_schedule=rebalance_schedule)}"


def catalog(store):
    assets = Assets(store)
    families = {}

    def family(asset_id, name):
        key = "strategy-" + digest(asset_id)[:24]
        if key not in families:
            families[key] = {
                "id": key,
                "asset_id": asset_id,
                "name": name,
                "state": "candidate",
                "active_ref": None,
                "versions": [],
                "proposals": [],
                "runs": [],
                "candidate": None,
                "configuration_hashes": [],
            }
        return families[key]

    for row in store.db.execute("SELECT id,version,active,created FROM assets ORDER BY created"):
        item = assets.resolve(f"{row['id']}@{row['version']}")
        if item["asset"]["kind"] != "strategy":
            continue
        candidate = Candidate.model_validate(item["asset"]["content"]).model_dump(mode="json")
        group = family(item["id"], item["asset"]["name"])
        group["versions"].append(
            {
                **item,
                "active": bool(row["active"]),
                "created": row["created"],
                "candidate": candidate,
                "configuration_hash": configuration(candidate),
            }
        )
        group["configuration_hashes"].append(configuration(candidate))
        if row["active"]:
            group.update(
                state="saved",
                active_ref=f"{item['id']}@{item['version']}",
                name=item["asset"]["name"],
                candidate=candidate,
                scope=item["asset"]["scope"],
            )
    for row in store.db.execute("SELECT id FROM proposals ORDER BY created DESC"):
        proposal = assets.proposal(row["id"])
        if proposal["body"]["asset"]["kind"] != "strategy":
            continue
        candidate = Candidate.model_validate(proposal["body"]["asset"]["content"]).model_dump(mode="json")
        group = family(proposal["asset_id"], proposal["body"]["asset"]["name"])
        group["proposals"].append(proposal)
        group["configuration_hashes"].append(configuration(candidate))
        if group["candidate"] is None:
            group.update(candidate=candidate, scope=proposal["body"]["asset"]["scope"])

    task_bindings, consumed = {}, {}
    for row in store.db.execute(
        "SELECT task_id,kind,body FROM events WHERE kind IN ('admitted','asset_consumed')"
    ):
        body = json.loads(row["body"])
        if row["kind"] == "admitted":
            task_bindings[row["task_id"]] = body.get("bound_assets", [])
        else:
            consumed.setdefault(row["task_id"], set()).add((body["id"], body["version"]))
    for row in store.db.execute("SELECT * FROM runs WHERE purpose='backtest' ORDER BY created DESC,id"):
        candidate = Candidate.model_validate_json(row["candidate"]).model_dump(mode="json")
        config = configuration(candidate)
        matches = [group for group in families.values() if config in group["configuration_hashes"]]
        if not matches:
            key = "experiment-" + config[:24]
            if key not in families:
                families[key] = {
                    "id": key,
                    "asset_id": None,
                    "name": candidate["name"],
                    "state": "experimental",
                    "active_ref": None,
                    "versions": [],
                    "proposals": [],
                    "runs": [],
                    "candidate": candidate,
                    "scope": "An unsaved experiment configuration, not a reviewed or effective strategy",
                    "configuration_hashes": [config],
                }
            matches = [families[key]]
        receipt = store.artifact(row["artifact_id"], acceptance=True) if row["artifact_id"] else None
        result = {
            "id": row["id"],
            "task_id": row["task_id"],
            "dataset": row["dataset"],
            "candidate": candidate,
            "protocol": json.loads(row["protocol"]),
            "split": row["split"],
            "status": row["status"],
            "error": row["error"],
            "artifact_id": row["artifact_id"],
            "created": row["created"],
            "configuration_hash": config,
        }
        if receipt:
            result.update(
                {
                    key: receipt[key]
                    for key in (
                        "metrics",
                        "source",
                        "versions",
                        "risk_audit",
                        "benchmark",
                        "execution",
                        "limitations",
                    )
                }
            )
        for group in matches:
            bound = [
                a
                for a in task_bindings.get(row["task_id"], [])
                if a["id"] == group["asset_id"]
                and a["asset"]["kind"] == "strategy"
                and configuration(a["asset"]["content"]) == config
            ]
            reads = consumed.get(row["task_id"], set())
            bindings = [
                {"asset_id": a["id"], "version": a["version"], "read": (a["id"], a["version"]) in reads}
                for a in bound
            ]
            relation = (
                "consumed_version"
                if any(a["read"] for a in bindings)
                else "bound_version"
                if bindings
                else "same_configuration"
            )
            group["runs"].append({**result, "relation": relation, "bindings": bindings})
    for group in families.values():
        if group["candidate"] is None and group["versions"]:
            last = group["versions"][-1]
            group.update(state="historical", candidate=last["candidate"], scope=last["asset"]["scope"])
        group["current_configuration_hash"] = configuration(group["candidate"])
        group["configuration_hashes"] = sorted(set(group["configuration_hashes"]))
    return list(families.values())


def work(app, strategy_id: str) -> list[dict]:
    """Every study on one strategy, oldest first: those that made its versions or proposed its candidates, and those
    that looked for a better version and found none (rounds of its improvement loop among them). Each says where it
    was started, its research lines, the version it started from and what came of it, in the shape of a lineage
    source, so the strategy's history draws them beside its versions and candidates."""
    versions = [item["version"] for item in reversed(app.assets.history(strategy_id)["versions"])]
    made = {item["source"]: versions.index(item["version"]) + 1 for item in app.assets.history(strategy_id)["versions"] if item["source"]}
    proposed: dict[str, list[dict]] = {}
    for row in app.store.db.execute("SELECT id, task_id, state FROM proposals WHERE asset_id=? ORDER BY created", (strategy_id,)):
        proposed.setdefault(row["task_id"], []).append({"proposal": row["id"], "state": row["state"]})
    ordered = list(dict.fromkeys([*made, *proposed, *app.studies.on_strategy(strategy_id)]))
    entries = []
    for study_id in ordered:
        if not app.store.db.execute("SELECT 1 FROM tasks WHERE id=?", (study_id,)).fetchone():
            continue
        described = app.studies.describe(study_id)
        started = next((item["version"] for item in app.studies.works_on(study_id) if item["strategy"] == strategy_id), None)
        found = app.improvement.round_of(study_id)
        if study_id in made:
            outcome = {"kind": "version", "version": made[study_id]}
        elif study_id in proposed:
            outcome = {"kind": "proposed", **proposed[study_id][-1]}
        elif found and found["outcome"]:
            outcome = {"kind": "round", "result": found["outcome"]["result"], "reasons": found["outcome"].get("reasons", [])}
        elif described["state"] in {"pending", "running", "paused"}:
            outcome = {"kind": "running"}
        else:
            outcome = {"kind": "none"}
        entries.append(
            {
                "id": f"study:{study_id}",
                "kind": "study",
                "ref": study_id,
                "title": described["title"] or described["objective"][:120],
                "at": described["created"],
                "state": described["state"],
                "conversation": described["conversation"],
                "projects": described["projects"],
                "version": started,
                "round": (found["index"] or found["number"]) if found else None,
                "campaign": found["campaign_number"] if found else None,
                "outcome": outcome,
            }
        )
    return sorted(entries, key=lambda entry: entry["at"])
