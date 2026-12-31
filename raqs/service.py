"""The engine's only boundary to the agent plane: HTTP over a private Unix socket.

Every capability call names its scope. Workspace calls act on the user's local workspace; study calls run inside
one admitted study and are idempotent per call id. The socket file is owner-only; nothing listens on a port.
"""

from __future__ import annotations

import logging
import os
import signal
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Literal

from fastapi import BackgroundTasks, FastAPI, File, Form, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import Field, ValidationError

from raqs.app import App
from raqs.context import WorkspaceContext
from raqs.contracts import AssetContent, Refusal, Settings, Value
from raqs.memory import MemoryEntry
from raqs.model_budgets import CallAdmission, ModelLimits, Settlement
from raqs.outcomes import Outcome
from raqs.outputs import OutputSpec
from raqs.projects import ProjectSpec
from raqs.provenance import source_version
from raqs.replays import Replay
from raqs.work_facts import WorkFact

log = logging.getLogger(__name__)


class Scope(Value):
    kind: Literal["workspace", "study"]
    study_id: str | None = None
    # The project of the calling conversation, set by the host.
    project_id: str | None = None


class ModelCallBudget(Value):
    call: CallAdmission
    limits: ModelLimits = Field(default_factory=ModelLimits)


class Call(Value):
    name: str = Field(min_length=1, max_length=100)
    arguments: dict = {}
    scope: Scope
    call_id: str = Field(min_length=1, max_length=300)
    origin: dict = {}
    # A data connector's key for this call alone (§190), by connector: held in the call's context, never recorded.
    secrets: dict[str, str] = Field(default={}, repr=False)
    # Per-attempt request token so overlapping/replayed call_ids never clobber or poison each other (W3-RQ9-P1-05).
    request_token: str | None = Field(default=None, max_length=120)


class Cancel(Value):
    call_id: str = Field(min_length=1, max_length=300)
    request_token: str | None = Field(default=None, max_length=120)


class EvidenceIdentities(Value):
    references: list[str]
    scope: Scope


class StudyCreate(Value):
    request: dict
    runtime: dict
    study_id: str | None = Field(default=None, pattern=r"^study-[A-Za-z0-9_-]{6,80}$")
    title: str | None = Field(default=None, max_length=120)
    project: str | None = None
    conversation: str | None = None


class StudyReplay(Value):
    runtime: dict
    replay_id: str | None = Field(default=None, pattern=r"^study-[A-Za-z0-9_-]{6,80}$")


class ProjectLink(Value):
    kind: Literal["study", "resource", "dataset"]
    ref: str = Field(min_length=1)


class ProjectFolder(Value):
    action: Literal["create", "rename", "delete"]
    path: str = Field(min_length=1, max_length=300)
    to: str | None = Field(default=None, min_length=1, max_length=300)


class ProjectPlacement(Value):
    kind: Literal["conversation", "resource", "study", "output", "file", "strategy"]
    ref: str = Field(min_length=1, max_length=500)
    folder: str | None = Field(default=None, min_length=1, max_length=300)


class ProjectArchive(Value):
    archived: bool


class OutputSync(Value):
    # A conversation's outputs as its records stand now (platform design §46); the ones it no longer names are kept,
    # labelled taken back when `taken_back` holds their unit, entry or request, else replaced (§58.11).
    # `released`: the conversation is being removed, and what it still names stays, marked as from a removed one.
    conversation: str = Field(min_length=1, max_length=40)
    project: str | None = None
    outputs: tuple[OutputSpec, ...] = Field(max_length=2000)
    released: bool = False
    taken_back: dict = Field(default_factory=dict)


class OutputPublish(Value):
    conversation: str
    project: str | None = None
    request: str = Field(min_length=1, max_length=400)
    output: OutputSpec


class OutputAttachmentQuery(Value):
    ref: str = Field(min_length=1, max_length=500)


class OutputBodyVersion(Value):
    path: str = Field(min_length=1, max_length=4096)
    sha256: str = Field(pattern="^[a-f0-9]{64}$")


class OutputBodyVersions(Value):
    versions: list[OutputBodyVersion] = Field(max_length=5000)


class OutputPin(Value):
    pinned: bool


class StudyReport(Value):
    """A study's report in its reader's words: the conclusion first, then what supports and limits it."""

    title: str | None = Field(default=None, max_length=120)
    verdict: str = Field(min_length=1, max_length=800)
    findings: list[str] = Field(min_length=1, max_length=8)
    limitations: list[str] = Field(default=[], max_length=8)
    next_steps: list[str] = Field(default=[], max_length=6)


class MemoryForget(Value):
    scopes: list[tuple[str, str]]


class MemoryRescope(Value):
    """The Memory Maintainer's change of who reads an entry (platform design §49.9); evidence is entry ids and
    `event-<id>` references."""

    scope: Literal["organization", "project", "agent", "subtree", "user"]
    owner: str = Field(default="", max_length=120)
    reason: str = Field(min_length=1, max_length=600)
    evidence: list[str] = Field(default_factory=list, max_length=20)
    dry_run: bool = False


class MemoryMerge(Value):
    entries: list[str] = Field(min_length=2, max_length=10)
    scope: Literal["organization", "project", "agent", "subtree", "user"]
    owner: str = Field(default="", max_length=120)
    text: str | None = Field(default=None, max_length=500)
    reason: str = Field(min_length=1, max_length=600)
    expected_versions: dict[str, str] | None = None
    # The Maintainer in shadow (platform design §61.7): checked, not written.
    dry_run: bool = False


class MemoryConflict(Value):
    first: str
    second: str
    note: str = Field(min_length=1, max_length=300)
    dry_run: bool = False


class MemoryRetire(Value):
    reason: str = Field(min_length=1, max_length=600)
    evidence: list[str] = Field(default_factory=list, max_length=20)
    dry_run: bool = False


class MemoryHandled(Value):
    events: list[int] = Field(min_length=1, max_length=50)
    outcome: str = Field(min_length=1, max_length=600)


class MemoryReach(Value):
    """An entry that did not reach an agent that needed it, as learning's diagnosis found (stage 5 sends these)."""

    entry: str
    node: str = Field(min_length=1, max_length=120)
    root: str = Field(default="", max_length=200)
    note: str = Field(default="", max_length=600)



class SimilarQuery(Value):
    kind: str
    name: str
    scope: str


class PlatformInstall(Value):
    asset: dict
    parent_version: str | None = None
    reason: str


class CampaignStart(Value):
    settings: dict | None = None
    changes: dict | None = None
    reason: str = Field(default="", max_length=600)


class LoopSettingsChange(Value):
    settings: dict | None = None
    state: str | None = None


class FactConversations(Value):
    conversations: list[str] = Field(max_length=200)
    root: str | None = Field(default=None, max_length=200, description="Only the facts of this root request")


class UsageJudgement(Value):
    asset_id: str = Field(min_length=1, max_length=120)
    version: str | None = Field(default=None, max_length=80)
    verdict: str = Field(min_length=1, max_length=40)
    reasons: str = Field(default="", max_length=400)


class UsageJudgements(Value):
    root: str = Field(min_length=1, max_length=200)
    conversations: list[str] = Field(max_length=200)
    items: list[UsageJudgement] = Field(max_length=40)


class RulesChange(Value):
    changes: dict
    reason: str


class VerifierRunBody(Value):
    payload: dict = Field(default_factory=dict)


class PitNoLookaheadBody(Value):
    decision_time_utc: str = Field(min_length=1, max_length=64)
    records: list[dict] = Field(default_factory=list, max_length=5000)


class CitationMemoryBody(Value):
    candidate_output: str = Field(default="", max_length=200_000)
    evidence_texts: dict[str, str] = Field(default_factory=dict)
    citations: list[dict] = Field(default_factory=list, max_length=500)
    withdrawn_memory_tokens: list[str] = Field(default_factory=list, max_length=500)


class FilingExtractBody(Value):
    resource_id: str = Field(min_length=1, max_length=200)
    instrument: str = Field(min_length=1, max_length=64)
    fiscal_period: str = Field(min_length=1, max_length=32)
    report_type: Literal["original", "supplement", "restatement"] = "original"
    revision_id: str = Field(min_length=1, max_length=120)
    announced_at: str = Field(min_length=1, max_length=64)
    effective_at: str = Field(min_length=1, max_length=64)
    revision: str | None = None
    supersedes: str | None = None
    trading_dates: list[str] = Field(default_factory=list)
    region: str = "cn"
    extraction_mode: str = "deterministic_numeric_table"
    window_start: str | None = None
    decision_time_utc: str | None = None
    model_knowledge_cutoff: str | None = None


class SubledgerReconcileBody(Value):
    kind: Literal["index_enhanced", "borrowable_long_short", "index_futures_overlay"]
    receipt: dict | None = None
    artifact_id: str | None = None
    run_id: str | None = None
    study_id: str | None = None
    pit_benchmark_weights: dict[str, dict[str, float]] | None = None
    max_active_industry: float | None = None
    max_active_size: float | None = None
    max_tracking_error: float | None = None
    tracking_error_slack: float = 0.0
    industries_by_date: dict[str, dict[str, str]] | None = None
    size_z_by_date: dict[str, dict[str, float]] | None = None
    pit_borrow_by_date: dict[str, dict[str, dict]] | None = None
    tol: float | None = None


class KeepSeparately(Value):
    review_ref: str
    name: str | None = Field(default=None, max_length=120)


class RoundFail(Value):
    reason: str


class LoopConversation(Value):
    conversation: str


class StudyBegin(Value):
    runtime: dict


class SkillRun(Value):
    skill: str = Field(min_length=1, description="The skill's id@version")
    script: str = Field(min_length=1, description="Its path inside scripts/")
    arguments: tuple[str, ...] = Field(default=(), max_length=20)
    input: str = ""
    proposal_id: str | None = None


class SkillHintsPut(Value):
    asset_id: str = Field(min_length=1, max_length=200)
    version: str = Field(min_length=1, max_length=128)
    triggers: tuple[str, ...] = Field(default=(), max_length=10)
    boundaries: tuple[str, ...] = Field(default=(), max_length=2)
    generator: str = Field(default="derived", max_length=120)


class PackageUpload(Value):
    filename: str = Field(min_length=1, max_length=200)
    data: str = Field(min_length=1, description="The file, base64")
    mount_on: str | None = None

    def bytes(self) -> bytes:
        import base64

        try:
            return base64.b64decode(self.data, validate=True)
        except ValueError as error:
            raise Refusal("package_data", "The file is not valid base64") from error


class PluginResolution(Value):
    basis: str = Field(pattern=r"^[0-9a-f]{64}$")
    choices: dict[str, Literal["keep_local", "use_release"]] = Field(default_factory=dict, max_length=1000)


class PluginUpload(PackageUpload):
    resolution: PluginResolution | None = None


class PluginReleasePublication(Value):
    version: str = Field(min_length=1, max_length=120)
    basis: str = Field(pattern=r"^[0-9a-f]{64}$")


class SkillEdit(Value):
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=2000)
    instructions: str = Field(min_length=1)
    # The version the edit was made from: a newer one in the meantime refuses it.
    version: str = Field(min_length=1)


class PluginCandidate(Value):
    """A plugin build's files to hold as its trialled candidate (platform design §210.6). A Modify names the plugin
    it changes (`base`), the installed version it started from, and the base's files it keeps unchanged."""

    build_id: str = Field(min_length=1, max_length=200)
    files: dict[str, str] = Field(min_length=1)
    base: str | None = None
    parent_version: str | None = None
    component_basis: str | None = None
    keep: tuple[str, ...] = ()
    references: dict[str, str] = Field(default_factory=dict, max_length=6)


class CandidatePublication(Value):
    reviewer: str = Field(min_length=1, max_length=500)
    findings: list[dict] = Field(min_length=1)


class PluginExport(Value):
    name: str = Field(min_length=1, max_length=80)
    description: str = ""
    agents: tuple[str, ...] = ()
    skills: tuple[str, ...] = ()
    examples: tuple[str, ...] = ()


class MemoryRecall(Value):
    text: str = Field(default="", max_length=4000)
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    budget: int = Field(default=1500, ge=200, le=4000)
    # A replay of a learned memory entry reads it as if adopted.
    proposal_id: str | None = None
    # A turn that hands work on also reads method entries (platform design §55).
    methods: bool = False
    strategy: Literal["baseline", "adaptive"] = "baseline"


class MemoryList(Value):
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    scope: Literal["user", "organization", "project", "subtree", "agent"] | None = None
    kind: Literal["preference", "fact", "decision", "pitfall", "lesson", "method"] | None = None
    include_expired: bool = False
    limit: int = Field(default=40, ge=1, le=100)
    proposal_id: str | None = None
    methods: bool = False


class MemoryAuthorizedSnapshot(Value):
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    include_expired: bool = False
    limit: int = Field(default=200, ge=1, le=500)
    proposal_id: str | None = None
    methods: bool = False


class MemoryWithdrawn(Value):
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    include_active: bool = False


