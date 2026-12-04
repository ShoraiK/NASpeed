# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Persistent state: user settings and the result history.

Everything lives in two small JSON files under the application data
directory (``/usr/local/naspeed/data`` on TOS). Writes are atomic
(temp file + rename) and the files are only readable by the service user.
"""

from __future__ import annotations

import copy
import errno
import hashlib
import json
import math
import os
import threading
import time
import urllib.parse
import uuid

from . import log
from .engine import netinfo, sla

logger = log.get("store")

SETTINGS_FILE = "settings.json"
HISTORY_FILE = "history.json"

HISTORY_HARD_LIMIT = 1000
MAX_CUSTOM_SERVERS = 20
MAX_NOTE_LEN = 140
DEFAULT_CUSTOM_DL = "backend/garbage.php"
DEFAULT_CUSTOM_UL = "backend/empty.php"
DEFAULT_CUSTOM_IP = "backend/getIP.php"

DURATIONS = {"quick": 5.0, "standard": 8.0, "long": 15.0}
CONNECTION_CHOICES = ("auto", "1", "2", "4", "8", "16", "32")
IP_VERSIONS = ("auto", "4", "6")
TEST_MODES = ("full", "download", "ping")
SCHEDULE_INTERVALS = (1, 2, 4, 6, 12, 24, 168)
LANGUAGES = ("en", "es", "fr", "de", "pt", "zh")

DEFAULT_SETTINGS = {
    # "language" is absent until someone picks one; the web UI then uses English.
    "default_provider": "librespeed",
    "test_mode": "full",
    "duration": "standard",
    "connections": "auto",
    "ip_version": "auto",
    "source_ip": "",
    "save_history": True,
    "history_limit": 300,
    "custom_librespeed_servers": [],
    "schedule_enabled": False,
    "schedule_interval_hours": 6,
    "schedule_provider": "",
    "schedule_server": "",
    "schedule_mode": "full",
    "schedule_duration": "quick",
    "schedule_monthly_budget_gb": 50,
    "schedule_defer_busy": True,
    "sla_download_mbps": 0,
    "sla_upload_mbps": 0,
    "sla_max_ping_ms": 0,
    "sla_warn_pct": 80,
    "webhook_enabled": False,
    "webhook_url": "",
    "webhook_on": "sla_breach",
    "webhook_format": "generic",
    # Notices accepted at least once, with the time of the first acceptance.
    "accepted_notices": {},
    # Notices the web UI no longer shows before every test ("Don't show this again").
    "hidden_notices": {},
}


def new_id():
    return uuid.uuid4().hex[:12]


class StorageError(Exception):
    """Persistent state could not be read or durably written."""


def _fsync_dir(directory):
    if not hasattr(os, "O_DIRECTORY"):
        return
    dir_fd = os.open(directory or ".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(dir_fd)
    except OSError as exc:
        ignored = (errno.EINVAL, errno.EBADF, errno.EROFS, getattr(errno, "EOPNOTSUPP", errno.EINVAL))
        if exc.errno not in ignored:
            raise
    finally:
        os.close(dir_fd)


def _atomic_write_json(path, payload):
    tmp = "%s.tmp-%d" % (path, os.getpid())
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    _fsync_dir(os.path.dirname(path) or ".")


def _read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default
    except OSError as exc:
        logger.error("could not read %s: %s", path, exc)
        raise StorageError() from exc
    except ValueError as exc:
        logger.warning("could not read %s (%s); starting from defaults", path, exc)
        # Keep the unreadable file for inspection instead of overwriting it.
        try:
            os.replace(path, path + ".corrupt")
        except OSError as move_error:
            raise StorageError() from move_error
        return default


def _clean_custom_path(raw, default):
    if raw is None or str(raw).strip() == "":
        return default, None
    text = str(raw).strip()
    if len(text) > 128 or "://" in text or text.startswith("//") or any(ch.isspace() for ch in text):
        return None, "invalid custom path"
    return text.lstrip("/"), None


def validate_custom_server(item):
    """Return ``(cleaned_server, None)`` or ``(None, error_detail)``."""
    if not isinstance(item, dict):
        return None, "server entry must be an object"
    name = " ".join(str(item.get("name") or "").split())[:80]
    if not name:
        return None, "name is required"
    raw_url = str(item.get("server") or "").strip()
    if not raw_url or len(raw_url) > 256 or any(ch.isspace() for ch in raw_url):
        return None, "invalid server URL"
    parts = urllib.parse.urlsplit(raw_url)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None, "server URL must use http or https with a host"
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        return None, "server URL must not include credentials"
    try:
        _ = parts.port
    except ValueError:
        return None, "invalid port in server URL"
    server_url = urllib.parse.urlunsplit((parts.scheme.lower(), parts.netloc, parts.path or "", "", ""))
    dl, err = _clean_custom_path(item.get("dlURL"), DEFAULT_CUSTOM_DL)
    if err:
        return None, "invalid dlURL"
    ul, err = _clean_custom_path(item.get("ulURL"), DEFAULT_CUSTOM_UL)
    if err:
        return None, "invalid ulURL"
    ip, err = _clean_custom_path(item.get("getIpURL"), DEFAULT_CUSTOM_IP)
    if err:
        return None, "invalid getIpURL"
    raw_id = str(item.get("id") or "").strip()
    if (
        raw_id.startswith("custom:")
        and 8 <= len(raw_id) <= 40
        and all(ch.isalnum() or ch in ":-_" for ch in raw_id)
    ):
        cid = raw_id
    else:
        cid = "custom:" + hashlib.sha1(
            (name + "\0" + server_url + "\0" + dl + "\0" + ul).encode("utf-8")
        ).hexdigest()[:12]
    return {
        "id": cid,
        "name": name,
        "server": server_url,
        "dlURL": dl,
        "ulURL": ul,
        "getIpURL": ip,
    }, None


def _clean_custom_servers(items):
    cleaned = []
    seen = set()
    for item in items[:MAX_CUSTOM_SERVERS]:
        entry, _err = validate_custom_server(item)
        if entry is None:
            continue
        cid = entry["id"]
        if cid in seen:
            idx = 2
            while "%s-%d" % (cid[:32], idx) in seen:
                idx += 1
            cid = "%s-%d" % (cid[:32], idx)
            entry["id"] = cid
        seen.add(cid)
        cleaned.append(entry)
    return cleaned


def validate_settings(patch, provider_ids=()):
    """Return a cleaned copy of ``patch`` holding only known, valid keys."""
    clean = {}
    if not isinstance(patch, dict):
        return clean
    value = patch.get("language")
    if value in LANGUAGES:
        clean["language"] = value
    value = patch.get("default_provider")
    if isinstance(value, str) and (not provider_ids or value in provider_ids):
        clean["default_provider"] = value
    value = patch.get("test_mode")
    if isinstance(value, str) and value in TEST_MODES:
        clean["test_mode"] = value
    value = patch.get("duration")
    if isinstance(value, str) and value in DURATIONS:
        clean["duration"] = value
    value = patch.get("connections")
    if value is not None and str(value) in CONNECTION_CHOICES:
        clean["connections"] = str(value)
    value = patch.get("ip_version")
    if value is not None and str(value) in IP_VERSIONS:
        clean["ip_version"] = str(value)
    if "source_ip" in patch:
        norm_ip, _fam, err = netinfo.validate_source_ip(patch.get("source_ip"))
        if err is None:
            clean["source_ip"] = norm_ip
    value = patch.get("save_history")
    if isinstance(value, bool):
        clean["save_history"] = value
    value = patch.get("history_limit")
    if isinstance(value, int) and not isinstance(value, bool):
        clean["history_limit"] = max(10, min(HISTORY_HARD_LIMIT, value))
    value = patch.get("custom_librespeed_servers")
    if isinstance(value, list):
        clean["custom_librespeed_servers"] = _clean_custom_servers(value)
    value = patch.get("schedule_enabled")
    if isinstance(value, bool):
        clean["schedule_enabled"] = value
    value = patch.get("schedule_interval_hours")
    if isinstance(value, int) and not isinstance(value, bool) and value in SCHEDULE_INTERVALS:
        clean["schedule_interval_hours"] = value
    value = patch.get("schedule_provider")
    if isinstance(value, str) and (value == "" or not provider_ids or value in provider_ids):
        clean["schedule_provider"] = value
    value = patch.get("schedule_server")
    if isinstance(value, str):
        clean["schedule_server"] = " ".join(value.split())[:64]
    value = patch.get("schedule_mode")
    if isinstance(value, str) and value in TEST_MODES:
        clean["schedule_mode"] = value
    value = patch.get("schedule_duration")
    if isinstance(value, str) and value in DURATIONS:
        clean["schedule_duration"] = value
    value = patch.get("schedule_monthly_budget_gb")
    if isinstance(value, int) and not isinstance(value, bool):
        clean["schedule_monthly_budget_gb"] = max(0, min(10000, value))
    value = patch.get("schedule_defer_busy")
    if isinstance(value, bool):
        clean["schedule_defer_busy"] = value
    for key, limit in (
        ("sla_download_mbps", sla.SLA_MAX_MBPS),
        ("sla_upload_mbps", sla.SLA_MAX_MBPS),
        ("sla_max_ping_ms", sla.SLA_MAX_PING_MS),
    ):
        value = patch.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            clean[key] = round(max(0.0, min(limit, float(value))), 2)
    value = patch.get("sla_warn_pct")
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        clean["sla_warn_pct"] = max(10, min(100, int(value)))
    value = patch.get("webhook_enabled")
    if isinstance(value, bool):
        clean["webhook_enabled"] = value
    if "webhook_url" in patch and isinstance(patch.get("webhook_url"), str):
        cleaned_url, err = sla.validate_webhook_url(patch.get("webhook_url"))
        if err is None:
            clean["webhook_url"] = cleaned_url
    value = patch.get("webhook_on")
    if isinstance(value, str) and value in sla.WEBHOOK_TRIGGERS:
        clean["webhook_on"] = value
    value = patch.get("webhook_format")
    if isinstance(value, str) and value in sla.WEBHOOK_FORMATS:
        clean["webhook_format"] = value
    value = patch.get("accepted_notices")
    if isinstance(value, dict):
        clean["accepted_notices"] = {
            str(k)[:32]: int(v) for k, v in value.items() if isinstance(v, (int, float))
        }
    value = patch.get("hidden_notices")
    if isinstance(value, dict):
        clean["hidden_notices"] = {str(k)[:32]: v for k, v in value.items() if isinstance(v, bool)}
    return clean


class Store:
    def __init__(self, data_dir, persistent=True):
        self.data_dir = data_dir
        self._lock = threading.RLock()
        self._settings = None
        self._history = None
        self._revision_value = None
        self._monthly_cache = {}
        self._persistent = persistent
        if not persistent:
            # In-memory only (command-line tests): never touch the disk.
            self._settings = copy.deepcopy(DEFAULT_SETTINGS)
            self._history = []
            self._revision_value = self._revision(self._history)
            return
        try:
            os.makedirs(data_dir, exist_ok=True)
            # Remove temp files left behind by a crash (see the runtime manifest).
            for name in os.listdir(data_dir):
                if ".tmp-" in name:
                    try:
                        os.unlink(os.path.join(data_dir, name))
                    except OSError:
                        pass
        except OSError as exc:
            logger.error("data directory %s is not usable: %s", data_dir, exc)

    # ---- settings -------------------------------------------------------
    def _settings_path(self):
        return os.path.join(self.data_dir, SETTINGS_FILE)

    def _history_path(self):
        return os.path.join(self.data_dir, HISTORY_FILE)

    def get_settings(self):
        with self._lock:
            if self._settings is None:
                merged = copy.deepcopy(DEFAULT_SETTINGS)
                merged.update(validate_settings(_read_json(self._settings_path(), {})))
                self._settings = merged
            return copy.deepcopy(self._settings)

    def update_settings(self, patch, provider_ids=()):
        clean = validate_settings(patch, provider_ids)
        with self._lock:
            current = self.get_settings()
            notices = clean.pop("accepted_notices", None)
            hidden = clean.pop("hidden_notices", None)
            current.update(clean)
            if notices:
                current["accepted_notices"].update(notices)
            # True hides a notice and False shows it again; other notices keep their state.
            for notice, hide in (hidden or {}).items():
                if hide:
                    current["hidden_notices"][notice] = True
                else:
                    current["hidden_notices"].pop(notice, None)
            if current == self._settings:
                return current
            history = self._load_history() if current["history_limit"] != self._settings["history_limit"] else ()
            self._save(self._settings_path(), current)
            limit = current["history_limit"]
            if len(history) > limit:
                try:
                    self._commit_history(history[-limit:])
                except StorageError:
                    # The old history file is intact. Restore the old settings too.
                    # If this write also fails, reload disk state before the next use.
                    try:
                        self._save(self._settings_path(), self._settings)
                    finally:
                        self._settings = self._history = self._revision_value = None
                        self._monthly_cache.clear()
                    raise
            self._settings = current
            return copy.deepcopy(current)

    def history_count(self):
        with self._lock:
            return len(self._load_history())

    def monthly_bytes(self, year_month=None):
        """Return total bytes transferred in history during ``year_month`` (local ``YYYY-MM``)."""
        if year_month is None:
            now = time.localtime()
            target = (now.tm_year, now.tm_mon)
        elif isinstance(year_month, str):
            parts = year_month.split("-", 1)
            target = (int(parts[0]), int(parts[1]))
        else:
            target = tuple(year_month)
        with self._lock:
            history = self._load_history()
            cached = self._monthly_cache.get(target)
            if cached is not None:
                return cached
            total = 0
            for entry in history:
                ts = entry.get("ts")
                if not isinstance(ts, (int, float)):
                    continue
                lt = time.localtime(ts)
                if (lt.tm_year, lt.tm_mon) != target:
                    continue
                for section in ("download", "upload"):
                    data = entry.get(section)
                    if isinstance(data, dict) and isinstance(data.get("bytes"), (int, float)):
                        total += int(data["bytes"])
            self._monthly_cache[target] = total
            return total

    def last_scheduled_ts(self):
        """Return the newest ``ts`` of a scheduled run in history, or None."""
        with self._lock:
            for entry in reversed(self._load_history()):
                if entry.get("trigger") == "scheduled" and isinstance(entry.get("ts"), (int, float)):
                    return int(entry["ts"])
        return None

    # ---- history --------------------------------------------------------
    def _load_history(self):
        if self._history is None:
            data = _read_json(self._history_path(), [])
            history = [r for r in data if isinstance(r, dict)] if isinstance(data, list) else []
            limit = self.get_settings()["history_limit"]
            if len(history) > limit:
                # Recover a restart between publishing a smaller limit and trimming.
                self._commit_history(history[-limit:])
            else:
                self._history = history
                self._revision_value = self._revision(history)
                self._monthly_cache.clear()
        return self._history

    def list_history(self, limit=None):
        with self._lock:
            history = self._load_history()
            if limit:
                history = history[-int(limit):]
            return copy.deepcopy(history[::-1])

    @staticmethod
    def _revision(history):
        digest_input = json.dumps(
            [[entry.get("id"), entry.get("note", "")] for entry in history],
            separators=(",", ":"),
        )
        return hashlib.sha256(digest_input.encode("ascii")).hexdigest()

    def _current_revision(self):
        history = self._load_history()
        if self._revision_value is None:
            self._revision_value = self._revision(history)
        return self._revision_value

    def revision(self):
        """Return the current history revision hash."""
        with self._lock:
            return self._current_revision()

    def history_page(self, limit=None, ids=None, summary=False):
        with self._lock:
            settings = self.get_settings()
            history = self._load_history()
            count = len(history)
            revision = self._current_revision()
            if ids is not None:
                history = [entry for entry in history if entry.get("id") in ids]
            items = history[-limit:] if limit else history
            items = items[::-1]
            if summary:
                items = [_result_summary(entry) for entry in items]
            else:
                items = copy.deepcopy(items)
        return {
            "items": items, "count": count, "revision": revision,
            "enabled": settings["save_history"], "limit": settings["history_limit"],
        }

    def add_result(self, result, *, if_enabled=False):
        with self._lock:
            settings = self.get_settings()
            if if_enabled and not settings["save_history"]:
                return None
            history = self._load_history()
            entry = copy.deepcopy(result)
            entry.setdefault("id", new_id())
            entry.setdefault("ts", int(time.time()))
            limit = settings["history_limit"]
            self._commit_history((history + [entry])[-limit:])
            return copy.deepcopy(entry)

    def delete_result(self, result_id):
        with self._lock:
            history = self._load_history()
            kept = [r for r in history if r.get("id") != result_id]
            if len(kept) != len(history):
                self._commit_history(kept)
                return True
            return False

    def clear_history(self, revision=None):
        with self._lock:
            if revision is not None and revision != self._current_revision():
                return False
            self._commit_history([])
            return True

    def update_note(self, result_id, note):
        """Update or clear the user annotation on one history entry."""
        cleaned = clean_note(note)
        with self._lock:
            history = self._load_history()
            idx = next((i for i, r in enumerate(history) if r.get("id") == result_id), -1)
            if idx < 0:
                return None
            updated = list(history)
            entry = copy.deepcopy(history[idx])
            if cleaned:
                entry["note"] = cleaned
            else:
                entry.pop("note", None)
            updated[idx] = entry
            self._commit_history(updated)
            return copy.deepcopy(entry)

    def import_history(self, items, mode="merge"):
        """Merge or replace history entries from a validated JSON backup list."""
        if not isinstance(items, list) or mode not in ("merge", "replace"):
            raise ValueError("invalid history import payload")
        with self._lock:
            settings = self.get_settings()
            limit = settings["history_limit"]
            current = self._load_history()
            merged = [] if mode == "replace" else [copy.deepcopy(entry) for entry in current]
            seen = {entry.get("id") for entry in merged if entry.get("id")}
            imported = 0
            for raw in items[:HISTORY_HARD_LIMIT]:
                entry = _sanitize_imported_entry(raw)
                if entry is None:
                    continue
                if entry["id"] in seen:
                    continue
                seen.add(entry["id"])
                merged.append(entry)
                imported += 1
            merged.sort(key=lambda entry: float(entry.get("ts") or 0))
            final = merged[-limit:]
            self._commit_history(final)
            return {
                "imported": imported,
                "total": len(final),
                "revision": self._current_revision(),
            }

    def _commit_history(self, history):
        self._save(self._history_path(), history)
        self._history = history
        self._revision_value = self._revision(history)
        self._monthly_cache.clear()

    def _save(self, path, payload):
        if not self._persistent:
            return
        try:
            _atomic_write_json(path, payload)
        except OSError as exc:
            logger.error("could not write %s: %s", path, exc)
            raise StorageError() from exc


_IMPORT_SAFE_KEYS = (
    "id", "ts", "app_version", "trigger", "provider", "provider_name",
    "server", "client", "mode", "ping", "download", "upload",
    "bufferbloat", "nic", "sla", "duration", "options", "ip_family", "note",
)


def clean_note(value):
    """Normalize and cap an annotation string to ``MAX_NOTE_LEN`` characters."""
    return " ".join(str(value or "").split())[:MAX_NOTE_LEN]


def _sanitize_imported_entry(raw):
    if not isinstance(raw, dict):
        return None
    ts = raw.get("ts")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts) or ts < 0:
        return None
    provider = raw.get("provider")
    if not isinstance(provider, str) or not provider.strip() or len(provider) > 40:
        return None
    entry = {}
    for key in _IMPORT_SAFE_KEYS:
        if key in raw and raw[key] is not None:
            entry[key] = copy.deepcopy(raw[key])
    entry["ts"] = int(ts) if float(ts).is_integer() else float(ts)
    entry["provider"] = provider.strip()
    raw_id = entry.get("id")
    if not isinstance(raw_id, str) or not raw_id.strip() or len(raw_id) > 64:
        entry["id"] = new_id()
    else:
        entry["id"] = raw_id.strip()
    if "note" in entry:
        cleaned_note = clean_note(entry["note"])
        if cleaned_note:
            entry["note"] = cleaned_note
        else:
            entry.pop("note", None)
    return entry


def _result_summary(entry):
    item = {key: copy.deepcopy(entry[key])
            for key in ("id", "ts", "provider", "provider_name", "server", "mode", "bufferbloat", "trigger", "note")
            if key in entry}
    for section, field in (("ping", "latency"), ("download", "mbps"), ("upload", "mbps")):
        values = entry.get(section)
        if isinstance(values, dict) and field in values:
            item[section] = {field: values[field]}
    if isinstance(entry.get("sla"), dict):
        sla_summary = {
            key: copy.deepcopy(entry["sla"][key])
            for key in ("status", "breaches", "download_pct", "upload_pct")
            if key in entry["sla"]
        }
        if sla_summary:
            item["sla"] = sla_summary
    if isinstance(entry.get("nic"), dict):
        nic_summary = {
            key: copy.deepcopy(entry["nic"][key])
            for key in ("name", "speed_mbps", "warnings")
            if key in entry["nic"]
        }
        if nic_summary:
            item["nic"] = nic_summary
    return item
