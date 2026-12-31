"""Custom factor methods written in Python.

A method is `compute(prices, attributes)` returning one value per date and instrument, its prices back-adjusted as
studies read them (platform design §221: the tool says so, so a method need not guess). The host streams one trading
day at a time into an isolated process, waits for its answer, and keeps only that day's values. Future prices and
attributes are not on disk or in the child's input before it answers. Two independent executions must agree, and the
final batch output must agree with the values actually produced as of each day. The check covers this snapshot; it
is not a proof about all possible inputs. Accepted values become a versioned derived field in the normal pipeline.
"""

from __future__ import annotations

import hashlib
import math
import shutil
import uuid
from pathlib import Path

import numpy as np
import pandas as pd

from raqs.contracts import Refusal
from raqs.data import PRICE_FIELDS
from raqs.process import compute_slot
from raqs.sandbox import run_python
from raqs.universe import RESERVED, decision_time, timestamp

RUN_SECONDS = 240
TOLERANCE = 1e-9
# What a method sees of each point-in-time attribute record.
ATTRIBUTE_KEYS = ("instrument", "field", "value", "effective_at", "available_at")

RUNNER = """
import _thread, builtins, codecs, contextlib, copyreg, ctypes, gc, importlib.machinery, importlib.util, io, json, linecache, math, os, random, re, secrets, selectors, signal, sys, threading, time, traceback, types
_CHILD_SANDBOX_PROFILE = os.environ.pop("RAQS_CHILD_SANDBOX_PROFILE", None)
# Keep pandas strictly single-threaded & POSIX fork-safe (no pyarrow C++ background thread pool in preloader).
sys.modules.setdefault("pyarrow", None)
import numpy as np
import pandas as pd
work = sys.argv[1]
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
_EXACT_NP_SCALARS = frozenset((
    np.bool_,
    np.int8, np.int16, np.int32, np.int64,
    np.uint8, np.uint16, np.uint32, np.uint64,
    np.float16, np.float32, np.float64,
))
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
    _np_scalars=_EXACT_NP_SCALARS,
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
        if _t in _np_scalars:
            _v = _v.item()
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
        "_day_compute",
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
    # Each day's rows arrive by column and are appended into pre-typed doubling NumPy buffers in the trusted
    # single-threaded parent (O(T*C) total instead of O(T^2*C) per-day DataFrame rebuilds: RAQS-PERF-ARCH-03).
    # Every day's user compute() runs inside a fresh per-call forked Seatbelt/COW child that exits immediately
    # (W3-RQ3-P1-01), so in-place user mutations inside Day t's child can never pollute parent buffers or Day t+1.
    class _GrowCol:
        __slots__ = ("_is_float", "_buf", "_n", "_mode")

        def __init__(self, is_float: bool):
            self._is_float = is_float
            self._n = 0
            if is_float:
                self._buf = np.empty(64, dtype=np.float64)
                self._mode = "float"
            else:
                self._buf = None
                self._mode = "empty"

        @staticmethod
        def _assign_obj(buf: np.ndarray, start: int, vals: list) -> None:
            try:
                buf[start : start + len(vals)] = vals
            except ValueError:
                for k, v in enumerate(vals):
                    buf[start + k] = v

        def _ensure(self, extra: int) -> None:
            need = self._n + extra
            cap = len(self._buf)
            if need <= cap:
                return
            new_cap = max(cap * 2, need)
            new_buf = np.empty(new_cap, dtype=self._buf.dtype)
            if self._n > 0:
                new_buf[: self._n] = self._buf[: self._n]
            self._buf = new_buf

        def extend(self, vals: list) -> None:
            m = len(vals)
            if m == 0:
                return
            n0 = self._n
            if self._is_float:
                self._ensure(m)
                out = self._buf
                for k, v in enumerate(vals):
                    if v is None:
                        out[n0 + k] = np.nan
                    elif isinstance(v, (int, float)) and not isinstance(v, bool):
                        out[n0 + k] = float(v)
                    else:
                        try:
                            out[n0 + k] = float(v)
                        except (TypeError, ValueError):
                            out[n0 + k] = np.nan
                self._n = n0 + m
                return

            # Incrementally classify incoming m values and maintain a live typed NumPy buffer so
            # every mode (int/bool/nullable-float/object) stays O(m) on extend() and O(1) on view()
            # (V15-PRE-01 / S7-V15-PRE-P2-01).
            prev_mode = self._mode
            mode = prev_mode
            for v in vals:
                if v is None:
                    if mode == "int":
                        mode = "float"
                    elif mode == "bool":
                        mode = "object"
                    elif mode == "empty":
                        mode = "none"
                elif type(v) is bool:
                    if mode == "empty":
                        mode = "bool"
                    elif mode != "bool":
                        mode = "object"
                elif isinstance(v, int):
                    if mode == "empty":
                        mode = "int"
                    elif mode == "none":
                        mode = "float"
                    elif mode not in ("int", "float"):
                        mode = "object"
                elif isinstance(v, float):
                    if mode in ("empty", "none", "int", "float"):
                        mode = "float"
                    else:
                        mode = "object"
                else:
                    mode = "object"

            dtype_for = {
                "int": np.int64,
                "bool": bool,
                "float": np.float64,
                "none": object,
                "object": object,
            }
            target_dtype = dtype_for[mode]
            if self._buf is None:
                self._buf = np.empty(max(64, m), dtype=target_dtype)
            elif self._buf.dtype != target_dtype:
                new_cap = max(len(self._buf), n0 + m)
                if target_dtype == np.float64 and prev_mode == "none":
                    new_buf = np.empty(new_cap, dtype=np.float64)
                    if n0 > 0:
                        new_buf[:n0] = np.nan
                else:
                    new_buf = np.empty(new_cap, dtype=target_dtype)
                    if n0 > 0:
                        new_buf[:n0] = self._buf[:n0]
                self._buf = new_buf
            else:
                self._ensure(m)

            out = self._buf
            if mode == "float":
                for k, v in enumerate(vals):
                    out[n0 + k] = np.nan if v is None else float(v)
            elif mode == "int":
                for k, v in enumerate(vals):
                    out[n0 + k] = int(v)
            elif mode == "bool":
                for k, v in enumerate(vals):
                    out[n0 + k] = bool(v)
            else:
                self._assign_obj(out, n0, vals)

            self._mode = mode
            self._n = n0 + m

        def view(self):
            n = self._n
            if n == 0 or self._buf is None:
                return np.empty(0, dtype=np.float64 if self._is_float else object)
            return self._buf[:n]

    _task_globals = {
        "__builtins__": builtins,
        "np": np,
        "pd": pd,
        "contextlib": contextlib,
        "sys": sys,
        "work": work,
    }
    def _day_compute_raw(_views=None, _req=None):
        code = compile(open(work + "/method.py", encoding="utf-8").read(), "method.py", "exec")
        namespace = {"np": np, "pd": pd, "__name__": "method"}
        prices_df = pd.DataFrame(_views["prices"], copy=False)
        attrs_df = pd.DataFrame(_views["attributes"], copy=False)
        with contextlib.redirect_stdout(sys.stderr):
            exec(code, namespace)
            if not callable(namespace.get("compute")):
                raise SystemExit("method.py must define compute(prices, attributes)")
            result = namespace["compute"](prices_df, attrs_df)
        if not isinstance(result, pd.DataFrame) or set(result.columns) != {"date", "instrument", "value"}:
            return {"error": "Return a pandas DataFrame with exactly date, instrument, value"}
        def normalized(frame):
            frame = frame.copy()
            frame["date"] = pd.to_datetime(frame.date).dt.strftime("%Y-%m-%d")
            return frame.astype(object).where(pd.notna(frame), None)
        dates = result["date"]
        if pd.api.types.is_datetime64_any_dtype(dates):
            wall = dates.dt.tz_localize(None) if dates.dt.tz is not None else dates
            today = result[wall.dt.normalize() == pd.Timestamp(_req["date"])]
        else:
            today = result[dates.astype(str).str.slice(0, 10) == _req["date"]]
            if not len(today) and len(result):
                whole = normalized(result)
                today = result[whole.date == _req["date"]]
        response = {"date": _req["date"], "values": normalized(today).to_dict("records")}
        if _req["last"]:
            response["full"] = normalized(result).to_dict("records")
        return response
    history = {}
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        request = json.loads(line)
        float_set = set(request.get("price_float_cols") or ())
        for name in ("prices", "attributes"):
            cols = request[name]
            is_prices = name == "prices"
            if name not in history:
                history[name] = {}
            store = history[name]
            for col, vals in cols.items():
                buf = store.get(col)
                if buf is None:
                    buf = _GrowCol(is_prices and col in float_set)
                    store[col] = buf
                buf.extend(vals)
        views = {
            name: {col: buf.view() for col, buf in store.items()}
            for name, store in history.items()
        }
        _day_compute = types.FunctionType(_day_compute_raw.__code__, _task_globals, "_day_compute", (views, request))
        response = _run_forked(_day_compute, _verify_clean, _reset_rng)
        sys.stdout.write(json.dumps(response) + "\\n")
        sys.stdout.flush()
_run_loop()
"""