class Reruns(Value):
    """The step a correction concerns, run again with its original assets (platform design §39.3)."""

    capture: str = Field(min_length=1, max_length=80)
    node: str = Field(min_length=1, max_length=170)
    shortfall: str = Field(min_length=1, max_length=1200)
    scope: str = Field(min_length=1, max_length=600)
    runs: list[dict] = Field(min_length=1, max_length=5)
    reading: Literal["stable", "intermittent", "chance", "unclear"]
    # Where a run without the shortfall and one with it first part ways (platform design §49.17).
    divergence: str = Field(default="", max_length=1500)


class ProbeKept(Value):
    """A learning study's probe (studio/src/learning/probe.ts): one step of the work it was given run as it was and
    changed one way, kept as that study's own evidence so a finding may cite it and quote it (platform design §184)."""

    study: str = Field(min_length=1, max_length=80)
    capture: str = Field(min_length=1, max_length=80)
    node: str = Field(min_length=1, max_length=170)
    trial: dict
    scope: str = Field(min_length=1, max_length=600)
    before: str = Field(max_length=8000)
    after: str = Field(max_length=8000)


class MemorySearch(Value):
    text: str = Field(min_length=1, max_length=400)
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    limit: int = Field(default=8, ge=1, le=20)
    proposal_id: str | None = None
    methods: bool = False


class MemoryRead(Value):
    scopes: list[tuple[Literal["user", "organization", "project", "agent"], str]] = Field(max_length=4)
    proposal_id: str | None = None


class AgentModel(Value):
    model: dict | None = None



class OrganizationEdit(Value):
    tree: dict
    parent_version: str | None = None
    reason: str = "Changed by the user"


class RoleSet(Value):
    role: dict
    reason: str = Field(min_length=1, max_length=600)
    # The user's change, or the platform's for an agent it ships (the Strategy Researcher).
    source: Literal["user", "platform"] = "user"


class StudyRevision(Value):
    report: StudyReport
    reason: str = Field(min_length=1, max_length=2000)
    evidence_refs: list[str] = Field(default_factory=list, max_length=40)


class StudyFinish(Value):
    summary: str = Field(min_length=1, max_length=20000)
    evidence_refs: list[str] = Field(min_length=1, max_length=40)
    deliveries: list[dict] = []
    candidate_run: str | None = None
    report: StudyReport | None = None


class SummaryCoverage(Value):
    offset: Literal[0]
    provided_chars: int = Field(ge=0)
    total_chars: int = Field(ge=0)
    truncated: bool
    basis: Literal["section_introduction_and_headings"]


class SectionSummary(Value):
    text_sha: str = Field(pattern=r"^[0-9a-f]{64}$")
    summary: str = Field(min_length=1, max_length=4000)
    coverage: SummaryCoverage | None = None


class Note(Value):
    note_key: str = Field(min_length=64, max_length=64)
    note: str = Field(min_length=1, max_length=1200)


class PendingNavigation(Value):
    limit: int = Field(ge=1, le=200)
    exclude: list[str] = []


class NavigationTreeQuery(Value):
    resource_ids: list[str] = Field(default_factory=list, max_length=20)
    study_id: str | None = Field(default=None, max_length=120)
    max_nodes_per_doc: int = Field(default=80, ge=1, le=200)


class AnalyticalQueryBody(Value):
    sql: str | None = Field(default=None, max_length=8000)
    dataset_id: str | None = Field(default=None, max_length=120)
    artifact_id: str | None = Field(default=None, max_length=120)
    study_id: str | None = Field(default=None, max_length=120)
    include_dataset: bool = False
    adjusted: bool = True
    limit: int = Field(default=100, ge=1, le=500)
    timeout_s: float = Field(default=10.0, ge=0.5, le=20.0)


class NoteBatch(Value):
    model: str = Field(min_length=1, max_length=200)
    notes: list[Note] = Field(max_length=16)


class SummaryBatch(Value):
    model: str = Field(min_length=1, max_length=200)
    summaries: list[SectionSummary] = Field(max_length=200)


class BuildProposal(Value):
    build_id: str = Field(pattern=r"^build-[A-Za-z0-9_-]{1,80}$")
    asset_id: str = Field(min_length=1, max_length=120)
    asset: dict
    record: dict
    rationale: str = Field(min_length=1, max_length=4000)
    parent_version: str | None = None
    # The working instructions the build wrote, set as the agent's Playbook when the definition is adopted.
    playbook: str | None = Field(default=None, max_length=12000)
    # The agent's role in the organization, set on its node when the definition is adopted.
    role: dict | None = None
    basis: dict | None = None
    mounts: list[str] | None = None
    mounts_remove: list[str] = Field(default_factory=list, max_length=400)
    placement: dict | None = None
    supersedes: str | None = None


class BuildPublication(BuildProposal):
    basis: dict = Field(...)
    mounts: list[str] = Field(...)
    reviewer: str = Field(min_length=1, max_length=300)
    findings: list[dict] = Field(min_length=2, max_length=5)


class BuildConfiguration(Value):
    asset_id: str = Field(min_length=1, max_length=120)
    basis: dict
    mounts: list[str] = Field(max_length=400)
    mounts_remove: list[str] = Field(default_factory=list, max_length=400)
    freeze: bool = False
    trial_id: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")
    proposal_id: str | None = Field(default=None, max_length=120)


EVIDENCE_LIMIT = 20000


def bounded(text: str, limit: int) -> str:
    """Long evidence as its opening and its end: in a transcript the latest turns (the user's correction, the final
    answer) matter most, so the end keeps the larger share; the cut says how much is omitted."""
    if len(text) <= limit:
        return text
    head, tail = limit * 3 // 10, limit * 7 // 10
    return f"{text[:head]}\n…[{len(text) - head - tail} characters omitted here; the opening and the end are shown]…\n{text[-tail:]}"


class Review(Value):
    reviewer: str = Field(min_length=1, max_length=200)
    findings: list[dict] = Field(min_length=1, max_length=40)
    passed: bool
    trial_id: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")


class Decision(Value):
    review_ref: str = Field(min_length=1)
    approve: bool
    # Agents to place a new skill on as it is adopted.
    mount_on: tuple[str, ...] = Field(default=(), max_length=20)
    # Why the user declined it, in their words: the next learning study for the asset reads it.
    reason: str = Field(default="", max_length=600)
    # The capabilities the user grants an agent as it is adopted; all it asks for when not given.
    grant: tuple[str, ...] | None = Field(default=None, max_length=12)
    # Authoritative source_epoch fence snapshot per conversation when adopting backfill proposals.
    expected_source_epochs: dict[str, int] | None = None


class GroupItem(Value):
    proposal_id: str = Field(min_length=1)
    review_ref: str = Field(min_length=1)
    mount_on: tuple[str, ...] = Field(default=(), max_length=20)
    # For an agent: the capabilities the user grants as it is adopted; all it asks for when not given.
    grant: tuple[str, ...] | None = Field(default=None, max_length=12)
    expected_source_epochs: dict[str, int] | None = None


class GroupDecision(Value):
    decisions: list[GroupItem] = Field(min_length=1, max_length=20)


class Split(Value):
    keep: tuple[str, ...] = Field(min_length=1, max_length=40)
    reason: str = Field(min_length=1, max_length=600)


class Withdrawal(Value):
    reason: str = Field(min_length=1, max_length=600)


class TrialConfiguration(Value):
    # What a trial reads in place of the assets in force (platform design §302): candidates, and versions (None: absent).
    proposals: tuple[str, ...] = Field(default=(), max_length=40)
    versions: dict[str, str | None] = Field(default_factory=dict, max_length=400)
    baseline: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")


class StudyStarts(Value):
    # The user's conversation each study was started in, by study, as the host knows from its work records.
    starts: dict[str, str] = Field(max_length=5000)


class Rollback(Value):
    version: str = Field(pattern=r"^[0-9a-f]{64}$")
    reason: str = Field(min_length=1, max_length=2000)
    plugin_use_upstream: bool = False
    plugin_resolution: PluginResolution | None = None


class MemoryPropose(MemoryEntry):
    reason: str = Field(min_length=1, max_length=600)


class MemoryConversationMode(Value):
    conversation: str = Field(min_length=1, max_length=200)
    decisions: Literal["auto", "approve", "plan"]


class MemorySourceInvalidation(Value):
    entry_id: int | None = None
    root: str = Field(default="", max_length=200)
    up_to_entry_id: int | None = None
    reason: str = Field(min_length=1, max_length=120)


class MemoryFenceTransition(Value):
    seq: int = Field(ge=1)
    op_id: str | None = Field(default=None, max_length=120)
    decisions: Literal["auto", "approve", "plan"] | None = None
    bump_source_epoch: bool = False
    invalidations: list[MemorySourceInvalidation] = Field(default_factory=list, max_length=200)


class MemoryConversationFence(Value):
    conversation: str = Field(min_length=1, max_length=200)
    decisions: Literal["auto", "approve", "plan"] | None = None
    control_seq: int | None = Field(default=None, ge=0)
    op_id: str | None = Field(default=None, max_length=120)
    bump_source_epoch: bool = False
    invalidations: list[MemorySourceInvalidation] = Field(default_factory=list, max_length=200)
    transitions: list[MemoryFenceTransition] = Field(default_factory=list, max_length=200)
    expected_engine_instance_id: str | None = Field(default=None, max_length=120)


class LegacyMemoryTurn(Value):
    entry_id: int = Field(ge=1)
    root: str = Field(min_length=1, max_length=200)


class LegacyMemoryTurns(Value):
    conversation: str = Field(min_length=1, max_length=200)
    legacy: str = Field(min_length=1, max_length=200)
    turns: list[LegacyMemoryTurn] = Field(max_length=500)
    expected_engine_instance_id: str | None = Field(default=None, max_length=120)


class MemoryReceiptAck(Value):
    ids: list[int] = Field(min_length=1, max_length=500)
    engine_instance_id: str | None = Field(default=None, max_length=120)


class MemoryUnreadable(Value):
    text: str = Field(min_length=1, max_length=8000)
    node: str = Field(min_length=1, max_length=120)
    project: str | None = None
    limit: int = Field(default=5, ge=1, le=20)


class Reason(Value):
    """The user's observed reason for retiring an asset or taking a change back."""

    reason: str = Field(min_length=1, max_length=2000)


class Experience(Value):
    source: dict
    transcript: dict
    # The conversations the capture covers (the work and its units): their work facts travel with it.
    conversations: tuple[str, ...] = Field(default=(), max_length=200)


class WorkFactBatch(Value):
    facts: tuple[WorkFact, ...] = Field(max_length=500)


class CohortMember(Value):
    study_id: str = Field(min_length=1)
    run_id: str = Field(min_length=1)


class Cohort(Value):
    members: list[CohortMember] = Field(min_length=1, max_length=20)
    allow_single: bool = False
    searched: list[str] = Field(default=[], max_length=40)


class SealedCohort(Value):
    studies: list[str] = Field(min_length=2, max_length=5)


class RetrievalMode(Value):
    mode: Literal["lexical", "hybrid", "shadow"]


class StudyStop(Value):
    state: Literal["paused", "cancelled", "failed", "budget_exhausted"]
    reason: str = Field(min_length=1, max_length=2000)


class Calls:
    """In-flight calls that the agent plane may cancel; indexed by per-attempt token/generation so late
    cancels after close never poison subsequent study replays and overlapping attempts never clobber (W3-RQ9-P1-05)."""

    def __init__(self):
        self.lock = threading.Lock()
        self._active: dict[str, list[tuple[str, threading.Event]]] = {}
        self._closed_at: dict[str, float] = {}
        self._early_tokens: dict[str, float] = {}
        self._early_call_ids: dict[str, float] = {}
        self._seq = 0

    @staticmethod
    def _prune_map(mapping: dict[str, float], now: float) -> None:
        if not mapping:
            return
        cutoff = now - 30.0
        for key in [k for k, ts in mapping.items() if ts < cutoff]:
            mapping.pop(key, None)
        while len(mapping) > 512:
            mapping.pop(next(iter(mapping)))

    def _prune_all(self, now: float) -> None:
        self._prune_map(self._closed_at, now)
        self._prune_map(self._early_tokens, now)
        self._prune_map(self._early_call_ids, now)

    def open(self, call_id: str, *, token: str | None = None) -> threading.Event:
        now = time.monotonic()
        with self.lock:
            self._prune_all(now)
            self._seq += 1
            tok = token or f"gen-{self._seq}"
            flag = threading.Event()
            if token is not None and self._early_tokens.pop(token, None) is not None:
                flag.set()
            elif self._early_call_ids.pop(call_id, None) is not None:
                flag.set()
            self._active.setdefault(call_id, []).append((tok, flag))
            return flag

    def close(self, call_id: str, *, token: str | None = None) -> None:
        now = time.monotonic()
        with self.lock:
            entries = self._active.get(call_id)
            if entries:
                if token is not None:
                    entries = [pair for pair in entries if pair[0] != token]
                else:
                    entries = entries[1:]
                if entries:
                    self._active[call_id] = entries
                else:
                    self._active.pop(call_id, None)
            self._closed_at[call_id] = now
            if token is not None:
                self._early_tokens.pop(token, None)
            self._early_call_ids.pop(call_id, None)

    def cancel(self, call_id: str, *, token: str | None = None) -> bool:
        now = time.monotonic()
        matched: list[threading.Event] = []
        with self.lock:
            self._prune_all(now)
            entries = self._active.get(call_id) or []
            if token is not None:
                for tok, flag in entries:
                    if tok == token:
                        matched.append(flag)
                if not matched:
                    # Only record early cancel for this exact unseen token (never poisons any other token/replay).
                    self._early_tokens[token] = now
            else:
                if entries:
                    matched.extend(flag for _, flag in entries)
                elif call_id not in self._closed_at:
                    # Record token-less early cancel ONLY when call_id has never completed/closed recently.
                    # A late cancel arriving after close() MUST NOT poison a subsequent study replay!
                    self._early_call_ids[call_id] = now
        for flag in matched:
            flag.set()
        return bool(matched)


