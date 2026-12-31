"""Host model-call admission and settlement; raw prompts and invoice guesses never belong here (§88)."""
from __future__ import annotations

import json
import time
from datetime import datetime
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import Field

from raqs.contracts import Refusal, Value, canonical


class ScopeLimit(Value):
    tokens: int | None = Field(default=None, ge=0, strict=True)
    usd_micros: int | None = Field(default=None, ge=0, strict=True)


class ModelLimits(Value):
    request: ScopeLimit = Field(default_factory=ScopeLimit)
    campaign: ScopeLimit = Field(default_factory=ScopeLimit)
    day: ScopeLimit = Field(default_factory=ScopeLimit)


class CallAdmission(Value):
    call_id: str = Field(min_length=1, max_length=160)
    request_root: str = Field(min_length=1, max_length=200)
    campaign: str | None = Field(default=None, min_length=1, max_length=160)
    conversation: str | None = Field(default=None, min_length=1, max_length=40)
    node: str = Field(min_length=1, max_length=80)
    purpose: str = Field(min_length=1, max_length=80)
    provider: str = Field(min_length=1, max_length=80)
    model: str = Field(min_length=1, max_length=160)
    billing_mode: Literal["api", "reported_only"] = "api"
    maximum_usd_micros: int | None = Field(default=None, ge=0, strict=True)
    billing_verified: bool = Field(default=False, strict=True)
    billing_basis: str | None = Field(default=None, min_length=1, max_length=200)


class Settlement(Value):
    call_id: str = Field(min_length=1, max_length=160)
    reported_tokens: int | None = Field(default=None, ge=0, strict=True)
    charged_usd_micros: int | None = Field(default=None, ge=0, strict=True)
    receipt: str = Field(min_length=1, max_length=200)


