"""Custom methods for the layers of a strategy beyond its signal (platform design §53).

A custom method is a Python function an agent writes for one layer. The engine calls it with exactly what that layer's
built-in methods read at that decision time, and nothing else: no data is on disk in its isolated process, and each call
carries only what was known then. It runs in two independent executions that must agree, and every answer is checked
against its layer's schema. Its code, layer and parameters are kept as a `custom_method` record; a strategy layer names
that record, and the backtest worker receives the exact code with its request, so tracking, sealed acceptance and
automatic research run it as it was. A custom factor (the signal layer) keeps its own path, `raqs.custom`.
"""

from __future__ import annotations

import json
import math
import shutil
import uuid
from pathlib import Path

from raqs.contracts import Refusal

RUN_SECONDS = 240
TOLERANCE = 1e-9
CODE_CHARS = 20_000

# What each layer's method is: the function the engine calls, what each call reads, what it returns, and one call on
# made-up input that checks a method's form before it is registered.
LAYERS: dict[str, dict] = {
    "composition": {
        "functions": ("weights",),
        "signature": "weights(features, history, parameters)",
        "reads": "at each refit date, what the built-in IC methods read: the feature names, and the matured daily IC history (each row a date and one IC per feature, oldest first, at most the lookback)",
        "returns": "one finite weight per feature, not all zero; the host scales them so their absolute values sum to one",
        "smoke": {"features": ["a", "b"], "history": [{"date": f"2024-01-{day:02d}", "ic": [0.02 + day / 1000, 0.01 - day / 2000]} for day in range(2, 22)], "parameters": {}},
    },
    "portfolio": {
        "functions": ("target_weights",),
        "signature": "target_weights(date, codes, scores, selected, holdings, frozen, history, industries, bounds, parameters)",
        "reads": "at each rebalance, what the built-in optimizers read: the stocks in play (codes: the day's selection and the holdings), the day's score of each, the selection, the holdings' weights at the day's marks, the stocks that cannot trade today (frozen), the complete daily open-to-open returns before the day (each row a date and one return per code in codes' order, oldest first, at most risk_window), each stock's industry, and the bounds (max_weight, min_investment, max_investment, max_turnover, industry_max, industry_min)",
        "returns": "a weight for each stock to hold, at most max_weight, only for selected stocks (frozen ones keep their weight, which the host fills in); in all between min_investment and max_investment, within the industry and turnover bounds; the rest stays cash",
        "smoke": {
            "date": "2024-02-01",
            "codes": ["A", "B", "C"],
            "scores": {"A": 0.3, "B": 0.1, "C": -0.2},
            "selected": ["A", "B"],
            "holdings": {"C": 0.2},
            "frozen": [],
            "history": [{"date": f"2024-01-{day:02d}", "returns": [0.01 * ((day % 3) - 1), 0.004 * ((day % 5) - 2), 0.002]} for day in range(2, 30)],
            "industries": {"A": "Banks", "B": "Energy", "C": "Banks"},
            "bounds": {"max_weight": 0.5, "min_investment": 0.8, "max_investment": 0.95, "max_turnover": None, "industry_max": {}, "industry_min": {}},
            "parameters": {},
        },
    },
    "processing": {
        "functions": ("process",),
        "signature": "process(date, feature, codes, values, industries, market_caps, parameters)",
        "reads": "each day, for each feature the step applies to, what the built-in steps read: that day's values of the feature across the eligible stocks (codes, in that order), each stock's industry and market cap where the data has them, and nothing of any other day",
        "returns": "one value per stock, in codes' order: a finite number, or null to leave that stock without the feature that day",
        "smoke": {"date": "2024-02-01", "feature": "momentum", "codes": ["A", "B", "C", "D"], "values": [0.12, -0.03, 0.4, 0.05], "industries": ["Banks", "Energy", "Banks", None], "market_caps": [2.1e10, 8.0e9, 1.5e11, None], "parameters": {}},
    },
    "universe": {
        "functions": ("keep",),
        "signature": "keep(date, codes, attributes, history, parameters)",
        "reads": "each day, the stocks the measurement's universe holds that day (codes), each one's point-in-time attributes (industry, market cap and the data's other fields), and its daily bars through that day's close (each row a date with the back-adjusted close and the volume in adjusted shares per code in codes' order, null where missing, oldest first, at most lookback rows)",
        "returns": "the codes this strategy considers that day, a subset of codes",
        "smoke": {
            "date": "2024-01-31",
            "codes": ["A", "B", "C"],
            "attributes": {"A": {"industry": "Banks", "market_cap": 2.1e10}, "B": {"industry": "Energy", "market_cap": 8.0e9}, "C": {"industry": "Banks", "market_cap": None}},
            "history": [{"date": f"2024-01-{day:02d}", "close": [10 + day / 10, 20 - day / 20, None if day == 5 else 5.0], "volume": [1e6, 2e6, 0 if day == 5 else 5e5]} for day in range(2, 32)],
            "parameters": {},
        },
    },
    "transform": {
        "functions": ("fit", "transform"),
        "signature": "fit(dates, codes, features, X, parameters) -> state; transform(state, date, codes, features, X, parameters)",
        "reads": "at each refit, fit gets the training rows the built-in transforms fit on (each row a date, a code and the features after the steps before it, with no row past the fit's cutoff) and returns a state of plain numbers, lists and dicts that the host keeps; each day, transform gets that state and that day's rows only",
        "returns": "fit: the state; transform: one row of output features per input row, the same number of outputs on every call",
        "smoke": {
            "fit": {"dates": [f"2024-01-{day:02d}" for day in range(2, 22) for _ in range(3)], "codes": ["A", "B", "C"] * 20, "features": ["momentum", "volume"], "X": [[0.01 * ((day + code) % 5) - 0.02, 0.5 + 0.1 * ((day * code) % 3)] for day in range(2, 22) for code in range(3)], "parameters": {}},
            "apply": {"date": "2024-01-23", "codes": ["A", "B", "C"], "features": ["momentum", "volume"], "X": [[0.03, 0.6], [-0.01, 0.4], [0.0, 0.7]], "parameters": {}},
        },
    },
    "model": {
        "functions": ("fit", "predict"),
        "signature": "fit(dates, codes, features, X, y, weights, parameters) -> state; predict(state, date, codes, features, X, parameters)",
        "reads": "at each refit, fit gets the training rows the built-in models fit on (each row a date, a code and its features, standardized by the training mean and scale when the spec says standardize; y the matured target of each row; weights per row or null), none past the cutoff whose targets have matured, and returns a state of plain numbers, lists and dicts that the host keeps; each day, predict gets that state and that day's rows only",
        "returns": "fit: the state; predict: one finite prediction of the target per row",
        "smoke": {
            "fit": {"dates": [f"2024-01-{day:02d}" for day in range(2, 22) for _ in range(3)], "codes": ["A", "B", "C"] * 20, "features": ["momentum", "volume"], "X": [[0.01 * ((day + code) % 5) - 0.02, 0.5 + 0.1 * ((day * code) % 3)] for day in range(2, 22) for code in range(3)], "y": [0.002 * ((day + 2 * code) % 7) - 0.006 for day in range(2, 22) for code in range(3)], "weights": None, "parameters": {}},
            "apply": {"date": "2024-01-23", "codes": ["A", "B", "C"], "features": ["momentum", "volume"], "X": [[0.03, 0.6], [-0.01, 0.4], [0.0, 0.7]], "parameters": {}},
        },
    },
    "costs": {
        "functions": ("cost",),
        "signature": "cost(date, code, side, quantity, price, value, bar_volume, parameters)",
        "reads": "each order as it is dealt: its date, stock, side (buy or sell), quantity and price in back-adjusted terms, value (their product, the order's cash amount), and that bar's traded volume in adjusted shares; charge by value, not per share; named in the study's measurement with research.define before the first result",
        "returns": "the order's extra cost in money, zero or more, charged on top of the declared fees, slippage and tax",
        "smoke": {"date": "2024-01-31", "code": "A", "side": "buy", "quantity": 1000.0, "price": 10.0, "value": 10000.0, "bar_volume": 250000.0, "parameters": {}},
    },
    "objective": {
        "functions": ("score",),
        "signature": "score(daily, metrics, parameters)",
        "reads": "once a run has finished, its daily account over the run's window (each row a date, the net and benchmark return, the turnover and the account value) and its metrics; named in the study's objective with research.define before the first result",
        "returns": "one finite number, the term's value; the objective weighs, scales and orients it as declared",
        "smoke": {"daily": [{"date": f"2024-01-{day:02d}", "net_return": 0.001 * ((day % 5) - 2), "benchmark_return": 0.0005, "turnover": 0.1, "account": 1e6 * (1 + 0.001 * day)} for day in range(2, 30)], "metrics": {"net_return": 0.02, "max_drawdown": -0.05, "sharpe": 0.8}, "parameters": {}},
    },
}

