"""The web as research material (platform design §67): a search through local SearXNG (with bounded, audited
Docker-free fallback when SearXNG is unavailable), and a page read through Jina Reader kept as an immutable Library
snapshot before anything from it is cited. Every call goes through here, so each is recorded and bounded whatever the
provider. The engine never calls a model; a question asked of a snapshot is answered in Studio, from the snapshot's text."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import socket
import threading
import time
from collections.abc import Callable
from urllib.parse import quote, urlsplit

from raqs.contracts import Refusal, canonical, digest

SEARCH_URL = "http://127.0.0.1:8888"
FALLBACK_SEARCH_URL = "https://s.jina.ai/"
READER_URL = "https://r.jina.ai/"
TIMEOUT_S = 30
PRIMARY_CONNECT_TIMEOUT_S = 2.0
STATUS_TIMEOUT_S = 1.5
MAX_BYTES = 5_000_000
MAX_RESULTS = 10
RECENCY = ("day", "week", "month", "year")
SETUP = "Start the local search with deploy/searxng/run.sh (Docker), or set RAQS_WEB_SEARCH_URL"

_HTML_TAG = re.compile(r"<[^>]+>")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_MAX_REDIRECT_HOPS = 5
_WEB_CANCEL_POLL_S = 0.2


def _check_web_cancel(cancelled: Callable[[], bool] | None) -> None:
    if cancelled is not None and cancelled():
        raise Refusal("cancelled", "Web request was cancelled")


def _run_cancellable_web(fn: Callable[[], object], cancelled: Callable[[], bool] | None, *, on_cancel: Callable[[], None] | None = None):
    """Execute a blocking httpx operation in a daemon thread so `cancelled()` returns within <= 0.25s."""
    if cancelled is None:
        return fn()
    _check_web_cancel(cancelled)
    done = threading.Event()
    box: dict[str, object] = {}

    def _worker() -> None:
        try:
            box["value"] = fn()
        except BaseException as exc:  # noqa: BLE001
            box["error"] = exc
        finally:
            done.set()

    threading.Thread(target=_worker, daemon=True, name="raqs-web-io").start()
    while not done.wait(_WEB_CANCEL_POLL_S):
        if cancelled():
            if on_cancel is not None:
                try:
                    on_cancel()
                except Exception:
                    pass
            raise Refusal("cancelled", "Web request was cancelled")
    _check_web_cancel(cancelled)
    if "error" in box:
        raise box["error"]  # type: ignore[misc]
    return box.get("value")


def _guard_public_redirect(response) -> None:
    """Validate every 3xx redirect hop through `public_url()` before httpx follows it (AQR-DEEP-R-Q09)."""
    if 300 <= response.status_code < 400 and "location" in response.headers:
        from urllib.parse import urljoin

        target = urljoin(str(response.url), response.headers["location"])
        public_url(target)


def _make_pinned_public_transport(pinned_hosts: dict[str, list[str]] | None = None):
    """Build an `httpx.BaseTransport` that connects directly to pre-validated public IP addresses (preventing
    DNS-rebinding TOCTOU) with IPv4-first failover across pinned IPs and per-(scheme, orig_host, port) connection
    pool isolation so virtual hosts sharing a CDN IP never cross-reuse TLS connections (W3-RQ-SBX-01 / W3-RQ2-P2-01)."""
    import httpx

    class _PinnedPublicTransport(httpx.BaseTransport):
        def __init__(self, initial_pins: dict[str, list[str]] | None = None):
            self._pins: dict[str, list[str]] = {
                str(k).lower(): list(v) for k, v in (initial_pins or {}).items() if v
            }
            self._pools: dict[tuple[str, str, int | None], httpx.HTTPTransport] = {}

        def _pool_for(self, scheme: str, host: str, port: int | None) -> httpx.HTTPTransport:
            key = (scheme, host, port)
            pool = self._pools.get(key)
            if pool is None:
                pool = httpx.HTTPTransport()
                self._pools[key] = pool
            return pool

        def handle_request(self, request: httpx.Request) -> httpx.Response:
            host = (request.url.host or "").lower()
            ips = self._pins.get(host)
            if not ips:
                _, ips = _resolve_public_addresses(str(request.url))
                self._pins[host] = list(ips)
            ascii_host = host.encode("idna").decode("ascii") if host else ""
            headers = request.headers.copy()
            if "host" not in headers:
                default_port = 443 if request.url.scheme == "https" else 80
                port = request.url.port
                headers["Host"] = f"{ascii_host}:{port}" if port and port != default_port else ascii_host
            extensions = dict(request.extensions)
            if request.url.scheme == "https":
                extensions["sni_hostname"] = ascii_host.encode("ascii")
            pool = self._pool_for(request.url.scheme, host, request.url.port)
            last_err: Exception | None = None
            for ip in ips:
                ip_host = f"[{ip}]" if ":" in ip else ip
                pinned_req = httpx.Request(
                    method=request.method,
                    url=request.url.copy_with(host=ip_host),
                    headers=headers,
                    stream=request.stream,
                    extensions=extensions,
                )
                try:
                    return pool.handle_request(pinned_req)
                except (httpx.ConnectError, httpx.ConnectTimeout, OSError) as err:
                    last_err = err
                    continue
            if last_err is not None:
                raise last_err
            raise Refusal("web_url", f"{host} did not resolve to any reachable public address")

        def close(self) -> None:
            for pool in self._pools.values():
                pool.close()
            self._pools.clear()

    return _PinnedPublicTransport(pinned_hosts)


def _client(
    timeout: float | object = TIMEOUT_S,
    *,
    public_redirects: bool = True,
    pinned_hosts: dict[str, list[str]] | None = None,
):
    import httpx

    hooks = {"response": [_guard_public_redirect]} if public_redirects else None
    transport = _make_pinned_public_transport(pinned_hosts) if public_redirects else None
    return httpx.Client(
        timeout=timeout,
        follow_redirects=True,
        max_redirects=_MAX_REDIRECT_HOPS,
        event_hooks=hooks,
        transport=transport,
        headers={"User-Agent": "RAQS research reader"},
    )


def _fallback_enabled() -> bool:
    raw = os.environ.get("RAQS_WEB_SEARCH_FALLBACK", "auto").strip().lower()
    return raw not in ("0", "false", "off", "no", "none")


def _safe_public_result_url(url: str) -> str | None:
    """Validate every returned search URL through `public_url()` so private/loopback targets never enter search outputs."""
    try:
        return public_url(url)
    except Refusal:
        return None


def _matches_sites(url: str, sites: list[str]) -> bool:
    if not sites:
        return True
    host = (urlsplit(url).hostname or "").lower()
    return any(host == site or host.endswith(f".{site}") for site in sites)


def _cancellable_client_runner(
    factory: Callable[[], object],
    work: Callable[[object], object],
    cancelled: Callable[[], bool] | None,
):
    """Run an httpx client operation under `_run_cancellable_web` with `on_cancel` closing the live client/sockets
    immediately (including DNS resolution inside the worker thread so nothing blocks cancel: W3-RQ9-P1-05)."""
    lock = threading.Lock()
    state: dict[str, object] = {"client": None, "aborted": False}

    def _close_active() -> None:
        with lock:
            state["aborted"] = True
            cli = state["client"]
        if cli is not None:
            try:
                cli.close()  # type: ignore[attr-defined]
            except Exception:
                pass

    def _do():
        cli = factory()
        with lock:
            aborted = bool(state["aborted"])
            state["client"] = cli
        if aborted:
            try:
                cli.close()  # type: ignore[attr-defined]
            except Exception:
                pass
            raise Refusal("cancelled", "Web request was cancelled")
        try:
            return work(cli)
        finally:
            with lock:
                state["client"] = None
            try:
                cli.close()  # type: ignore[attr-defined]
            except Exception:
                pass

    return _run_cancellable_web(_do, cancelled, on_cancel=_close_active)


def _search_searxng(asked: str, recency: str | None, limit: int, base: str, sites: list[str], *, cancelled: Callable[[], bool] | None = None) -> dict:
    import httpx

    _check_web_cancel(cancelled)
    timeout = httpx.Timeout(TIMEOUT_S, connect=PRIMARY_CONNECT_TIMEOUT_S)
    reply = _cancellable_client_runner(
        lambda: _client(timeout=timeout, public_redirects=False),
        lambda client: client.get(
            f"{base}/search",
            params={"q": asked, "format": "json", **({"time_range": recency} if recency else {})},
        ),
        cancelled,
    )
    if reply.status_code != 200:
        raise Refusal("web_unavailable", f"The web search at {base} answered {reply.status_code}. {SETUP}")
    body = reply.json()
    results, seen = [], set()
    for item in body.get("results", []):
        raw_url = str(item.get("url") or "").strip()
        if not raw_url or raw_url in seen:
            continue
        checked = _safe_public_result_url(raw_url)
        if not checked or not _matches_sites(checked, sites):
            continue
        seen.add(checked)
        results.append({
            "title": str(item.get("title") or "").strip()[:300],
            "url": checked,
            "snippet": " ".join(str(item.get("content") or "").split())[:500],
            "published": (item.get("publishedDate") or None),
            "engines": sorted(item.get("engines") or ([item["engine"]] if item.get("engine") else [])),
        })
        if len(results) >= limit:
            break
    return {
        "results": results,
        "unresponsive": [entry[0] for entry in body.get("unresponsive_engines", []) if entry],
        "provider": "searxng",
        "fallback_used": False,
    }


def _read_bounded_json(client, url: str, *, headers: dict[str, str], params: dict[str, str] | None = None, cancelled: Callable[[], bool] | None = None) -> tuple[int, dict]:
    _check_web_cancel(cancelled)
    with client.stream("GET", url, headers=headers, params=params) as reply:
        chunks, size = [], 0
        for chunk in reply.iter_bytes():
            _check_web_cancel(cancelled)
            size += len(chunk)
            if size > MAX_BYTES:
                raise Refusal("web_size", f"Search response from {url} exceeded {MAX_BYTES // 1_000_000} MB")
            chunks.append(chunk)
        status = reply.status_code
    raw = b"".join(chunks)
    if status != 200:
        return status, {}
    try:
        return status, json.loads(raw)
    except ValueError:
        return 502, {}


def _search_jina_or_custom_fallback(asked: str, limit: int, sites: list[str], *, cancelled: Callable[[], bool] | None = None) -> dict | None:
    """Docker-free general web search fallback via Jina Search (when RAQS_JINA_API_KEY or RAQS_WEB_SEARCH_FALLBACK_URL is set)."""
    _check_web_cancel(cancelled)
    custom_url = os.environ.get("RAQS_WEB_SEARCH_FALLBACK_URL", "").strip()
    api_key = os.environ.get("RAQS_JINA_API_KEY", "").strip()
    if not custom_url and not api_key:
        return None
    base = (custom_url or FALLBACK_SEARCH_URL).rstrip("/")
    base_host = (urlsplit(base).hostname or "").lower()
    base_is_local = base_host in {"127.0.0.1", "localhost", "::1"}
    headers = {"Accept": "application/json", "X-Respond-With": "no-content"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    url = f"{base}/{quote(asked, safe='')}"

    def _make_fb_client():
        pinned_hosts: dict[str, list[str]] | None = None
        if not base_is_local:
            _, base_ips = _resolve_public_addresses(base)
            pinned_hosts = {base_host: base_ips}
        return _client(public_redirects=not base_is_local, pinned_hosts=pinned_hosts)

    status, body = _cancellable_client_runner(
        _make_fb_client,
        lambda client: _read_bounded_json(client, url, headers=headers, cancelled=cancelled),
        cancelled,
    )
    if status != 200:
        raise Refusal("web_unavailable", f"Fallback web search at {base} answered {status}")
    items = body.get("data") if isinstance(body.get("data"), list) else body.get("results", [])
    results, seen = [], set()
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        raw_url = str(item.get("url") or "").strip()
        if not raw_url or raw_url in seen:
            continue
        checked = _safe_public_result_url(raw_url)
        if not checked or (sites and not _matches_sites(checked, sites)):
            continue
        seen.add(checked)
        snippet = " ".join(str(item.get("description") or item.get("content") or "").split())[:500]
        results.append({
            "title": str(item.get("title") or "").strip()[:300],
            "url": checked,
            "snippet": snippet,
            "published": item.get("date") or item.get("publishedTime") or item.get("publishedDate") or None,
            "engines": ["jina_search"],
        })
        if len(results) >= limit:
            break
    return {
        "results": results,
        "unresponsive": ["searxng"],
        "provider": "jina_search",
        "fallback_used": True,
        "fallback_scope": "general_web",
    }


def _reconstruct_openalex_abstract(inverted: dict | None) -> str:
    if not isinstance(inverted, dict) or not inverted:
        return ""
    pairs: list[tuple[int, str]] = []
    for word, positions in inverted.items():
        if isinstance(positions, list):
            for pos in positions:
                if isinstance(pos, int):
                    pairs.append((pos, str(word)))
    pairs.sort(key=lambda item: item[0])
    return " ".join(word for _, word in pairs)[:500]


def _search_public_reference_fallback(query: str, limit: int, sites: list[str], *, cancelled: Callable[[], bool] | None = None) -> dict:
    """Zero-Docker, zero-API-key fallback querying public Wikipedia & OpenAlex APIs (explicitly marked narrow scope)."""
    import httpx

    _check_web_cancel(cancelled)
    results: list[dict] = []
    seen: set[str] = set()
    errors: list[str] = []
    wiki_host = "zh.wikipedia.org" if _CJK_RE.search(query) else "en.wikipedia.org"
    wiki_allowed = not sites or any(wiki_host == s or wiki_host.endswith(f".{s}") or s.endswith("wikipedia.org") for s in sites)

    if wiki_allowed:
        try:
            status, body = _cancellable_client_runner(
                lambda: _client(timeout=httpx.Timeout(12.0, connect=4.0)),
                lambda client: _read_bounded_json(
                    client,
                    f"https://{wiki_host}/w/api.php",
                    headers={"Accept": "application/json"},
                    params={"action": "query", "list": "search", "srsearch": query, "format": "json", "srlimit": str(min(limit, 5))},
                    cancelled=cancelled,
                ),
                cancelled,
            )
            if status == 200:
                for item in body.get("query", {}).get("search", []):
                    title = str(item.get("title") or "").strip()
                    if not title:
                        continue
                    url = f"https://{wiki_host}/wiki/{quote(title.replace(' ', '_'), safe='/:()')}"
                    checked = _safe_public_result_url(url)
                    if not checked or checked in seen or (sites and not _matches_sites(checked, sites)):
                        continue
                    seen.add(checked)
                    snippet = " ".join(_HTML_TAG.sub("", str(item.get("snippet") or "")).split())[:500]
                    results.append({
                        "title": title[:300],
                        "url": checked,
                        "snippet": snippet,
                        "published": item.get("timestamp") or None,
                        "engines": ["wikipedia"],
                    })
                    if len(results) >= limit:
                        break
            else:
                errors.append(f"wikipedia:{status}")
        except httpx.HTTPError as err:
            errors.append(f"wikipedia:{type(err).__name__}")

    _check_web_cancel(cancelled)
    if len(results) < limit:
        try:
            status, body = _cancellable_client_runner(
                lambda: _client(timeout=httpx.Timeout(12.0, connect=4.0)),
                lambda client: _read_bounded_json(
                    client,
                    "https://api.openalex.org/works",
                    headers={"Accept": "application/json"},
                    params={"search": query, "per-page": str(min(limit, 5))},
                    cancelled=cancelled,
                ),
                cancelled,
            )
            if status == 200:
                for item in body.get("results", []):
                    if not isinstance(item, dict):
                        continue
                    primary = item.get("primary_location") or {}
                    raw_url = str(primary.get("landing_page_url") or item.get("doi") or "").strip()
                    if not raw_url or raw_url in seen:
                        continue
                    checked = _safe_public_result_url(raw_url)
                    if not checked or (sites and not _matches_sites(checked, sites)):
                        continue
                    seen.add(checked)
                    snippet = _reconstruct_openalex_abstract(item.get("abstract_inverted_index"))
                    results.append({
                        "title": str(item.get("title") or item.get("display_name") or "").strip()[:300],
                        "url": checked,
                        "snippet": snippet,
                        "published": item.get("publication_date") or (str(item["publication_year"]) if item.get("publication_year") else None),
                        "engines": ["openalex"],
                    })
                    if len(results) >= limit:
                        break
            else:
                errors.append(f"openalex:{status}")
        except httpx.HTTPError as err:
            errors.append(f"openalex:{type(err).__name__}")

    if not results and errors:
        raise Refusal("web_unavailable", f"Public reference fallback failed ({', '.join(errors)})")
    return {
        "results": results,
        "unresponsive": ["searxng", *errors],
        "provider": "public_reference_fallback",
        "fallback_used": True,
        "fallback_scope": "reference_and_papers",
    }


def search(query: str, recency: str | None = None, sites=(), limit: int = 8, *, cancelled: Callable[[], bool] | None = None) -> dict:
    """Titles, URLs, snippets and dates for a query, best first, from configured SearXNG with bounded audited
    Docker-free fallback when SearXNG is unreachable; `sites` keeps results to those domains, `recency` to the last
    day, week, month or year."""
    import httpx

    _check_web_cancel(cancelled)
    query = " ".join(str(query).split())
    if not 2 <= len(query) <= 300:
        raise Refusal("web_query", "A search query has 2 to 300 characters")
    if recency is not None and recency not in RECENCY:
        raise Refusal("web_query", f"recency is one of {', '.join(RECENCY)}")
    sites = [str(site).strip().lower() for site in sites if str(site).strip()][:5]
    bounded_limit = max(1, min(int(limit), MAX_RESULTS))
    asked = " ".join([query, *(f"site:{site}" for site in sites)])
    base = os.environ.get("RAQS_WEB_SEARCH_URL", SEARCH_URL).rstrip("/")

    primary_error: str | None = None
    try:
        found = _search_searxng(asked, recency, bounded_limit, base, sites, cancelled=cancelled)
        return {"query": query, "sites": sites, "recency": recency, **found}
    except (httpx.HTTPError, Refusal, RuntimeError) as error:
        _check_web_cancel(cancelled)
        if isinstance(error, Refusal) and error.code != "web_unavailable":
            raise
        if isinstance(error, RuntimeError):
            raise
        primary_error = error.detail if isinstance(error, Refusal) else f"The web search at {base} did not answer ({type(error).__name__}). {SETUP}"

    _check_web_cancel(cancelled)
    if not _fallback_enabled():
        raise Refusal("web_unavailable", primary_error)

    fallback_errors: list[str] = []
    # Tier 2: Jina Search / configured custom fallback URL (full general web search)
    try:
        tier2 = _search_jina_or_custom_fallback(asked, bounded_limit, sites, cancelled=cancelled)
        if tier2 is not None:
            return {"query": query, "sites": sites, "recency": recency, **tier2, "primary_error": primary_error}
    except (httpx.HTTPError, Refusal, RuntimeError) as err:
        _check_web_cancel(cancelled)
        if isinstance(err, RuntimeError):
            raise
        fallback_errors.append(err.detail if isinstance(err, Refusal) else f"jina_search ({type(err).__name__})")

    _check_web_cancel(cancelled)
    # Tier 3: Zero-Docker, zero-key public reference & scholarly fallback (Wikipedia + OpenAlex)
    # Skipped if custom fallback URL was explicitly configured (and failed), so deterministic custom fallback failures stay crisp.
    if not os.environ.get("RAQS_WEB_SEARCH_FALLBACK_URL", "").strip():
        try:
            tier3 = _search_public_reference_fallback(query, bounded_limit, sites, cancelled=cancelled)
            _check_web_cancel(cancelled)
            return {"query": query, "sites": sites, "recency": recency, **tier3, "primary_error": primary_error}
        except (httpx.HTTPError, Refusal) as err:
            _check_web_cancel(cancelled)
            fallback_errors.append(err.detail if isinstance(err, Refusal) else f"public_reference ({type(err).__name__})")

    fb_reason = "; ".join(fallback_errors) or "fallback disabled or unconfigured"
    raise Refusal(
        "web_unavailable",
        f"{primary_error} Fallback search also failed ({fb_reason}). Set RAQS_JINA_API_KEY or upload the original document directly.",
    )


def status() -> dict:
    """Non-blocking bounded health probe for Web Search (primary SearXNG, Docker-free fallback, and Jina Reader)."""
    import httpx

    base = os.environ.get("RAQS_WEB_SEARCH_URL", SEARCH_URL).rstrip("/")
    primary_reachable = False
    primary_error: str | None = None
    try:
        timeout = httpx.Timeout(STATUS_TIMEOUT_S, connect=STATUS_TIMEOUT_S)
        # Operator-configured local SearXNG endpoint (default http://127.0.0.1:8888) uses public_redirects=False
        # just like _search_searxng(); external public URL fetches always enforce pinned public-IP transport.
        with _client(timeout=timeout, public_redirects=False) as client:
            reply = client.get(f"{base}/healthz")
            if reply.status_code == 200:
                primary_reachable = True
            else:
                probe = client.get(f"{base}/search", params={"q": "ping", "format": "json"})
                if probe.status_code == 200:
                    primary_reachable = True
                else:
                    primary_error = f"HTTP {probe.status_code}"
    except httpx.HTTPError as error:
        primary_error = type(error).__name__

    fb_on = _fallback_enabled()
    jina_key_set = bool(os.environ.get("RAQS_JINA_API_KEY", "").strip())
    custom_fb = bool(os.environ.get("RAQS_WEB_SEARCH_FALLBACK_URL", "").strip())
    if primary_reachable:
        mode = "primary"
        active_provider: str | None = "searxng"
    elif fb_on:
        mode = "fallback"
        active_provider = "jina_search" if (jina_key_set or custom_fb) else "public_reference_fallback"
    else:
        mode = "unavailable"
        active_provider = None

    return {
        "ok": mode != "unavailable",
        "mode": mode,
        "active_provider": active_provider,
        "primary": {
            "provider": "searxng",
            "url": base,
            "reachable": primary_reachable,
            "error": primary_error,
        },
        "fallback": {
            "enabled": fb_on,
            "provider": "jina_search" if (jina_key_set or custom_fb) else "public_reference_fallback",
            "keyed": jina_key_set,
            "scope": "general_web" if (jina_key_set or custom_fb) else "reference_and_papers",
        },
        "reader": {
            "provider": "jina",
            "api_key_set": jina_key_set,
        },
        "setup_hint": SETUP,
    }


def _resolve_public_addresses(url: str) -> tuple[str, list[str]]:
    url = str(url).strip()
    if "\\" in url or any(ch.isspace() for ch in url):
        raise Refusal("web_url", "URL contains invalid characters")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise Refusal("web_url", "Read an http or https address")
    if parts.username is not None or parts.password is not None or "@" in (parts.netloc or ""):
        raise Refusal("web_url", "URLs with embedded credentials/userinfo are not permitted")
    host = parts.hostname.lower()
    if host == "localhost" or host.endswith((".local", ".internal", ".lan")):
        raise Refusal("web_url", f"{host} is not on the public web")
    try:
        raw_addrs = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except socket.gaierror as error:
        raise Refusal("web_url", f"{host} does not resolve") from error
    if not raw_addrs:
        raise Refusal("web_url", f"{host} does not resolve")
    # Order IPv4 addresses ahead of IPv6 so IPv4-only environments succeed without AAAA stalls (W3-RQ2-P2-01).
    addresses = sorted(raw_addrs, key=lambda a: (":" in a, a))
    for address in addresses:
        found = ipaddress.ip_address(address.split("%")[0])
        if (
            not found.is_global
            or found.is_private
            or found.is_loopback
            or found.is_link_local
            or found.is_reserved
            or found.is_multicast
            or (isinstance(found, ipaddress.IPv4Address) and found in _CGNAT_NET)
        ):
            raise Refusal("web_url", f"{host} is not on the public web")
    return url, addresses


def public_url(url: str) -> str:
    """An http(s) URL of a public host: a page on this machine or its network (including RFC 6598 CGNAT
    100.64.0.0/10 and any non-global address) is not the web, and its address is not sent to the reader."""
    checked, _ = _resolve_public_addresses(url)
    return checked


LINK = re.compile(r"!?\[[^\]]*\]\([^)]*\)")


def without_leading_chrome(text: str) -> str:
    """The page from where its own text begins (platform design §176): the site's navigation, link bars and counters
    before it are left out of the citable text; the reader's bytes keep them. Text begins at the first heading, or the
    first block that, without its links, bullets and separators, holds 20 or more characters and three tenths of the
    block. Nothing after that is removed, and a page with no such block keeps all of it."""
    blocks = re.split(r"\n\s*\n", text)
    for index, block in enumerate(blocks):
        words = re.sub(r"[\s*|·•>\-–—#]+", "", LINK.sub("", block))
        if (block.lstrip().startswith("#") and words) or (len(words) >= 20 and len(words) >= 0.3 * len(re.sub(r"\s+", "", block))):
            return "\n\n".join(blocks[index:]).strip()
    return text


def read(url: str, *, cancelled: Callable[[], bool] | None = None) -> dict:
    """A page or PDF as text, through Jina Reader: its title, final URL, published time, the text, and the exact bytes
    the reader returned with their hash."""
    import httpx

    _check_web_cancel(cancelled)
    url = str(url).strip()
    if "\\" in url or any(ch.isspace() for ch in url):
        raise Refusal("web_url", "URL contains invalid characters")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise Refusal("web_url", "Read an http or https address")
    if parts.username is not None or parts.password is not None or "@" in (parts.netloc or ""):
        raise Refusal("web_url", "URLs with embedded credentials/userinfo are not permitted")
    target_host = parts.hostname.lower()
    base = os.environ.get("RAQS_WEB_READER_URL", READER_URL)
    base_host = (urlsplit(base).hostname or "").lower()
    base_is_local = base_host in {"127.0.0.1", "localhost", "::1"}
    headers = {"Accept": "application/json", "X-Retain-Images": "none", "X-Timeout": str(TIMEOUT_S - 5)}
    if os.environ.get("RAQS_JINA_API_KEY"):
        headers["Authorization"] = f"Bearer {os.environ['RAQS_JINA_API_KEY']}"

    def _make_read_client():
        checked_url, pinned_ips = _resolve_public_addresses(url)
        _check_web_cancel(cancelled)
        pinned_hosts: dict[str, list[str]] | None = None
        if not base_is_local:
            _, base_ips = _resolve_public_addresses(base)
            pinned_hosts = {target_host: pinned_ips, base_host: base_ips}
        _check_web_cancel(cancelled)
        return _client(public_redirects=not base_is_local, pinned_hosts=pinned_hosts)

    def _stream_read(client):
        with client.stream("GET", base + quote(url, safe=":/?&=#%@+,;~"), headers=headers) as reply:
            chunks, size = [], 0
            for chunk in reply.iter_bytes():
                _check_web_cancel(cancelled)
                size += len(chunk)
                if size > MAX_BYTES:
                    raise Refusal("web_size", f"{url} is larger than {MAX_BYTES // 1_000_000} MB as text")
                chunks.append(chunk)
            return reply.status_code, str(reply.url), b"".join(chunks)

    try:
        status, transport_final_url, raw = _cancellable_client_runner(_make_read_client, _stream_read, cancelled)
    except (httpx.HTTPError, RuntimeError) as error:
        _check_web_cancel(cancelled)
        if isinstance(error, RuntimeError):
            raise
        raise Refusal("web_unavailable", f"The page reader did not answer for {url} ({type(error).__name__})") from error
    if not base_is_local:
        _run_cancellable_web(lambda: public_url(transport_final_url), cancelled)
    if status == 429:
        raise Refusal("web_rate", "The page reader's limit was reached (anonymous: 20 reads a minute); wait a minute, or set RAQS_JINA_API_KEY")
    if status != 200:
        raise Refusal("web_read", f"The page reader answered {status} for {url}")
    try:
        import json

        data = json.loads(raw)["data"]
    except (ValueError, KeyError, TypeError) as error:
        raise Refusal("web_read", f"The page reader's answer for {url} was not readable") from error
    final_url = public_url(str(data.get("url") or url))
    text = without_leading_chrome(str(data.get("content") or "").strip())
    if not text:
        raise Refusal("web_empty", f"{url} has no readable text")
    return {
        "title": " ".join(str(data.get("title") or "").split())[:300] or urlsplit(url).hostname,
        "url": url,
        "final_url": final_url,
        "published": data.get("publishedTime") or None,
        "text": text,
        "raw": raw,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "reader": "jina",
    }


def snapshot(store, page: dict) -> dict:
    """The read as a new revision of the Library source for its URL: the reader's bytes as the original, its text as
    the citable page, with where and when it was read. Earlier revisions stay as they were."""
    from raqs.resources import Resources

    read_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    ref = store.put({"name": page["title"], "sha256": page["sha256"], "source_kind": "web", "pages": [{"page": 1, "text": page["text"]}]}, kind="report", scope="shared")
    resource_id = "res-web-" + digest({"url": page["url"]})[:16]
    metadata = {"title": page["title"], "source_kind": "web", "source_url": page["url"], "final_url": page["final_url"], "read_at": read_at, "published": page["published"], "reader": page["reader"]}
    described = Resources(store).register_report(ref, page["raw"], resource_id=resource_id, metadata=metadata)
    return {"resource_id": resource_id, "revision": described["revision"], "read_at": read_at, **{key: page[key] for key in ("title", "url", "final_url", "published", "sha256")}}


def record(store, kind: str, body: dict) -> str:
    """A search's query and results kept as a record of what was asked and found."""
    return store.put({**body, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "digest": digest(canonical(body))}, kind=kind, scope="shared")