class EpisodePart(Value):
    id: str = Field(pattern=r"^e[0-9]{1,4}$")
    topic: str = Field(min_length=1, max_length=200)
    text: str
    # Complete selected user/answer text, not the full native tool transcript. Old senders remain explicitly bounded.
    complete: bool = False
    wrong: bool = False
    origin: Literal["restart", "compaction"] = "restart"


class EpisodeSync(Value):
    """A conversation's earlier parts as a restart cut them (§70)."""

    parts: list[EpisodePart] = Field(max_length=200)
    revision: int | None = Field(default=None, ge=0)
    owner_uid: str | None = Field(default=None, max_length=120)


class ConversationTurn(Value):
    """One request of a user's conversation: its words and the answer that closed it, placed by their entries (§171)."""

    root: str = Field(max_length=200)
    entry: str = Field(min_length=1, max_length=40)
    answer_entry: str | None = Field(default=None, max_length=40)
    said: str
    answer: str
    at: float


class ConversationTurnsSync(Value):
    updated: float
    turns: list[ConversationTurn] = Field(max_length=5000)


class ConversationTurnsSearch(Value):
    query: str = Field(min_length=1, max_length=500)
    conversations: list[str] | None = Field(default=None, max_length=20000)
    limit: int = Field(default=20, ge=1, le=50)


class EvidenceLabels(Value):
    handles: tuple[str, ...] = Field(max_length=200)


class ToolRanking(Value):
    """A find's tools to rank (§69 step 4): its query and each offered tool's description by name."""

    query: str = Field(min_length=1, max_length=300)
    tools: dict[str, str] = Field(max_length=400)


