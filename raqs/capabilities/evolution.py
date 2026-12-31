"""Boundary-constrained diagnosis; candidate quality and adoption stay independent."""

import re

from raqs.contracts import Diagnosis, Refusal, canonical
from raqs.evidence import bound_asset
from raqs.tools import Tool

# What a skill's usage claim needs the host's facts to show; each returns the contradiction, or None.
USAGE_RULES = {
    "used_poorly": lambda seen: None if seen["read"] or seen["loaded"] else "it was never read or loaded in this work, so it was not used",
    "used_ineffective": lambda seen: None if seen["read"] or seen["loaded"] else "it was never read or loaded in this work, so it was not used",
    "not_selected": lambda seen: (
        "it is loaded on every turn, so it cannot go unselected"
        if seen["loaded"]
        else f"it was read {seen['read']} time(s)"
        if seen["read"]
        else "it was never shown, so it was not present rather than unselected"
        if not seen["listed"]
        else None
    ),
    "not_present": lambda seen: None if not (seen["listed"] or seen["loaded"] or seen["read"]) else "it was shown, loaded or read in this work",
}


def _words(text: str) -> str:
    """Text compared for a quote: one space between words, none beside JSON's punctuation (a record written compact and
    quoted with ", " and ": " is the same text, finding 170), one form of each quotation mark."""
    spaced = " ".join(text.translate(str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"'})).split())
    return re.sub(r" ?([,:{}\[\]]) ?", r"\1", spaced)


def _text_of(content) -> str:
    """Every string an evidence record holds, as one text."""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        return "\n".join(_text_of(value) for value in content.values())
    if isinstance(content, (list, tuple)):
        return "\n".join(_text_of(value) for value in content)
    return ""


def _quote_forms(content) -> tuple[str, ...]:
    text = _words(_text_of(content))
    if isinstance(content, (dict, list, tuple)):
        # The evidence reader also returns structured fields. Preserve exact keys, numbers and empty values.
        return text, _words(canonical(content))
    return (text,)


def quote_problems(ctx, diagnosis) -> list[str]:
    """Each quote is in the evidence it names, verbatim but for spacing and quotation marks (platform design §44): an
    edit rests on what the agent actually did, not on a paraphrase of it. Every problem, not the first."""
    texts, problems = {}, []
    for finding in diagnosis.findings:
        for quote in finding.quotes:
            if quote.ref not in texts:
                texts[quote.ref] = _quote_forms(ctx.evidence(quote.ref))
            if not any(_words(quote.text) in text for text in texts[quote.ref]):
                found = _found_at(ctx, quote)
                where = f"; it is at {', '.join(found)}" if found else ""
                problems.append(f"{quote.text[:120]!r} is not in {quote.ref}{where}: quote the decisive step verbatim from the work, as the agent wrote it or the tool returned it")
            elif finding.premise == "data_or_tool" and not tool_result(ctx, quote):
                problems.append(f"{quote.text[:120]!r} is not a tool result: a finding about what the data or a tool provides rests on what a tool returned (a TOOL RESULT of the work, or learning.data), not on an agent's statement")
        # What learning writes rests on the work's own steps, platform facts and the user's words, never on material alone
        # (platform design §302, after "When Experience Becomes Instruction": a tenth of poisoned trajectories taught an
        # agent the attacker's skill).
        if finding.owner == "asset" and finding.intervention == "edit" and finding.quotes and all(outside_only(ctx, quote) for quote in finding.quotes):
            problems.append(f"Every quote of the finding {finding.hypothesis[:80]!r} is text a web page, document or report returned: a change rests on what the agent did, a platform fact or the user's words; quote the step of the work that went wrong")
    return problems


def quoted_problems(ctx, quotes) -> list[str]:
    """Quotes a learning record rests on outside a diagnosis (a shared change request, §303): each verbatim in the
    evidence it names, and not all of them text that material returned."""
    problems = []
    for quote in quotes:
        try:
            forms = _quote_forms(ctx.evidence(quote.ref))
        except Refusal as error:
            problems.append(f"{quote.ref} cannot be read: {error.code}")
            continue
        if not any(_words(quote.text) in text for text in forms):
            problems.append(f"{quote.text[:120]!r} is not in {quote.ref}: quote the decisive step verbatim from the work")
    if quotes and not problems and all(outside_only(ctx, quote) for quote in quotes):
        problems.append("Every quote is text a web page, document or report returned: a change rests on what the agent did, a platform fact or the user's words")
    return problems


def _found_at(ctx, quote) -> list[str]:
    """Where in the same record a quote that is not at its cited place is, the innermost places first, at most three: a
    unit sent back keeps its first answer in its process, not in its answer (§211.3), and a study told where the text
    is cites it there instead of guessing again."""
    base = quote.ref.partition(":")[0]
    try:
        content = ctx.evidence(base)
    except Refusal:
        return []
    words = _words(quote.text)

    def walk(value, path):
        if isinstance(value, str):
            return [path] if words in _words(value) else []
        items = value.items() if isinstance(value, dict) else enumerate(value) if isinstance(value, (list, tuple)) else ()
        return [found for key, item in items for found in walk(item, f"{path}/{str(key).replace('~', '~0').replace('/', '~1')}")]

    places = sorted(walk(content, ""), key=lambda path: -path.count("/"))
    return [f"{base}:{path}" for path in places[:3]]


RESULT = re.compile(r"^TOOL RESULT[\s\S]*?(?=^(?:AGENT|TOOL CALL|TOOL RESULT|USER|WORK REPORT|COORDINATING AGENT|PLATFORM NOTICE|PLATFORM REMINDER)\b|\Z)", re.M)


def tool_result(ctx, quote) -> bool:
    """Whether a quote is what a tool returned: this study's learning.data record, or a TOOL RESULT segment of a
    captured trace (the speakers of studio's trace.ts)."""
    base = quote.ref.partition(":")[0]
    row = ctx.store.db.execute("SELECT kind FROM artifacts WHERE id=?", (base,)).fetchone()
    if row is not None and row["kind"] == "learning_data":
        return True
    words = _words(quote.text)
    return any(words in _words(segment) for process in _cited_processes(ctx, quote.ref, ctx.evidence(quote.ref)) for segment in RESULT.findall(process))


# Tools whose results are text from outside the platform: web pages, documents and reports in the Library.
OUTSIDE = frozenset({"web_search", "web_read", "report_read", "resource_read", "resource_search", "resource_outline"})
CALLED = re.compile(r"^TOOL RESULT ([a-z_.]+)")


def outside_only(ctx, quote) -> bool:
    """Whether a quote is found in its record only inside results of tools that return outside text."""
    words = _words(quote.text)
    try:
        content = ctx.evidence(quote.ref)
    except Refusal:
        return False
    everywhere = _words(_text_of(content)).count(words)
    outside = sum(_words(segment).count(words) for process in _cited_processes(ctx, quote.ref, content) for segment in RESULT.findall(process) if (found := CALLED.match(segment)) and found.group(1).replace(".", "_") in OUTSIDE)
    return everywhere > 0 and outside >= everywhere


def _cited_processes(ctx, ref: str, content) -> list[str]:
    if not isinstance(content, str):
        return _processes(content)
    base, _, selector = ref.partition(":")
    if selector.startswith("/transcript/") and selector.endswith("/process"):
        row = ctx.store.db.execute("SELECT kind FROM artifacts WHERE id=?", (base,)).fetchone()
        if row is not None and row["kind"] == "experience_transcript":
            return [content]
    return []


def _processes(content) -> list[str]:
    """Each part's own process in a captured record."""
    if isinstance(content, dict):
        return [value for key, value in content.items() if key == "process" and isinstance(value, str)] + [text for key, value in content.items() if key != "process" for text in _processes(value)]
    if isinstance(content, (list, tuple)):
        return [text for value in content for text in _processes(value)]
    return []


def accounting_problems(ctx, diagnosis) -> list[str]:
    """Every defect the brief lists is explained by a finding or named unexplained, and none is both (platform design
    §44): the diagnosis passes over nothing it was given. Every problem, not the first."""
    listed = {defect.id for defect in getattr(ctx.request, "defects", ())}
    if not listed:
        return []
    explained = {ref for finding in diagnosis.findings for ref in finding.explains}
    unexplained = set(diagnosis.unexplained)
    problems = []
    unknown = sorted((explained | unexplained) - listed)
    if unknown:
        problems.append(f"{', '.join(unknown)} {'is' if len(unknown) == 1 else 'are'} not among the listed defects ({', '.join(sorted(listed))})")
    both = sorted(explained & unexplained)
    if both:
        problems.append(f"{', '.join(both)} {'is' if len(both) == 1 else 'are'} both explained and named unexplained; keep one")
    if len(unexplained) != len(diagnosis.unexplained):
        problems.append("name each unexplained defect once")
    missing = sorted(listed - explained - unexplained)
    if missing:
        problems.append(f"account for {', '.join(missing)}: name the finding that explains {'it' if len(missing) == 1 else 'each'} in its explains, or list {'it' if len(missing) == 1 else 'them'} in unexplained")
    return problems


def carry_problems(ctx, diagnosis) -> list[str]:
    """A revision passes over no supported finding of the drafts it revises: a supported finding here carries it, or
    `dropped` says why it no longer holds, with this study's evidence (finding 92's rule, held by program after a revision
    on r40 dropped a draft's cost-handoff practice and failed its review twice). Only a draft this diagnosis's edits would
    replace is answered for: one of an asset it edits, or a member draft when it edits the organization's structure. A
    draft of an asset it leaves alone keeps waiting with what it holds (G2-direct: a study of data checks, revising the
    waiting organization draft only because every study at the root binds the organization, was made to account for that
    draft's cost findings, and the review of its skill failed on them). Every problem."""
    from raqs.organization import ASSET_ID as ORGANIZATION

    edits = [finding for finding in diagnosis.findings if finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit"]
    edited = {asset for finding in edits for asset in finding.asset_ids}
    structure = any(finding.content == "structure" and ORGANIZATION in finding.asset_ids for finding in edits)
    known, prior = set(), {}
    for proposal_id in getattr(ctx.request, "revises", ()) or ():
        proposal = ctx.assets.proposal(proposal_id)
        answered = (ctx.assets.revision_brief(proposal_id) or {}).get("diagnosis") or {}
        replaced = proposal["asset_id"] in edited or (structure and proposal["body"]["asset"]["kind"] == "agent")
        for finding in answered.get("supported", []):
            known.add(finding["id"])
            if replaced:
                prior[finding["id"]] = finding.get("hypothesis", "")
    named = [ref for finding in diagnosis.findings for ref in finding.carries] + [item.id for item in diagnosis.dropped]
    problems = [f"{ref} is not a supported finding of a draft this study revises ({', '.join(sorted(known)) or 'none'})" for ref in sorted(set(named) - known)]
    unsupported = sorted({ref for finding in diagnosis.findings if finding.status != "supported" for ref in finding.carries})
    if unsupported:
        problems.append(f"{', '.join(unsupported)} {'is' if len(unsupported) == 1 else 'are'} carried by a finding that is not supported; carry it in a supported one, or drop it with why")
    for item in diagnosis.dropped:
        try:
            ctx.evidence(item.ref)
        except Refusal:
            problems.append(f"the reason {item.id} no longer holds cites {item.ref}, which is not evidence of this study")
    carried = {ref for finding in diagnosis.findings if finding.status == "supported" for ref in finding.carries} | {item.id for item in diagnosis.dropped}
    problems += [f"keep {ref} ({prior[ref][:100]!r}) in a supported finding's carries, or list it in dropped with why it no longer holds and the evidence" for ref in sorted(set(prior) - carried)]
    return problems


def restate_problems(ctx, diagnosis) -> list[str]:
    """A restatement (platform design §55.2) passes over no entry of the routing it restates: each is quoted, from the
    organization it binds, by a finding that gives it its home. Every problem."""
    node = getattr(ctx.request, "restate", None)
    if not node:
        return []
    from raqs.entries import split
    from raqs.organization import ASSET_ID

    bound = next((asset for asset in ctx.bound_assets if asset["id"] == ASSET_ID), None)
    if bound is None:
        return ["bind the organization: its routing is what this study restates"]
    routing = bound["asset"]["content"]["nodes"].get(node, {}).get("routing") or ""
    quoted = {_words(quote.text) for finding in diagnosis.findings for quote in finding.quotes}
    missing = [entry for entry in split(routing) if not any(_words(entry) in text or text in _words(entry) and len(text) > 20 for text in quoted)]
    return [f"give every entry of {node}'s routing its home: quote {entry[:100]!r} in a finding that says where it goes (a report's role, a line's handoff, a method entry, the Playbook) or that it is already said there" for entry in missing]


def walk_problems(ctx, diagnosis) -> list[str]:
    """An edit sits where the walk back found the output wrong and the input not wrong (platform design §49.17): the
    links walked from the outcome to the origin are recorded, each read in this study's evidence. Every problem."""
    edits = [finding for finding in diagnosis.findings if finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit"]
    if not edits:
        return []
    if not diagnosis.walked:
        return ["record the links you walked back from the outcome to the origin (walked): for each, the step, the agent, whether what it was given and what it made were right, and the evidence you read it in"]
    problems = []
    for link in diagnosis.walked:
        try:
            ctx.evidence(link.ref)
        except Refusal:
            problems.append(f"the link at {link.node or link.stage} cites {link.ref}, which is not evidence of this study")
    def same(a, b):
        return bool(a and b) and (a == b or a.split(">")[-1] == b.split(">")[-1])

    for finding in edits:
        if finding.node and not any(same(link.node, finding.node) and link.made == "wrong" and link.given != "wrong" for link in diagnosis.walked):
            problems.append(f"the edit at {finding.node} is not at a link you walked whose output was wrong and whose input was not: the origin is the earliest link given the right input that made the wrong output, so walk back to it or change where the edit goes")
        # The origin's own step is what a replay runs again: in captured work, it is the part that agent did.
        for link in diagnosis.walked:
            is_planner_decomp = link.stage == "decomposition" and bool(link.node) and link.node.split(">")[-1] == "agent-planner"
            if (link.stage == "member_execution" or is_planner_decomp) and same(link.node, finding.node) and link.made == "wrong" and link.given != "wrong":
                problems.extend(_origin_part_problems(ctx, link))
    return problems


_PART_CONTAINERS = ("planner", "helpers", "units")


def _doer(part: dict, *, container: str | None = None) -> str | None:
    """Who did a part of captured work: its agent, the node a turn ran as, the Planner for a planner entry, or the
    read-only platform helper for a helper entry. A plugin agent's unit is its own, though it runs as the node that
    handed it the work (§211)."""
    if container == "planner":
        return "agent-planner"
    if container == "helpers":
        helper = part.get("helper")
        return helper if isinstance(helper, str) and helper else "platform-helper"
    agent = part.get("agent") if isinstance(part.get("agent"), dict) else {}
    if agent.get("id") or part.get("node"):
        return agent.get("id") or part.get("node")
    if isinstance(part.get("helper"), str) and part["helper"]:
        return part["helper"]
    if any(key in part for key in ("plan", "playbook")):
        return "agent-planner"
    return None


def _origin_part_problems(ctx, link) -> list[str]:
    """A link at an agent's own step that points into captured work points into that agent's part of it—the
    conversation's turn, a unit along /units/i, a planner run along /planner/i, or a helper run along /helpers/i—so
    the step can be found and run again (§211.2: a plugin agent's step cited at the coordinator's process could not
    be replayed). A whole capture, or other evidence, is not checked here."""
    base, _, pointer = (link.ref or "").partition(":")
    if not link.node or (pointer != "/transcript" and not pointer.startswith("/transcript/")):
        return []
    try:
        if ctx.store.artifact_meta(base).get("kind") != "experience_transcript":
            return []
        whole = ctx.evidence(base)["transcript"]
    except (Refusal, KeyError, TypeError):
        return []  # An unreadable reference is already a problem of its own above.
    part = whole
    container = None
    steps = pointer.split("/")[2:]
    while (
        isinstance(part, dict)
        and len(steps) >= 2
        and steps[0] in _PART_CONTAINERS
        and steps[1].isascii()
        and steps[1].isdigit()
        and isinstance(part.get(steps[0]), list)
        and int(steps[1]) < len(part[steps[0]])
    ):
        container = steps[0]
        part, steps = part[container][int(steps[1])], steps[2:]
    target = link.node.split(">")[-1]
    actual = _doer(part, container=container) if isinstance(part, dict) else None
    if not isinstance(part, dict) or actual == target:
        return []

    def own(value, path, kind=None):
        found = [path] if _doer(value, container=kind) == target else []
        for child_key in _PART_CONTAINERS:
            children = value.get(child_key)
            if isinstance(children, list):
                for index, child in enumerate(children):
                    if isinstance(child, dict):
                        found.extend(own(child, f"{path}/{child_key}/{index}", child_key))
        return found

    places = own(whole, "/transcript")
    where = f"{target}'s own work is at {', '.join(f'{base}:{path}' for path in places[:4])}" if places else f"the capture has no part {target} did; cite the step where it acted"
    return [f"the link at {link.node} cites {link.ref}, which is {actual or 'another agent'}'s part of the captured work, not {target}'s: {where}"]


def refuted_problems(diagnosis) -> list[str]:
    """A hypothesis ruled out names the evidence against it and quotes from it what rules it out (RSI v5.3's ledger,
    platform design §184); quote_problems finds each quote in its evidence, as for any quote. A probe's kept result is
    such evidence. Every problem, not the first."""
    problems = []
    for finding in diagnosis.findings:
        if finding.status != "refuted":
            continue
        if not finding.counter_refs:
            problems.append(f"{finding.hypothesis[:100]!r} is refuted with no evidence against it: name what rules it out in counter_refs, or mark it unresolved")
        elif not any(quote.ref in finding.counter_refs for quote in finding.quotes):
            problems.append(f"{finding.hypothesis[:100]!r} is refuted without quoting what rules it out: quote it verbatim from one of its counter_refs ({', '.join(finding.counter_refs)}), or mark it unresolved")
    return problems


def check_diagnosis(ctx, diagnosis) -> None:
    """Quotes, accounting and the walk back checked together, every problem in one refusal (after RSI v5.3's records:
    half the diagnoses failed a check and most of those had more than one problem, so refusing at the first cost a round
    each)."""
    quotes, accounting, walk = quote_problems(ctx, diagnosis), [*accounting_problems(ctx, diagnosis), *refuted_problems(diagnosis), *restate_problems(ctx, diagnosis), *carry_problems(ctx, diagnosis)], walk_problems(ctx, diagnosis)
    problems = [*quotes, *accounting, *walk]
    if problems:
        listed = problems[0] if len(problems) == 1 else " ".join(f"({index}) {problem}." for index, problem in enumerate(problems, 1))
        raise Refusal("diagnosis_quote" if quotes else "diagnosis_accounting" if accounting else "diagnosis_walk", listed[0].upper() + listed[1:])


def usage_facts(ctx):
    """How often each asset was loaded, shown and read in the captured work this study learns from, from the host's
    facts that travel with each capture: in all, and at each agent; None when no capture carries them."""
    found, at, any_facts = {}, {}, False
    for ref in ctx.request.feedback_refs:
        content = ctx.evidence(ref)
        facts = content.get("work_facts") if isinstance(content, dict) else None
        if not facts:
            continue
        any_facts = True
        for item in facts.get("assets", []):
            for table, key in ((found, item["asset"]), (at, (item["asset"], item.get("node")))):
                seen = table.setdefault(key, {"loaded": 0, "listed": 0, "read": 0})
                for kind in seen:
                    seen[kind] += item.get(kind, 0)
    return (found, at) if any_facts else None


def diagnose(ctx, findings, unexplained=(), walked=(), dropped=()):
    diagnosis = Diagnosis.model_validate({"findings": findings, "unexplained": unexplained, "walked": walked, "dropped": dropped})
    normalized = []
    for finding in diagnosis.findings:
        identities = tuple(
            (bound_asset(ctx.bound_assets, ref) or {"id": ref})["id"] for ref in finding.asset_ids
        )
        normalized.append(finding.model_copy(update={"asset_ids": identities}))
    diagnosis = diagnosis.model_copy(update={"findings": tuple(normalized)})
    authorized = {asset["id"] for asset in ctx.bound_assets} | set(ctx.request.new_asset_ids)
    # The host gives facts, the model judges: a judgement about a skill's use may not contradict what happened.
    # A claim placed at an agent is checked against that agent's facts: a skill another agent read was still not
    # present for this one.
    facts = usage_facts(ctx)
    if facts is not None:
        overall, at = facts
        nothing = {"loaded": 0, "listed": 0, "read": 0}
        for finding in diagnosis.findings:
            node = finding.node.split(">")[-1] if finding.node else None
            # Usage is a skill's; the organization named beside it is where the remedy goes (who reads the skill).
            named = [asset for asset in finding.asset_ids if asset != "organization"] or list(finding.asset_ids)
            for asset in named if finding.usage else ():
                seen = at.get((asset, node), nothing) if node else overall.get(asset, nothing)
                problem = USAGE_RULES[finding.usage](seen)
                if problem:
                    raise Refusal("diagnosis_facts", f"{asset} is said to be {finding.usage.replace('_', ' ')}{f' at {node}' if node else ''}, but {problem}. Diagnose with what the captured work's facts show.")
            # The same mistake resting on one asset: every agent named with it read or loaded that asset (§49.15).
            for other in finding.shared_with:
                unread = [asset for asset in named if not (at.get((asset, other), nothing)["read"] or at.get((asset, other), nothing)["loaded"])]
                if unread:
                    raise Refusal("diagnosis_facts", f"{other} is said to share {', '.join(unread)} with {node or 'the agent'}, but the captured work's facts show it never read or loaded it. Name only agents whose work rested on the asset.")
    check_diagnosis(ctx, diagnosis)
    editable, refs = set(), set()
    for finding in diagnosis.findings:
        if not set(finding.asset_ids) <= authorized:
            raise Refusal("diagnosis_scope", "Name only explicitly authorized source assets")
        for ref in (*finding.support_refs, *finding.counter_refs):
            ctx.evidence(ref)
            refs.add(ref)
        if finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit":
            editable.update(finding.asset_ids)
    artifact = ctx.store.put(
        {
            **diagnosis.model_dump(),
            "editable_assets": sorted(editable),
            "asset_versions": [{"id": a["id"], "version": a["version"]} for a in ctx.bound_assets],
            "facts_checked": facts is not None,
            "limitations": "Supported means an evidence-backed working hypothesis, not proven causality or improvement.",
        },
        kind="diagnosis",
        task_id=ctx.task_id,
        refs=sorted(refs),
    )
    return {"artifact_id": artifact, "evidence_ref": artifact, "editable_assets": sorted(editable)}


def tools():
    return [
        Tool(
            "learning.diagnose",
            "Record supporting/counter/unknown evidence, owner, exact assets and intervention (none/probe/edit), and where it arose: stage, layer (member or group), node (agent id, or parent>child for a line), component (hard/align/proc/eff), for a skill or memory entry its usage (not_present/not_selected/used_poorly/used_ineffective), which the host checks against the captured work's facts; for a mistake other agents in the same work made too, resting on the same asset, those agents (shared_with), which the host checks read or loaded it; and for an edit the content to change (fact: a memory entry; preference: the UserCard; practice: the agent's Playbook; method: a skill; access: the organization, or a memory entry's reader; routing or structure: the organization), which decides what may be proposed. A finding that authorizes an edit quotes the decisive step verbatim with the evidence it is in (quotes), which the host finds there. A refuted finding names the evidence against it (counter_refs) and quotes from one of them, verbatim, what rules it out; a probe's evidence_ref is such evidence; without that it is unresolved. A finding that rests on what the data or a tool can or cannot provide sets premise data_or_tool, and its quotes are tool results (the work's TOOL RESULT lines or learning.data), which the host checks. When the brief lists defects (d1, d2, ...), each finding names those it explains (explains) and the rest are listed in unexplained: every listed defect once. When the brief lists drafts this study revises (revising), each supported finding of the diagnosis of a draft this diagnosis's edits would replace (a draft of an asset it edits; a member draft when it edits the organization's structure) is kept, by its id, in the carries of a supported finding here, or listed in dropped with why it no longer holds and this study's evidence; a draft of an asset it leaves alone keeps waiting as it is. A finding that authorizes an edit says what it should change (predicts): the decision or action someone could observe changing when its situation comes again, and where it does not apply; the replay and the later look-back read it. When a finding authorizes an edit, walked records the links walked back from the outcome to the origin (step, agent, whether what each was given and made was right, the evidence read), and the edit must sit at a link given the right input that made the wrong output. Keeping an asset may be supported but grants no editing. Only explicit supported authorized source-asset edits enter candidate generation. A supported finding may optionally attach a parameterized probe_template (negative guardrail only) to guard against regressions.",
            Diagnosis.model_json_schema(),
            diagnose,
            "evolution",
            kinds=frozenset({"learning"}),
        )
    ]
