"""The engine's compute slots: numerical children queue instead of each taking a core (platform design §43.8)."""

import threading
import time

import pytest

from raqs import process as processes
from raqs.contracts import Refusal


def test_children_beyond_the_slots_wait_their_turn_and_a_stop_ends_the_wait(monkeypatch):
    monkeypatch.setattr(processes, "_SLOTS", threading.BoundedSemaphore(1))
    held, spans = threading.Event(), []

    def run(name):
        with processes.compute_slot(lambda: False):
            start = time.monotonic()
            held.set()
            time.sleep(0.3)
            spans.append((name, start, time.monotonic()))

    first = threading.Thread(target=run, args=("first",))
    first.start()
    held.wait(2)
    second = threading.Thread(target=run, args=("second",))
    second.start()
    first.join(3)
    second.join(3)
    (_, _, first_end), (_, second_start, _) = sorted(spans, key=lambda span: span[1])
    assert second_start >= first_end, "the second child starts only when the first frees its slot"

    with processes.compute_slot(lambda: False):
        stopped = time.monotonic()
        with pytest.raises(Refusal) as refused:
            with processes.compute_slot(lambda: time.monotonic() - stopped > 0.3):
                pass
        assert refused.value.code == "cancelled"
    with processes.compute_slot(lambda: False):
        pass  # the slot was given back


def test_the_number_of_slots_follows_the_setting_or_half_the_cores(monkeypatch):
    monkeypatch.setenv("RAQS_COMPUTE_WORKERS", "3")
    assert processes.compute_workers() == 3
    monkeypatch.setenv("RAQS_COMPUTE_WORKERS", "none")
    monkeypatch.setattr(processes.os, "cpu_count", lambda: 10)
    assert processes.compute_workers() == 5
