"""Qualification of a versioned memory entry, separate from its historical applicability (§87)."""
from datetime import datetime

from pydantic import Field, model_validator

from raqs.contracts import Value
from raqs.instruction_text import check_instruction_text


def instant(value: str) -> float:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("Memory validity requires a timezone")
    return parsed.timestamp()


class MemoryQualification(Value):
    valid_from: str | None = Field(default=None, description="Timezone-aware ISO8601 start of current guidance, inclusive; not historical sample applicability")
    valid_until: str | None = Field(default=None, description="Timezone-aware ISO8601 end of current guidance, exclusive; missing means unbounded")
    confidence: float | None = Field(default=None, ge=0, le=1, description="Declared assessment, not a calibrated probability; omitted means unknown")
    confidence_basis: str | None = Field(default=None, min_length=1, max_length=300)

    @model_validator(mode="after")
    def qualified(self):
        start = instant(self.valid_from) if self.valid_from is not None else None
        end = instant(self.valid_until) if self.valid_until is not None else None
        if start is not None and end is not None and end <= start:
            raise ValueError("Memory validity must end after it starts")
        if (self.confidence is None) != (self.confidence_basis is None):
            raise ValueError("Declared confidence and its basis must be supplied together")
        if self.confidence_basis is not None:
            if not self.confidence_basis.strip():
                raise ValueError("A confidence basis must contain substantive text")
            check_instruction_text(self.confidence_basis, "memory_entry.confidence_basis")
        return self


FIELDS = tuple(MemoryQualification.model_fields)


def qualification(content: dict) -> dict:
    return {key: content[key] for key in FIELDS if content.get(key) is not None}


def validity(content: dict, now: float) -> str:
    if content.get("valid_from") is not None and now < instant(content["valid_from"]):
        return "not_yet_valid"
    if content.get("valid_until") is not None and now >= instant(content["valid_until"]):
        return "expired"
    return "current"
