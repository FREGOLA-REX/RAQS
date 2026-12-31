"""Historical run rows are evidence; the live numerical owner controls background yielding (§112)."""
import threading

import numpy as np
import pytest

from raqs import process as processes
from raqs import retrieval
from raqs.retrieval import Chunk, Document


class Embedding:
    cache_key = "activity-control"
    unavailable = None

    def embed(self, texts, *, query):
        return np.ones((len(texts), 3), dtype=np.float32)


def one_tick(app, monkeypatch):
    """Execute the actual worker loop once; stop before its next sleep, with no leaked test thread."""
    targets = []

    class Worker:
        def __init__(self, *, target, **kwargs):
            targets.append(target)

        def start(self):
            pass

    class FinishedTick(Exception):
        pass

    ticks = 0

    def sleep(_):
        nonlocal ticks
        ticks += 1
        if ticks > 1:
            raise FinishedTick

    with monkeypatch.context() as patch:
        patch.setattr(retrieval.threading, "Thread", Worker)
        patch.setattr(retrieval.time, "sleep", sleep)
        patch.setattr(retrieval.PROCESS, "mode", "hybrid")
        patch.setattr(retrieval.PROCESS, "embedder", Embedding())
        patch.setattr(retrieval, "adapters", lambda _: [])
        retrieval.start_indexer(lambda: app, interval=.01)
        with pytest.raises(FinishedTick):
            targets[0]()


def pending_chunk(app):
    app.retrieval.index(Document("source", "source-one", "v1", "Source", (Chunk("text", "A complete source awaiting its search vector.", {"page": 1}),)))


@pytest.mark.parametrize("state", ["completed", "failed"])
def test_terminal_study_running_rows_do_not_block_actual_indexer_tick(app, monkeypatch, state):
    # Fault injection reproduces retained interrupted history; no fabricated numerical artifact is supplied.
    with app.store.transaction():
        app.store.db.execute("INSERT INTO tasks(id,request,runtime,state,created) VALUES('ended-study','{}','{}',?,0)", (state,))
        app.store.db.execute("INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,status,created) VALUES('interrupted-run','ended-study','{}','{}','data','search','running',0)")
    historical = tuple(app.store.db.execute("SELECT * FROM runs WHERE id='interrupted-run'").fetchone())
    pending_chunk(app)
    one_tick(app, monkeypatch)
    assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_vectors").fetchone()[0] == 1
    assert tuple(app.store.db.execute("SELECT * FROM runs WHERE id='interrupted-run'").fetchone()) == historical


def test_indexer_yields_to_live_numerical_owner_and_resumes_after_release(app, monkeypatch):
    pending_chunk(app)
    with processes.compute_slot(lambda: False):
        one_tick(app, monkeypatch)
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_vectors").fetchone()[0] == 0
    one_tick(app, monkeypatch)
    assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_vectors").fetchone()[0] == 1


def test_activity_survives_one_of_two_live_slots_until_the_last_owner_leaves(monkeypatch):
    monkeypatch.setattr(processes, "_SLOTS", threading.BoundedSemaphore(2))
    entered = [threading.Event(), threading.Event()]
    release = [threading.Event(), threading.Event()]
    errors = []

    def work(index):
        try:
            with processes.compute_slot(lambda: False):
                entered[index].set()
                if not release[index].wait(3):
                    raise TimeoutError("Controlled compute owner was not released")
        except BaseException as error:
            errors.append(error)

    workers = [threading.Thread(target=work, args=(n,)) for n in range(2)]
    try:
        for worker, ready in zip(workers, entered):
            worker.start()
            assert ready.wait(2)
        assert processes.computing()
        release[0].set()
        workers[0].join(2)
        assert not workers[0].is_alive() and processes.computing()
    finally:
        for event in release:
            event.set()
        for worker in workers:
            if worker.ident is not None:
                worker.join(2)
    assert not errors and not any(worker.is_alive() for worker in workers)
    assert not processes.computing()


def test_numerical_body_failure_and_cancelled_wait_cannot_strand_activity(monkeypatch):
    from raqs.contracts import Refusal

    monkeypatch.setattr(processes, "_SLOTS", threading.BoundedSemaphore(1))
    assert not processes.computing()
    with pytest.raises(RuntimeError, match="controlled body failure"):
        with processes.compute_slot(lambda: False):
            assert processes.computing()
            raise RuntimeError("controlled body failure")
    assert not processes.computing()
    with processes.compute_slot(lambda: False):
        with pytest.raises(Refusal):
            with processes.compute_slot(lambda: True):
                pytest.fail("The cancelled waiter cannot own a slot")
    assert not processes.computing()