def _checked(output: pd.DataFrame, prices: pd.DataFrame, through: str) -> pd.DataFrame:
    if set(output.columns) != {"date", "instrument", "value"}:
        raise Refusal("method_output", f"Return exactly the columns date, instrument, value; got {sorted(map(str, output.columns))}")
    output = output.copy()
    output["date"] = pd.to_datetime(output["date"]).dt.strftime("%Y-%m-%d")
    output["value"] = pd.to_numeric(output["value"], errors="coerce").astype(float)
    if np.isinf(output["value"]).any():
        raise Refusal("method_output", "Values must be finite or missing")
    if output.duplicated(["date", "instrument"]).any():
        raise Refusal("method_output", "One value per date and instrument")
    if (output["date"] > through).any():
        raise Refusal("method_lookahead", f"Returned values dated after the last date it was given ({through})")
    keys = set(zip(prices["date"], prices["instrument"]))
    stray = [key for key in zip(output["date"], output["instrument"]) if key not in keys]
    if stray:
        raise Refusal("method_output", f"Values for dates or instruments outside the data, e.g. {stray[0]}")
    return output.sort_values(["date", "instrument"]).reset_index(drop=True)


def _difference(full: pd.DataFrame, cut: pd.DataFrame, through: str):
    """The first value the full run and the run cut at `through` disagree on, or None."""
    before = full[full["date"] <= through]
    joined = before.merge(cut, on=["date", "instrument"], how="outer", suffixes=("_full", "_cut"))
    a, b = joined["value_full"].to_numpy(), joined["value_cut"].to_numpy()
    same = (np.isnan(a) & np.isnan(b)) | (np.abs(a - b) <= TOLERANCE * np.maximum(1, np.abs(a)))
    if same.all():
        return None
    row = joined[~same].iloc[0]
    return {"date": row["date"], "instrument": row["instrument"], "full": None if np.isnan(row["value_full"]) else float(row["value_full"]), "cut": None if np.isnan(row["value_cut"]) else float(row["value_cut"])}