# What a fit's state may hold, serialized: a fitted rule, never the training rows themselves.
STATE_CHARS = 2_000_000

RUNNER = """
import ast as _ast, _thread, builtins, codecs, contextlib, copyreg, ctypes, gc, importlib.machinery, importlib.util, io, json, linecache, math, os, random, re, secrets, selectors, signal, sys, threading, time, traceback, types
_CHILD_SANDBOX_PROFILE = os.environ.pop("RAQS_CHILD_SANDBOX_PROFILE", None)
# Keep pandas strictly single-threaded & POSIX fork-safe (no pyarrow C++ background thread pool in preloader).
sys.modules.setdefault("pyarrow", None)
import numpy as np
import pandas as pd
work, functions = sys.argv[1], sys.argv[2].split(",")
_EXACT_NP_SCALARS = frozenset((
    np.bool_,
    np.int8, np.int16, np.int32, np.int64,
    np.uint8, np.uint16, np.uint32, np.uint64,
    np.float16, np.float32, np.float64,
))
def plain(value):
    t = type(value)
    if t in _EXACT_NP_SCALARS:
        value = value.item()
        t = type(value)
    if t is np.ndarray:
        return [plain(item) for item in np.ndarray.tolist(value)]
    if t is pd.Series:
        return [plain(item) for item in pd.Series.tolist(value)]
    if t is list or t is tuple:
        return [plain(item) for item in value]
    if t is dict:
        return {str(key): plain(item) for key, item in dict.items(value)}
    if t is float and not math.isfinite(value):
        return None
    return value
_STRICT_CONTAINERS = frozenset({
    "__main__", "builtins", "sys", "os", "json", "math", "re", "linecache", "traceback", "codecs", "io", "_io",
    "importlib.util", "importlib.machinery", "selectors", "secrets", "signal", "time",
    "collections", "itertools", "functools", "random", "contextlib", "types", "gc", "warnings", "copyreg",
    "threading", "_thread", "numpy", "pandas",
    "pandas.core.frame", "pandas.core.series", "pandas.core.indexes.base",
    "numpy.core", "numpy._core",
})
_BENIGN_STDLIB_CACHES = frozenset({
    ("re", "_cache"),
    ("re", "_cache2"),
    ("re", "_cache_repl"),
    ("re", "_cache2_repl"),
    ("linecache", "cache"),
    ("pandas._libs.tslibs.strptime", "_regex_cache"),
    ("threading", "_active_limbo_lock"),
    ("threading", "_active"),
    ("threading", "_limbo"),
    ("threading", "_dangling"),
    ("threading", "_shutdown_locks_lock"),
    ("threading", "_shutdown_locks"),
    ("threading", "_counter"),
    ("threading", "_main_thread"),
})
def _container_sig(v, _depth=0, _seen=None):
    if _depth > 6:
        return id(v)
    if isinstance(v, (list, tuple, dict, set, bytearray)):
        if _seen is None:
            _seen = set()
        vid = id(v)
        if vid in _seen:
            return ("cycle", vid)
        _seen.add(vid)
        try:
            if isinstance(v, list):
                return ("list", len(v), tuple(_container_sig(x, _depth + 1, _seen) for x in v))
            if isinstance(v, tuple):
                return ("tuple", len(v), tuple(_container_sig(x, _depth + 1, _seen) for x in v))
            if isinstance(v, dict):
                return ("dict", len(v), tuple((k, _container_sig(val, _depth + 1, _seen)) for k, val in v.items()))
            if isinstance(v, set):
                return ("set", len(v), frozenset(_container_sig(x, _depth + 1, _seen) for x in v))
            return ("bytearray", bytes(v))
        finally:
            _seen.discard(vid)
    if isinstance(v, (int, float, bool, str, bytes)) or v is None:
        return (type(v).__name__, repr(v))
    return id(v)
def _is_real_imported_module(name, mod):
    if type(mod) is not types.ModuleType:
        return False
    try:
        spec = object.__getattribute__(mod, "__spec__")
    except AttributeError:
        return False
    if type(spec) is not importlib.machinery.ModuleSpec or spec.name != name or spec.loader is None:
        return False
    try:
        found = importlib.util.find_spec(name)
    except Exception:
        return False
    if found is None or found.name != name or found.origin != spec.origin or type(found.loader) is not type(spec.loader):
        return False
    return True
def _py_mt_reachable(start_state, cur_state):
    s_words, s_pos = start_state[1][:624], start_state[1][624]
    c_words, c_pos = cur_state[1][:624], cur_state[1][624]
    if c_pos == 624:
        return False
    if c_words == s_words and c_pos >= s_pos:
        return True
    shadow = random.Random()
    words = s_words
    for _ in range(64):
        shadow.setstate((3, (*words, 624), None))
        shadow.getrandbits(32)
        words = shadow.getstate()[1][:624]
        if words == c_words:
            return True
    return False
def _np_mt_reachable(start_state, cur_state):
    if cur_state[0] != start_state[0]:
        return False
    s_words = start_state[1]
    s_pos = start_state[2]
    c_words = cur_state[1]
    c_pos = cur_state[2]
    if c_pos == 624:
        return False
    c_bytes = c_words.tobytes()
    if c_bytes == s_words.tobytes() and c_pos >= s_pos:
        return True
    shadow = np.random.RandomState()
    words = s_words.copy()
    for _ in range(64):
        shadow.set_state(("MT19937", words, 624, 0, 0.0))
        shadow.bytes(4)
        words = shadow.get_state()[1].copy()
        if words.tobytes() == c_bytes:
            return True
    return False
def _apply_child_sandbox():
    global _CHILD_SANDBOX_PROFILE
    _prof = _CHILD_SANDBOX_PROFILE
    _CHILD_SANDBOX_PROFILE = None
    if sys.platform == "darwin" and not _prof:
        raise SystemExit("sandbox_unavailable: missing macOS Seatbelt profile for forked child")
    if _prof:
        lib = ctypes.CDLL("/usr/lib/libsandbox.dylib")
        lib.sandbox_init.argtypes = (ctypes.c_char_p, ctypes.c_uint64, ctypes.POINTER(ctypes.c_char_p))
        err = ctypes.c_char_p()
        if lib.sandbox_init(_prof.encode(), 0, ctypes.byref(err)) != 0:
            raise SystemExit("Cannot apply sandbox profile: " + repr(err.value))
def _defaults_sig(fn):
    defs = getattr(fn, "__defaults__", None)
    kwdefs = getattr(fn, "__kwdefaults__", None)
    d_sig = tuple(_container_sig(x) if isinstance(x, (list, tuple, dict, set, bytearray)) else id(x) for x in defs) if isinstance(defs, tuple) else id(defs)
    k_sig = _container_sig(kwdefs) if isinstance(kwdefs, dict) else id(kwdefs)
    return (d_sig, k_sig)
def _make_container_watcher(v):
    if isinstance(v, dict):
        if not v:
            return ("ed", v)
        vals = tuple(v.values())
        if not any(isinstance(x, (list, tuple, dict, set, bytearray)) for x in vals):
            return ("fd", v, list(v.keys()), list(map(id, vals)), vals)
    elif isinstance(v, list):
        if not v:
            return ("el", v)
        vals = tuple(v)
        if not any(isinstance(x, (list, tuple, dict, set, bytearray)) for x in vals):
            return ("fl", v, list(map(id, vals)), vals)
    elif isinstance(v, set):
        if not v:
            return ("es", v)
        vals = tuple(v)
        if not any(isinstance(x, (list, tuple, dict, set, bytearray)) for x in vals):
            return ("fs", v, len(v), frozenset(map(id, vals)), vals)
    return ("deep", v, _container_sig(v))
def _check_container_watcher(w):
    kind = w[0]
    v = w[1]
    if kind == "ed" or kind == "el" or kind == "es":
        return not v
    if kind == "fd":
        return list(v.keys()) == w[2] and list(map(id, v.values())) == w[3]
    if kind == "fl":
        return list(map(id, v)) == w[2]
    if kind == "fs":
        return len(v) == w[2] and frozenset(map(id, v)) == w[3]
    return _container_sig(v) == w[2]
def _build_verifier():
    _rng_mutated = [False]
    _orig_rseed = random.Random.seed
    _orig_rsetstate = random.Random.setstate
    def _guarded_rseed(self, *a, **k):
        if self is random._inst:
            _rng_mutated[0] = True
        return _orig_rseed(self, *a, **k)
    def _guarded_rsetstate(self, *a, **k):
        if self is random._inst:
            _rng_mutated[0] = True
        return _orig_rsetstate(self, *a, **k)
    random.Random.seed = _guarded_rseed
    random.Random.setstate = _guarded_rsetstate
    random.seed = random._inst.seed
    random.setstate = random._inst.setstate
    random.random()
    np.random.random()
    _py_rng_snap = [random.getstate()]
    _np_rng_snap = [np.random.get_state()]
    _sys_argv = tuple(sys.argv)
    _sys_path = tuple(sys.path)
    _sys_meta_path = tuple(sys.meta_path)
    _env_snap = dict(os.environ)
    _rec_limit = sys.getrecursionlimit()
    _np_err = dict(np.geterr())
    _gc_enabled = gc.isenabled()
    _gc_thresh = gc.get_threshold()
    _extra_strict = set(_STRICT_CONTAINERS)
    for _loaded in list(sys.modules):
        if _loaded.startswith(("numpy.", "pandas.", "json.")):
            _extra_strict.add(_loaded)
    re.purge()
    linecache.clearcache()
    _baseline_mod_names = set(sys.modules)
    _all_mod_watch = []
    _strict_mod_fast = []
    _strict_mod_slow = []
    _type_watch = []
    _empty_fd_watch = []
    _nonempty_fd_watch = []
    _none_defs_watch = []
    _has_defs_watch = []
    _instance_watch = []
    _seen_types = set()
    _seen_callables = set()
    _seen_instances = set()
    def _watch_fn(_label, _fn):
        if _fn is None or id(_fn) in _seen_callables:
            return
        _fd = getattr(_fn, "__dict__", None)
        _has_defs = hasattr(_fn, "__defaults__") or hasattr(_fn, "__kwdefaults__")
        if isinstance(_fd, dict) or _has_defs:
            _seen_callables.add(id(_fn))
            if isinstance(_fd, dict):
                if not _fd:
                    _empty_fd_watch.append((_label, _fn, _fd))
                else:
                    _nonempty_fd_watch.append((_label, _fn, _fd, _make_container_watcher(_fd)))
            if _has_defs:
                if getattr(_fn, "__defaults__", None) is None and getattr(_fn, "__kwdefaults__", None) is None:
                    _none_defs_watch.append((_label, _fn))
                else:
                    _has_defs_watch.append((_label, _fn, _defaults_sig(_fn)))
    for _mname, _mod_obj in list(sys.modules.items()):
        _d = getattr(_mod_obj, "__dict__", None)
        if not isinstance(_d, dict):
            _all_mod_watch.append((_mname, id(_mod_obj), None, -1))
            continue
        _keys_snap = frozenset(_d)
        _all_mod_watch.append((_mname, id(_mod_obj), _d, _keys_snap))
        if _mname in _extra_strict:
            _has_ignored = False
            _attr_sigs = []
            _cont_watchers = []
            for _k, _v in _d.items():
                if _k in ("_env_snap", "_CHILD_SANDBOX_PROFILE", "__warningregistry__") or (_mname, _k) in _BENIGN_STDLIB_CACHES or (_mname == "sys" and _k == "modules"):
                    _has_ignored = True
                    continue
                if isinstance(_v, (list, dict, set, bytearray)):
                    _w = _make_container_watcher(_v)
                    _attr_sigs.append((_k, True, _w))
                    _cont_watchers.append((_k, _w))
                else:
                    _attr_sigs.append((_k, False, id(_v)))
                    if isinstance(_v, type) and id(_v) not in _seen_types:
                        _seen_types.add(id(_v))
                        _cd = _v.__dict__
                        _c_cont = []
                        _c_ignored = False
                        _citems = []
                        for _ak, _av in _cd.items():
                            if _ak in ("__dict__", "__weakref__", "__doc__"):
                                _c_ignored = True
                                continue
                            if isinstance(_av, (list, dict, set, bytearray)):
                                _cw = _make_container_watcher(_av)
                                _citems.append((_ak, True, _cw))
                                _c_cont.append((_ak, _cw))
                            else:
                                _citems.append((_ak, False, id(_av)))
                                if isinstance(_av, property):
                                    _watch_fn(_mname + "." + _k + "." + _ak + ".fget", _av.fget)
                                    _watch_fn(_mname + "." + _k + "." + _ak + ".fset", _av.fset)
                                    _watch_fn(_mname + "." + _k + "." + _ak + ".fdel", _av.fdel)
                                elif isinstance(_av, (staticmethod, classmethod)):
                                    _watch_fn(_mname + "." + _k + "." + _ak, _av.__func__)
                                elif callable(_av):
                                    _watch_fn(_mname + "." + _k + "." + _ak, _av)
                        _type_watch.append((_mname + "." + _k, _v, len(_cd), list(_cd.keys()), list(map(id, _cd.values())), tuple(_c_cont), _c_ignored, tuple(_citems)))
                    elif callable(_v):
                        _watch_fn(_mname + "." + _k, _v)
                    elif not isinstance(_v, types.ModuleType) and id(_v) not in _seen_instances:
                        _inst_d = getattr(_v, "__dict__", None)
                        if isinstance(_inst_d, dict):
                            _seen_instances.add(id(_v))
                            _instance_watch.append((_mname + "." + _k, _v, _inst_d, _make_container_watcher(_inst_d)))
            if not _has_ignored:
                _strict_mod_fast.append((_mname, _d, list(_d.keys()), list(map(id, _d.values())), tuple(_cont_watchers), _attr_sigs))
            else:
                _strict_mod_slow.append((_mname, _d, _attr_sigs))
    _MISSING = object()
    # Freeze EVERY callable, builtin, and stdlib cache reference used by _verify_clean() BEFORE any user code runs (W3-RQ9-P0-01).
    _v_dict = dict
    _v_tuple = tuple
    _v_list = list
    _v_set = set
    _v_len = len
    _v_id = id
    _v_type = type
    _v_map = map
    _v_sorted = sorted
    _v_isi = isinstance
    _v_issub = issubclass
    _v_getattr = getattr
    _v_all = all
    _v_str = str
    _v_int = int
    _v_float = float
    _v_bool = bool
    _v_bytes = bytes
    _v_none_t = type(None)
    _v_re_pat = re.Pattern
    _v_re_flag = re.RegexFlag
    _v_fn_t = types.FunctionType
    _v_warn_t = Warning
    _v_se = SystemExit
    _v_obj_getattr = object.__getattribute__
    _v_dict_clear = dict.clear
    _v_dict_get = dict.get
    _v_dict_pop = dict.pop
    _v_dict_keys = dict.keys
    _v_dict_values = dict.values
    _v_dict_items = dict.items
    _v_mp_keys = types.MappingProxyType.keys
    _v_mp_values = types.MappingProxyType.values
    _v_os_environ = os.environ
    _v_os_exit = os._exit
    _v_sys_mod = sys
    _v_sys_modules = sys.modules
    _v_sys_stderr = sys.stderr
    _v_sys_getreclimit = sys.getrecursionlimit
    _v_np_geterr = np.geterr
    _v_rand_getstate = random.getstate
    _v_np_rand_getstate = np.random.get_state
    _v_gc_isenabled = gc.isenabled
    _v_gc_get_threshold = gc.get_threshold
    _v_linecache_mod = linecache
    _v_linecache_cache = linecache.cache
    _v_re_mod = re
    _v_re_caches = tuple(
        (_cn, getattr(re, _cn))
        for _cn in ("_cache", "_cache2", "_cache_repl", "_cache2_repl")
        if type(getattr(re, _cn, None)) is dict
    )
    _v_strptime_mod = sys.modules.get("pandas._libs.tslibs.strptime")
    _v_strptime_cache = (
        getattr(_v_strptime_mod, "_regex_cache", None)
        if _v_strptime_mod is not None and type(getattr(_v_strptime_mod, "_regex_cache", None)) is dict
        else None
    )
    _v_check_cw = _check_container_watcher
    _v_def_sig = _defaults_sig
    _v_is_real_mod = _is_real_imported_module
    _v_py_mt_ok = _py_mt_reachable
    _v_np_mt_ok = _np_mt_reachable
    _v_re_fn_mods = frozenset(("re", "re._parser", "re._compiler", "sre_compile", "sre_parse"))
    def _v_fail_hard(_msg):
        try:
            _v_sys_stderr.write(_msg + "\\n")
            _v_sys_stderr.flush()
        except Exception:
            pass
        _v_os_exit(1)
    def _v_safe_re_val(_val, _depth=0):
        if _depth > 5:
            return False
        _t = _v_type(_val)
        if _t in (_v_none_t, _v_bool, _v_int, _v_float, _v_str, _v_bytes, _v_re_pat, _v_re_flag):
            return True
        if _t is _v_type:
            return _val is _v_str or _val is _v_bytes
        if _t is _v_fn_t:
            try:
                return _v_obj_getattr(_val, "__module__") in _v_re_fn_mods
            except Exception:
                return False
        if _t is _v_tuple or _t is _v_list:
            return _v_all(_v_safe_re_val(_item, _depth + 1) for _item in _val)
        return False
    def _verify_clean():
        # Inspect benign stdlib caches BEFORE clearing them: if any untrusted/custom object (__del__ trap)
        # was injected, hard-exit immediately via os._exit(1) without decrementing refcounts (W3-RQ9-P0-01).
        if _v_obj_getattr(_v_linecache_mod, "cache") is not _v_linecache_cache or _v_type(_v_linecache_cache) is not _v_dict:
            _v_fail_hard("custom_method_global_mutation: mutating linecache.cache binding is forbidden")
        for _lk, _lv in _v_dict_items(_v_linecache_cache):
            if (
                _v_type(_lk) is not _v_str
                or _v_type(_lv) is not _v_tuple
                or _v_len(_lv) != 4
                or _v_type(_lv[0]) is not _v_int
                or (_lv[1] is not None and _v_type(_lv[1]) not in (_v_int, _v_float))
                or _v_type(_lv[2]) is not _v_list
                or not _v_all(_v_type(_s) is _v_str for _s in _lv[2])
                or _v_type(_lv[3]) is not _v_str
            ):
                _v_fail_hard("custom_method_global_mutation: poisoned linecache.cache entry is forbidden")
        _v_dict_clear(_v_linecache_cache)
        for _rc_name, _rc_dict in _v_re_caches:
            if _v_obj_getattr(_v_re_mod, _rc_name) is not _rc_dict or _v_type(_rc_dict) is not _v_dict:
                _v_fail_hard("custom_method_global_mutation: mutating re." + _rc_name + " binding is forbidden")
            for _rk, _rv in _v_dict_items(_rc_dict):
                if not _v_safe_re_val(_rk) or not _v_safe_re_val(_rv):
                    _v_fail_hard("custom_method_global_mutation: poisoned re." + _rc_name + " entry is forbidden")
            _v_dict_clear(_rc_dict)
        if _v_strptime_cache is not None:
            if _v_obj_getattr(_v_strptime_mod, "_regex_cache") is not _v_strptime_cache or _v_type(_v_strptime_cache) is not _v_dict:
                _v_fail_hard("custom_method_global_mutation: mutating strptime._regex_cache binding is forbidden")
            for _sk, _sv in _v_dict_items(_v_strptime_cache):
                if _v_type(_sk) is not _v_str or _v_type(_sv) is not _v_re_pat:
                    _v_fail_hard("custom_method_global_mutation: poisoned strptime._regex_cache entry is forbidden")
            _v_dict_clear(_v_strptime_cache)
        if _v_dict(_v_os_environ) != _env_snap:
            raise _v_se("custom_method_global_mutation: mutating os.environ is forbidden")
        if _v_tuple(_v_obj_getattr(_v_sys_mod, "argv")) != _sys_argv or _v_tuple(_v_obj_getattr(_v_sys_mod, "path")) != _sys_path or _v_tuple(_v_obj_getattr(_v_sys_mod, "meta_path")) != _sys_meta_path:
            raise _v_se("custom_method_global_mutation: mutating runtime sys lists is forbidden")
        if (
            _v_sys_getreclimit() != _rec_limit
            or _v_dict(_v_np_geterr()) != _np_err
            or _rng_mutated[0]
            or not _v_py_mt_ok(_py_rng_snap[0], _v_rand_getstate())
            or not _v_np_mt_ok(_np_rng_snap[0], _v_np_rand_getstate())
            or _v_gc_isenabled() != _gc_enabled
            or _v_gc_get_threshold() != _gc_thresh
        ):
            raise _v_se("custom_method_global_mutation: mutating C-level interpreter state is forbidden")
        for _mname, _mid, _d, _keys_snap in _all_mod_watch:
            _cur = _v_dict_get(_v_sys_modules, _mname, _MISSING)
            if _cur is _MISSING or _v_id(_cur) != _mid:
                raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + ")")
            if _d is not None:
                if _v_len(_d) == _v_len(_keys_snap) and _keys_snap.issuperset(_d):
                    continue
                for _nk in _d:
                    if _nk in _keys_snap:
                        continue
                    _nv = _d[_nk]
                    if _nk == "__warningregistry__" and _mname == "__main__" and _v_type(_nv) is _v_dict and _v_all(
                        (wk == "version" and _v_type(wv) is _v_int)
                        or (_v_type(wk) is _v_tuple and _v_len(wk) == 3 and _v_type(wk[0]) is _v_str and _v_isi(wk[1], _v_type) and _v_issub(wk[1], _v_warn_t) and _v_type(wk[2]) is _v_int and wv is True)
                        for wk, wv in _v_dict_items(_nv)
                    ):
                        continue
                    _full = _mname + "." + _nk
                    if (
                        _full not in _baseline_mod_names
                        and _v_dict_get(_v_sys_modules, _full) is _nv
                        and _v_is_real_mod(_full, _nv)
                    ):
                        continue
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _nk + ")")
                if not _keys_snap.issubset(_d):
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + ")")
        if _v_len(_v_sys_modules) != _v_len(_baseline_mod_names):
            for _new_mod in _v_sorted(_v_set(_v_sys_modules) - _baseline_mod_names):
                _mod_obj = _v_dict_get(_v_sys_modules, _new_mod)
                if not _v_is_real_mod(_new_mod, _mod_obj):
                    raise _v_se("custom_method_global_mutation: injecting synthetic sys.modules entries is forbidden (" + _new_mod + ")")
                _v_dict_pop(_v_sys_modules, _new_mod, None)
        for _mname, _d, _klist, _vids, _cont_watchers, _attr_sigs in _strict_mod_fast:
            if _v_len(_d) == _v_len(_klist) and _v_list(_v_map(_v_id, _v_dict_values(_d))) == _vids and _v_list(_v_dict_keys(_d)) == _klist:
                for _ck, _cw in _cont_watchers:
                    if not _v_check_cw(_cw):
                        raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _ck + ")")
                continue
            for _k, _is_c, _expected in _attr_sigs:
                if _k not in _d:
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
                _val = _d[_k]
                if _is_c:
                    if _val is not _expected[1] or not _v_check_cw(_expected):
                        raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
                elif _v_id(_val) != _expected:
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
        for _mname, _d, _attr_sigs in _strict_mod_slow:
            for _k, _is_c, _expected in _attr_sigs:
                if _k not in _d:
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
                _val = _d[_k]
                if _is_c:
                    if _val is not _expected[1] or not _v_check_cw(_expected):
                        raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
                elif _v_id(_val) != _expected:
                    raise _v_se("custom_method_global_mutation: mutating runtime module globals is forbidden (" + _mname + "." + _k + ")")
        for _tname, _cls, _clen, _cklist, _cvids, _c_cont, _c_ignored, _citems in _type_watch:
            _cd = _cls.__dict__
            if _v_len(_cd) != _clen:
                raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + ")")
            if _v_list(_v_map(_v_id, _v_mp_values(_cd))) != _cvids or _v_list(_v_mp_keys(_cd)) != _cklist:
                if not _c_ignored:
                    raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + ")")
                for _ak, _is_c, _expected in _citems:
                    if _ak not in _cd:
                        raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + "." + _ak + ")")
                    _av = _cd[_ak]
                    if _is_c:
                        if _av is not _expected[1] or not _v_check_cw(_expected):
                            raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + "." + _ak + ")")
                    elif _v_id(_av) != _expected:
                        raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + "." + _ak + ")")
                continue
            for _cak, _ccw in _c_cont:
                if not _v_check_cw(_ccw):
                    raise _v_se("custom_method_global_mutation: mutating class attributes is forbidden (" + _tname + "." + _cak + ")")
        for _fname, _fn, _fd in _empty_fd_watch:
            if _v_getattr(_fn, "__dict__", None) is not _fd or _fd:
                raise _v_se("custom_method_global_mutation: mutating callable attributes is forbidden (" + _fname + ")")
        for _fname, _fn, _fd, _fw in _nonempty_fd_watch:
            if _v_getattr(_fn, "__dict__", None) is not _fd or not _v_check_cw(_fw):
                raise _v_se("custom_method_global_mutation: mutating callable attributes is forbidden (" + _fname + ")")
        for _fname, _fn in _none_defs_watch:
            if _fn.__defaults__ is not None or _fn.__kwdefaults__ is not None:
                raise _v_se("custom_method_global_mutation: mutating callable defaults is forbidden (" + _fname + ")")
        for _fname, _fn, _defexp in _has_defs_watch:
            if _v_def_sig(_fn) != _defexp:
                raise _v_se("custom_method_global_mutation: mutating callable defaults is forbidden (" + _fname + ")")
        for _iname, _inst, _inst_d, _iw in _instance_watch:
            if _v_getattr(_inst, "__dict__", None) is not _inst_d or not _v_check_cw(_iw):
                raise _v_se("custom_method_global_mutation: mutating singleton instance attributes is forbidden (" + _iname + ")")
    def _reset_rng_guard():
        _rng_mutated[0] = False
        random.random()
        np.random.random()
        _py_rng_snap[0] = random.getstate()
        _np_rng_snap[0] = np.random.get_state()
    _verify_clean._reset_rng_guard = _reset_rng_guard
    return _verify_clean
def _strict_json_bytes_impl(
    _obj,
    _type=type,
    _none_t=type(None),
    _bool=bool,
    _int=int,
    _float=float,
    _str=str,
    _list=list,
    _dict=dict,
    _bytes=bytes,
    _isfinite=math.isfinite,
    _json_dumps=json.dumps,
    _list_iter=list.__iter__,
    _dict_items=dict.items,
    _te=TypeError,
):
    def _check(_v, _depth):
        if _depth > 64:
            raise _te("custom_method_output: nested return value exceeds maximum depth")
        _t = _type(_v)
        if _t is _none_t or _t is _bool or _t is _int or _t is _str:
            return _v
        if _t is _float:
            if not _isfinite(_v):
                raise _te("custom_method_output: non-finite float in return payload")
            return _v
        if _t is _list:
            return [_check(_item, _depth + 1) for _item in _list_iter(_v)]
        if _t is _dict:
            _out = {}
            for _k, _val in _dict_items(_v):
                if _type(_k) is not _str:
                    raise _te("custom_method_output: dict key must be exact str")
                _out[_k] = _check(_val, _depth + 1)
            return _out
        raise _te("custom_method_output: unsupported non-primitive return type")
    _clean = _check(_obj, 0)
    _raw = _json_dumps(_clean, allow_nan=False).encode("utf-8")
    if _type(_raw) is not _bytes:
        raise _te("custom_method_output: serialization did not yield exact bytes")
    return _raw
_strict_json_bytes = types.FunctionType(_strict_json_bytes_impl.__code__, {}, "_strict_json_bytes", _strict_json_bytes_impl.__defaults__)
def _run_worker_impl(_fn, _out_box, _err_box, _serialize=_strict_json_bytes, _se_cls=SystemExit, _be_cls=BaseException, _type=type, _int=int, _str=str, _fmt_exc=traceback.format_exc):
    try:
        # Strict exact-type validation & JSON-to-bytes serialization happens INSIDE the audited worker thread
        # before _thr.join(), so the main thread never touches any user object or dunder method (W3-RQ9-P0-01).
        _raw = _serialize(_fn())
        _out_box.append(_raw)
    except _se_cls as _se:
        _code = _se.code
        if _type(_code) is _int or _code is None:
            _err_box.append(("exit_int", _code))
        else:
            try:
                _err_box.append(("exit_str", _str(_code)))
            except Exception:
                _err_box.append(("exit_str", "custom_method_exit"))
    except _be_cls:
        try:
            _tb_str = _fmt_exc()
        except Exception:
            _tb_str = "custom_method_worker_error\\n"
        _err_box.append(("exc", _tb_str))
_run_worker = types.FunctionType(_run_worker_impl.__code__, {}, "_run_worker", _run_worker_impl.__defaults__)
def _child_exec_and_verify(task_fn, post_verify, pre_reset):
    # Run user task on an audited worker thread, verify clean state, and return exact serialized bytes
    # without holding _reply_nonce or w_fd anywhere in this frame (W3-RQ9-P0-01).
    _apply_child_sandbox()
    if pre_reset is not None:
        pre_reset()
    _out_box = []
    _err_box = []
    _c_get_ident = _thread.get_ident
    _c_thread_count = _thread._count
    _thr_active_count = threading.active_count
    _main_tid = _c_get_ident()
    _spawn_allowed = [True]
    _addhook_blocked = [False]
    _yield_sleep = time.sleep
    _se_cls = SystemExit
    _blocked_events = frozenset((
        "sys._current_frames",
        "gc.get_objects",
        "gc.get_referrers",
        "gc.get_referents",
        "ctypes.dlopen",
        "ctypes.dlsym",
        "sys.settrace",
        "sys.setprofile",
    ))
    _blocked_frame_names = frozenset((
        "_run_forked",
        "_child_exec_and_verify",
        "_run_loop",
        "_run_worker",
        "_strict_json_bytes",
        "_worker",
        "_probe",
        "_invoke",
        "_audit_guard",
        "_verify_clean",
    ))
    def _audit_guard(
        event,
        args,
        _gi=_c_get_ident,
        _mt=_main_tid,
        _sa=_spawn_allowed,
        _ab=_addhook_blocked,
        _se=_se_cls,
        _og=object.__getattribute__,
        _pe=PermissionError,
        _str=str,
        _type=type,
        _be=_blocked_events,
        _bfn=_blocked_frame_names,
    ):
        # Enforce _audit_guard unconditionally on ALL threads (including child main thread!) after worker spawn (W3-RQ9-P0-01).
        if event == "sys.addaudithook":
            # CPython swallows Exception subclasses inside sys.addaudithook; raise BaseException (SystemExit) + latch flag!
            _ab[0] = True
            raise _se("sandbox_audit_blocked: sys.addaudithook")
        if event == "_thread.start_new_thread":
            if _gi() == _mt and _sa[0]:
                _sa[0] = False
                return
            raise _pe("sandbox_audit_blocked: _thread.start_new_thread")
        if event in _be or (_type(event) is _str and (_str.startswith(event, "sys.monitoring.") or _str.startswith(event, "ctypes."))):
            raise _pe("sandbox_audit_blocked: " + _str(event))
        if event == "sys._getframe" and args:
            try:
                _co = _og(args[0], "f_code")
                _fn = _og(_co, "co_filename")
                _cn = _og(_co, "co_name")
            except Exception:
                raise _pe("sandbox_audit_blocked: runner frame inspection")
            if _fn == "<string>" or _cn in _bfn:
                raise _pe("sandbox_audit_blocked: runner frame inspection")
    _bytes_cls = bytes
    _list_cls = list
    _type_fn = type
    _len_fn = len
    _sys_stderr = sys.stderr
    _os_exit = os._exit
    sys.addaudithook(_audit_guard)
    _thr = threading.Thread(target=_run_worker, args=(task_fn, _out_box, _err_box), daemon=True)
    _thr.start()
    _thr.join()
    for _ in range(100):
        if _thr_active_count() == 1 and _c_thread_count() == 0:
            break
        _yield_sleep(0.001)
    if _addhook_blocked[0]:
        raise _se_cls("sandbox_audit_blocked: sys.addaudithook")
    if _thr_active_count() != 1 or _c_thread_count() != 0:
        raise _se_cls("custom_method_global_mutation: lingering background threads are forbidden")
    if _err_box:
        _ekind, _epayload = _err_box[0]
        if _ekind == "exit_int":
            raise _se_cls(_epayload)
        if _ekind == "exit_str":
            raise _se_cls(_epayload)
        _sys_stderr.write(_epayload)
        _sys_stderr.flush()
        _os_exit(1)
    if post_verify is not None:
        post_verify()
    if _type_fn(_out_box) is not _list_cls or _len_fn(_out_box) != 1 or _type_fn(_out_box[0]) is not _bytes_cls:
        raise _se_cls("custom_method_protocol_violation: worker exited without strict bytes payload")
    return _out_box[0]
def _run_forked(task_fn, post_verify=None, pre_reset=None):
    sys.stdout.flush()
    sys.stderr.flush()
    if not hasattr(os, "fork"):
        raise SystemExit("sandbox_unavailable: OS per-call fork isolation is required")
    _reply_nonce = secrets.token_hex(32)
    _nonce_bytes = _reply_nonce.encode("ascii")
    _w_slot = 64 + secrets.randbelow(128)
    r_fd, w_fd = os.pipe()
    err_r, err_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(r_fd)
        os.close(err_r)
        _os_write = os.write
        _os_close = os.close
        _os_exit = os._exit
        _sys_stderr = sys.stderr
        _tb_print_exc = traceback.print_exc
        _str_fn = str
        _int_fn = int
        _type_fn = type
        _bytes_cls = bytes
        _len_fn = len
        _mv_cls = memoryview
        try:
            # Close inherited Engine protocol pipes (FD 0/1), isolate FD 2 to a fresh per-call non-seekable pipe
            # (eliminating fstat/lseek covert state channel: W3-RQ5-P0-01), and move reply pipe to a randomized slot.
            os.dup2(err_w, 2)
            if err_w != 2:
                os.close(err_w)
            if w_fd != _w_slot:
                os.dup2(w_fd, _w_slot)
                os.close(w_fd)
                w_fd = _w_slot
            try:
                sys.stdin.close()
            except Exception:
                pass
            _devnull = os.open("/dev/null", os.O_RDWR)
            os.dup2(_devnull, 0)
            os.dup2(_devnull, 1)
            if _devnull > 2:
                os.close(_devnull)
            _closed_fast = False
            for _fd_dir in ("/dev/fd", "/proc/self/fd"):
                try:
                    _open_fds = [int(_n) for _n in os.listdir(_fd_dir) if _n.isdigit()]
                    for _fd in _open_fds:
                        if _fd > 2 and _fd != w_fd:
                            try:
                                os.close(_fd)
                            except OSError:
                                pass
                    _closed_fast = True
                    break
                except OSError:
                    continue
            if not _closed_fast:
                try:
                    _max_fd = min(max(os.sysconf("SC_OPEN_MAX"), 1024), 65536)
                except Exception:
                    _max_fd = 4096
                if w_fd > 3:
                    os.closerange(3, w_fd)
                os.closerange(w_fd + 1, _max_fd)
            _raw_payload = _child_exec_and_verify(task_fn, post_verify, pre_reset)
            if _type_fn(_raw_payload) is not _bytes_cls:
                raise SystemExit("custom_method_protocol_violation: non-bytes child payload")
            payload = b'{"__raqs_nonce__":"' + _nonce_bytes + b'","payload":' + _raw_payload + b"}"
            view = _mv_cls(payload)
            sent = 0
            while sent < _len_fn(view):
                sent += _os_write(w_fd, view[sent:])
            _os_close(w_fd)
            _sys_stderr.flush()
            _os_exit(0)
        except SystemExit as exc:
            try:
                _os_close(w_fd)
            except OSError:
                pass
            if exc.code not in (None, 0):
                _sys_stderr.write(_str_fn(exc.code) + "\\n")
                _sys_stderr.flush()
                _os_exit(1 if _type_fn(exc.code) is _str_fn else _int_fn(exc.code))
            _os_exit(0)
        except BaseException:
            try:
                _os_close(w_fd)
            except OSError:
                pass
            _tb_print_exc(file=_sys_stderr)
            _sys_stderr.flush()
            _os_exit(1)
    os.close(w_fd)
    os.close(err_w)
    chunks = []
    total_bytes = 0
    err_forwarded = 0
    _ERR_CAP = 1024 * 1024
    sel = selectors.DefaultSelector()
    sel.register(r_fd, selectors.EVENT_READ, "reply")
    sel.register(err_r, selectors.EVENT_READ, "stderr")
    try:
        while sel.get_map():
            for key, _ in sel.select():
                try:
                    chunk = os.read(key.fd, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    sel.unregister(key.fd)
                    os.close(key.fd)
                    continue
                if key.data == "reply":
                    total_bytes += len(chunk)
                    if total_bytes > 64 * 1024 * 1024:
                        for rem in list(sel.get_map().values()):
                            sel.unregister(rem.fd)
                            os.close(rem.fd)
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except OSError:
                            pass
                        os.waitpid(pid, 0)
                        raise SystemExit("process_output: forked method response exceeds 64 MiB")
                    chunks.append(chunk)
                else:
                    if err_forwarded < _ERR_CAP:
                        take = chunk[: _ERR_CAP - err_forwarded]
                        err_forwarded += len(take)
                        try:
                            sys.stderr.buffer.write(take)
                            sys.stderr.buffer.flush()
                        except Exception:
                            pass
    finally:
        for rem in list(sel.get_map().values()):
            sel.unregister(rem.fd)
            try:
                os.close(rem.fd)
            except OSError:
                pass
        sel.close()
    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        _sig = os.WTERMSIG(status)
        try:
            signal.signal(_sig, signal.SIG_DFL)
            os.kill(os.getpid(), _sig)
        except Exception:
            pass
        raise SystemExit(128 + _sig)
    if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0:
        raise SystemExit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)
    raw_reply = b"".join(chunks)
    if not raw_reply:
        raise SystemExit("custom_method_protocol_violation: empty forked reply envelope")
    envelope = json.loads(raw_reply.decode("utf-8"))
    if not isinstance(envelope, dict) or envelope.get("__raqs_nonce__") != _reply_nonce or "payload" not in envelope:
        raise SystemExit("custom_method_protocol_violation: forged or unauthenticated forked reply envelope")
    return envelope["payload"]
def _run_loop():
    _verify_clean = _build_verifier()
    _reset_rng = _verify_clean._reset_rng_guard
    _task_globals = {
        "__builtins__": builtins,
        "np": np,
        "pd": pd,
        "plain": plain,
        "contextlib": contextlib,
        "sys": sys,
        "work": work,
        "functions": functions,
    }
    def _probe_raw():
        src = open(work + "/method.py", encoding="utf-8").read()
        code_obj = compile(src, "method.py", "exec")
        _probe_ns = {"np": np, "pd": pd, "__name__": "method"}
        with contextlib.redirect_stdout(sys.stderr):
            exec(code_obj, _probe_ns)
        missing = [name for name in functions if not callable(_probe_ns.get(name))]
        if missing:
            raise SystemExit("method.py must define " + " and ".join(missing))
        return {"ok": True}
    _probe = types.FunctionType(_probe_raw.__code__, _task_globals, "_probe")
    _run_forked(_probe, _verify_clean, _reset_rng)
    def _invoke_raw(_req=None):
        src = open(work + "/method.py", encoding="utf-8").read()
        code_obj = compile(src, "method.py", "exec")
        call_ns = {"np": np, "pd": pd, "__name__": "method"}
        with contextlib.redirect_stdout(sys.stderr):
            exec(code_obj, call_ns)
            result = call_ns[_req["function"]](**_req["arguments"])
        return {"result": plain(result)}
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        request = json.loads(line)
        _invoke = types.FunctionType(_invoke_raw.__code__, _task_globals, "_invoke", (request,))
        reply = _run_forked(_invoke, _verify_clean, _reset_rng)
        sys.stdout.write(json.dumps(reply) + "\\n")
        sys.stdout.flush()
_run_loop()
"""


