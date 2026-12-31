"""Single composition root used by the CLI, tests and integrations."""

import json
from pathlib import Path

from raqs.assets import Assets, check_identity, check_study_binding
from raqs.backtest import ResearchEngine
from raqs.capabilities import register
from raqs.contracts import (
    AssetContent,
    LearningRequest,
    Plan,
    Refusal,
    Request,
    Settings,
    TaskRequest,
    canonical,
    check_windows,
    digest,
)
from raqs.data import Datasets
from raqs.experience import capture
from raqs.factor_library import Factors
from raqs.improvement import Improvement
from raqs.joints import Joints
from raqs.memory import Memory
from raqs.model_budgets import ModelBudgets
from raqs.organization import introduce_connectors
from raqs.organization import migrate as migrate_organization
from raqs.outcomes import Outcomes
from raqs.outputs import Outputs
from raqs.projects import Projects
from raqs.provenance import preserve_source
from raqs.replays import Replays
from raqs.resources import Resources
from raqs.store import Store
from raqs.strategy_rules import StrategyRules
from raqs.studies import Studies
from raqs.tools import Registry
from raqs.tracking import Tracking
from raqs.verifiers import VerifierRegistry, builtin_verifier_manifests
from raqs.work_facts import WorkFacts


class App:
    """The quant engine: data, resources, studies, numerical computation and assets. It never calls a model."""

    def __init__(self, root: Path, settings: Settings, *, migrate: bool = True):
        """`migrate` brings stored records to the current form; a service does it once at start, not in every
        thread's instance."""
        self.settings = settings
        self.store = Store(root)
        self.datasets = Datasets(root)
        self.assets = Assets(self.store)
        if migrate:
            self.store.reap_orphaned_running()
            self.assets.migrate_memory_kind()
            self.assets.migrate_skills()
        self.registry = Registry(settings.enabled)
        register(self.registry)
        self.engine = ResearchEngine(self.store, self.datasets)
        self.resources = Resources(self.store)
        if migrate:
            self.resources.upgrade()
            self.resources.migrate_reports()
        self.studies = Studies(self)
        self.projects = Projects(self)
        self.outputs = Outputs(self)
        self.memory = Memory(self)
        self.model_budgets = ModelBudgets(self.store)
        self.tracking = Tracking(self)
        self.factors = Factors(self)
        self.engine.completed.append(self.factors.record_run)
        self.improvement = Improvement(self)
        self.strategy_rules = StrategyRules(self)
        self.replays = Replays(self.store)
        self.outcomes = Outcomes(self.store)
        self.joints = Joints(self.store)
        if migrate:
            from raqs.packages import migrate_plugin_agents

            self.strategy_rules.migrate()
            migrate_organization(self.assets)
            migrate_plugin_agents(self.assets)
            introduce_connectors(self.assets)
            self.assets.withdraw_orphaned_drafts()
            self.model_budgets.reconcile_stale_admitted()
            self.studies.class_looks()
            self.studies.class_confirmations()
            self.memory.migrate()
        self.work_facts = WorkFacts(self.store)
        # The Market view's reads (§186): bars in both price bases, a run's holdings and trades from its receipt.
        from raqs.market import Market

        self.market = Market(self.store, self.datasets)
        # The retrieval core under find and lookup (§69). Lexical until a model is configured; its mode is the
        # Studio's switch `retrieval`, set when the Studio opens.
        from raqs.retrieval import Retrieval

        self.retrieval = Retrieval(self.store)
        # Controlled OS-sandboxed negative-guard verifier registry.
        self.verifiers = VerifierRegistry()
        for _manifest in builtin_verifier_manifests():
            _reg = self.verifiers.register(_manifest)
            self.verifiers.authorize(_manifest.id, authorized_by="platform", expected_manifest_sha256=_reg["manifest_sha256"])

    def create(self, request: Request, *, runtime: dict, task_id=None) -> str:
        """Admit a study once. `runtime` is the agent-plane identity that will run it."""
        if task_id and self.store.db.execute("SELECT 1 FROM tasks WHERE id=?", (task_id,)).fetchone():
            previous = self.store.task(task_id)
            if canonical(previous["request"]) != canonical(request) or digest(previous["runtime"]) != digest(runtime):
                raise Refusal(
                    "task_identity_conflict", "Task identity already binds another immutable request/runtime"
                )
            if any(event["kind"] == "admitted" for event in self.store.events(task_id)):
                return task_id
        bound = [self.assets.resolve(key) for key in request.asset_ids]
        return self._admit(request, bound, runtime=runtime, task_id=task_id)

    def _admit(
        self, request: Request, bound: list[dict], *, runtime: dict, evidence_scope="search", task_id=None
    ) -> str:
        """One admission path for normal work and operator-authorized asset trials."""
        if len({a["id"] for a in bound}) != len(bound):
            raise Refusal("asset_binding", "Bind one exact version per source identity")
        # A research study binds skills and strategies; agents are run by the agent plane. A learning study may bind an
        # agent to improve its role and instructions (raqs/capabilities/learning.py keeps the rest as it is).
        # What agents are and know reaches them through the agent plane (their instructions, memory each turn), never a
        # study's binding.
        if isinstance(request, TaskRequest):
            check_study_binding(bound)
        meta, snapshots, grants, cutoffs = None, [], [], {}
        if isinstance(request, TaskRequest):
            from raqs.contracts import validate_execution

            validate_execution(request.initial_candidate, request.protocol)
            if request.revises:
                previous = self.store.task(request.revises)
                if previous["request"].get("kind", "research") != "research" or previous["state"] not in {"completed", "failed", "budget_exhausted", "cancelled"}:
                    raise Refusal("revision_source", "A study revises a finished research study")
            meta = self.datasets.metadata(request.dataset)
            check_windows(request.protocol, meta)
            from raqs.contracts import check_benchmark
            from raqs.slippage import check_tiers

            check_benchmark(request.protocol, meta)

            check_tiers(request.protocol, set((meta.get("attributes") or {}).get("fields", ())), meta["source"].get("index"))
            if request.round:
                self.improvement.admit(request, bound)
            else:
                strategies = [a for a in bound if a["asset"]["kind"] == "strategy"]
                # A study of one adopted, measured strategy works under the strategy's rules and timeline (§31).
                if len(strategies) == 1 and self.strategy_rules.measured(strategies[0]["id"]):
                    self.strategy_rules.admit(request, strategies[0]["id"])
            for ref in request.report_ids:
                self.store.artifact(ref)
        elif isinstance(request, LearningRequest):
            if "evolution" not in self.settings.enabled:
                raise Refusal("feature_closed", "evolution")
            self.improvement.guard_learning(request)
            for asset_id in request.new_asset_ids:
                check_identity(asset_id)
            if any(a["id"] in request.new_asset_ids for a in self.assets.list()):
                raise Refusal("asset_exists", "New learning identities must not already be installed")
            snapshots, grants, cutoffs = capture(self.store, self.datasets, request)
        resource_bindings = [binding.model_dump() for binding in getattr(request, "resources", ())]
        for snapshot in snapshots:
            resource_bindings.extend(dict(binding) for binding in snapshot.get("resources", []))
        seen_bindings = {(b["resource_id"], b.get("revision")) for b in resource_bindings}
        for report_id in getattr(request, "report_ids", ()):
            rows = self.store.db.execute(
                "SELECT resource_id,revision FROM resource_versions WHERE report_id=?", (report_id,)
            ).fetchall()
            for row in rows:
                pair = (row["resource_id"], row["revision"])
                if pair not in seen_bindings:
                    seen_bindings.add(pair)
                    resource_bindings.append(
                        {"resource_id": row["resource_id"], "revision": row["revision"], "sections": []}
                    )
            if not rows and isinstance(request, TaskRequest):
                from raqs.resources import check_web_report_temporal_fence

                check_web_report_temporal_fence(
                    self.store.artifact(report_id),
                    report_id,
                    request.protocol.search_end,
                    region=getattr(request.protocol, "region", "cn") or "cn",
                )
        for binding in resource_bindings:
            self.resources.describe(binding["resource_id"], binding["revision"])
            if isinstance(request, TaskRequest):
                from raqs.resources import check_web_resource_temporal_fence

                check_web_resource_temporal_fence(
                    self.resources,
                    binding["resource_id"],
                    binding["revision"],
                    request.protocol.search_end,
                    region=getattr(request.protocol, "region", "cn") or "cn",
                )
            if binding.get("sections") and binding.get("ranges") is None:
                # Grants freeze exact page ranges, so a later index rebuild cannot widen what this task may cite.
                binding["ranges"] = [
                    span
                    for section in binding["sections"]
                    for span in self.resources.spans(binding["resource_id"], binding["revision"], section)
                ]
        structures = (
            [a for a in bound if a["asset"]["kind"] == "structure"]
            if isinstance(request, TaskRequest)
            else []
        )
        if len(structures) > 1:
            raise Refusal("structure_binding", "Select one initial structure per task")
        if structures:
            plan = Plan.model_validate(structures[0]["asset"]["content"])
            available = {tool["name"] for tool in self.registry.catalog(request.kind)}
            if any(not set(step.tools) <= available for step in plan.steps):
                raise Refusal("plan_capability", "The bound structure requires unavailable tools")
        code_snapshot = preserve_source(self.store.root)
        task_id = self.store.create_task(request, runtime, task_id=task_id)
        experiences = []
        for snapshot in snapshots:
            trace = snapshot.pop("trace")
            trace_ref = self.store.put(
                {"source_task": snapshot["source_task"], "events": trace},
                kind="experience_trace",
                task_id=task_id,
            )
            experience_ref = self.store.put(
                {**snapshot, "trace_ref": trace_ref},
                kind="experience",
                task_id=task_id,
                refs=[trace_ref, *snapshot["source_artifacts"]],
            )
            experiences.append(
                {
                    "source_task": snapshot["source_task"],
                    "experience_ref": experience_ref,
                    "trace_ref": trace_ref,
                }
            )
        self.store.event(
            task_id,
            "admitted",
            {
                "bound_assets": bound,
                "plan_contract": "deliverables-v1",
                "dataset_sha256": meta["sha256"] if meta else None,
                "features": sorted(self.settings.enabled),
                **code_snapshot,
                "tool_catalog": self.registry.catalog(request.kind),
                "evidence_scope": evidence_scope,
                "experiences": experiences,
                "source_artifacts": grants,
                "source_datasets": cutoffs,
                "resource_bindings": resource_bindings,
            },
        )
        if structures:
            self.store.update_task(task_id, plan=plan.model_dump())
        if isinstance(request, TaskRequest) and request.round:
            self.improvement.bind(request.round, task_id)
        return task_id

    def evaluate(self, task_id: str, run_id: str):
        if "sealed_evaluation" not in self.settings.enabled:
            raise Refusal("feature_closed", "sealed_evaluation")
        from raqs.studies import replay_of

        if replay_of(self.store.task(task_id)):
            raise Refusal("replay_holdout", "A replay never looks at the holdout: it runs the study's search again for learning")
        # Improvement rounds search only; newer data after a version's research is what confirms it.
        if (self.store.task(task_id)["request"] or {}).get("round"):
            raise Refusal("round_holdout", "An improvement round never looks at the holdout; data after a version's research confirms it")
        import uuid

        from raqs.contracts import Candidate

        owner = "evaluation-" + uuid.uuid4().hex
        self.store.claim(task_id, owner, 240)
        try:
            task = self.store.task(task_id)
            if task["state"] != "completed":
                raise Refusal("candidate_unfrozen", "Finish and freeze search before final evaluation")
            row = self.store.db.execute(
                "SELECT * FROM runs WHERE id=? AND task_id=? AND split='search' AND purpose='backtest' AND status='completed'",
                (run_id, task_id),
            ).fetchone()
            if row is None:
                raise Refusal("candidate_missing", run_id)
            if (task["answer"] or {}).get("candidate_run") != run_id:
                raise Refusal("candidate_unfrozen", "Only the run nominated when search finished can use sealed acceptance")
            previous = self.store.artifact(row["artifact_id"], task_id=task_id)
            code_snapshot = preserve_source(self.store.root)
            if (
                previous["versions"]["source"] != code_snapshot["source_version"]
                or previous["versions"].get("source_bundle_sha256") != code_snapshot["source_bundle_sha256"]
            ):
                raise Refusal(
                    "evaluation_code_changed", "Re-run search under the current numerical implementation"
                )
            from raqs.research import effective_request
            from raqs.selection import geometric_alpha_spending

            request = effective_request(self.store, task_id)
            self.studies.require_unused_acceptance(task_id, request.protocol.accept_start, request.protocol.accept_end)
            budget = self.studies.require_holdout_budget(
                request.dataset,
                (request.protocol.accept_start, request.protocol.accept_end),
                exclude=task_id,
            )
            alpha_spending = geometric_alpha_spending(
                int(budget["m_holdout"]) + 1,
                alpha=0.05,
                delta=0.70,
                m_max=int(budget["m_max"]),
            )
            if request.auto_fields:
                raise Refusal(
                    "research_definition_required",
                    "Freeze the effective research definition before evaluation",
                )
            evaluated = self.engine.run(
                task_id,
                request.dataset,
                request.protocol,
                Candidate.model_validate_json(row["candidate"]),
                split="accept",
                source_run=run_id,
            )
            return {**evaluated, "alpha_spending": alpha_spending}
        finally:
            self.store.release(task_id, owner)

    def lineage(self, asset_id: str) -> dict:
        """How one asset evolved. A strategy's sources are every study on it, not only those that proposed something,
        each with where it was started and what came of it (raqs/strategies.py)."""
        from raqs.strategies import work

        found = self.assets.lineage(asset_id)
        # A candidate proposed with others to be adopted together (a pair, a package, a consolidation: §302–§304) names
        # them, so its history reads like a commit that changed several assets.
        joints = self.joints.of([item["id"] for item in found["candidates"]])
        for item in found["candidates"]:
            if joint := joints.get(item["id"]):
                others = [self.assets.proposal(other) for other in joint["members"]]
                item["together"] = {
                    "joint": joint["id"],
                    "kind": joint["kind"],
                    "with": [
                        {"proposal": other["id"], "asset_id": other["asset_id"], "name": other["body"]["asset"]["name"], "kind": other["body"]["asset"]["kind"], "version": digest(AssetContent.model_validate(other["body"]["asset"])), "state": other["state"]}
                        for other in others
                    ],
                }
        kinds = {item["asset"]["kind"] for item in found["versions"]} | {item["asset"]["kind"] for item in found["candidates"]}
        return {**found, "sources": work(self, asset_id)} if "strategy" in kinds else found

    def keep_separately(self, proposal_id: str, review_ref: str, name: str | None = None) -> dict:
        """The user keeps a strategy's next version as a strategy of its own: the reviewed candidate under a new
        identity, adopted at once and followed on its own; the strategy it improved keeps its version in use, and the
        next version stops waiting there. The review of the exact content carries over: it is the same candidate."""
        proposal = self.assets.proposal(proposal_id)
        asset = proposal["body"]["asset"]
        if asset["kind"] != "strategy" or proposal["parent"] is None or proposal["state"] != "draft":
            raise Refusal("separate_kind", "Only a waiting next version of a strategy can be kept as a separate strategy")
        review = self.store.artifact(review_ref, acceptance=True)
        if review.get("proposal_id") != proposal_id or review.get("passed") is not True:
            raise Refusal("review_missing", "A passed review of this candidate is required")
        original = self.assets.active(proposal["asset_id"])["asset"]["name"]
        named = (name or "").strip() or (asset["content"].get("name") if asset["content"].get("name") not in (None, original) else f"{original} (separate)")
        separate = self.assets.propose(
            proposal["task_id"],
            "strategy-" + digest({"separate": proposal_id})[:12],
            AssetContent.model_validate({**asset, "name": named}),
            proposal["refs"],
            f"{proposal['body']['rationale']} Kept as a strategy of its own beside \"{original}\", which keeps its version in use.",
            parent_version=None,
        )
        receipt = self.assets.record_review(separate["proposal_id"], review["reviewer"], review["findings"], True)
        decided = self.assets.decide(separate["proposal_id"], receipt, approve=True)
        self.assets.supersede(proposal_id, separate["proposal_id"])
        return {**decided, "asset_id": separate["asset_id"]}

    def publish_build(self, build_id: str, asset_id: str, asset: AssetContent, record: dict, rationale: str, *, parent_version: str | None, basis: dict, mounts: list[str], playbook: str | None, role: dict | None, reviewer: str, findings: list[dict], mounts_remove: tuple[str, ...] | list[str] = ()) -> dict:
        from raqs.builds import publish

        return publish(self, build_id, asset_id, asset, record, rationale, parent_version=parent_version, basis=basis, mounts=mounts, playbook=playbook, role=role, reviewer=reviewer, findings=findings, mounts_remove=mounts_remove)

    def decide(
        self,
        proposal_id: str,
        review_ref: str,
        approve: bool,
        mount_on: tuple[str, ...] = (),
        reason: str = "",
        grant: tuple[str, ...] | None = None,
        expected_source_epochs: dict[str, int] | None = None,
    ) -> dict:
        """The user's decision on a candidate. Adopting a new skill can place it on chosen agents in the same act; the
        places are checked first, so a refused place leaves the candidate undecided. Adopting an agent grants the
        capabilities the user ticked (`grant`, all it asks for when not given). Declining keeps the user's reason;
        declining one of a joint declines all of it, and one is adopted only with the others (§40.7, §302). A package
        revised in shadow is not offered."""
        from raqs.memory import ensure_tables as ensure_memory_tables

        ensure_memory_tables(self.store)
        joint = self.joints.joint(proposal_id)
        members = joint["members"] if joint else []
        if approve and joint and joint.get("shadow"):
            raise Refusal("decision_shadow", "This package was learned in shadow, to measure package revision; it is not offered")
        if approve and joint and joint["kind"] == "revision" and not self.joints.judged(proposal_id):
            raise Refusal("decision_unjudged", "This package is still being checked: it is offered once it has run on work its revision did not read")
        if approve and any(self.assets.proposal(other)["state"] == "draft" for other in members):
            raise Refusal("decision_joint", "This change works only together with its pair on the other layer: adopt both together" if joint["kind"] == "pair" else "This change was revised together with the rest of its package: adopt them together")
        with self.store.transaction():
            if grant is not None:
                proposal_id, review_ref = self._granted(proposal_id, review_ref, approve, grant)
            decided = self._decide(proposal_id, review_ref, approve, mount_on, reason, expected_source_epochs=expected_source_epochs)
            if not approve:
                for other in members:
                    self.assets.decline_with(other, proposal_id, reason)
        if approve and self.assets.proposal(proposal_id)["body"]["asset"]["kind"] == "memory_entry":
            self.memory._sync_index()
        return decided

    def _granted(self, proposal_id: str, review_ref: str, approve: bool, grant: tuple[str, ...]) -> tuple[str, str]:
        """An agent adopted with fewer capabilities than it asked for is a candidate of its own: proposed from the same
        evidence, replacing the one asked for, with the user's grant as its receipt beside the platform's review of the
        one asked for. Granting less can only take power away, so that review still bears on it."""
        proposal = self.assets.proposal(proposal_id)
        asset, body = proposal["body"]["asset"], proposal["body"]
        asked = list(asset["content"].get("capabilities", []))
        if not approve or asset["kind"] != "agent":
            raise Refusal("decision_grant", "Capabilities are granted when adopting an agent")
        beyond = [item for item in grant if item not in asked]
        if beyond:
            raise Refusal("decision_grant", f"It did not ask for {', '.join(beyond)}")
        if set(grant) == set(asked):
            return proposal_id, review_ref
        earlier = self.store.artifact(review_ref, acceptance=True)
        if earlier.get("proposal_id") != proposal_id or earlier.get("candidate_version") != digest(AssetContent.model_validate(asset)):
            raise Refusal("review_missing", "A separate exact-candidate review receipt is required")
        if earlier.get("passed") is False:
            raise Refusal("review_failed", "The review did not pass this candidate")
        self.assets.check_review_trial(proposal, earlier)
        narrowed = {**asset, "content": {**asset["content"], "capabilities": [item for item in asked if item in grant]}}
        made = self.assets.propose(
            proposal["task_id"],
            proposal["asset_id"],
            AssetContent.model_validate(narrowed),
            proposal["refs"],
            body["rationale"],
            parent_version=proposal["parent"],
            distinct_from=body.get("distinct_from"),
            placement=body.get("placement"),
            playbook=body.get("playbook"),
            role=body.get("role"),
            build_basis=body.get("build_basis"),
            build_mounts=body.get("build_mounts"),
            build_mounts_remove=body.get("build_mounts_remove", ()),
        )
        self.assets.supersede(proposal_id, made["proposal_id"])
        # The narrower candidate keeps the pair the one asked for was in: they are adopted and taken back together.
        self.joints.carry(proposal_id, made["proposal_id"])
        withheld = [item for item in asked if item not in grant]
        # What the platform's own review said of the candidate as asked, whatever receipt the decision came with: the user
        # may adopt one the platform did not pass, on a receipt of their own.
        platform = next((event["body"] for event in reversed(self.store.events(proposal_id)) if event["kind"] == "proposal_review" and event["body"].get("reviewer") != "the user"), None)
        said = "no review by the platform" if platform is None else "the platform's review of the candidate as asked passed it" if platform.get("passed") else "the platform's review of the candidate as asked did not pass it, and the user adopted it anyway"
        receipt = self.assets.record_review(
            made["proposal_id"],
            "the user",
            [{"aspect": "decision", "verdict": "adopted with fewer capabilities", "reasons": f"Adopted without {', '.join(withheld)}, which the user did not grant; {said}."}, *((platform or {}).get("findings") or [])],
            True,
        )
        return made["proposal_id"], receipt

    def _decide(
        self,
        proposal_id: str,
        review_ref: str,
        approve: bool,
        mount_on: tuple[str, ...],
        reason: str = "",
        *,
        expected_source_epochs: dict[str, int] | None = None,
    ) -> dict:
        from raqs.capabilities.learning import member_owns
        from raqs.contracts import PackageRevision
        from raqs.organization import Role, current, mount, place, set_role

        proposal = self.assets.proposal(proposal_id)
        asset = proposal["body"]["asset"]
        if approve and asset["kind"] in ("memory_entry", "usercard"):
            self.memory.verify_backfill_proposal_fence(proposal, expected_source_epochs=expected_source_epochs)
            self.memory.verify_proposal_not_withdrawn(proposal)
        if approve and proposal["parent"] is not None:
            joint = self.joints.joint(proposal_id)
            study = joint["id"].removeprefix("revision:") if joint and joint["kind"] == "revision" else proposal["task_id"]
            source = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (study,)).fetchone()
            package = json.loads(source["request"]).get("package") if source else None
            if package and package.get("kind", "member") == "member" and not member_owns(self, PackageRevision.model_validate(package), proposal["asset_id"], asset["kind"], asset["content"]):
                raise Refusal("package_shared", "The asset now requires shared review. Keep this draft and take the change through consolidation.")
        if mount_on:
            if not approve or proposal["parent"] is not None or asset["kind"] != "skill":
                raise Refusal("decision_mount", "Only a new skill being adopted is placed on agents when deciding")
            tree, _ = current(self.assets)
            missing = [node for node in mount_on if node not in tree.nodes]
            if missing:
                raise Refusal("decision_mount", f"Not in the organization: {', '.join(missing)}")
        if reason and approve:
            raise Refusal("decision_reason", "A reason is given when declining")
        decided = self.assets.decide(proposal_id, review_ref, approve=approve, reason=reason)
        if asset["kind"] in ("memory_entry", "usercard"):
            receipt_id = self.memory.sync_backfill_proposal_decision(proposal, approve=approve, version=decided.get("version"))
            if receipt_id is not None:
                decided = {**decided, "receipt_id": receipt_id}
        if approve and mount_on:
            mount(self.assets, {node: [proposal["asset_id"]] for node in mount_on}, {}, f"Mounted {asset['name']} on adopting it", scope=frozenset([proposal["asset_id"]]))
        role = Role.model_validate(proposal["body"]["role"]) if proposal["body"].get("role") else None
        # A member learning proposed joins under the agent whose work it takes, with its skills and role, in one change.
        if approve and asset["kind"] == "agent" and proposal["body"].get("placement"):
            place(self.assets, proposal["asset_id"], proposal["body"]["placement"], role, f"{asset['name']} joined as a member, adopted from learning", source=proposal["task_id"])
        # An agent build's role goes on the agent's node with the definition, as its Playbook goes with it.
        elif approve and role and proposal["body"].get("build_basis") is None:
            set_role(self.assets, proposal["asset_id"], role, f"The role {asset['name']} was built with", source=proposal["task_id"])
        return decided

    def decide_together(self, decisions: list[dict]) -> dict:
        """The user's grouped adoption: every candidate and its placement commits, or none does. Grouping is an
        operator choice, not evidence that the candidates' combined effect was measured."""
        from raqs.memory import ensure_tables as ensure_memory_tables

        ensure_memory_tables(self.store)
        if not decisions or len(decisions) > 20:
            raise Refusal("decision_group", "Choose between 1 and 20 candidates")
        with self.store.transaction():
            # An agent adopted with fewer capabilities than it asked for becomes its narrower candidate first, which keeps
            # the pair it was in (§49.13).
            decisions = [
                {**item, **dict(zip(("proposal_id", "review_ref"), self._granted(item["proposal_id"], item["review_ref"], True, tuple(item["grant"]))))} if item.get("grant") is not None else item
                for item in decisions
            ]
            proposals = {item["proposal_id"]: self.assets.proposal(item["proposal_id"]) for item in decisions}
            if len(proposals) != len(decisions) or len({p["asset_id"] for p in proposals.values()}) != len(decisions):
                raise Refusal("decision_group", "Choose one candidate per asset, without duplicates")
            joints = self.joints.of(list(proposals))
            if len({p["task_id"] for p in proposals.values()}) != 1 and not all(item in joints and set(joints[item]["members"]) <= set(proposals) for item in proposals):
                raise Refusal("decision_group", "Grouped candidates must come from the same learning work, or be one joint")
            if any(joint.get("shadow") for joint in joints.values()):
                raise Refusal("decision_shadow", "A package learned in shadow, to measure package revision, is not offered")
            if any(joint["kind"] == "revision" and not self.joints.judged(item) for item, joint in joints.items()):
                raise Refusal("decision_unjudged", "A package is offered once it has run on work its revision did not read; it is still being checked")
            missing = [other for joint in joints.values() for other in joint["members"] if other not in proposals and self.assets.proposal(other)["state"] == "draft"]
            if missing:
                raise Refusal("decision_joint", "Joint candidates are adopted together: choose all of them")
            ordered = sorted(decisions, key=lambda item: proposals[item["proposal_id"]]["body"]["asset"]["kind"] != "organization")
            results = [
                self._decide(
                    item["proposal_id"],
                    item["review_ref"],
                    True,
                    tuple(item.get("mount_on", ())),
                    expected_source_epochs=item.get("expected_source_epochs"),
                )
                for item in ordered
            ]
            has_memory = any(p["body"]["asset"]["kind"] == "memory_entry" for p in proposals.values())
        if has_memory:
            self.memory._sync_index()
        return {"decisions": results}

    def retire(self, asset_id: str, reason: str) -> dict:
        """Retire an active asset. Refuses retiring the UserCard wholesale (individual lines withdraw via
        `memory.forget`), and keeps the backfill provenance ledger & retrieval index synchronized for `memory_entry`."""
        from raqs.assets import USERCARD
        from raqs.memory import ensure_tables as ensure_memory_tables
        from raqs.memory_ledger import _hmac_hex, _workspace_hmac_key

        if asset_id == USERCARD:
            raise Refusal("memory_scope", "UserCard cannot be retired whole; withdraw individual lines through memory forget")
        ensure_memory_tables(self.store)
        is_memory = False
        with self.store.transaction():
            active = self.assets.active(asset_id)
            is_memory = active["asset"]["kind"] == "memory_entry"
            self.assets.retire(asset_id, reason)
            if is_memory:
                content = active["asset"].get("content") or {}
                text_norm = " ".join(str(content.get("text") or "").split()).lower()
                reader = content.get("reader") or {}
                key = _workspace_hmac_key(self.store)
                text_hmac = _hmac_hex(key, "text", text_norm) if text_norm else ""
                self.memory._backfill_ledger_mark_withdrawn(asset_id)
                self.memory._record_withdrawal(
                    asset_id,
                    "*",
                    "retired",
                    version=active["version"],
                    granularity="entity",
                    text_hmac=text_hmac,
                    scope=str(reader.get("scope") or ""),
                    owner=str(reader.get("owner") or ""),
                )
                self.memory._record_constituent_withdrawals(
                    asset_id,
                    content,
                    "retired",
                    version=active["version"],
                    granularity="entity",
                )
        if is_memory:
            self.memory._purge_index(asset_id)
        return self.assets.history(asset_id)

    def rollback(self, asset_id: str, version: str, reason: str, *, plugin_use_upstream=False, plugin_resolution=None) -> list[str]:
        """Put an earlier version back. When the version in use came from one of a joint pair, its pair goes back with
        it while it is still the version adopted with it; otherwise it is named and left as it is. Returns the assets
        rolled back."""
        from raqs.memory import ensure_tables as ensure_memory_tables
        from raqs.memory_ledger import _hmac_hex, _workspace_hmac_key

        if plugin_use_upstream or plugin_resolution is not None:
            restored = self.assets.rollback(asset_id, version, reason, plugin_use_upstream=plugin_use_upstream, plugin_resolution=plugin_resolution)
            self.memory._sync_index()
            return restored
        ensure_memory_tables(self.store)
        try:
            current = self.assets.active(asset_id)["version"]
        except Refusal as error:
            # A retired asset comes back on its own.
            if error.code != "asset_missing":
                raise
            current = None
        found = self.store.db.execute("SELECT id FROM proposals WHERE asset_id=? AND state='adopted' ORDER BY created DESC", (asset_id,)).fetchall() if current else []
        mine = next((row[0] for row in found if digest(self.assets.proposal(row[0])["body"]["asset"]) == current), None)
        # Undoing the change an adopted proposal just made, back to the version before it, takes that change back, so it
        # is on record as taken back for the next learning of its problem. A member's joining is the organization
        # version its adoption wrote: undone, the member is retired with it, since an agent with no place in the tree
        # joins under the root (G2-direct on r44: undoing "Data Auditor joined" left it there, without its role).
        written = self._written_by(asset_id, current, version) if current else None
        if written:
            return self.take_back(written, f"Undone with the version it wrote: {reason}")
        joint = self.joints.joint(mine) if mine else None
        members, together = (joint["members"], "its pair" if joint["kind"] == "pair" else "its package") if joint else ([], "")
        done = [asset_id]
        has_memory = False
        retired_memory_ids: list[str] = []
        with self.store.transaction():
            self.memory.validate_version_activation(asset_id, version)
            restored = self.assets.rollback(asset_id, version, reason)
            if restored:
                done = restored
            try:
                if self.assets.active(asset_id)["asset"]["kind"] == "memory_entry":
                    has_memory = True
            except Refusal:
                pass
            for partner in members:
                if (pair := self.assets.proposal(partner))["state"] != "adopted":
                    continue
                other = pair["asset_id"]
                other_kind = pair["body"]["asset"]["kind"]
                try:
                    still = self.assets.active(other)["version"] == digest(AssetContent.model_validate(pair["body"]["asset"]))
                except Refusal:
                    still = False
                if still and pair["parent"]:
                    self.memory.validate_version_activation(other, pair["parent"])
                    self.assets.rollback(other, pair["parent"], f"Rolled back with {together} {asset_id}: {reason}")
                    done.append(other)
                    if other_kind == "memory_entry":
                        has_memory = True
                elif still:
                    try:
                        active_other = self.assets.active(other)
                    except Refusal:
                        active_other = None
                    self.assets.retire(other, f"Retired with {together} {asset_id}: {reason}")
                    if other_kind == "memory_entry":
                        self.memory._backfill_ledger_mark_withdrawn(other)
                        if active_other is not None:
                            other_content = active_other["asset"].get("content") or {}
                            other_text_norm = " ".join(str(other_content.get("text") or "").split()).lower()
                            other_reader = other_content.get("reader") or {}
                            key = _workspace_hmac_key(self.store)
                            other_hmac = _hmac_hex(key, "text", other_text_norm) if other_text_norm else ""
                            self.memory._record_withdrawal(
                                other,
                                "*",
                                "retired_with_joint",
                                version=active_other["version"],
                                granularity="entity",
                                text_hmac=other_hmac,
                                scope=str(other_reader.get("scope") or ""),
                                owner=str(other_reader.get("owner") or ""),
                            )
                            self.memory._record_constituent_withdrawals(
                                other,
                                other_content,
                                "retired_with_joint",
                                version=active_other["version"],
                                granularity="entity",
                            )
                        retired_memory_ids.append(other)
                    done.append(other)
                else:
                    self.store.event("operator", "joint_left", {"id": other, "with": asset_id, "reason": "It changed since they were adopted together"})
        for mem_id in retired_memory_ids:
            self.memory._purge_index(mem_id)
        if has_memory:
            self.memory._sync_index()
        return done

    def _written_by(self, asset_id: str, current: str, version: str) -> str | None:
        """The adopted proposal, not yet taken back, whose adoption made `current` of `asset_id` out of `version`: its own
        candidate, or the organization version a member's adoption wrote when it joined."""
        row = self.store.db.execute("SELECT parent FROM assets WHERE id=? AND version=?", (asset_id, current)).fetchone()
        if row is None or row["parent"] != version:
            return None
        adopted = {item["id"]: item for item in self.assets.proposals("adopted")}
        live = [key for key, item in adopted.items() if "taken_back" not in item and item.get("review") is not None]
        direct = [key for key in live if adopted[key]["asset_id"] == asset_id and adopted[key]["candidate_version"] == current]
        if direct:
            return direct[0]
        from raqs.organization import ASSET_ID

        if asset_id != ASSET_ID:
            return None
        made = next((event["body"] for event in reversed(self.store.events("operator", ("asset_activate",))) if event["body"].get("id") == asset_id and event["body"].get("version") == current), None)
        source = (made or {}).get("source")
        return next((key for key in live if adopted[key]["asset"]["kind"] == "agent" and adopted[key].get("placement") and self.assets.proposal(key)["task_id"] == source), None) if source else None

    def take_back(self, proposal_id: str, reason: str) -> list[str]:
        """Take one adopted change back on the version in use, leaving later changes (platform design §44.4). One of a
        joint goes back with the others, or none does. Returns the assets taken back."""
        from raqs.memory import ensure_tables as ensure_memory_tables

        ensure_memory_tables(self.store)
        joint = self.joints.joint(proposal_id)
        members, together = (joint["members"], "its pair" if joint["kind"] == "pair" else "its package") if joint else ([], "")
        purged_memory_ids: list[str] = []
        with self.store.transaction():
            primary = self.assets.proposal(proposal_id)
            if primary.get("parent") and primary["body"]["asset"]["kind"] in ("memory_entry", "usercard"):
                self.memory.validate_version_activation(primary["asset_id"], primary["parent"])
            done = self.assets.take_back(proposal_id, reason)
            if primary["body"]["asset"]["kind"] in ("memory_entry", "usercard"):
                self.memory.sync_backfill_proposal_take_back(primary)
            has_memory = primary["body"]["asset"]["kind"] == "memory_entry"
            if primary["body"]["asset"]["kind"] == "memory_entry" and primary.get("parent") is None:
                purged_memory_ids.append(primary["asset_id"])
            self._retrospective(proposal_id, reason)
            adopted = {item["id"]: item for item in self.assets.proposals("adopted")} if members else {}
            for partner in members:
                if partner in adopted and "taken_back" not in adopted[partner]:
                    partner_prop = self.assets.proposal(partner)
                    if partner_prop.get("parent") and partner_prop["body"]["asset"]["kind"] in ("memory_entry", "usercard"):
                        self.memory.validate_version_activation(partner_prop["asset_id"], partner_prop["parent"])
                    done += self.assets.take_back(partner, f"Taken back with {together}: {reason}")
                    if partner_prop["body"]["asset"]["kind"] in ("memory_entry", "usercard"):
                        self.memory.sync_backfill_proposal_take_back(partner_prop)
                    if partner_prop["body"]["asset"]["kind"] == "memory_entry":
                        has_memory = True
                        if partner_prop.get("parent") is None:
                            purged_memory_ids.append(partner_prop["asset_id"])
                    self._retrospective(partner, f"Taken back with {together}: {reason}")
        for mem_id in purged_memory_ids:
            self.memory._purge_index(mem_id)
        if has_memory:
            self.memory._sync_index()
        return done

    def _retrospective(self, proposal_id: str, reason: str) -> None:
        """Which checks let a change through that the user later took back (platform design §49.19, RSI A10): its
        reviews with their reviewers, its replays by role and status, and whether it was adopted against the platform's
        own review. Kept with the change, for the next learning of the same problem and for measuring the gates."""
        # A candidate adopted in place of another (a narrower grant, a revision) was let through by that one's checks too.
        replaced = [row[0] for row in self.store.db.execute("SELECT task_id FROM events WHERE kind='proposal_superseded' AND json_extract(body, '$.by')=?", (proposal_id,))]
        reviews = [event["body"] for key in (*replaced, proposal_id) for event in self.store.events(key) if event["kind"] == "proposal_review"]
        platform = [review for review in reviews if review.get("reviewer") != "the user"]
        self.store.event(
            proposal_id,
            "proposal_retrospective",
            {
                "reason": reason.strip()[:600],
                "reviews": [{"reviewer": review.get("reviewer"), "passed": review.get("passed")} for review in reviews],
                "replays": [{"role": replay.get("role"), "status": replay.get("status")} for replay in self.replays.of(proposal_id)],
                "against_review": bool(platform) and platform[-1].get("passed") is False,
            },
        )

    def extract_filing(
        self,
        *,
        resource_id: str,
        instrument: str,
        fiscal_period: str,
        report_type: str,
        revision_id: str,
        announced_at: str,
        effective_at: str,
        revision: str | None = None,
        supersedes: str | None = None,
        trading_dates: list[str] | tuple[str, ...] = (),
        region: str = "cn",
        clock: dict | None = None,
        extraction_mode: str = "deterministic_numeric_table",
        window_start: str | None = None,
        decision_time_utc: str | None = None,
        model_knowledge_cutoff: str | None = None,
        lexicon: dict[str, tuple[str, ...]] | None = None,
        resource_bindings: list[dict] | None = None,
    ) -> dict:
        """Production entrypoint for deterministic unstructured filing extraction."""
        from datetime import datetime, timezone

        from raqs.filing_alpha import _read_full_section, extract_filing_from_resource

        result = extract_filing_from_resource(
            self,
            resource_id=resource_id,
            instrument=instrument,
            fiscal_period=fiscal_period,
            report_type=report_type,
            revision_id=revision_id,
            announced_at=announced_at,
            effective_at=effective_at,
            revision=revision,
            supersedes=supersedes,
            trading_dates=trading_dates,
            region=region,
            clock=clock,
            extraction_mode=extraction_mode,
            window_start=window_start,
            model_knowledge_cutoff=model_knowledge_cutoff,
            lexicon=lexicon,
            resource_bindings=resource_bindings,
        )
        metrics = result.get("metrics") or {}
        policy = result.get("policy") or {}

        def _parse_utc(raw_val) -> datetime | None:
            if not raw_val:
                return None
            try:
                dt = datetime.fromisoformat(str(raw_val).strip().replace("Z", "+00:00"))
                return dt.astimezone(timezone.utc) if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
            except ValueError:
                return None

        ann_dt = _parse_utc(result.get("announced_at"))
        eff_dt = _parse_utc(result.get("effective_at"))
        avail_dt = _parse_utc(result.get("available_at"))
        pit_eligible_flag = bool(
            ann_dt is not None
            and eff_dt is not None
            and avail_dt is not None
            and ann_dt <= avail_dt
            and policy.get("extraction_mode") != "llm_unbounded"
        )
        # Non-tautological PIT guard (W3-RQ-Q05 / W3-RQ2-P0-03): evaluate `available_at` strictly against an
        # authoritative timezone-aware decision cutoff AND always include a filing-level PIT record even when
        # `metrics == {}` (narrative-only filings must never vacuously pass `pass_no_veto`).
        if decision_time_utc is not None:
            raw_cutoff = str(decision_time_utc).strip()
            if len(raw_cutoff) == 10 and raw_cutoff[4:5] == "-" and raw_cutoff[7:8] == "-":
                from raqs.universe import decision_time as _pit_decision_time

                pit_boundary = _pit_decision_time(raw_cutoff, region, "close", clock).astimezone(timezone.utc).isoformat()
            else:
                pit_boundary = raw_cutoff
        else:
            pit_boundary = datetime.now(timezone.utc).isoformat()
        pit_records = [
            {
                "field": fname,
                "pit_eligible": pit_eligible_flag,
                "available_at": result["available_at"],
                "announced_at": result.get("announced_at"),
                "effective_at": result.get("effective_at"),
            }
            for fname in metrics
        ] or [
            {
                "field": "__filing__",
                "pit_eligible": pit_eligible_flag,
                "available_at": result["available_at"],
                "announced_at": result.get("announced_at"),
                "effective_at": result.get("effective_at"),
            }
        ]
        pit_guard = self.verify_pit_no_lookahead(pit_boundary, pit_records)
        result["pit_decision_time_utc"] = pit_boundary
        evidence_texts: dict[str, str] = {}
        citations: list[dict] = []
        section_cache: dict[str, str] = {}
        for rec in metrics.values():
            sec = rec.get("section")
            cit = rec.get("citation")
            if sec and cit:
                if sec not in section_cache:
                    section_cache[sec] = str(
                        _read_full_section(self.resources, result["resource_id"], result["revision"], sec).get("text")
                        or ""
                    )
                evidence_texts[cit] = section_cache[sec]
                citations.append({"ref": cit, "verbatim_quote": str(rec.get("verbatim_quote") or "")})
        candidate_summary = "\n".join(str(rec.get("verbatim_quote") or "") for rec in metrics.values())
        cit_guard = self.verify_citation_memory(candidate_summary, evidence_texts, citations=citations)
        result["verifiers"] = {"pit_no_lookahead": pit_guard, "citation_memory": cit_guard}
        return result

    def run_filing_alpha_study(self, **kwargs) -> dict:
        """Production entrypoint for 3-arm filing Alpha incremental study + negative control."""
        from raqs.filing_alpha import run_filing_alpha_three_arm_study

        return run_filing_alpha_three_arm_study(self, **kwargs)

    def reconcile_subledger(self, kind: str, receipt: dict, **kwargs) -> dict:
        """Production entrypoint for independent sub-ledger reconciliation + OS-sandboxed conservation verifier."""
        from raqs.subledgers import (
            CONSERVATION_TOL,
            reconcile_futures_overlay_ledger,
            reconcile_index_enhanced,
            reconcile_long_short_ledger,
        )

        if kind == "index_enhanced":
            rec = reconcile_index_enhanced(receipt, **kwargs)
            residuals = {"max_benchmark_weight_sum_err": rec["max_benchmark_weight_sum_err"]}
            verifier_payload = {"residuals": residuals, "tolerance": float(kwargs.get("tol", 1e-4))}
        elif kind == "borrowable_long_short":
            rec = reconcile_long_short_ledger(receipt, **kwargs)
            residuals = {
                k: rec[k]
                for k in (
                    "max_cash_residual",
                    "max_long_position_residual",
                    "max_short_position_residual",
                    "max_trading_fee_residual",
                    "max_borrow_fee_residual",
                    "max_equity_residual",
                )
            }
            verifier_payload = {"residuals": residuals, "tolerance": float(kwargs.get("tol", CONSERVATION_TOL))}
        elif kind == "index_futures_overlay":
            rec = reconcile_futures_overlay_ledger(receipt, **kwargs)
            residuals = {
                k: rec[k]
                for k in (
                    "max_equity_cash_residual",
                    "max_equity_position_residual",
                    "max_futures_cash_residual",
                    "max_futures_position_residual",
                    "max_mtm_residual",
                    "max_fee_residual",
                    "max_combined_nav_residual",
                )
            }
            verifier_payload = {
                "residuals": residuals,
                "tolerance": float(kwargs.get("tol", CONSERVATION_TOL)),
                "t_plus_1_violations": int(rec["t_plus_1_violations"]),
                "fractional_contract_violations": int(rec["fractional_contract_violations"]),
            }
        else:
            raise Refusal("subledger_kind", f"Unsupported subledger reconciliation kind '{kind}'")

        guard = self.verifiers.run("verifier-accounting-conservation", verifier_payload)
        return {
            **rec,
            "verifier": guard,
            "passed": bool(rec["passed"]) and guard["verdict"] == "pass_no_veto",
        }

    def verify_pit_no_lookahead(self, decision_time_utc: str, records: list[dict]) -> dict:
        """Production fail-closed mount for `verifier-pit-no-lookahead` (C4-TDD-RSI-05)."""
        from raqs.verifiers import apply_negative_guardrail

        guard = self.verifiers.run(
            "verifier-pit-no-lookahead",
            {"decision_time_utc": decision_time_utc, "records": list(records)},
        )
        verdict = apply_negative_guardrail("accepted", [guard])
        if verdict["guardrail_triggered"]:
            raise Refusal(
                "verifier_pit_veto",
                "; ".join(verdict["reasons"]) or f"PIT verifier blocked ({guard.get('verdict')})",
            )
        return guard

    def verify_citation_memory(
        self,
        candidate_output: str,
        evidence_texts: dict[str, str],
        *,
        citations: list[dict] = (),
        withdrawn_memory_tokens: list[str] = (),
    ) -> dict:
        """Production fail-closed mount for `verifier-citation-memory` (C4-TDD-RSI-05)."""
        from raqs.verifiers import apply_negative_guardrail

        guard = self.verifiers.run(
            "verifier-citation-memory",
            {
                "candidate_output": str(candidate_output),
                "evidence_texts": dict(evidence_texts),
                "citations": list(citations),
                "withdrawn_memory_tokens": list(withdrawn_memory_tokens),
            },
        )
        verdict = apply_negative_guardrail("accepted", [guard])
        if verdict["guardrail_triggered"]:
            raise Refusal(
                "verifier_citation_memory_veto",
                "; ".join(verdict["reasons"]) or f"Citation/memory verifier blocked ({guard.get('verdict')})",
            )
        return guard

    def close(self):
        self.store.close()