def _json_safe_values(values) -> list:
    """Convert legal missing values (NaN/pd.NA/None) to JSON-compliant None while failing closed on +/-inf.

    Preserves `raqs/process.py` strict `allow_nan=False` contract without crashing on sparse real-world
    panels whose columns legitimately contain missing cells (pit-engine-guard).
    """
    out: list = []
    for val in values:
        if val is None:
            out.append(None)
        elif isinstance(val, (bool, np.bool_)):
            out.append(bool(val))
        elif isinstance(val, (float, np.floating)):
            fv = float(val)
            if math.isnan(fv):
                out.append(None)
            elif math.isinf(fv):
                raise Refusal("method_data", "Non-finite (+/-inf) values are not permitted in custom method inputs")
            else:
                out.append(fv)
        elif isinstance(val, (int, np.integer)):
            out.append(int(val))
        elif isinstance(val, (str, dict, list, tuple)):
            out.append(val)
        else:
            try:
                is_na = bool(pd.isna(val))
            except (TypeError, ValueError):
                is_na = False
            out.append(None if is_na else val)
    return out


def run_method(datasets, root: Path, dataset: str, field: str, code: str, description: str, cancelled=lambda: False, seconds: int = RUN_SECONDS, previous: str | None = None, *, through: str | None = None) -> dict:
    """Test a method on `dataset` and, when it passes, register the derived dataset carrying `field`. `previous` is the
    same method's computation on an older snapshot, which this one follows (the factor's values, §47.3).
    When `through` is provided (e.g. a study's `search_end`), bars and attributes strictly after `through` are
    withheld so sealed acceptance/holdout data never enters user Python (AQR-DEEP-R-Q01)."""
    meta = datasets.metadata(dataset)
    attributes = datasets.pit_attributes(dataset)
    if not field.isidentifier() or field.startswith("_") or field in RESERVED or field in PRICE_FIELDS or field in {r["field"] for r in attributes}:
        raise Refusal("method_field", f"{field} must be a new public identifier, not a price field or an existing attribute")
    clock = meta["source"].get("clock", {})
    if clock.get("timeframe", "day") != "day":
        raise Refusal("method_frequency", "Custom methods are available for daily data")
    region = "cn" if clock.get("timezone", "Asia/Shanghai") == "Asia/Shanghai" else "us"
    prices = datasets.frame(dataset, through=through)
    # The method reads back-adjusted prices; the derived dataset keeps the source's own panel, since reading it applies
    # the same adjustment factors again.
    panel = datasets.frame(dataset, adjusted=False, through=through)
    calendar = sorted(prices["date"].unique())
    if not calendar:
        raise Refusal("method_data", "No trading days available within the permitted window")
    jobs = Path(root) / "jobs" / f"method-{uuid.uuid4().hex}"
    jobs.mkdir(parents=True)

    # Knowledge enters at the later of its effective and available times, never just its historical effective date.
    from raqs.universe import dataset_clock_context

    custom_region, custom_clock = dataset_clock_context(meta, prices, region=region)
    if through is not None:
        cutoff_ts = timestamp(decision_time(calendar[-1], custom_region, "close", custom_clock).isoformat())
        attributes = [r for r in attributes if max(r["available_at"], r["effective_at"]) <= cutoff_ts]
    arrivals = sorted(attributes, key=lambda r: max(r["available_at"], r["effective_at"]))

    price_float_cols = [
        column
        for column in prices.columns
        if column not in {"date", "instrument"}
        and pd.api.types.is_numeric_dtype(prices[column])
        and not pd.api.types.is_bool_dtype(prices[column])
    ]

    def requests():
        seen = 0
        for day, rows in prices.groupby("date", sort=True):
            boundary = timestamp(decision_time(day, custom_region, "close", custom_clock).isoformat())
            before = seen
            while seen < len(arrivals) and max(arrivals[seen]["available_at"], arrivals[seen]["effective_at"]) <= boundary:
                seen += 1
            arrived = arrivals[before:seen]
            yield {
                "date": day,
                "prices": {column: _json_safe_values(rows[column].tolist()) for column in rows.columns},
                "attributes": {
                    key: (_json_safe_values([record[key] for record in arrived]) if key == "value" else [record[key] for record in arrived])
                    for key in ATTRIBUTE_KEYS
                },
                "price_float_cols": price_float_cols,
                "last": day == calendar[-1],
            }

    def run(name: str) -> tuple[pd.DataFrame, pd.DataFrame]:
        work = (jobs / name).resolve()
        work.mkdir()
        (work / "runner.py").write_text(RUNNER)
        (work / "method.py").write_text(code)
        daily, full = [], None

        def receive(response):
            nonlocal full
            if response.get("error"):
                raise Refusal("method_output", response["error"])
            day = calendar[len(daily)]
            if response.get("date") != day:
                raise Refusal("method_output", "The method did not answer for the current trading day")
            output = pd.DataFrame(response.get("values", []), columns=["date", "instrument", "value"])
            daily.append(_checked(output, prices[prices.date == day], day))
            if day == calendar[-1]:
                if "full" not in response:
                    raise Refusal("method_output", "The method did not return its final batch result")
                full = _checked(pd.DataFrame(response["full"], columns=output.columns), prices, day)

        try:
            run_python(work, work / "runner.py", [str(work)], "", seconds, cancelled, "method_failed", requests=requests(), receive=receive, writable=False, defer_darwin_sandbox=True)
        except Refusal as error:
            if error.code != "method_failed":
                raise
            # How far it got: compute runs once per day over the whole history so far, so its cost grows with it.
            raise Refusal("method_failed", f"{error.detail}\n(It answered {len(daily)} of {len(calendar)} days. compute runs once for each day over the whole history so far, within {seconds} s of CPU time per run.)") from error
        if full is None:
            raise Refusal("method_output", "The method did not complete its dated inputs")
        return pd.concat(daily, ignore_index=True), full

    try:
        from concurrent.futures import ThreadPoolExecutor

        with compute_slot(cancelled):
            with ThreadPoolExecutor(max_workers=2) as pool:
                fut_first = pool.submit(run, "first")
                fut_again = pool.submit(run, "again")
                causal, full = fut_first.result()
                again, batch_again = fut_again.result()
        difference = _difference(causal, again, calendar[-1]) or _difference(full, batch_again, calendar[-1])
        if difference is not None:
            raise Refusal("method_nondeterministic", f"Two runs on the same dated inputs disagree, e.g. {difference}")
        difference = _difference(full, causal, calendar[-1])
        if difference is not None:
            raise Refusal(
                "method_lookahead",
                f"Values change when later data is removed: on {difference['date']} for {difference['instrument']} "
                f"the full run gives {difference['full']} but the dated input gives {difference['cut']}. "
                "Use only information available on the date a value is produced, including during warm-up and missing-data handling.",
            )
        if not causal["value"].notna().any():
            raise Refusal("method_output", "The method returned no values")
        full = causal
        code_sha = hashlib.sha256(code.encode()).hexdigest()
        values = full.dropna(subset=["value"])
        # A value holds for the day it is computed for only: every priced day gets a record, missing where the method
        # gave none, so a later day never inherits an earlier value as the latest known version.
        grid = prices[["date", "instrument"]].merge(full, on=["date", "instrument"], how="left")
        records = [
            {"instrument": row.instrument, "field": field, "effective_at": stamp, "available_at": stamp, "value": None if np.isnan(row.value) else float(row.value)}
            for row, stamp in ((row, decision_time(row.date, custom_region, "close", custom_clock).isoformat()) for row in grid.itertuples())
        ]
        # The factor is computed on this snapshot and is no snapshot of it: it keeps the source's description, not its place
        # among the snapshots.
        derived_source = {
            **{key: value for key, value in meta["source"].items() if key not in ("previous", "continuity")},
            "name": f"{meta['source']['name']} + {field}",
            "derived": {"from": dataset, "field": field, "description": description, "code_sha256": code_sha, **({"previous": previous} if previous else {}), **({"through": through} if through else {})},
        }
        base_attributes = meta.get("attributes", {}).get("source") or {"name": meta["source"]["name"], "kind": meta["source"]["kind"]}
        derived = datasets.register(
            panel,
            derived_source,
            attributes=pd.DataFrame(attributes + records),
            attributes_source={**base_attributes, "name": f"{base_attributes['name']} + {field}", "derived_field": field},
        )
    finally:
        shutil.rmtree(jobs, ignore_errors=True)
    return {
        "dataset": derived["id"],
        "field": field,
        "derived_from": dataset,
        "code_sha256": code_sha,
        "coverage": {"values": int(len(values)), "rows": int(len(prices)), "dates": int(values["date"].nunique()), "instruments": int(values["instrument"].nunique())},
        "checks": {"deterministic": True, "causal_execution": {"dates": len(calendar), "first": calendar[0], "last": calendar[-1], "batch_agrees": True}, "sandbox": "no network; no reads outside the Python environment; future inputs withheld until each dated response"},
        "use": f"Reference it as ${field} in candidate expressions on dataset {derived['id']}.",
    }