def named(candidate) -> list[tuple[str, str]]:
    """The custom methods a candidate's layers name, as (layer, method id)."""
    return [
        *([("universe", candidate.universe.method)] if candidate.universe is not None else []),
        *(("processing", step.method) for step in candidate.processing if step.kind == "custom"),
        *(("transform", step.method) for step in candidate.transforms if step.kind == "custom"),
        *([("model", candidate.regression.method)] if candidate.regression is not None and candidate.regression.algorithm == "custom" else []),
        *((layer, spec.method) for layer, spec in (("composition", candidate.composition), ("portfolio", candidate.portfolio)) if spec.kind == "custom"),
    ]


def checked(layer: str, call: dict, result, function: str | None = None):
    """An answer in its layer's form and within its bounds, or a refusal that says what was wrong with it."""
    if layer in FIT_SHAPED:
        return _fitted(layer, call, result, function)
    if layer == "portfolio":
        return _portfolio(call, result)
    if layer == "costs":
        if not _number(result) or result < 0:
            raise Refusal("custom_method_output", f"cost must return one finite amount, zero or more; it returned {json.dumps(result)[:200]}")
        return float(result)
    if layer == "objective":
        if not _number(result):
            raise Refusal("custom_method_output", f"score must return one finite number; it returned {json.dumps(result)[:200]}")
        return float(result)
    if layer == "processing":
        count = len(call["codes"])
        if not isinstance(result, list) or len(result) != count or not all(value is None or (isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)) for value in result):
            raise Refusal("custom_method_output", f"process must return one finite number or null per stock ({count}); it returned {json.dumps(result)[:200]}")
        return [None if value is None else float(value) for value in result]
    if layer == "universe":
        offered = set(call["codes"])
        if not isinstance(result, list) or not all(isinstance(code, str) for code in result):
            raise Refusal("custom_method_output", f"keep must return a list of codes; it returned {json.dumps(result)[:200]}")
        if outside := sorted(set(result) - offered):
            raise Refusal("custom_method_bounds", f"keep returned stocks outside the day's universe: {', '.join(outside[:10])}")
        return sorted(set(result))
    if layer == "composition":
        count = len(call["features"])
        if not isinstance(result, list) or len(result) != count or not all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) for value in result):
            raise Refusal("custom_method_output", f"weights must return one finite number per feature ({count}); it returned {json.dumps(result)[:200]}")
        if not sum(abs(value) for value in result):
            raise Refusal("custom_method_output", "weights returned all zeros")
        return [float(value) for value in result]
    raise Refusal("custom_method_layer", f"No custom method layer {layer}")


