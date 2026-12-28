# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""HTTP application: JSON API plus the static web UI.

API (all under ``/api``; the web UI calls it through the TOS proxy as
``/v2/proxy/naspeed/api/...``):

    GET  /api/info                 application, providers and settings
    GET  /api/state                live state of the current/last test
    GET  /api/network              detected NIC interfaces and source IP binding
    GET  /api/schedule             scheduled test status and monthly byte usage
    GET  /api/servers?provider=&q= candidate servers, best latency first
    POST /api/servers?provider=    {accept_lookup: true} for a disclosed M-Lab lookup
    POST /api/test/start           {provider, server, options, accept_notice, hide_notice}
    POST /api/compare/start        {providers, options, accept_notice, hide_notice}
    POST /api/test/stop            {id} optional id guards against stopping a later test
    GET  /api/history?limit=&summary=1&ids=   optional projection and detail selection
    POST /api/history/delete       {id}
    POST /api/history/clear        {revision} optional history revision
    GET  /api/settings
    POST /api/settings             partial settings object
    POST /api/webhook/test         send a test webhook notification
    GET  /health                   no authentication, for health checks
"""

from __future__ import annotations

import os
import tarfile
import threading
import time
import urllib.parse

from . import APP_ID, APP_NAME, BETA, __version__, auth, log
from .engine import netinfo, netutil, scheduler as scheduler_mod, sla
from .engine.runner import TestError
from .httpd import MAX_BODY, Request, Response
from .providers import Context, ProviderError
from .store import (
    CONNECTION_CHOICES,
    DURATIONS,
    HISTORY_HARD_LIMIT,
    IP_VERSIONS,
    MAX_CUSTOM_SERVERS,
    MAX_NOTE_LEN,
    SCHEDULE_INTERVALS,
    TEST_MODES,
    StorageError,
    validate_custom_server,
)

logger = log.get("api")

LAN_DEFAULT_BYTES = 4 * 1024 * 1024
LAN_MIN_BYTES = 64 * 1024
LAN_MAX_BYTES = 16 * 1024 * 1024
IMPORT_MAX_BODY = 4 * 1024 * 1024
_LAN_BLOCK_SIZE = 1024 * 1024

_lan_block_lock = threading.Lock()
_lan_chunk = None


def _lan_block():
    global _lan_chunk
    if _lan_chunk is None:
        with _lan_block_lock:
            if _lan_chunk is None:
                _lan_chunk = os.urandom(_LAN_BLOCK_SIZE)
    return _lan_chunk

# The platform proxy may or may not strip its prefix before forwarding.
PREFIXES = ("/v2/proxy/" + APP_ID, "/" + APP_ID)

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
}

CONTENT_SECURITY_POLICY = (
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
    "base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
)

MAX_STATIC_FILE = 5 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, status, code, detail="", extra=None):
        super().__init__(code)
        self.status = status
        self.code = code
        self.detail = detail
        self.extra = extra


def strip_prefix(path):
    for prefix in PREFIXES:
        if path == prefix or path.startswith(prefix + "/"):
            return path[len(prefix):] or "/"
    return path


class StaticFiles:
    """Serves the web UI from a directory (development) or from webui.bz2."""

    def __init__(self, cfg):
        self.dev = cfg.dev
        self.directory = cfg.webui_dir
        self.archive_path = cfg.webui_archive
        self.files = {}
        self._archive_loaded = False
        self._lock = threading.Lock()

    def _load_archive(self, path):
        try:
            with tarfile.open(path, "r:bz2") as archive:
                for member in archive:
                    if not member.isfile() or member.size > MAX_STATIC_FILE:
                        continue
                    name = "/" + member.name.lstrip("./")
                    handle = archive.extractfile(member)
                    if handle is not None:
                        self.files[name] = handle.read()
            logger.info("web UI loaded from %s (%d files)", path, len(self.files))
        except (OSError, tarfile.TarError) as exc:
            logger.warning("web UI archive not available (%s): %s", path, exc)

    def _read(self, path):
        if not self.directory:
            if not self._archive_loaded:
                with self._lock:
                    if not self._archive_loaded:
                        self._load_archive(self.archive_path)
                        self._archive_loaded = True
            return self.files.get(path)
        root = os.path.realpath(self.directory)
        full = os.path.realpath(os.path.join(root, path.lstrip("/")))
        if full != root and not full.startswith(root + os.sep):
            return None
        try:
            if os.path.isfile(full) and os.path.getsize(full) <= MAX_STATIC_FILE:
                with open(full, "rb") as handle:
                    return handle.read()
        except OSError:
            pass
        return None

    def serve(self, path):
        if path.endswith("/"):
            path += "index.html"
        data = self._read(path)
        if data is None:
            return Response(404, b"Not found", "text/plain; charset=utf-8")
        extension = os.path.splitext(path)[1].lower()
        headers = {"X-Content-Type-Options": "nosniff"}
        if extension == ".html":
            # Packaged builds are stamped at build time; this covers development.
            data = data.replace(b"__VERSION__", __version__.encode("ascii", "replace"))
            headers["Cache-Control"] = "no-cache"
            headers["Content-Security-Policy"] = CONTENT_SECURITY_POLICY
            headers["Referrer-Policy"] = "no-referrer"
        else:
            headers["Cache-Control"] = "no-cache" if self.dev else "public, max-age=86400"
        return Response(200, data, MIME_TYPES.get(extension, "application/octet-stream"), headers)


class App:
    def __init__(self, cfg, store, runner, registry, scheduler=None):
        self.cfg = cfg
        self.store = store
        self.runner = runner
        self.registry = registry
        self.scheduler = scheduler
        self._lan_slots = threading.BoundedSemaphore(8)
        self.static = StaticFiles(cfg)
        self._routes = {
            ("GET", "/info"): self._info,
            ("GET", "/state"): self._state,
            ("GET", "/network"): self._network,
            ("GET", "/schedule"): self._schedule,
            ("GET", "/servers"): self._servers,
            ("POST", "/servers"): self._servers,
            ("POST", "/test/start"): self._start,
            ("POST", "/compare/start"): self._compare_start,
            ("POST", "/test/stop"): self._stop,
            ("GET", "/history"): self._history,
            ("POST", "/history/delete"): self._history_delete,
            ("POST", "/history/clear"): self._history_clear,
            ("POST", "/history/note"): self._history_note,
            ("POST", "/history/import"): self._history_import,
            ("GET", "/lan/ping"): self._lan_ping,
            ("GET", "/lan/down"): self._lan_down,
            ("POST", "/lan/up"): self._lan_up,
            ("GET", "/settings"): self._settings_get,
            ("POST", "/settings"): self._settings_set,
            ("POST", "/webhook/test"): self._webhook_test,
        }

    def body_policy(self, method, path):
        """Return ``(max_body_bytes, discard_body)`` for ``method`` and ``path``."""
        if method == "POST":
            route = strip_prefix(path)
            if route == "/api/lan/up":
                return LAN_MAX_BYTES, True
            if route == "/api/history/import":
                return IMPORT_MAX_BODY, False
        return MAX_BODY, False

    def check_pre_body(self, method, path, headers, transport, client_ip):
        """Authenticate oversized requests before reading the request body."""
        if strip_prefix(path).startswith("/api"):
            req = Request(method, path, {}, headers, b"", transport, client_ip)
            denied = auth.check_api(req, self.cfg)
            if denied is not None:
                return self._finish(req, denied)
        return None

    def acquire_request_slot(self, method, path, headers, transport, client_ip):
        """Enforce ``_lan_slots`` around the full lifecycle of heavy LAN transfers."""
        route = strip_prefix(path)
        if (method, route) not in (("GET", "/api/lan/down"), ("POST", "/api/lan/up")):
            return None, None
        req = Request(method, path, {}, headers, b"", transport, client_ip)
        denied = auth.check_api(req, self.cfg)
        if denied is not None:
            return self._finish(req, denied), None
        if not self._lan_slots.acquire(blocking=False):
            return self._finish(req, Response.error(503, "busy")), None
        return None, self._lan_slots.release

    # ---- dispatch ---------------------------------------------------------
    def handle(self, request):
        path = strip_prefix(request.path)
        if request.method == "OPTIONS":
            return self._preflight(request)
        if path == "/health":
            if request.method not in ("GET", "HEAD"):
                resp = Response.error(405, "method_not_allowed")
                resp.headers["Allow"] = "GET, HEAD"
                resp.headers["Cache-Control"] = "no-store"
                return resp
            return Response.json({"status": "ok", "app": APP_ID, "version": __version__},
                                 headers={"Cache-Control": "no-store"})
        if path == "/api" or path.startswith("/api/"):
            denied = auth.check_api(request, self.cfg)
            if denied is not None:
                return self._finish(request, denied)
            route = path[4:] or "/"
            handler = self._routes.get((request.method, route))
            if handler is None:
                allowed = sorted(m for m, r in self._routes if r == route)
                if allowed:
                    resp = Response.error(405, "method_not_allowed")
                    resp.headers["Allow"] = ", ".join(allowed + ["OPTIONS"])
                    return self._finish(request, resp)
                return self._finish(request, Response.error(404, "not_found"))
            try:
                response = handler(request)
            except ApiError as exc:
                response = Response.error(exc.status, exc.code, exc.detail, exc.extra)
            except StorageError:
                response = Response.error(503, "storage_error")
            except ValueError as exc:
                response = Response.error(400, "bad_request", exc)
            return self._finish(request, response)
        if request.method in ("GET", "HEAD"):
            denied = auth.check_network(request, self.cfg)
            if denied is not None:
                return denied
            return self.static.serve(path)
        resp = Response.error(405, "method_not_allowed")
        resp.headers["Allow"] = "GET, HEAD, OPTIONS"
        resp.headers["Cache-Control"] = "no-store"
        return resp

    def _finish(self, request, response):
        response.headers.setdefault("Cache-Control", "no-store")
        return self._cors(request, response)

    def _same_origin(self, request):
        origin = request.header("Origin")
        if not origin:
            return ""
        host = request.header("X-Forwarded-Host") or request.header("Host")
        try:
            netloc = urllib.parse.urlsplit(origin).netloc.lower()
        except ValueError:
            return ""
        if netloc == host.split(",")[0].strip().lower():
            return origin
        return ""

    def _cors(self, request, response):
        origin = self._same_origin(request)
        if origin:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
            response.headers["Vary"] = "Origin"
        return response

    def _preflight(self, request):
        response = Response(204, b"", "text/plain; charset=utf-8", {
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-Csrf-Token, Cookie, X-Requested-With",
            "Access-Control-Max-Age": "600",
        })
        return self._cors(request, response)

    # ---- helpers ----------------------------------------------------------
    def _provider(self, provider_id):
        provider = self.registry.get(str(provider_id or ""))
        if provider is None:
            raise ApiError(400, "unknown_provider", provider_id)
        return provider

    def _mode(self, request):
        if self.cfg.dev:
            return "dev"
        return "platform" if request.transport == "unix" else "port"

    def _schedule_status(self):
        if self.scheduler is not None:
            return self.scheduler.status()
        return scheduler_mod.build_status(self.store, self.registry)

    # ---- handlers ---------------------------------------------------------
    def _info(self, request):
        return Response.json({
            "app": APP_ID,
            "name": APP_NAME,
            "version": __version__,
            "beta": BETA,
            "mode": self._mode(request),
            "providers": [provider.describe() for provider in self.registry.values()],
            "settings": self.store.get_settings(),
            "options": {
                "durations": DURATIONS,
                "connections": list(CONNECTION_CHOICES),
                "ip_versions": list(IP_VERSIONS),
                "test_modes": list(TEST_MODES),
                "schedule_intervals": list(SCHEDULE_INTERVALS),
                "webhook_triggers": list(sla.WEBHOOK_TRIGGERS),
                "webhook_formats": list(sla.WEBHOOK_FORMATS),
                "history_max": HISTORY_HARD_LIMIT,
            },
            "schedule": self._schedule_status(),
            "history_count": self.store.history_count(),
            "running": self.runner.running(),
        })

    def _state(self, request):
        return Response.json({"running": self.runner.running(), "test": self.runner.snapshot()})

    def _network(self, request):
        settings = self.store.get_settings()
        return Response.json({
            "interfaces": netinfo.list_interfaces(),
            "source_ip": settings.get("source_ip", ""),
        })

    def _schedule(self, request):
        return Response.json(self._schedule_status())

    def _servers(self, request):
        provider = self._provider(request.query.get("provider"))
        if provider.notice and not (request.method == "POST" and request.json().get("accept_lookup") is True):
            raise ApiError(412, "notice_required", extra={"notice": provider.notice})
        settings = self.store.get_settings()
        ctx = Context(self.cfg, settings.get("ip_version", "auto"), settings=settings)
        query = request.query.get("q", "") if provider.searchable else ""
        try:
            servers = provider.list_servers(ctx, query)
        except (ProviderError, netutil.NetError) as exc:
            raise ApiError(502, exc.code, exc.detail)
        return Response.json({
            "provider": provider.id,
            "selectable": provider.selectable_servers,
            "servers": servers,
        })

    def _ensure_notices(self, providers, body, settings):
        accepted = body.get("accept_notice") is True
        hide = body.get("hide_notice") is True
        accepted_map = settings.get("accepted_notices") or {}
        notice_patch = {}
        now = int(time.time())
        for provider in providers:
            if not provider.notice:
                continue
            if not accepted_map.get(provider.notice):
                if not accepted:
                    raise ApiError(412, "notice_required", extra={"notice": provider.notice})
                notice_patch.setdefault("accepted_notices", {})[provider.notice] = now
            if accepted and hide:
                notice_patch.setdefault("hidden_notices", {})[provider.notice] = True
        if notice_patch:
            self.store.update_settings(notice_patch)

    def _start(self, request):
        body = request.json()
        provider = self._provider(body.get("provider"))
        settings = self.store.get_settings()
        self._ensure_notices([provider], body, settings)
        options = body.get("options") if isinstance(body.get("options"), dict) else None
        try:
            state = self.runner.start(provider.id, str(body.get("server") or ""), options, watched=True)
        except TestError as exc:
            raise ApiError(409 if exc.code == "busy" else 400, exc.code, exc.detail)
        payload = {"running": True, "test": state}
        if settings.get("default_provider") != provider.id:
            try:
                self.store.update_settings({"default_provider": provider.id}, tuple(self.registry))
            except StorageError:
                payload["settings_error"] = "storage_error"
        return Response.json(payload)

    def _compare_start(self, request):
        body = request.json()
        raw_ids = body.get("providers")
        if not isinstance(raw_ids, list):
            raise ApiError(400, "bad_request", "providers must be a list")
        providers = []
        seen = set()
        for raw_id in raw_ids:
            provider = self._provider(raw_id)
            if provider.id not in seen:
                seen.add(provider.id)
                providers.append(provider)
        if not 2 <= len(providers) <= 4:
            raise ApiError(400, "bad_request", "select 2 to 4 unique providers")
        settings = self.store.get_settings()
        self._ensure_notices(providers, body, settings)
        options = body.get("options") if isinstance(body.get("options"), dict) else None
        try:
            state = self.runner.start_compare([p.id for p in providers], options, watched=True)
        except TestError as exc:
            raise ApiError(409 if exc.code == "busy" else 400, exc.code, exc.detail)
        return Response.json({"running": True, "test": state})

    def _stop(self, request):
        body = request.json()
        if "id" in body:
            if not isinstance(body["id"], str) or not body["id"]:
                raise ApiError(400, "bad_request", "id must be a nonempty string")
            if not self.runner.stop(body["id"]):
                raise ApiError(409, "test_changed")
        else:
            self.runner.stop()
        return Response.json({"ok": True})

    def _history(self, request):
        try:
            limit = int(request.query.get("limit") or 0)
        except ValueError:
            limit = 0
        ids = None
        if "ids" in request.query:
            selected = request.query["ids"]
            if len(selected) > 6500:
                raise ApiError(400, "bad_request", "ids is too long")
            values = selected.split(",") if selected else []
            if len(values) > 100 or any(not value or len(value) > 64 for value in values):
                raise ApiError(400, "bad_request", "up to 100 ids of 1 to 64 characters each")
            ids = set(values)
        return Response.json(self.store.history_page(
            limit if limit > 0 else None, ids, request.query.get("summary") == "1"))

    def _history_delete(self, request):
        result_id = str(request.json().get("id") or "")
        if not result_id:
            raise ApiError(400, "bad_request", "id is required")
        return Response.json({"ok": self.store.delete_result(result_id)})

    def _history_clear(self, request):
        body = request.json()
        if "revision" in body and not isinstance(body["revision"], str):
            raise ApiError(400, "bad_request", "revision must be a string")
        if not self.store.clear_history(body.get("revision")):
            raise ApiError(409, "history_changed")
        return Response.json({"ok": True})

    def _history_note(self, request):
        body = request.json()
        result_id = body.get("id")
        if not isinstance(result_id, str) or not result_id:
            raise ApiError(400, "bad_request", "id is required")
        note = body.get("note", "")
        if not isinstance(note, str):
            raise ApiError(400, "bad_request", "note must be a string")
        updated = self.store.update_note(result_id, note)
        if updated is None:
            raise ApiError(404, "not_found")
        return Response.json({"ok": True, "item": updated, "revision": self.store.revision()})

    def _history_import(self, request):
        body = request.json()
        items = body.get("items")
        if not isinstance(items, list):
            raise ApiError(400, "bad_request", "items must be a list")
        if len(items) > HISTORY_HARD_LIMIT:
            raise ApiError(400, "bad_request", "too many history entries")
        mode = body.get("mode", "merge")
        if mode not in ("merge", "replace"):
            raise ApiError(400, "bad_request", "mode must be merge or replace")
        return Response.json(self.store.import_history(items, mode=mode))

    def _lan_ping(self, request):
        return Response.json({"ok": True, "ts": time.time()})

    def _lan_down(self, request):
        if "size" in request.query and request.query["size"] != "":
            try:
                size = int(request.query["size"])
            except ValueError:
                raise ApiError(400, "bad_request", "invalid size")
            if size < LAN_MIN_BYTES or size > LAN_MAX_BYTES:
                raise ApiError(400, "bad_request", "size out of range")
        else:
            size = LAN_DEFAULT_BYTES
        block = _lan_block()
        chunks = []
        remaining = size
        while remaining > 0:
            part = min(_LAN_BLOCK_SIZE, remaining)
            chunks.append(block if part == _LAN_BLOCK_SIZE else block[:part])
            remaining -= part
        return Response(
            200,
            chunks,
            "application/octet-stream",
            {"Cache-Control": "no-store", "Content-Encoding": "identity"},
        )

    def _lan_up(self, request):
        return Response.json({"ok": True, "bytes": request.received_bytes})

    def _settings_get(self, request):
        return Response.json(self.store.get_settings())

    def _settings_set(self, request):
        patch = request.json()
        patch.pop("accepted_notices", None)  # only set through /test/start
        hidden = patch.get("hidden_notices")
        if isinstance(hidden, dict):
            # Only notices that exist, so made-up keys never reach settings.json.
            known = {provider.notice for provider in self.registry.values() if provider.notice}
            patch["hidden_notices"] = {key: value for key, value in hidden.items() if key in known}
        if "source_ip" in patch:
            _norm, _fam, err = netinfo.validate_source_ip(patch.get("source_ip"))
            if err:
                raise ApiError(400, "invalid_source_ip", err)
        if "webhook_url" in patch:
            raw_url = patch.get("webhook_url")
            if not isinstance(raw_url, str):
                raise ApiError(400, "invalid_webhook_url", "webhook URL must be a string")
            _cleaned_url, err = sla.validate_webhook_url(raw_url)
            if err:
                raise ApiError(400, "invalid_webhook_url", err)
        if "custom_librespeed_servers" in patch:
            raw_custom = patch.get("custom_librespeed_servers")
            if not isinstance(raw_custom, list) or len(raw_custom) > MAX_CUSTOM_SERVERS:
                raise ApiError(400, "bad_request", "up to %d custom servers allowed" % MAX_CUSTOM_SERVERS)
            for item in raw_custom:
                _cleaned, err = validate_custom_server(item)
                if err:
                    raise ApiError(400, "invalid_custom_server", err)
        current = self.store.get_settings()
        if (
            patch.get("schedule_enabled") is True
            or (current.get("schedule_enabled") and "schedule_provider" in patch)
            or (current.get("schedule_enabled") and not current.get("schedule_provider") and "default_provider" in patch)
        ):
            eff_pid = str(
                patch.get("schedule_provider", current.get("schedule_provider", ""))
                or patch.get("default_provider", current.get("default_provider", ""))
            )
            eff_prov = self.registry.get(eff_pid) or next(iter(self.registry.values()), None)
            if eff_prov is not None and eff_prov.notice:
                accepted = current.get("accepted_notices") or {}
                if not accepted.get(eff_prov.notice):
                    raise ApiError(412, "notice_required", extra={"notice": eff_prov.notice})
        updated = self.store.update_settings(patch, tuple(self.registry))
        if self.scheduler is not None:
            self.scheduler.notify_settings_changed()
        return Response.json(updated)

    def _webhook_test(self, request):
        body = request.json()
        settings = self.store.get_settings()
        raw_url = body.get("webhook_url") if "webhook_url" in body else settings.get("webhook_url", "")
        if not isinstance(raw_url, str):
            raise ApiError(400, "invalid_webhook_url", "webhook URL must be a string")
        cleaned, err = sla.validate_webhook_url(raw_url)
        if err or not cleaned:
            raise ApiError(400, "invalid_webhook_url", err or "webhook URL is required")
        fmt = body.get("webhook_format")
        if fmt not in sla.WEBHOOK_FORMATS:
            fmt = settings.get("webhook_format", "generic")
        payload, headers = sla.format_payload({}, fmt, event="test")
        src = str(settings.get("source_ip") or "").strip()
        outcome = sla.send_webhook(cleaned, payload, headers, source_ip=src) if src else sla.send_webhook(cleaned, payload, headers)
        return Response.json(outcome)