def create_service(root: Path, settings: Settings) -> FastAPI:
    local, calls, building = threading.local(), Calls(), threading.Lock()

    def app() -> App:
        # SQLite connections stay on their thread; each worker thread keeps one engine instance. Migrations ran once
        # before serving; building an instance only opens the stores, still one thread at a time.
        if not hasattr(local, "app"):
            with building:
                local.app = App(root, settings, migrate=False)
        return local.app

    App(root, settings).close()  # Create schemas and run migrations once before serving.
    # The retrieval core's models and its one background indexer, for the process (§69).
    from raqs.retrieval import configure, start_indexer

    configure(settings.embedding_model, settings.rerank_model)
    start_indexer(lambda: App(root, settings, migrate=False))

    service = FastAPI(title="raqs-engine", docs_url=None, redoc_url=None, openapi_url=None)

    @service.exception_handler(Refusal)
    async def refused(request, error: Refusal):
        return JSONResponse(
            {"code": error.code, "detail": error.detail},
            status_code={
                "publication_missing": 404,
                "publication_conflict": 409,
                "stale_source": 409,
                "memory_source_epoch_changed": 409,
                "memory_version_conflict": 409,
                "memory_snapshot_stale": 409,
                "fence_seq_conflict": 409,
                "fence_pending_transitions": 409,
                "engine_instance_mismatch": 409,
                "memory_legacy_turn_conflict": 409,
                "episode_conflict": 409,
                "episode_stale": 409,
            }.get(error.code, 422),
        )

    @service.exception_handler(ValidationError)
    async def invalid(request, error: ValidationError):
        # What was wrong, field by field, as an agent can correct it: no echo of the input, error types or links.
        found = []
        for issue in error.errors(include_url=False, include_input=False, include_context=False):
            message = str(issue.get("msg", "invalid")).removeprefix("Value error, ").removeprefix("Assertion failed, ")
            field = ".".join(str(part) for part in issue.get("loc", ()))
            found.append(f"{field}: {message}" if field else message)
        return JSONResponse({"code": "invalid_request", "detail": "; ".join(dict.fromkeys(found))[:3000]}, status_code=422)

    @service.get("/v1/health")
    def health():
        return {"ok": True, "source_version": source_version(), "features": sorted(settings.enabled)}

    @service.get("/v1/catalog")
    def catalog(kind: Literal["workspace", "research", "learning"]):
        return {"tools": app().registry.catalog(kind)}

    @service.post("/v1/evidence/identities")
    def evidence_identities(body: EvidenceIdentities):
        from raqs.evidence import identity

        if body.scope.kind == "study" and not body.scope.study_id:
            raise Refusal("scope", "A study identity check names its study")
        if body.scope.kind == "study":
            app().studies.context(body.scope.study_id)
        return {"identities": [identity(app(), ref, body.scope.study_id if body.scope.kind == "study" else None) for ref in dict.fromkeys(body.references)]}

    @service.post("/v1/call")
    def call(body: Call):
        req_token = body.request_token or uuid.uuid4().hex
        engine, flag = app(), calls.open(body.call_id, token=req_token)
        try:
            if body.scope.kind == "study":
                if not body.scope.study_id:
                    raise Refusal("scope", "A study call names its study")
                result = engine.studies.call(
                    body.scope.study_id, body.name, body.arguments, body.call_id, body.origin, flag.is_set
                )
            else:
                context = WorkspaceContext(
                    engine.store,
                    engine.datasets,
                    engine.assets,
                    engine.registry,
                    engine,
                    body.origin,
                    flag.is_set,
                    body.scope.project_id,
                    secrets=body.secrets,
                )
                result = engine.registry.call(body.name, body.arguments, context)
            return {"result": result}
        finally:
            calls.close(body.call_id, token=req_token)

    @service.post("/v1/calls/cancel")
    def cancel(body: Cancel):
        return {"cancelled": calls.cancel(body.call_id, token=body.request_token)}

    @service.post("/v1/results/{artifact_id}/export")
    def result_export(artifact_id: str, body: dict):
        """A backtest's records as CSV for Studio to write as a workspace file (platform design §62); not an agent tool,
        so the rows never pass through a model's context."""
        from raqs.capabilities.workspace import export_result

        engine = app()
        origin = body.pop("origin", None)
        if origin is not None:
            context = WorkspaceContext(engine.store, engine.datasets, engine.assets, engine.registry, engine, origin)
            engine.improvement.seal({"artifact_id": artifact_id}, context)
        return export_result(engine.store, engine.datasets, artifact_id, body)

    @service.get("/v1/study-drafts/{draft_id}")
    def study_draft(draft_id: str):
        """A draft study.draft or learning.draft kept, as it was checked: work_start starts from exactly it."""
        store = app().store
        row = store.db.execute("SELECT kind FROM artifacts WHERE id=?", (draft_id,)).fetchone()
        if row is None or row["kind"] != "study_draft":
            raise Refusal("unknown_draft", f"{draft_id} is not a study draft: give the draft_id that study_draft or learning_draft returned")
        return store.artifact(draft_id)

    @service.post("/v1/studies")
    def create_study(body: StudyCreate):
        engine = app()
        created = engine.studies.create(body.request, body.runtime, body.study_id, body.title, body.conversation)
        if body.project:
            engine.projects.link(body.project, "study", created["study_id"])
        return created

    @service.post("/v1/outputs/sync")
    def outputs_sync(body: OutputSync):
        return app().outputs.sync(body.conversation, body.project, list(body.outputs), released=body.released, taken_back=body.taken_back)

    @service.post("/v1/outputs/publish")
    def output_publish(body: OutputPublish):
        return app().outputs.publish(body.conversation, body.project, body.request, body.output)

    @service.get("/v1/outputs/{output_id}/publications")
    def output_publications(output_id: str):
        return {"items": app().outputs.publications(output_id)}

    @service.get("/v1/outputs/{output_id}/publications/{publication}")
    def output_publication(output_id: str, publication: str):
        return app().outputs.publication(output_id, publication)

    @service.get("/v1/outputs/{output_id}/publications/{publication}/evidence")
    def output_publication_evidence(output_id: str, publication: str, reference: str, offset: int = Query(0, ge=0)):
        return app().outputs.publication_evidence(output_id, publication, reference, offset)

    @service.get("/v1/outputs/{output_id}/publications/{publication}/reports/{index}")
    def output_publication_report(output_id: str, publication: str, index: int):
        return app().outputs.publication_report(output_id, publication, index)

    @service.post("/v1/outputs/attachment")
    def output_attachment(body: OutputAttachmentQuery):
        return app().outputs.attachment(body.ref)

    @service.get("/v1/outputs")
    def outputs_list(project: str | None = None, label: str | None = None, conversation: str | None = None, pinned: bool | None = None, query: str | None = None, limit: int = 30, offset: int = 0, kept: bool = False, quick: bool = False, unfiled: bool = False, ids: str | None = None):
        # quick: a turn's recall, which neither reranks nor waits on a model load (§69.3). ids: named outputs, at most 100.
        named = [item for item in (ids or "").split(",") if item][:100] if ids is not None else None
        return app().outputs.list(project=project, label=label, conversation=conversation, pinned=pinned, query=query, limit=max(1, min(limit, 100)), offset=max(0, offset), kept=kept, thorough=not quick, unfiled=unfiled, ids=named)

    @service.get("/v1/outputs/index")
    def outputs_index(project: str, kept: bool = True):
        return {"items": app().outputs.index(project, kept)}

    @service.get("/v1/outputs/file-holders")
    def outputs_file_holders():
        return app().outputs.file_holders()

    @service.post("/v1/outputs/body-work-references")
    def outputs_body_work_references(body: OutputBodyVersions):
        return {"references": app().outputs.body_work_references([item.model_dump() for item in body.versions])}

    # What an output's cited handles are, in their owners' words (§175).
    @service.post("/v1/outputs/evidence-labels")
    def outputs_evidence_labels(body: EvidenceLabels):
        return {"labels": app().outputs.evidence_labels(list(body.handles))}

    @service.get("/v1/outputs/{output_id}")
    def output(output_id: str, current: bool = False):
        return app().outputs.describe(output_id, current=current)

    @service.post("/v1/outputs/{output_id}/pin")
    def output_pin(output_id: str, body: OutputPin):
        return app().outputs.pin(output_id, body.pinned)

    # Factors (platform design §47): the library, read by pages; agents read it through factor.find and factor.read.
    @service.post("/v1/factors/backfill")
    def factors_backfill():
        return {"recorded": app().factors.backfill()}

    # Declared before the factor's own route, which would otherwise read "pending" as an id.
    @service.get("/v1/factors/pending")
    def factors_pending():
        return app().factors.pending()

    @service.get("/v1/factors")
    def factors_list(query: str | None = None, dataset: str | None = None, measured: bool | None = None, pinned: bool | None = None, strategy: str | None = None, limit: int = 50, offset: int = 0):
        return app().factors.find(query=query, dataset=dataset, measured=measured, pinned=pinned, strategy=strategy, limit=max(1, min(limit, 200)), offset=max(0, offset))

    @service.get("/v1/factors/{factor_id}")
    def factor(factor_id: str):
        return app().factors.read(factor_id)

    @service.post("/v1/factors/{factor_id}/pin")
    def factor_pin(factor_id: str, body: OutputPin):
        return app().factors.pin(factor_id, body.pinned)

    @service.post("/v1/factors/{factor_id}/recompute")
    def factor_recompute(factor_id: str):
        return app().factors.recompute(factor_id)

    @service.post("/v1/factors/{factor_id}/track")
    def factor_track(factor_id: str):
        return {"since": app().factors.track(factor_id)}

    @service.post("/v1/factors/{factor_id}/related")
    def factor_related(factor_id: str):
        return {"related": app().factors.related(factor_id)}

    @service.get("/v1/projects")
    def project_list(archived: bool = False):
        return {"projects": app().projects.list(archived)}

    @service.post("/v1/projects")
    def project_create(spec: ProjectSpec):
        return app().projects.create(spec)

    @service.get("/v1/projects/{project_id}")
    def project_get(project_id: str):
        return app().projects.get(project_id)

    @service.put("/v1/projects/{project_id}")
    def project_update(project_id: str, spec: ProjectSpec):
        return app().projects.update(project_id, spec)

    @service.post("/v1/projects/{project_id}/archive")
    def project_archive(project_id: str, body: ProjectArchive):
        return app().projects.archive(project_id, body.archived)

    @service.post("/v1/projects/{project_id}/links")
    def project_link(project_id: str, body: ProjectLink):
        app().projects.link(project_id, body.kind, body.ref)
        return app().projects.get(project_id)

    @service.delete("/v1/projects/{project_id}/links")
    def project_unlink(project_id: str, kind: Literal["study", "resource", "dataset"], ref: str):
        app().projects.unlink(project_id, kind, ref)
        return app().projects.get(project_id)

    @service.post("/v1/projects/{project_id}/folders")
    def project_folder(project_id: str, body: ProjectFolder):
        projects = app().projects
        if body.action == "create":
            return projects.create_folder(project_id, body.path)
        if body.action == "rename":
            if body.to is None:
                raise Refusal("project_folder", "Say what the folder becomes")
            return projects.rename_folder(project_id, body.path, body.to)
        return projects.delete_folder(project_id, body.path)

    @service.post("/v1/projects/{project_id}/placements")
    def project_place(project_id: str, body: ProjectPlacement):
        return app().projects.place(project_id, body.kind, body.ref, body.folder)

    @service.post("/v1/projects/{project_id}/unplace")
    def project_unplace(project_id: str, body: ProjectPlacement):
        app().projects.unplace(project_id, body.kind, body.ref)
        return app().projects.folders(project_id)

    @service.get("/v1/studies/{study_id}")
    def study(study_id: str):
        return app().studies.describe(study_id)

    @service.post("/v1/studies/started")
    def studies_started(body: StudyStarts):
        engine, changed = app(), []
        for study_id, conversation in body.starts.items():
            if engine.store.db.execute("SELECT 1 FROM tasks WHERE id=?", (study_id,)).fetchone() and engine.studies.describe(study_id)["conversation"] != conversation:
                engine.studies.started(study_id, conversation)
                changed.append(study_id)
        return {"changed": changed}

    @service.post("/v1/studies/{study_id}/replay")
    def replay_study(study_id: str, body: StudyReplay):
        return app().studies.replay(study_id, body.runtime, body.replay_id)

    @service.get("/v1/studies/{study_id}/report")
    def report(study_id: str, run: str | None = None):
        return app().studies.report(study_id, run)

    @service.get("/v1/studies/{study_id}/diagnosis")
    def study_diagnosis(study_id: str):
        return {"diagnosis": app().studies.diagnosis(study_id)}

    @service.get("/v1/studies/{study_id}/brief")
    def brief(study_id: str):
        return app().studies.brief(study_id)

    @service.post("/v1/studies/{study_id}/begin")
    def begin(study_id: str, body: StudyBegin):
        return app().studies.begin(study_id, body.runtime)

    def prepare_report(study_id: str):
        """Build a finished study's report once, so that its first reading finds each run's evidence and the featured
        strategy's account already computed instead of waiting the better part of a minute for them."""
        try:
            app().studies.report(study_id)
        except Exception:
            # Reading the report builds it again and shows whatever stops it there.
            log.exception("preparing the report of %s failed", study_id)

    @service.post("/v1/studies/{study_id}/finish")
    def finish(study_id: str, body: StudyFinish, background: BackgroundTasks):
        result = app().studies.finish(study_id, body.summary, body.evidence_refs, body.deliveries, body.candidate_run, body.report.model_dump() if body.report else None)
        background.add_task(prepare_report, study_id)
        return result

    @service.post("/v1/studies/{study_id}/revise")
    def revise(study_id: str, body: StudyRevision):
        return app().studies.revise_report(study_id, body.report.model_dump(), body.reason, body.evidence_refs)

    @service.post("/v1/studies/{study_id}/stop")
    def stop(study_id: str, body: StudyStop):
        return app().studies.stop(study_id, body.state, body.reason)

    @service.post("/v1/cohorts")
    def cohort(body: Cohort):
        from raqs.cohorts import compare

        engine = app()
        # A team's selection ranks studies the way study.compare does; the team's output carries the ranking (§46).
        return compare(engine.store, [member.model_dump() for member in body.members], tuple(body.searched), allow_single=body.allow_single)

    @service.post("/v1/retrieval")
    def retrieval_mode(body: RetrievalMode):
        # The Studio's switch `retrieval` (§69), set once when it opens, for the whole process; what the dense path can
        # do is said with it.
        from raqs.retrieval import PROCESS

        PROCESS.mode = body.mode
        embedder = PROCESS.embedder
        return {"mode": PROCESS.mode, "dense": "not configured" if embedder is None else (f"unavailable ({embedder.unavailable})" if embedder.unavailable else embedder.model)}

    @service.post("/v1/cohorts/sealed")
    def cohort_sealed(body: SealedCohort):
        from raqs.cohorts import sealed

        # A team of fixed rules evaluates each once on the sealed window and compares them there too.
        return sealed(app().store, list(body.studies))

    # The asset plane. Proposals and reviews come from the agent plane's builds; adoption, rollback and retirement are
    # the user's decisions made through the product, never an agent tool.
    @service.get("/v1/assets")
    def assets(kind: str, proposal_id: str | None = None):
        return {"items": app().assets.read_view(proposal_id).catalog(kind)}

    @service.get("/v1/assets/recall")
    def recall(text: str, kinds: str = "skill,method", limit: int = 5, node: str | None = None, ids: str | None = None, proposal_id: str | None = None, quick: bool = False, hints: bool = False):
        """With `node`, only what that agent has mounted in the organization now; with `ids`, only those identities
        (what a unit had mounted when it started)."""
        from raqs.organization import mounted

        selected = {item["id"]: item for item in mounted(app().assets, node, proposal_id)} if node else None
        within = frozenset(item["ref"] for item in selected.values()) if selected is not None else None
        if ids is not None:
            pinned = frozenset(item for item in ids.split(",") if item)
            within = pinned if selected is None else frozenset(
                ref if "@" in ref else selected[ref]["ref"]
                for ref in pinned if ref.split("@", 1)[0] in selected
            )
        # quick: a turn's recommendation, which neither reranks nor waits on a model load (§69.3).
        diagnostics = {}
        items = app().assets.recall(text[:4000], tuple(kinds.split(",")), max(1, min(limit, 20)), within, proposal_id, retrieval=app().retrieval, thorough=not quick, diagnostics=diagnostics, use_hints=hints)
        if selected is not None:
            sources = {card["ref"]: card["sources"] for card in selected.values() if card.get("sources")}
            for item in items:
                if item["ref"] in sources:
                    item["sources"] = sources[item["ref"]]
        return {"items": items, "retrieval": diagnostics}

    @service.get("/v1/organization")
    def organization(proposal_id: str | None = None):
        from raqs.organization import view

        return view(app().assets, proposal_id)

    @service.post("/v1/memory")
    def memory_save(entry: MemoryEntry):
        return app().memory.save(entry)

    @service.post("/v1/memory/propose")
    def memory_propose(entry: MemoryPropose):
        payload = entry.model_dump()
        reason = payload.pop("reason")
        return app().memory.propose_backfill(MemoryEntry.model_validate(payload), reason)

    @service.post("/v1/memory/conversation-mode")
    def memory_set_conversation_mode(body: MemoryConversationMode):
        return app().memory.set_conversation_mode(body.conversation, body.decisions)

    @service.get("/v1/memory/conversation-mode")
    def memory_get_conversation_mode(conversation: str):
        return app().memory.get_conversation_mode(conversation)

    @service.post("/v1/memory/conversation-fence")
    def memory_set_conversation_fence(body: MemoryConversationFence):
        return app().memory.set_conversation_fence(
            body.conversation,
            decisions=body.decisions,
            control_seq=body.control_seq,
            op_id=body.op_id,
            bump_source_epoch=body.bump_source_epoch,
            invalidations=[item.model_dump() for item in body.invalidations],
            transitions=[item.model_dump() for item in body.transitions] if body.transitions else None,
            expected_engine_instance_id=body.expected_engine_instance_id,
        )

    @service.get("/v1/memory/conversation-fence")
    def memory_get_conversation_fence(conversation: str):
        return app().memory.get_conversation_fence(conversation)

    @service.post("/v1/memory/legacy-turns")
    def memory_bind_legacy_turns():
        raise Refusal(
            "legacy_turns_retired",
            "POST /v1/memory/legacy-turns has been retired; durable conversations use native conversationUid fences",
        )

    @service.get("/v1/memory/exposure-receipts")
    def memory_pending_exposure_receipts(conversation: str | None = None, limit: int = 200):
        return {
            "receipts": app().memory.pending_exposure_receipts(conversation, limit),
            "engine_instance_id": app().store.instance_id,
        }

    @service.post("/v1/memory/exposure-receipts/ack")
    def memory_ack_exposure_receipts(body: MemoryReceiptAck):
        return app().memory.ack_exposure_receipts(body.ids, engine_instance_id=body.engine_instance_id)

    @service.post("/v1/memory/recall")
    def memory_recall(body: MemoryRecall):
        return app().memory.recall(body.text, [tuple(scope) for scope in body.scopes], body.budget, body.proposal_id, body.methods, strategy=body.strategy)

    @service.post("/v1/memory/list")
    def memory_list(body: MemoryList):
        return {
            "entries": app().memory.list_entries(
                [tuple(scope) for scope in body.scopes],
                scope=body.scope,
                kind=body.kind,
                include_expired=body.include_expired,
                limit=body.limit,
                proposal_id=body.proposal_id,
                methods=body.methods,
            )
        }

    @service.post("/v1/memory/authorized-snapshot")
    def memory_authorized_snapshot(body: MemoryAuthorizedSnapshot):
        return app().memory.authorized_snapshot(
            [tuple(scope) for scope in body.scopes],
            include_expired=body.include_expired,
            limit=body.limit,
            proposal_id=body.proposal_id,
            methods=body.methods,
        )

    @service.post("/v1/memory/withdrawn")
    def memory_withdrawn(body: MemoryWithdrawn):
        return app().memory.withdrawn_state(
            [tuple(scope) for scope in body.scopes],
            include_active=body.include_active,
        )

    @service.post("/v1/memory/search")
    def memory_search(body: MemorySearch):
        return {"entries": app().memory.search(body.text, [tuple(scope) for scope in body.scopes], body.limit, body.proposal_id, body.methods)}

    @service.post("/v1/memory/{memory_id}/read")
    def memory_read(memory_id: str, body: MemoryRead):
        return app().memory.read(memory_id, [tuple(scope) for scope in body.scopes], body.proposal_id)

    @service.post("/v1/memory/{memory_id}/forget")
    def memory_forget(memory_id: str, body: MemoryForget):
        return app().memory.forget(memory_id, [tuple(scope) for scope in body.scopes])

    # The Memory Maintainer's reading and changes, and the memory page (platform design §49.9).
    @service.get("/v1/memory/entries")
    def memory_entries():
        return {"entries": app().memory.all_entries(), "card": app().memory.card()}

    @service.get("/v1/memory/changes")
    def memory_changes(limit: int = 100):
        return {"changes": app().memory.changes(limit)}

    @service.get("/v1/memory/events")
    def memory_events(pending: bool = True, limit: int = 50):
        return {"events": app().memory.events(pending, limit)}

    @service.post("/v1/memory/events/handled")
    def memory_events_handled(body: MemoryHandled):
        return app().memory.handle(body.events, body.outcome)

    @service.post("/v1/memory/unreadable")
    def memory_unreadable(body: MemoryUnreadable):
        return {"entries": app().memory.unreadable(body.text, body.node, body.project, body.limit)}

    @service.post("/v1/memory/reach")
    def memory_reach(body: MemoryReach):
        from raqs.memory import queue

        app().memory._entry(body.entry)
        queue(app().store, "reach", body.entry, {"node": body.node, "root": body.root, "note": body.note})
        return {"queued": True}

    @service.get("/v1/memory/{memory_id}/similar")
    def memory_similar(memory_id: str, limit: int = 5):
        return {"entries": app().memory.similar(memory_id, limit)}

    @service.get("/v1/memory/{memory_id}/uses")
    def memory_uses(memory_id: str):
        return {"uses": app().memory.uses(memory_id)}

    @service.post("/v1/memory/{memory_id}/rescope")
    def memory_rescope(memory_id: str, body: MemoryRescope):
        return app().memory.rescope(memory_id, body.scope, body.owner, body.reason, body.evidence, body.dry_run)

    @service.post("/v1/memory/merge")
    def memory_merge(body: MemoryMerge):
        return app().memory.merge(
            body.entries,
            body.scope,
            body.owner,
            body.text,
            body.reason,
            body.dry_run,
            expected_versions=body.expected_versions,
        )

    @service.post("/v1/memory/conflict")
    def memory_conflict(body: MemoryConflict):
        return app().memory.mark_conflict(body.first, body.second, body.note, body.dry_run)

    @service.post("/v1/memory/{memory_id}/retire")
    def memory_retire(memory_id: str, body: MemoryRetire):
        return app().memory.retire_entry(memory_id, body.reason, body.evidence, body.dry_run)

    @service.post("/v1/memory/changes/{change_id}/take-back")
    def memory_take_back(change_id: int, body: Reason):
        return app().memory.take_back(change_id, body.reason)

    @service.put("/v1/agents/{agent_id}/model")
    def agent_model(agent_id: str, body: AgentModel):
        from raqs.organization import set_model

        return set_model(app().assets, agent_id, body.model)

    @service.put("/v1/organization")
    def organization_edit(change: OrganizationEdit):
        from raqs.organization import Tree, edit, view

        try:
            tree = Tree.model_validate(change.tree)
        except ValueError as error:
            raise Refusal("organization_shape", str(error)[:600]) from error
        edit(app().assets, tree, change.parent_version, change.reason)
        return view(app().assets)

    @service.put("/v1/organization/{node}/role")
    def organization_role(node: str, change: RoleSet):
        from raqs.organization import Role, set_role, view

        try:
            role = Role.model_validate(change.role)
        except ValueError as error:
            raise Refusal("organization_role", "A role says what the agent owns and what it leaves to others: {owns, notOwns}") from error
        set_role(app().assets, node, role, change.reason, source=change.source)
        return view(app().assets)

    @service.post("/v1/packages/skills")
    def skill_import(upload: PackageUpload):
        from raqs.packages import import_skill

        return import_skill(app().assets, upload.filename, upload.bytes(), upload.mount_on)

    @service.put("/v1/packages/skills/{asset_id}")
    def skill_edit(asset_id: str, change: SkillEdit):
        from raqs.packages import edit_skill

        return edit_skill(app().assets, asset_id, change.name, change.description, change.instructions, change.version)

    @service.get("/v1/packages/skills/{asset_id}")
    def skill_export(asset_id: str):
        from raqs.packages import export_skill

        return export_skill(app().assets, asset_id)

    @service.get("/v1/packages/plugins")
    def plugin_list():
        from raqs.packages import plugins

        return {"plugins": plugins(app().assets)}

    @service.post("/v1/packages/plugins/preview")
    def plugin_preview(upload: PackageUpload):
        from raqs.packages import preview_plugin

        return preview_plugin(app().assets, upload.filename, upload.bytes())

    @service.post("/v1/packages/plugins")
    def plugin_install(upload: PluginUpload):
        from raqs.packages import install_plugin

        return install_plugin(app().assets, upload.filename, upload.bytes(), resolution=upload.resolution.model_dump() if upload.resolution else None)

    @service.get("/v1/packages/plugins/{plugin_id}/draft")
    def plugin_draft_view(plugin_id: str):
        from raqs.packages import plugin_draft

        return plugin_draft(app().assets, plugin_id)

    @service.get("/v1/packages/plugins/{ref}/inspect")
    def plugin_inspect(ref: str):
        from raqs.packages import inspect_plugin

        return inspect_plugin(app().assets, ref)

    @service.get("/v1/packages/plugins/{ref}/download")
    def plugin_release_download(ref: str):
        from raqs.packages import download_plugin_release

        return download_plugin_release(app().assets, ref)

    @service.get("/v1/packages/plugins/{plugin_id}/current-export")
    def plugin_current_export(plugin_id: str):
        from raqs.packages import export_current_plugin

        return export_current_plugin(app().assets, plugin_id)

    @service.post("/v1/packages/plugins/{plugin_id}/publish")
    def plugin_publish(plugin_id: str, request: PluginReleasePublication):
        from raqs.packages import publish_current_plugin

        return publish_current_plugin(app().assets, plugin_id, request.version, request.basis)

    @service.get("/v1/packages/plugins/{plugin_id}/rollback/{version}")
    def plugin_rollback_preview(plugin_id: str, version: str, use_upstream: bool = False):
        from raqs.plugin_versions import preview_rollback

        return preview_rollback(app().assets, plugin_id, version, use_upstream=use_upstream)

    @service.post("/v1/packages/plugins/candidates")
    def plugin_candidate(body: PluginCandidate):
        from raqs.packages import stage_candidate

        return stage_candidate(app().assets, body.build_id, body.files, base=body.base, parent_version=body.parent_version,
                               component_basis=body.component_basis, keep=body.keep, references=body.references)

    @service.post("/v1/packages/plugins/candidates/{proposal_id}/publish")
    def plugin_candidate_publish(proposal_id: str, body: CandidatePublication):
        from raqs.packages import publish_candidate

        return publish_candidate(app().assets, proposal_id, body.reviewer, body.findings)

    @service.delete("/v1/packages/plugins/{plugin_id}")
    def plugin_uninstall(plugin_id: str):
        from raqs.packages import uninstall_plugin

        return uninstall_plugin(app().assets, plugin_id)

    @service.post("/v1/packages/plugins/export")
    def plugin_export(request: PluginExport):
        from raqs.packages import export_plugin

        return export_plugin(app().assets, request.name, list(request.agents), list(request.skills), request.description, list(request.examples))

    @service.post("/v1/assets/proposals/{proposal_id}/split")
    def proposal_split(proposal_id: str, body: Split):
        """Adopt part of a package (platform design §303): the chosen candidates are judged again as a package of their
        own; the rest are declined with the user's reason."""
        engine = app()
        return {"joint": engine.joints.split(engine.assets, proposal_id, list(body.keep), body.reason)}

    @service.post("/v1/assets/joints/{joint}/withdraw")
    def joint_withdraw(joint: str, body: Withdrawal):
        """A package of a revision study leaves the user's queue unadopted, with the reason (platform design §302)."""
        return {"withdrawn": app().joints.withdraw(joint, body.reason)}

    @service.post("/v1/assets/trials")
    def trial_configuration(body: TrialConfiguration):
        """Register what a host-owned trial reads in place of the assets in force; its id is read where one candidate's
        proposal is."""
        return {"trial_id": app().assets.trial(list(body.proposals), dict(body.versions), baseline=body.baseline)}

    @service.get("/v1/skills")
    def skill_cards(ids: str = "", proposal_id: str | None = None, hints: bool = False):
        """Cards for exact skill identities, such as the ones a unit pinned when it started."""
        from raqs.organization import cards

        return {"skills": cards(app().assets, [item for item in ids.split(",") if item], proposal_id, hints=hints)}

    @service.get("/v1/skills/hints/pending")
    def skill_hints_pending(limit: int = 20, exclude: str = ""):
        """Active skill versions that do not yet have derived routing hints, plus sibling catalog overview."""
        from raqs import skill_hints

        excluded = tuple(item for item in exclude.split(",") if item)
        return skill_hints.pending(app().store.db, max(1, min(limit, 50)), excluded)

    @service.get("/v1/skills/hints")
    def skill_hints_get(asset_id: str, version: str):
        """Read derived, version-keyed routing hints for an exact Skill `(asset_id, version)`."""
        from raqs import skill_hints

        return {"hints": skill_hints.get(app().store.db, asset_id, version)}

    @service.put("/v1/skills/hints")
    def skill_hints_put(body: SkillHintsPut):
        """Persist derived routing hints for an immutable Skill `(asset_id, version)` and refresh the hinted index."""
        from raqs import skill_hints
        from raqs.assets import AssetAdapter
        from raqs.process import computing

        engine = app()
        saved = skill_hints.put(
            engine.store,
            engine.assets,
            body.asset_id,
            body.version,
            list(body.triggers),
            list(body.boundaries),
            generator=body.generator,
        )
        resolved = engine.assets.resolve(f"{body.asset_id}@{body.version}")
        offered = [{"id": resolved["id"], "version": resolved["version"], "asset": resolved["asset"]}]
        engine.retrieval.refresh(AssetAdapter(engine.assets, offered, use_hints=True))
        embedder = engine.retrieval.embedder
        if engine.retrieval.mode != "lexical" and embedder is not None and not (embedder.unavailable and not embedder.loaded) and not computing():
            engine.retrieval.embed_pending(64)
        return saved

    @service.get("/v1/skills/{ref}")
    def skill_read(ref: str, part: str | None = None, offset: int = 0, proposal_id: str | None = None):
        from raqs.skills import read_skill

        return read_skill(app().assets, ref, part, max(0, offset), proposal_id)

    @service.post("/v1/skills/run")
    def skill_run(run: SkillRun):
        from raqs.skill_scripts import run_script

        return run_script(app().assets.resolve_trial(run.skill, run.proposal_id), run.script, list(run.arguments), run.input)

    @service.get("/v1/organization/{node}")
    def organization_node(node: str, proposal_id: str | None = None, hints: bool = False):
        from raqs.organization import node_view

        return node_view(app().assets, node, proposal_id, hints=hints)

    @service.get("/v1/assets/proposals")
    def proposals(state: Literal["draft", "adopted", "rejected", "superseded"] = "draft"):
        engine = app()
        return {"items": engine.joints.annotate(engine.replays.annotate(engine.strategy_rules.annotate(engine.assets.proposals(state))))}

    @service.get("/v1/assets/activations")
    def asset_activations(asset_id: str | None = None, since: float | None = None):
        return {"items": app().assets.activations(asset_id=asset_id, since=since)}

    @service.get("/v1/assets/proposals/{proposal_id}/evidence")
    def proposal_evidence(proposal_id: str):
        """What a reviewer reads: the candidate's cited evidence, bounded; sealed evidence is never part of it."""
        import json as _json

        from raqs.capture_views import capture_view
        from raqs.contracts import describe_sell_tax
        from raqs.evidence import overview

        def _reviewer_backtest_overview(body: dict) -> dict:
            """Project backtest/factor receipts for proposal review so large rebalance_dates never drops `execution`
            and dynamic A-share stamp duty (`sell_tax='a_share'`) is never misread from `sell_tax_bps: 0` (RAQS-U15)."""
            proj = overview(body)
            content = dict(proj.get("content") or {})
            ex_raw = body.get("execution") if isinstance(body.get("execution"), dict) else None
            proto_raw = body.get("protocol") if isinstance(body.get("protocol"), dict) else None
            if ex_raw and "execution" not in content:
                compact_ex = {k: v for k, v in ex_raw.items() if k != "rebalance_dates"}
                dates = ex_raw.get("rebalance_dates")
                if isinstance(dates, list):
                    compact_ex["rebalance_dates_count"] = len(dates)
                    if dates:
                        compact_ex["rebalance_dates_range"] = [dates[0], dates[-1]]
                content["execution"] = compact_ex
            sell_tax_model = (ex_raw or {}).get("sell_tax") or (proto_raw or {}).get("sell_tax") or "flat"
            raw_tax_bps = (ex_raw or {}).get("sell_tax_bps")
            if raw_tax_bps is None:
                raw_tax_bps = (proto_raw or {}).get("sell_tax_bps", 0.0)
            sell_tax_bps = float(raw_tax_bps or 0.0)
            tax_desc = describe_sell_tax(sell_tax_model, sell_tax_bps)
            fee_bps = (ex_raw or {}).get("fee_bps")
            if fee_bps is None and proto_raw:
                fee_bps = proto_raw.get("fee_bps")
            slip_bps = (ex_raw or {}).get("slippage_bps")
            if slip_bps is None and proto_raw:
                slip_bps = proto_raw.get("slippage_bps")
            flat_bps = (ex_raw or {}).get("flat_execution_charge_bps")
            if flat_bps is None and fee_bps is not None and slip_bps is not None:
                flat_bps = float(fee_bps) + float(slip_bps)
            min_fee = (ex_raw or {}).get("min_fee")
            if min_fee is None and proto_raw:
                min_fee = proto_raw.get("min_fee")
            if ex_raw or proto_raw:
                summary: dict = {
                    "fee_bps": float(fee_bps) if fee_bps is not None else None,
                    "slippage_bps": float(slip_bps) if slip_bps is not None else None,
                    "flat_execution_charge_bps": float(flat_bps) if flat_bps is not None else None,
                    "min_fee": float(min_fee) if min_fee is not None else None,
                    "sell_tax_model": sell_tax_model,
                    "sell_tax_description": tax_desc,
                }
                if fee_bps is not None and slip_bps is not None and flat_bps is not None:
                    summary["flat_execution_charge_breakdown"] = (
                        f"{float(fee_bps):g} bps commission + {float(slip_bps):g} bps cash slippage = {float(flat_bps):g} bps combined cash charge per side"
                    )
                if sell_tax_model == "a_share":
                    summary["sell_tax_effective_rule"] = (
                        "Dynamic A-share stamp duty charged on sells by trade date (10 bps before 2023-08-28, 5 bps from 2023-08-28). "
                        "This is NOT 0 bps sell tax; flat sell_tax_bps is unused under sell_tax='a_share'."
                    )
                else:
                    summary["sell_tax_effective_rule"] = tax_desc
                metrics = body.get("metrics") if isinstance(body.get("metrics"), dict) else {}
                if metrics.get("total_execution_cost") is not None:
                    summary["actual_total_execution_cost"] = metrics["total_execution_cost"]
                content["execution_cost_summary"] = summary
            # In the reviewer-only projection, replace the unused sell_tax_bps=0 placeholder under dynamic a_share tax
            # so review models cannot confuse it with "0 bps sell tax". Stored receipts remain untouched.
            if sell_tax_model == "a_share":
                for section_key in ("execution", "protocol"):
                    sec = content.get(section_key)
                    if isinstance(sec, dict) and sec.get("sell_tax") == "a_share":
                        patched = dict(sec)
                        patched.pop("sell_tax_bps", None)
                        patched["sell_tax_description"] = tax_desc
                        patched["sell_tax_effective"] = "dynamic_a_share_by_trade_date (10 bps pre-2023-08-28, 5 bps from 2023-08-28)"
                        content[section_key] = patched
            proj["content"] = content
            return proj

        engine = app()
        proposal = engine.assets.proposal(proposal_id)
        items = []
        for ref in proposal["refs"][:12]:
            meta = engine.store.artifact_meta(ref)
            if meta["scope"] == "accept":
                continue
            # A computed result reads as the bounded overview agents get (metrics, candidate, protocol, execution
            # summary): its raw opening is order detail. Text evidence (transcripts, diagnoses) reads as written.
            body = engine.store.artifact(ref)
            text = _json.dumps(_reviewer_backtest_overview(body) if meta["kind"] in {"backtest", "factor_analysis"} else capture_view(body), ensure_ascii=False)
            # A proposal keeps its evidence as projections; what each projects (a diagnosis, a capture) is what a
            # reviewer and a replay look for. A diagnosis is read whole (it holds at most 20 findings): the replay
            # parses it to find the step its cause is placed at.
            # A projected ref need not be an artifact: a bound asset version, a study or a resource has no artifact kind.
            source = None
            if meta["kind"] == "evidence_projection" and body.get("source_ref"):
                try:
                    source = engine.store.artifact_meta(str(body["source_ref"]).split(":", 1)[0])["kind"]
                except Refusal as error:
                    if error.code != "unknown_artifact":
                        raise
            limit = len(text) if "diagnosis" in (meta["kind"], source) else EVIDENCE_LIMIT
            item = {"ref": ref, "kind": meta["kind"], "content": bounded(text, limit), "shortened": len(text) > limit}
            if source:
                item["source_kind"] = source
            items.append(item)
        return {"proposal_id": proposal_id, "items": items}

    @service.post("/v1/experience")
    def experience(body: Experience):
        """A captured stretch of agent work, as learning input; it holds no sealed evidence."""
        # Characters, not escaped bytes: Chinese text would otherwise count six times.
        from raqs.capture_views import validate_capture
        validate_capture(body.transcript)
        engine = app()
        # The host's facts beside the work (which asset versions were loaded, shown and read; who handed what to whom):
        # what learning judges with and may not contradict.
        facts = engine.work_facts.matrix(list(body.conversations))
        ref = engine.store.put({"source": body.source, "transcript": body.transcript, "work_facts": facts}, kind="experience_transcript", scope="shared")
        return {"artifact_id": ref}

    # Host-only IPC; none of these ledger operations is registered as an agent capability.
    @service.post("/v1/model-budget/admit")
    def model_budget_admit(body: ModelCallBudget):
        return app().model_budgets.admit(body.call, body.limits)

    @service.post("/v1/model-budget/settle")
    def model_budget_settle(body: Settlement):
        return app().model_budgets.settle(body)

    @service.get("/v1/model-budget")
    def model_budget_status(request_root: str | None = None):
        return app().model_budgets.status(request_root)

    @service.post("/v1/work-facts")
    def work_facts_record(body: WorkFactBatch):
        return {"added": app().work_facts.record(list(body.facts))}

    @service.get("/v1/learning/shared-requests")
    def learning_shared_requests(limit: int = 200):
        """Shared change requests package revisions filed, newest first (platform design §303)."""
        from raqs.capabilities.learning import shared_requests

        return {"requests": shared_requests(app().store, max(1, min(limit, 500)))}

    @service.get("/v1/work-facts/readers")
    def work_facts_readers(assets: str = "", days: int = 30):
        """Which agents read each asset lately, by root requests (platform design §303)."""
        return {"readers": app().work_facts.readers([item for item in assets.split(",") if item][:200], max(1, min(days, 365)))}

    @service.get("/v1/work-facts/misses")
    def work_facts_misses(days: int = 14):
        return {"misses": app().work_facts.misses(max(1, min(days, 90)))}

    @service.post("/v1/work-facts/matrix")
    def work_facts_matrix(body: FactConversations):
        return app().work_facts.matrix(list(body.conversations), body.root)

    @service.post("/v1/usage-judgements")
    def usage_judgements(body: UsageJudgements):
        return app().work_facts.judge(body.root, list(body.conversations), [item.model_dump() for item in body.items])

    @service.get("/v1/work-facts/activity")
    def work_facts_activity(days: int = 14):
        return app().work_facts.activity(max(1, min(days, 90)))

    @service.get("/v1/work-facts/assets/{asset_id}")
    def work_facts_asset(asset_id: str, version: str | None = None):
        return app().work_facts.of_asset(asset_id, version)

    @service.get("/v1/assets/{asset_id}")
    def asset_history(asset_id: str):
        return app().assets.history(asset_id)

    # Adopted strategies followed on the data after their research; evaluation only.
    @service.get("/v1/strategies/tracking")
    def strategies_tracking():
        return {"strategies": app().tracking.list()}

    @service.post("/v1/strategies/{strategy_id}/tracking")
    def strategy_track(strategy_id: str):
        return app().tracking.update(strategy_id)

    # How each strategy is measured (raqs/strategy_rules.py): only the user changes it, and every figure follows.
    @service.get("/v1/strategies/{strategy_id}/rules")
    def strategy_rules(strategy_id: str):
        return app().strategy_rules.view(strategy_id)

    @service.put("/v1/strategies/{strategy_id}/rules")
    def strategy_rules_change(strategy_id: str, body: RulesChange):
        return app().strategy_rules.change(strategy_id, body.changes, body.reason)

    @service.post("/v1/assets/proposals/{proposal_id}/compare")
    def proposal_compare(proposal_id: str):
        return app().strategy_rules.compare(proposal_id)

    # What became of adopted learned changes (raqs/outcomes.py): the curator records one reflection per change.
    @service.post("/v1/learning/outcomes")
    def learning_outcome(body: Outcome):
        return app().outcomes.record(body)

    @service.get("/v1/learning/outcomes")
    def learning_outcomes(proposals: str = ""):
        return {"outcomes": app().outcomes.of([item for item in proposals.split(",") if item])}

    # Reruns of a corrected step with its original assets, kept as evidence a learning study reads (§39.3).
    @service.post("/v1/learning/reruns")
    def learning_reruns(body: Reruns):
        store = app().store
        store.artifact(body.capture)
        return {"artifact_id": store.put(body.model_dump(), kind="rerun", scope="shared", refs=[body.capture])}

    @service.post("/v1/learning/probes")
    def learning_probes(body: ProbeKept):
        store = app().store
        request = store.task(body.study)["request"]
        if request.get("kind") != "learning" or body.capture not in request.get("feedback_refs", []):
            raise Refusal("probe_scope", "A probe is kept for a learning study, on work it was given")
        return {"artifact_id": store.put(body.model_dump(exclude={"study"}), kind="learning_probe", task_id=body.study, refs=[body.capture])}

    # A learned candidate replayed on the work it came from (raqs/replays.py): the studio runs it, the engine keeps it.
    @service.post("/v1/assets/proposals/{proposal_id}/replay")
    def proposal_replay(proposal_id: str, body: Replay):
        return app().replays.record(proposal_id, body)

    @service.get("/v1/experience/{artifact_id}")
    def experience_read(artifact_id: str):
        from raqs.replays import experience

        return experience(app().store, artifact_id)

    @service.post("/v1/assets/proposals/{proposal_id}/separate")
    def proposal_separate(proposal_id: str, body: KeepSeparately):
        return app().keep_separately(proposal_id, body.review_ref, body.name)

    @service.post("/v1/assets/similar")
    def assets_similar(body: SimilarQuery):
        probe = AssetContent(kind=body.kind, name=body.name or body.kind, scope=body.scope or body.name or body.kind, content={})
        return {"similar": app().assets.similar(probe, exclude="")}

    # What the platform itself installs, such as its built-in Strategy Researcher: a direct write whose history says the
    # platform made it. It replaces only what the platform installed; anyone else's version wins.
    @service.post("/v1/assets/{asset_id}/install")
    def asset_install(asset_id: str, body: PlatformInstall):
        import json as _json

        from raqs.assets import USERCARD

        engine = app()
        parsed_asset = AssetContent.model_validate(body.asset)
        if parsed_asset.kind in ("memory_entry", "usercard") or asset_id == USERCARD:
            raise Refusal(
                "memory_access",
                "Memory entries and UserCard cannot be installed or overwritten through generic platform asset install",
            )
        existing_row = engine.store.db.execute(
            "SELECT body FROM assets WHERE id=? ORDER BY created DESC LIMIT 1", (asset_id,)
        ).fetchone()
        if existing_row is not None:
            existing_kind = _json.loads(existing_row["body"]).get("kind")
            if existing_kind in ("memory_entry", "usercard"):
                raise Refusal(
                    "memory_access",
                    "Memory entries and UserCard cannot be overwritten through generic platform asset install",
                )
        if body.parent_version is not None:
            # Whose version it is: a migration's carries over its parent's author (none for a first version the
            # migration made from a built-in agent's definition, which the platform installed).
            versions = {item["version"]: item for item in engine.assets.lineage(asset_id)["versions"]}
            found, origin = versions.get(body.parent_version), None
            while found is not None:
                origin = found["origin"]
                if origin["kind"] != "migration":
                    break
                found = versions.get(found["parent"])
            if not origin or origin["kind"] not in ("platform", "migration"):
                raise Refusal("asset_owned", "Someone other than the platform changed this asset; the platform leaves it")
        return engine.assets.edit_by_user(asset_id, parsed_asset, body.parent_version, body.reason, source="platform")

    # Automatic research (raqs/improvement.py): the user starts, pauses, finishes or stops it and alone changes the
    # rules; the Studio schedules rounds and concludes campaigns.
    @service.get("/v1/improvement")
    def improvement_list():
        return {"loops": app().improvement.list()}

    @service.get("/v1/improvement/outcomes")
    def improvement_outcomes():
        return {"loops": app().improvement.outcomes()}

    # Automatic research on a question (§43.9): started by the user from the draft the assistant made of it.
    @service.post("/v1/improvement/lines")
    def improvement_line_start(body: dict):
        return app().improvement.start_line(body)

    @service.get("/v1/improvement/{strategy_id}")
    def improvement_status(strategy_id: str):
        return app().improvement.status(strategy_id)

    @service.get("/v1/improvement/{strategy_id}/draft")
    def improvement_draft(strategy_id: str):
        return app().improvement.draft(strategy_id)

    @service.get("/v1/improvement/{strategy_id}/campaigns/{campaign_id}")
    def improvement_campaign(strategy_id: str, campaign_id: str):
        value = app().improvement.campaign(campaign_id)
        if value["strategy"] != strategy_id:
            raise Refusal("campaign_strategy", "This campaign belongs to another strategy")
        return value

    @service.post("/v1/improvement/{strategy_id}")
    def improvement_start(strategy_id: str, body: CampaignStart):
        return app().improvement.start(strategy_id, settings=body.settings, changes=body.changes, reason=body.reason or "Set when you started automatic research")

    @service.post("/v1/improvement/{strategy_id}/finish")
    def improvement_finish(strategy_id: str):
        return app().improvement.finish_now(strategy_id)

    @service.post("/v1/improvement/campaigns/{campaign_id}/conclude")
    def improvement_conclude(campaign_id: str):
        return app().improvement.conclude(campaign_id)

    @service.put("/v1/improvement/{strategy_id}/settings")
    def improvement_configure(strategy_id: str, body: LoopSettingsChange):
        return app().improvement.configure(strategy_id, body.settings, body.state)

    @service.post("/v1/improvement/{strategy_id}/conversation")
    def improvement_attach(strategy_id: str, body: LoopConversation):
        app().improvement.attach(strategy_id, body.conversation)
        return app().improvement.status(strategy_id)

    @service.post("/v1/improvement/{strategy_id}/claim")
    def improvement_claim(strategy_id: str):
        return app().improvement.claim(strategy_id)

    @service.get("/v1/improvement/rounds/{round_id}/brief")
    def improvement_brief(round_id: str):
        return app().improvement.brief(round_id)

    @service.post("/v1/improvement/rounds/{round_id}/dispatched")
    def improvement_dispatched(round_id: str):
        return app().improvement.dispatched(round_id)

    @service.post("/v1/improvement/rounds/{round_id}/settle")
    def improvement_settle(round_id: str):
        return app().improvement.settle(round_id)

    @service.post("/v1/improvement/rounds/{round_id}/fail")
    def improvement_fail(round_id: str, body: RoundFail):
        return app().improvement.fail(round_id, body.reason)

    @service.get("/v1/assets/{asset_id}/lineage")
    def asset_lineage(asset_id: str):
        return app().lineage(asset_id)

    @service.post("/v1/assets/proposals")
    def propose_build(body: BuildProposal):
        asset_obj = AssetContent.model_validate(body.asset)
        existing_kind_row = app().store.db.execute(
            "SELECT json_extract(body, '$.kind') AS k FROM assets WHERE id=? LIMIT 1", (body.asset_id,)
        ).fetchone()
        if (
            asset_obj.kind in ("memory_entry", "usercard")
            or str(body.asset_id).startswith(("memory-", "usercard"))
            or (existing_kind_row is not None and existing_kind_row["k"] in ("memory_entry", "usercard"))
        ):
            raise Refusal("memory_proposal_forbidden", "Memory entries and UserCard must use the dedicated memory confirmation plane")
        return app().assets.propose_build(
            body.build_id, body.asset_id, asset_obj, body.record, body.rationale,
            parent_version=body.parent_version, playbook=body.playbook, role=body.role, basis=body.basis, mounts=body.mounts,
            mounts_remove=body.mounts_remove, placement=body.placement, supersedes=body.supersedes,
        )

    @service.get("/v1/assets/{asset_id}/build-basis")
    def build_basis(asset_id: str):
        return app().assets.build_basis(asset_id)

    @service.get("/v1/assets/builds/catalog")
    def build_catalog(text: str, kinds: str = "skill,plugin,agent", limit: int = 8):
        from raqs.builds import search_catalog

        selected = frozenset(kinds.split(","))
        if selected - {"skill", "plugin", "agent"}:
            raise Refusal("build_catalog_kind", "Choose from skill, plugin and agent")
        return search_catalog(app().assets, app().retrieval, text[:2000], selected, max(1, min(limit, 12)))

    @service.post("/v1/assets/builds/publish")
    def publish_build(body: BuildPublication):
        payload = {k: v for k, v in body.model_dump().items() if k not in ("placement", "supersedes")}
        return app().publish_build(**{**payload, "asset": AssetContent.model_validate(body.asset)})

    @service.post("/v1/assets/builds/configuration")
    def build_configuration(body: BuildConfiguration):
        from raqs.builds import configuration

        return configuration(app().assets, body.asset_id, body.basis, body.mounts, mounts_remove=body.mounts_remove, freeze=body.freeze, trial_id=body.trial_id, proposal_id=body.proposal_id)

    @service.post("/v1/assets/proposals/{proposal_id}/review")
    def review(proposal_id: str, body: Review):
        return {"review_ref": app().assets.record_review(proposal_id, body.reviewer, body.findings, body.passed, trial_id=body.trial_id)}

    @service.post("/v1/assets/proposals/{proposal_id}/decide")
    def decide(proposal_id: str, body: Decision):
        return app().decide(
            proposal_id,
            body.review_ref,
            body.approve,
            body.mount_on,
            body.reason,
            body.grant,
            expected_source_epochs=body.expected_source_epochs,
        )

    @service.post("/v1/assets/proposals/decide-together")
    def decide_together(body: GroupDecision):
        return app().decide_together([item.model_dump() for item in body.decisions])

    @service.post("/v1/assets/{asset_id}/rollback")
    def rollback(asset_id: str, body: Rollback):
        engine = app()
        rolled = engine.rollback(asset_id, body.version, body.reason, plugin_use_upstream=body.plugin_use_upstream,
                                 plugin_resolution=body.plugin_resolution.model_dump() if body.plugin_resolution else None)
        return {**engine.assets.history(asset_id), "rolled_back": rolled}

    # One adopted change taken back on the version in use, later changes kept (platform design §44.4).
    @service.post("/v1/assets/proposals/{proposal_id}/take-back")
    def take_back(proposal_id: str, body: Reason):
        return {"taken_back": app().take_back(proposal_id, body.reason)}

    @service.post("/v1/assets/{asset_id}/retire")
    def retire(asset_id: str, body: Reason):
        return app().retire(asset_id, body.reason)

    @service.post("/v1/episodes/{conversation}")
    def episodes_sync(conversation: str, body: EpisodeSync):
        from raqs.episodes import Episodes

        return Episodes(app().store).sync(
            conversation,
            [part.model_dump() for part in body.parts],
            revision=body.revision,
            owner_uid=body.owner_uid,
        )

    @service.get("/v1/episodes/{conversation}/state")
    def episodes_state(conversation: str, owner_uid: str | None = None):
        from raqs.episodes import Episodes

        return Episodes(app().store).state(conversation, owner_uid=owner_uid)

    @service.get("/v1/episodes/{conversation}/search")
    def episodes_search(
        conversation: str,
        query: str,
        limit: int = 5,
        min_revision: int | None = None,
        owner_uid: str | None = None,
        expected_digest: str | None = None,
    ):
        from raqs.episodes import Episodes

        return Episodes(app().store).search(
            app().retrieval,
            conversation,
            query,
            max(1, min(limit, 20)),
            min_revision=min_revision,
            owner_uid=owner_uid,
            expected_digest=expected_digest,
        )

    @service.get("/v1/episodes/{conversation}/{part}")
    def episode_read(
        conversation: str,
        part: str,
        min_revision: int | None = None,
        owner_uid: str | None = None,
        expected_digest: str | None = None,
    ):
        from raqs.episodes import Episodes

        return Episodes(app().store).read(
            conversation,
            part,
            min_revision=min_revision,
            owner_uid=owner_uid,
            expected_digest=expected_digest,
        )

    # The Market view's reads (§186), read only: one symbol's bars in both price bases with its state each session, a
    # run's holdings, and its trades in one symbol, from the run's own receipt.
    @service.get("/v1/market/{dataset}/{symbol}")
    def market_bars(dataset: str, symbol: str, start: str | None = None, end: str | None = None):
        return app().market.bars(dataset, symbol, start, end)

    @service.get("/v1/runs/{run}/holdings")
    def run_holdings(run: str):
        return app().market.holdings(run)

    @service.get("/v1/runs/{run}/holdings/{symbol}")
    def run_holding(run: str, symbol: str):
        return app().market.holding(run, symbol)

    # How a run held its money (§187): each rebalance's intent and fills, and its holdings, cash and industries by day.
    @service.get("/v1/runs/{run}/rebalances")
    def run_rebalances(run: str):
        return app().market.rebalances(run)

    @service.get("/v1/runs/{run}/exposure")
    def run_exposure(run: str):
        return app().market.exposure(run)

    # Where the data comes from (§188): the data connectors with the snapshot families they made.
    # Downloads under way in this process, with their stage, for pages to show while they run (§229).
    @service.get("/v1/data/operations")
    def data_operations():
        from raqs.market_data import operations

        return {"operations": operations()}

    @service.get("/v1/data/sources")
    def data_sources_read():
        from raqs.data_sources import data_sources

        engine = app()
        return data_sources(engine.datasets, engine.assets)

    @service.get("/v1/web/status")
    def web_status_read():
        from raqs import web

        return web.status()

    # The user's own conversations by what was said in them (§171): the Studio replaces a conversation's requests when
    # it changed, removes a deleted one, and searches; no agent tool reaches this kind.
    @service.get("/v1/conversation-turns/taken")
    def conversation_turns_taken():
        from raqs.conversation_turns import ConversationTurns

        return {"taken": ConversationTurns(app().store).taken()}

    @service.post("/v1/conversation-turns/search")
    def conversation_turns_search(body: ConversationTurnsSearch):
        from raqs.conversation_turns import ConversationTurns

        return ConversationTurns(app().store).search(app().retrieval, body.query, body.conversations, body.limit)

    @service.post("/v1/conversation-turns/{conversation}")
    def conversation_turns_sync(conversation: str, body: ConversationTurnsSync):
        from raqs.conversation_turns import ConversationTurns

        return ConversationTurns(app().store).sync(conversation, body.updated, [turn.model_dump() for turn in body.turns])

    @service.delete("/v1/conversation-turns/{conversation}")
    def conversation_turns_remove(conversation: str):
        from raqs.conversation_turns import ConversationTurns

        return ConversationTurns(app().store).remove(conversation)

    @service.post("/v1/retrieval/tools")
    def retrieval_tools(body: ToolRanking):
        from raqs.retrieval import rank_tools

        return rank_tools(app().retrieval, body.query, body.tools)

    @service.get("/v1/files/search")
    def files_search(query: str, limit: int = 12):
        from raqs.workspace_index import search_files

        return search_files(app(), query, max(1, min(limit, 40)))

    @service.get("/v1/datasets/{dataset}/facts")
    def dataset_facts(dataset: str):
        return app().datasets.facts(dataset)

    @service.get("/v1/audit/non-pit-industry")
    def audit_non_pit_industry():
        from raqs.universe import audit_non_pit_industry_report

        engine = app()
        return audit_non_pit_industry_report(engine.store, engine.datasets)

    @service.get("/v1/datasets/{dataset}/refresh-source")
    def dataset_refresh_source(dataset: str):
        from raqs.market_data import refresh_spec

        datasets = app().datasets
        return {"connector": refresh_spec(datasets.metadata(datasets.latest(dataset))).get("source") or "a-share-market"}

    @service.get("/v1/resources")
    def resource_catalog(limit: int = 6):
        return app().resources.catalog(max(1, min(limit, 20)))

    @service.post("/v1/resources/tree")
    def resource_tree(body: NavigationTreeQuery):
        engine = app()
        if body.study_id:
            admitted = next(
                (event["body"] for event in reversed(engine.store.events(body.study_id, ("admitted",)))),
                None,
            )
            if admitted is None:
                raise Refusal("task_missing", body.study_id)
            bindings = list(admitted.get("resource_bindings") or [])
            task = engine.store.task(body.study_id)
            req_dict = task.get("request") or {}
            proto_dict = req_dict.get("protocol") or {}
            search_end = proto_dict.get("search_end")
            if search_end:
                from raqs.resources import check_web_resource_temporal_fence
                from raqs.universe import dataset_clock_context

                ds_id = req_dict.get("dataset")
                ds_meta = engine.datasets.metadata(ds_id) if ds_id else None
                proto_region, _ = dataset_clock_context(ds_meta, region=proto_dict.get("region"))
                for b in bindings:
                    check_web_resource_temporal_fence(
                        engine.resources, b["resource_id"], b.get("revision"), search_end, region=proto_region
                    )
        else:
            bindings = [
                {"resource_id": item["id"], "revision": item["revision"], "sections": []}
                for item in engine.resources.list()
            ]
        return engine.resources.navigation_tree(
            bindings,
            resource_ids=body.resource_ids,
            max_nodes_per_doc=body.max_nodes_per_doc,
        )

    @service.post("/v1/analytical/query")
    def analytical_query(body: AnalyticalQueryBody):
        from raqs.analytical import execute_analytical_query

        engine = app()
        return execute_analytical_query(
            engine.store,
            engine.datasets,
            sql=body.sql,
            dataset_id=body.dataset_id,
            artifact_id=body.artifact_id,
            study_id=body.study_id,
            include_dataset=body.include_dataset,
            adjusted=body.adjusted,
            limit=body.limit,
            timeout_s=body.timeout_s,
        )

    @service.post("/v1/verifiers/pit-no-lookahead")
    def verify_pit_no_lookahead_endpoint(body: PitNoLookaheadBody):
        return app().verify_pit_no_lookahead(body.decision_time_utc, body.records)

    @service.post("/v1/verifiers/citation-memory")
    def verify_citation_memory_endpoint(body: CitationMemoryBody):
        return app().verify_citation_memory(
            body.candidate_output,
            body.evidence_texts,
            citations=body.citations,
            withdrawn_memory_tokens=body.withdrawn_memory_tokens,
        )

    @service.post("/v1/verifiers/{verifier_id}/run")
    def run_verifier(verifier_id: str, body: VerifierRunBody):
        return app().verifiers.run(verifier_id, body.payload)

    @service.post("/v1/filings/extract")
    def extract_filing_endpoint(body: FilingExtractBody):
        return app().extract_filing(
            resource_id=body.resource_id,
            instrument=body.instrument,
            fiscal_period=body.fiscal_period,
            report_type=body.report_type,
            revision_id=body.revision_id,
            announced_at=body.announced_at,
            effective_at=body.effective_at,
            revision=body.revision,
            supersedes=body.supersedes,
            trading_dates=body.trading_dates,
            region=body.region,
            extraction_mode=body.extraction_mode,
            window_start=body.window_start,
            decision_time_utc=body.decision_time_utc,
            model_knowledge_cutoff=body.model_knowledge_cutoff,
        )

    @service.post("/v1/subledgers/reconcile")
    def reconcile_subledger_endpoint(body: SubledgerReconcileBody):
        engine = app()
        receipt = body.receipt
        resolved_artifact_id: str | None = None
        if receipt is None:
            art_id = str(body.artifact_id or "").strip()
            if not art_id and body.run_id:
                run_row = engine.store.db.execute(
                    "SELECT artifact_id FROM runs WHERE id=? ORDER BY created DESC LIMIT 1",
                    (str(body.run_id).strip(),),
                ).fetchone()
                if run_row is not None and run_row["artifact_id"]:
                    art_id = str(run_row["artifact_id"])
            if not art_id and body.study_id:
                run_row = engine.store.db.execute(
                    "SELECT artifact_id FROM runs WHERE task_id=? AND split='search' AND status='completed' AND purpose NOT IN ('factor','stress') ORDER BY created DESC LIMIT 1",
                    (str(body.study_id).strip(),),
                ).fetchone()
                if run_row is not None and run_row["artifact_id"]:
                    art_id = str(run_row["artifact_id"])
            if not art_id:
                raise Refusal("subledger_receipt_missing", "Supply a subledger receipt, artifact_id, run_id, or study_id")
            meta = engine.store.artifact_meta(art_id)
            if meta.get("scope") == "accept":
                raise Refusal("sealed_evidence", "Do not reconcile sealed acceptance receipts through subledger tools")
            receipt = engine.store.artifact(art_id, task_id=meta.get("task_id"))
            if receipt.get("split") == "accept":
                raise Refusal("sealed_evidence", "Do not reconcile sealed acceptance receipts through subledger tools")
            resolved_artifact_id = art_id
        kwargs: dict = {}
        basis_note: str | None = None
        if body.kind == "index_enhanced":
            pit_weights = body.pit_benchmark_weights
            if not pit_weights and isinstance(receipt, dict):
                pit_weights = receipt.get("pit_benchmark_weights")
            if not pit_weights and resolved_artifact_id and isinstance(receipt, dict) and receipt.get("dataset"):
                # Derive exact equal-weight PIT eligible universe weights for the receipt's dates when reconciling a recorded backtest.
                from raqs.contracts import Protocol
                from raqs.universe import select

                ds_id = str(receipt["dataset"])
                daily_dates = [row["date"] for row in (receipt.get("daily") or []) if isinstance(row, dict) and row.get("date")]
                if daily_dates:
                    proto_raw = receipt.get("protocol") if isinstance(receipt.get("protocol"), dict) else {}
                    proto = Protocol.model_validate(proto_raw) if proto_raw else None
                    frame = engine.datasets.frame(ds_id, through=max(daily_dates))
                    ds_meta = engine.datasets.metadata(ds_id)
                    attrs = engine.datasets.pit_attributes(ds_id)
                    pool = select(
                        frame,
                        attrs,
                        proto.universe if proto else (),
                        proto.region if proto else "cn",
                        metadata=ds_meta,
                    )
                    elig = pool[pool["eligible"]]
                    derived: dict[str, dict[str, float]] = {}
                    for day, grp in elig.groupby("date"):
                        syms = sorted(set(str(s) for s in grp["instrument"].tolist()))
                        if syms:
                            w = 1.0 / len(syms)
                            derived[str(day)] = {s: w for s in syms}
                    if derived:
                        pit_weights = derived
                        basis_note = "equal_weight_pit_universe"
            if not pit_weights:
                raise Refusal("pit_benchmark_weights", "pit_benchmark_weights is required for index_enhanced reconciliation")
            kwargs["pit_benchmark_weights"] = pit_weights
            if body.max_active_industry is not None:
                kwargs["max_active_industry"] = body.max_active_industry
            if body.max_active_size is not None:
                kwargs["max_active_size"] = body.max_active_size
            if body.max_tracking_error is not None:
                kwargs["max_tracking_error"] = body.max_tracking_error
            kwargs["tracking_error_slack"] = body.tracking_error_slack
            if body.industries_by_date is not None:
                kwargs["industries_by_date"] = body.industries_by_date
            if body.size_z_by_date is not None:
                kwargs["size_z_by_date"] = body.size_z_by_date
        elif body.kind == "borrowable_long_short":
            if resolved_artifact_id and receipt.get("kind") != "borrowable_long_short_subledger":
                raise Refusal(
                    "subledger_receipt_kind",
                    "This strategy run is a long-only equity backtest receipt, not a borrowable_long_short_subledger receipt; pass a recorded borrowable long-short subledger receipt.",
                )
            if body.pit_borrow_by_date is not None:
                kwargs["pit_borrow_by_date"] = body.pit_borrow_by_date
        elif body.kind == "index_futures_overlay":
            if resolved_artifact_id and receipt.get("kind") != "index_futures_overlay_subledger":
                raise Refusal(
                    "subledger_receipt_kind",
                    "This strategy run is a long-only equity backtest receipt, not an index_futures_overlay_subledger receipt; pass a recorded index futures overlay subledger receipt.",
                )
        if body.tol is not None:
            kwargs["tol"] = body.tol
        res = engine.reconcile_subledger(body.kind, receipt, **kwargs)
        if basis_note:
            res = {**res, "benchmark_weights_basis": basis_note}
        if resolved_artifact_id:
            res = {**res, "source_artifact_id": resolved_artifact_id}
        return res

    @service.post("/v1/backtests/stress")
    def backtest_stress_endpoint(body: dict):
        from raqs.backtest import run_cost_and_delay_stress
        from raqs.contracts import Candidate, Protocol

        engine = app()
        artifact_id = str(body.get("artifact_id") or "").strip()
        if not artifact_id and body.get("run_id"):
            run_row = engine.store.db.execute(
                "SELECT artifact_id FROM runs WHERE id=? ORDER BY created DESC LIMIT 1",
                (str(body.get("run_id")).strip(),),
            ).fetchone()
            if run_row is not None and run_row["artifact_id"]:
                artifact_id = str(run_row["artifact_id"])
        if not artifact_id:
            raise Refusal("stress_artifact", "artifact_id or run_id is required")
        meta = engine.store.artifact_meta(artifact_id)
        if meta["kind"] != "backtest":
            raise Refusal("stress_artifact", "Select a completed backtest receipt")
        if meta.get("scope") == "accept":
            raise Refusal("sealed_evidence", "Do not rerun cost/delay stress on sealed acceptance receipts")
        receipt = engine.store.artifact(artifact_id, task_id=meta.get("task_id"))
        if receipt.get("split") == "accept":
            raise Refusal("sealed_evidence", "Do not rerun cost/delay stress on sealed acceptance receipts")
        protocol = Protocol.model_validate(receipt["protocol"])
        candidate = Candidate.model_validate(receipt["candidate"])
        raw_mults = body.get("multipliers") or body.get("cost_multipliers") or (1.0, 1.5, 2.0)
        multipliers = tuple(float(m) for m in raw_mults)
        delay_bars = tuple(int(d) for d in (body.get("delay_bars") or (0, 1)))
        owner_task_id = meta.get("task_id")
        res = run_cost_and_delay_stress(
            engine.engine,
            owner_task_id,
            receipt["dataset"],
            protocol,
            candidate,
            multipliers=multipliers,
            delay_bars=delay_bars,
            split="search",
            look="monitoring",
        )
        capacity_curve = []
        for scale in body.get("capacity_scales") or ():
            s = float(scale)
            if s <= 0:
                continue
            try:
                scaled_proto = protocol.model_copy(update={"initial_cash": float(protocol.initial_cash) * s})
            except Exception as error:
                raise Refusal("stress_contract", f"Invalid capital scale {s}: {error}") from error
            ran = engine.engine.run(
                owner_task_id,
                receipt["dataset"],
                scaled_proto,
                candidate,
                split="search",
                purpose="stress",
                look="monitoring",
            )
            rec = engine.store.artifact(ran["artifact_id"], task_id=owner_task_id)
            ir = rec.get("internal_reconciliation") or {}
            capacity_curve.append({
                "capital_multiplier": s,
                "initial_cash": scaled_proto.initial_cash,
                "run_id": ran["run_id"],
                "artifact_id": ran["artifact_id"],
                "net_return": rec["metrics"].get("net_return"),
                "sharpe": rec["metrics"].get("sharpe"),
                "max_drawdown": rec["metrics"].get("max_drawdown"),
                "turnover": rec["metrics"].get("turnover"),
                "total_execution_cost": rec["metrics"].get("total_execution_cost"),
                "numeric_checks_passed": ir.get("numeric_checks_passed"),
                "max_cash_residual": ir.get("max_cash_residual"),
                "max_position_residual": ir.get("max_position_residual"),
            })
        return {**res, "source_artifact_id": artifact_id, **({"capacity_curve": capacity_curve} if capacity_curve else {})}

    @service.post("/v1/cache/revoke")
    def revoke_cache_endpoint(body: dict | None = None):
        engine = app()
        payload = body or {}
        dataset_id = payload.get("dataset_id") or payload.get("dataset")
        purge_entries = bool(payload.get("purge_entries", True))
        return engine.datasets.revoke_cache(dataset_id=dataset_id, purge_entries=purge_entries)

    @service.get("/v1/datasets/{dataset}/audit-non-pit-industry")
    def audit_non_pit_industry_endpoint(dataset: str):
        from raqs.universe import audit_non_pit_industry_report

        engine = app()
        report = audit_non_pit_industry_report(engine.store, engine.datasets)
        completed = [r for r in report.get("completed_affected", []) if r.get("dataset") == dataset]
        incomplete = [r for r in report.get("incomplete_configured", []) if r.get("dataset") == dataset]
        unverifiable = [r for r in report.get("unverifiable_runs", []) if r.get("dataset") == dataset]
        affected = [r for r in report.get("affected_runs", []) if r.get("dataset") == dataset]
        total_for_ds = engine.store.db.execute("SELECT COUNT(*) FROM runs WHERE dataset=?", (dataset,)).fetchone()[0]
        return {
            "dataset": dataset,
            "total_runs": int(total_for_ds),
            "completed_affected": completed,
            "completed_affected_count": len(completed),
            "incomplete_configured": incomplete,
            "incomplete_configured_count": len(incomplete),
            "unverifiable_runs": unverifiable,
            "unverifiable_count": len(unverifiable),
            "affected_runs": affected,
            "count": len(affected),
        }

    @service.post("/v1/resources/summaries/pending")
    def pending_summaries(body: PendingNavigation):
        return {"items": app().resources.pending_summaries(body.limit, exclude=body.exclude)}

    @service.post("/v1/resources/summaries")
    def store_summaries(body: SummaryBatch):
        return app().resources.store_summaries([item.model_dump() for item in body.summaries], body.model)

    # Notes on figures and tables (§75): the images the documents model reads, and what it wrote; never evidence.
    @service.post("/v1/resources/notes/pending")
    def pending_notes(body: PendingNavigation):
        return {"items": app().resources.pending_notes(min(body.limit, 16), exclude=body.exclude)}

    @service.post("/v1/resources/notes")
    def store_notes(body: NoteBatch):
        return app().resources.store_notes([item.model_dump() for item in body.notes], body.model)

    @service.post("/v1/resources")
    def upload_resource(file: UploadFile = File(...), simulated: bool = Form(False), project: str | None = Form(None)):
        from raqs.data import ingest_report

        engine = app()
        name = Path(file.filename or "upload").name
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / name
            path.write_bytes(file.file.read())
            report_id = ingest_report(engine.store, path, simulated=simulated)
        row = engine.store.db.execute(
            "SELECT resource_id FROM resource_versions WHERE report_id=?", (report_id,)
        ).fetchone()
        if row and project:
            # Uploaded in a project: the original lives in the Library and the project links to it.
            engine.projects.link(project, "resource", row["resource_id"])
        return engine.resources.describe(row["resource_id"]) if row else {"report_id": report_id}

    # A source's kept original as it was uploaded or read (§161), served as its file's own type; refused when only the
    # extracted text was kept, or when the kept file no longer matches its hash.
    @service.get("/v1/resources/{resource_id}/original")
    def resource_original(resource_id: str, revision: str | None = None):
        from raqs.resources import original_format

        path, item = app().resources.original(resource_id, revision)
        _, media_type = original_format(item["metadata"])
        name = str(item["metadata"].get("file_name") or item["title"])
        return FileResponse(path, media_type=media_type, filename=name, content_disposition_type="inline")

    @service.get("/v1/charts/{artifact_id}")
    def chart(artifact_id: str):
        engine = app()
        evidence = engine.store.artifact(artifact_id)
        path, _ = engine.store.chart_file(artifact_id, evidence)
        return FileResponse(path, media_type="image/png")

    return service


def serve(root: Path, settings: Settings, socket: Path):
    """Listen on `socket`; its directory is owner-only, which keeps the socket private."""
    import uvicorn

    socket = socket.resolve()
    socket.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(socket.parent, 0o700)
    if socket.exists():
        socket.unlink()
    log.info("engine listening on %s", socket)
    # The engine belongs to the process that started it: once that process is gone (killed or crashed), stop too, so
    # no engine outlives its studio holding the socket and the stores.
    parent = os.getppid()

    def watch():
        while os.getppid() == parent:
            time.sleep(2)
        log.info("the starting process is gone; stopping")
        os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=watch, daemon=True, name="parent-watch").start()
    uvicorn.run(create_service(root.resolve(), settings), uds=str(socket), log_level="warning", workers=1)