BOUND_SLACK = 1e-6
FIT_SHAPED = ("transform", "model")


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _fitted(layer: str, call: dict, result, function: str | None):
    """A fit's state (plain, bounded), or a day's outputs: one row of outputs (transform) or one prediction (model)
    per input row, all finite."""
    if function == "fit":
        try:
            size = len(json.dumps(result, allow_nan=False))
        except (TypeError, ValueError) as error:
            raise Refusal("custom_method_output", f"fit must return a state of plain finite numbers, lists and dicts: {error}") from error
        if size > STATE_CHARS:
            raise Refusal("custom_method_output", f"fit's state is {size} characters, above {STATE_CHARS}: keep the fitted rule, not the rows")
        return result
    count = len(call["codes"])
    if layer == "model":
        if not isinstance(result, list) or len(result) != count or not all(_number(value) for value in result):
            raise Refusal("custom_method_output", f"predict must return one finite number per row ({count}); it returned {json.dumps(result)[:200]}")
        return [float(value) for value in result]
    if not isinstance(result, list) or len(result) != count or not all(isinstance(row, list) and row and all(_number(value) for value in row) for row in result) or len({len(row) for row in result}) > 1:
        raise Refusal("custom_method_output", f"transform must return one row of finite outputs per input row ({count}), each the same length; it returned {json.dumps(result)[:200]}")
    return [[float(value) for value in row] for row in result]