class ModelBudgets:
    def __init__(self, store, *, now=time.time, timezone="Asia/Shanghai"):
        self.store, self.now, self.timezone = store, now, ZoneInfo(timezone)
        store.db.executescript("""
        CREATE TABLE IF NOT EXISTS model_call_budget (
          call_id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK (json_valid(body)));
        CREATE INDEX IF NOT EXISTS model_budget_request ON model_call_budget(json_extract(body, '$.admission.request_root'));
        CREATE INDEX IF NOT EXISTS model_budget_campaign ON model_call_budget(json_extract(body, '$.admission.campaign'));
        CREATE INDEX IF NOT EXISTS model_budget_day ON model_call_budget(json_extract(body, '$.day'));
        CREATE INDEX IF NOT EXISTS model_budget_state ON model_call_budget(json_extract(body, '$.status'));
        """)

    def _rows(self, field=None, identity=None):
        if field not in (None, "request_root", "campaign", "day"):
            raise ValueError("Unknown budget scope")
        path = f"$.admission.{field}" if field in ("request_root", "campaign") else "$.day"
        # The path is selected only by the fixed whitelist, so SQLite can use its expression index.
        where = "" if field is None else f" WHERE json_extract(body, '{path}') = ?"
        args = () if field is None else (identity,)
        return [json.loads(row[0]) for row in self.store.db.execute("SELECT body FROM model_call_budget" + where, args)]

    @staticmethod
    def _totals(rows):
        costs = [row["charged_usd_micros"] for row in rows if row["charged_usd_micros"] is not None]
        api = [row for row in rows if row["admission"].get("billing_mode", "api") == "api"]
        return {
            "calls": len(rows),
            "reported_tokens": sum(row["reported_tokens"] or 0 for row in rows),
            "unknown_token_calls": sum(row["reported_tokens"] is None for row in rows),
            "charged_usd_micros": sum(costs) if costs else None,
            "unknown_charge_calls": sum(row["charged_usd_micros"] is None for row in rows),
            "reserved_usd_micros": sum((row["admission"]["maximum_usd_micros"] or 0) for row in rows if row["charged_usd_micros"] is None),
            "bound_violations": sum(row["status"] == "bound_violated" for row in rows),
            "reported_only_calls": len(rows) - len(api),
            "api_unknown_unbounded_calls": sum(row["charged_usd_micros"] is None and row["admission"]["maximum_usd_micros"] is None for row in api),
        }

    def status(self, request_root=None):
        """Known totals plus explicit unknowns; charged amounts are not a complete invoice when unknowns remain."""
        return self._totals(self._rows("request_root", request_root) if request_root is not None else self._rows())

    def admit(self, call: CallAdmission, limits: ModelLimits):
        identity = call.model_dump(mode="json")
        policy = limits.model_dump(mode="json")
        with self.store.transaction():
            previous = self.store.db.execute("SELECT body FROM model_call_budget WHERE call_id=?", (call.call_id,)).fetchone()
            if previous:
                row = json.loads(previous[0])
                if row["admission"] != identity or row["limits"] != policy:
                    raise Refusal("budget_identity", "A model call id cannot be reused with a different scope, model, bound or limit")
                return row
            now = self.now()
            day = datetime.fromtimestamp(now, self.timezone).date().isoformat()
            scopes = [("request_root", call.request_root, limits.request), ("day", day, limits.day)]
            if call.campaign is not None:
                scopes.append(("campaign", call.campaign, limits.campaign))
            dollars = call.billing_mode == "api" and any(limit.usd_micros is not None for _, _, limit in scopes)
            if dollars and (not call.billing_verified or not (call.billing_basis or "").strip() or call.maximum_usd_micros is None):
                raise Refusal("budget_meter_unavailable", "A dollar cap requires verified charging and a reservable maximum for this transport; missing or placeholder cost is not free")
            broken = dollars and self.store.db.execute("SELECT 1 FROM model_call_budget WHERE json_extract(body, '$.status')='bound_violated' AND json_extract(body, '$.admission.billing_basis')=? LIMIT 1", (call.billing_basis,)).fetchone()
            if broken:
                raise Refusal("budget_bound_violated", "This transport/pricing certificate exceeded its bound; a revalidated certificate is required before another dollar-budget admission")
            for field, key, limit in scopes:
                totals = self._totals(self._rows(field, key))
                if limit.tokens is not None and totals["reported_tokens"] >= limit.tokens:
                    raise Refusal("budget_exhausted", f"The {field} reported-token threshold has been reached; no new model call was admitted")
                api = self._totals([row for row in self._rows(field, key) if row["admission"].get("billing_mode", "api") == "api"]) if dollars else totals
                if dollars and limit.usd_micros is not None and api["api_unknown_unbounded_calls"]:
                    raise Refusal("budget_meter_unavailable", "Earlier API charges in this scope are unknown and unbounded; reconcile them before claiming a dollar allowance")
                committed = (api["charged_usd_micros"] or 0) + api["reserved_usd_micros"]
                if dollars and limit.usd_micros is not None and committed + call.maximum_usd_micros > limit.usd_micros:
                    raise Refusal("budget_exhausted", f"The {field} dollar allowance cannot reserve this call; no provider request was admitted")
            row = {"admission": identity, "limits": policy, "day": day, "timezone": str(self.timezone), "created": now,
                   "status": "admitted", "reported_tokens": None, "charged_usd_micros": None, "settlements": []}
            self.store.db.execute("INSERT INTO model_call_budget VALUES(?,?)", (call.call_id, canonical(row)))
            return row

    def settle(self, result: Settlement):
        """A missing charge keeps its reservation; only a later authoritative receipt may fill unknown values."""
        receipt = result.model_dump(mode="json")
        with self.store.transaction():
            found = self.store.db.execute("SELECT body FROM model_call_budget WHERE call_id=?", (result.call_id,)).fetchone()
            if found is None:
                raise Refusal("budget_call_missing", "Settle only a host-admitted model call")
            row = json.loads(found[0])
            if receipt in row["settlements"]:
                return row
            for field in ("reported_tokens", "charged_usd_micros"):
                incoming, known = receipt[field], row[field]
                if known is not None and incoming is not None and known != incoming:
                    raise Refusal("budget_settlement", "A settled model usage value cannot be changed by a conflicting receipt")
                if incoming is not None:
                    row[field] = incoming
            row["settlements"].append(receipt)
            bound, charged = row["admission"]["maximum_usd_micros"], row["charged_usd_micros"]
            row["status"] = "bound_violated" if bound is not None and charged is not None and charged > bound else "settled" if row["reported_tokens"] is not None and charged is not None else "unknown"
            row["updated"] = self.now()
            self.store.db.execute("UPDATE model_call_budget SET body=? WHERE call_id=?", (canonical(row), result.call_id))
            return row

    def reconcile_stale_admitted(self, *, stale_after_seconds: float = 1800.0) -> list[dict]:
        """Reconcile orphaned `admitted` budget reservations left behind by a hard crash or SIGKILL.

        Transitions stale `status='admitted'` rows older than `stale_after_seconds` to `status='unknown'`
        while preserving `reserved_usd_micros` fail-closed so unsettled API charges are never treated as free.
        """
        now = self.now()
        reconciled: list[dict] = []
        with self.store.transaction():
            rows = self.store.db.execute(
                "SELECT call_id, body FROM model_call_budget WHERE json_extract(body, '$.status')='admitted'"
            ).fetchall()
            for call_id, raw_body in rows:
                row = json.loads(raw_body)
                created = float(row.get("created") or 0.0)
                if (now - created) < stale_after_seconds:
                    continue
                row["status"] = "unknown"
                row["reconciled_reason"] = "stale_admitted_orphan"
                row["updated"] = now
                self.store.db.execute("UPDATE model_call_budget SET body=? WHERE call_id=?", (canonical(row), call_id))
                reconciled.append({"call_id": call_id, "status": "unknown", "created": created, "updated": now})
        return reconciled
