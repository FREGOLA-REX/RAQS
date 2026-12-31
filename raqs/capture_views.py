"""Bounded learning views and exact originals share one immutable capture and permission identity."""
from raqs.contracts import Refusal, canonical


def validate_capture(transcript):
    if len(canonical(capture_view(transcript, receipts=False))) > 600_000:
        raise Refusal("experience_size", "Capture a smaller stretch of work")
    if len(canonical(transcript).encode("utf-8")) > 32 * 1024 * 1024:
        raise Refusal("experience_original_size", "The exact capture exceeds its 32 MiB storage allowance; capture a smaller stretch without discarding originals")


def capture_view(value, *, path="", receipts=True):
    if isinstance(value, list):
        return [capture_view(item, path=f"{path}/{index}", receipts=receipts) for index, item in enumerate(value)]
    if not isinstance(value, dict):
        return value
    result = {}
    for key, item in value.items():
        section = f"{path}/{str(key).replace('~', '~0').replace('/', '~1')}"
        if key == "_original":
            if receipts:
                result[key] = {"original_section": section, "original_chars": len(canonical(item)), "status": "unabridged content of this part; read this exact selector. Earlier pre-feedback work, when supplied, is original_work or source.original"}
            continue
        result[key] = capture_view(item, path=section, receipts=receipts)
    return result