def _portfolio(call: dict, result) -> dict[str, float]:
    """Target weights: finite and nonnegative, on selected stocks, frozen ones as held, within every bound."""
    finite = lambda value: isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)  # noqa: E731
    if not isinstance(result, dict) or not all(isinstance(code, str) and finite(value) and value >= 0 for code, value in result.items()):
        raise Refusal("custom_method_output", f"target_weights must return a nonnegative finite weight per stock, keyed by code; it returned {json.dumps(result)[:200]}")
    bounds, held, frozen = call["bounds"], call["holdings"], set(call["frozen"])
    allowed = set(call["selected"]) | frozen
    if outside := sorted(code for code, value in result.items() if value > 0 and code not in allowed):
        raise Refusal("custom_method_bounds", f"Weights on stocks neither selected nor frozen: {', '.join(outside[:10])}")
    if moved := sorted(code for code in frozen if code in result and abs(result[code] - held.get(code, 0)) > BOUND_SLACK):
        raise Refusal("custom_method_bounds", f"Stocks that cannot trade today keep their weight: {', '.join(moved[:10])}")
    weights = {code: float(value) for code, value in result.items() if value > 0 and code not in frozen}
    weights.update({code: float(held[code]) for code in frozen if held.get(code, 0) > 0})
    if over := sorted(code for code, value in weights.items() if code not in frozen and value > bounds["max_weight"] + BOUND_SLACK):
        raise Refusal("custom_method_bounds", f"Weights above the per-stock cap {bounds['max_weight']}: {', '.join(over[:10])}")
    invested = sum(weights.values())
    if not bounds["min_investment"] - BOUND_SLACK <= invested <= bounds["max_investment"] + BOUND_SLACK:
        raise Refusal("custom_method_bounds", f"Invested {invested:.4f}, outside {bounds['min_investment']}–{bounds['max_investment']}")
    # When invoked via `allocate() -> _custom_weights()`, `bounds["max_turnover"]` is already the resolved
    # effective limit (None on exempt Day-1, numeric on strict Day-1 or post-opening sessions). Only resolve
    # via `effective_max_turnover()` when a direct caller explicitly provides initial-deployment context
    # (`has_ever_opened_position` or `exempt_initial_deployment_turnover`), preventing double-exemption (S7-V15-PRE-P1-01).
    raw_max_turnover = bounds.get("max_turnover")
    has_explicit_init_ctx = (
        "has_ever_opened_position" in call
        or "has_ever_opened_position" in bounds
        or "exempt_initial_deployment_turnover" in bounds
    )
    if has_explicit_init_ctx and raw_max_turnover is not None:
        from raqs.allocation import effective_max_turnover

        prev_gross = float(sum(abs(float(v)) for v in held.values()))
        eff_max_turnover, _ = effective_max_turnover(
            raw_max_turnover,
            previous_gross_weight=prev_gross,
            has_ever_opened_position=bool(call.get("has_ever_opened_position", bounds.get("has_ever_opened_position", False))),
            exempt_initial_deployment=bool(bounds.get("exempt_initial_deployment_turnover", True)),
        )
    else:
        eff_max_turnover = raw_max_turnover
    if eff_max_turnover is not None:
        turnover = sum(abs(weights.get(code, 0) - held.get(code, 0)) for code in set(weights) | set(held))
        if turnover > eff_max_turnover + BOUND_SLACK:
            raise Refusal("custom_method_bounds", f"Turnover {turnover:.4f} above {eff_max_turnover}")
    sectors: dict[str, float] = {}
    for code, value in weights.items():
        if (industry := call["industries"].get(code)) is not None:
            sectors[industry] = sectors.get(industry, 0) + value
    for industry, limit in bounds.get("industry_max", {}).items():
        if sectors.get(industry, 0) > limit + BOUND_SLACK:
            raise Refusal("custom_method_bounds", f"{industry} at {sectors[industry]:.4f}, above its cap {limit}")
    for industry, limit in bounds.get("industry_min", {}).items():
        if sectors.get(industry, 0) < limit - BOUND_SLACK:
            raise Refusal("custom_method_bounds", f"{industry} at {sectors.get(industry, 0):.4f}, below its floor {limit}")
    return weights


def _differs(one, other) -> bool:
    if isinstance(one, dict) and isinstance(other, dict):
        return set(one) != set(other) or any(_differs(one[key], other[key]) for key in one)
    if isinstance(one, list) and isinstance(other, list):
        return len(one) != len(other) or any(_differs(a, b) for a, b in zip(one, other))
    numbers = all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in (one, other))
    return abs(one - other) > TOLERANCE * max(1.0, abs(one)) if numbers else one != other


class MethodSession:
    """Two independent executions of one method, kept open and asked the same calls in lockstep: each answer is
    checked for its layer and the two must agree before the caller sees it. A batch of calls and a backtest that asks
    as it trades (a portfolio's rebalances) go the same way."""

    def __init__(self, method: dict, root: Path, cancelled=lambda: False, seconds: int = RUN_SECONDS):
        from concurrent.futures import ThreadPoolExecutor

        from raqs.sandbox import sandbox_session

        self.method, self.layer, self.calls = method, method["layer"], 0
        self.works, self.sessions = [], []
        self._pool: ThreadPoolExecutor | None = None
        try:
            for _ in range(2):
                work = Path(root) / "jobs" / f"custom-method-{uuid.uuid4().hex}"
                work.mkdir(parents=True)
                (work / "method.py").write_text(method["code"])
                (work / "runner.py").write_text(RUNNER)
                self.works.append(work)
                self.sessions.append(
                    sandbox_session(
                        work,
                        work / "runner.py",
                        [str(work), ",".join(LAYERS[self.layer]["functions"])],
                        seconds,
                        cancelled,
                        writable=False,
                        defer_darwin_sandbox=True,
                    )
                )
            self._pool = ThreadPoolExecutor(max_workers=2)
        except BaseException:
            self.close()
            raise

    def ask(self, call: dict, function: str | None = None):
        """`function` names which of the layer's functions answers (fit or its application); by default its first."""
        from raqs.sandbox import failed

        function = function or LAYERS[self.layer]["functions"][0]
        self.calls += 1
        req = {"function": function, "arguments": call}

        def _ask_one(work, session):
            try:
                reply = session.ask(req)
            except Refusal as error:
                if error.code != "process_failed":
                    raise
                stopped = failed(work, error, "custom_method_failed")
                raise Refusal(
                    stopped.code,
                    f"{stopped.detail}\n(On call {self.calls}; each execution has {RUN_SECONDS} s of CPU time for the whole run.)",
                ) from error
            return checked(self.layer, call, reply.get("result"), function)

        # Execute the two independent OS sandbox processes concurrently in lockstep and compare answers identically.
        assert self._pool is not None
        futs = [self._pool.submit(_ask_one, work, session) for work, session in zip(self.works, self.sessions)]
        answers = [fut.result() for fut in futs]
        if _differs(*answers):
            raise Refusal("custom_method_unstable", f"Two executions disagreed on call {self.calls} ({json.dumps(call)[:160]}): {json.dumps(answers[0])[:200]} against {json.dumps(answers[1])[:200]}. A method must give the same answer to the same input")
        return answers[0]

    def close(self) -> None:
        from raqs.sandbox import cleanup_external_logs

        if self._pool is not None:
            self._pool.shutdown(wait=True, cancel_futures=False)
            self._pool = None
        for session in self.sessions:
            session.close()
        for work in self.works:
            shutil.rmtree(work, ignore_errors=True)
            cleanup_external_logs(work)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class MethodRun:
    """The custom methods a run carries (the request's `custom_methods`), each asked through one MethodSession opened at
    its first call and kept for the run: per day, per refit or per rebalance, as its layer goes."""

    def __init__(self, methods: dict, root: Path, cancelled=lambda: False):
        self.methods, self.root, self.cancelled, self.sessions = methods, Path(root), cancelled, {}

    def ask(self, method_id: str, call: dict, function: str | None = None):
        if method_id not in self.methods:
            raise Refusal("custom_method_missing", f"The run did not carry the custom method {method_id}")
        if method_id not in self.sessions:
            self.sessions[method_id] = MethodSession(self.methods[method_id], self.root, self.cancelled)
        return self.sessions[method_id].ask(call, function)

    def close(self) -> None:
        for session in self.sessions.values():
            session.close()
        self.sessions = {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def method_content(layer: str, code: str, description: str, parameters: dict | None) -> dict:
    return {"layer": layer, "functions": list(LAYERS[layer]["functions"]), "code": code, "description": description.strip()[:1000], "parameters": parameters or {}}


def checked_method(layer: str, code: str, description: str, parameters: dict | None, root: Path, cancelled=lambda: False) -> tuple[dict, dict]:
    """A method's form checked on made-up input: the method as it is kept, and what the check called and got."""
    if layer not in LAYERS:
        raise Refusal("custom_method_layer", f"Custom methods are for these layers: {', '.join(LAYERS)}")
    if not code.strip() or len(code) > CODE_CHARS:
        raise Refusal("custom_method_code", f"Give the method's code, at most {CODE_CHARS} characters")
    if not description.strip():
        raise Refusal("custom_method_description", "Say what the method does and when it applies")
    try:
        compile(code, "method.py", "exec")
    except SyntaxError as error:
        raise Refusal("custom_method_code", f"The code does not compile: {error}") from error
    method = method_content(layer, code, description, parameters)
    functions = method["functions"]
    with MethodSession(method, root, cancelled) as session:
        if layer in FIT_SHAPED:
            # Fitted on made-up rows, then applied to a made-up day with the state it returned.
            fit = {**LAYERS[layer]["smoke"]["fit"], "parameters": method["parameters"]}
            state = session.ask(fit, "fit")
            apply = {**LAYERS[layer]["smoke"]["apply"], "state": state, "parameters": method["parameters"]}
            return method, {"call": {"fit": fit, "apply": apply}, "answer": {"state": state, "applied": session.ask(apply, functions[1])}}
        smoke = {**LAYERS[layer]["smoke"], "parameters": method["parameters"]}
        return method, {"call": smoke, "answer": session.ask(smoke)}


def record(store, task_id: str, layer: str, code: str, description: str, parameters: dict | None, root: Path, cancelled=lambda: False) -> dict:
    """Check a method's form on made-up input, then keep it for this study: its code, layer and parameters."""
    method, smoke = checked_method(layer, code, description, parameters, root, cancelled)
    ref = store.put(method, kind="custom_method", scope="shared", task_id=task_id)
    return {"method_id": ref, "layer": layer, "functions": method["functions"], "smoke": smoke, "scope": "Registered for this study after a check of its form; each backtest that uses it runs it twice and checks every answer"}


def shared(store, layer: str, code: str, description: str, parameters: dict | None, root: Path, cancelled=lambda: False) -> tuple[str, dict]:
    """A method checked and kept for every study (installed with a plugin, or adopted): its record id, and the method."""
    method, _ = checked_method(layer, code, description, parameters, root, cancelled)
    return store.put(method, kind="custom_method", scope="shared", task_id=None), method
