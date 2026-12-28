# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Background scheduler for periodic speed tests with NAS load & budget guards."""

from __future__ import annotations

import threading
import time

from .. import log
from ..store import StorageError
from . import cpu, netinfo

logger = log.get("scheduler")

DEFAULT_TICK = 15.0
INITIAL_GRACE = 60.0
DEFER_SECONDS = 300.0
BUDGET_RECHECK_SECONDS = 3600.0
BUSY_SAMPLE_SECONDS = 0.5
BUSY_CPU_PCT = 60.0
BUSY_NET_MBPS = 5.0


def is_nas_busy(stop_event=None, sample_seconds=BUSY_SAMPLE_SECONDS,
                proc_stat=cpu.PROC_STAT, proc_net_dev=netinfo.PROC_NET_DEV):
    """Return ``(True, reason)`` when the NAS CPU or network is currently busy."""
    cpu_start = cpu.sample(proc_stat)
    net_start = netinfo.read_dev_counters(proc_net_dev)
    if cpu_start is None and not net_start:
        return False, ""

    t0 = time.monotonic()
    if sample_seconds and sample_seconds > 0:
        if stop_event is not None:
            if stop_event.wait(sample_seconds):
                return False, ""
        else:
            time.sleep(sample_seconds)
    dt = time.monotonic() - t0

    cpu_end = cpu.sample(proc_stat)
    net_end = netinfo.read_dev_counters(proc_net_dev)

    cpu_summary = cpu.summarize(cpu_start, cpu_end)
    if cpu_summary and (cpu_summary.get("busy") or 0.0) >= BUSY_CPU_PCT:
        return True, "cpu_busy"

    if net_start and net_end:
        cpu_dt = (cpu_end.time - cpu_start.time) if (cpu_start is not None and cpu_end is not None) else 0.0
        elapsed = max(dt, cpu_dt, float(sample_seconds or 0.0), 0.001)
        moved = 0
        for iface, end_ctr in net_end.items():
            if iface == "lo":
                continue
            start_ctr = net_start.get(iface)
            if not start_ctr:
                continue
            moved += max(0, end_ctr["rx_bytes"] - start_ctr["rx_bytes"])
            moved += max(0, end_ctr["tx_bytes"] - start_ctr["tx_bytes"])
        net_mbps = moved * 8.0 / elapsed / 1e6
        if net_mbps >= BUSY_NET_MBPS:
            return True, "net_busy"

    return False, ""


def _effective_provider(settings, registry):
    pid = str(settings.get("schedule_provider") or settings.get("default_provider") or "")
    provider = registry.get(pid)
    if provider is not None:
        return provider
    return next(iter(registry.values()), None)


def _schedule_key(settings):
    return (
        bool(settings.get("schedule_enabled")),
        int(settings.get("schedule_interval_hours") or 6),
        str(settings.get("schedule_provider") or settings.get("default_provider") or ""),
        str(settings.get("schedule_server") or ""),
        str(settings.get("schedule_mode") or "full"),
        str(settings.get("schedule_duration") or "quick"),
        int(settings.get("schedule_monthly_budget_gb") or 0),
    )


def build_status(store, registry, runtime=None, now=None):
    """Return a status snapshot combining persisted schedule settings and runtime state."""
    settings = store.get_settings()
    enabled = bool(settings.get("schedule_enabled"))
    interval_hours = int(settings.get("schedule_interval_hours") or 6)
    budget_gb = int(settings.get("schedule_monthly_budget_gb") or 0)
    lt = time.localtime(time.time() if now is None else now)
    used_bytes = store.monthly_bytes((lt.tm_year, lt.tm_mon))
    provider = _effective_provider(settings, registry)
    accepted = settings.get("accepted_notices") or {}
    notice_ok = bool(provider is None or not provider.notice or accepted.get(provider.notice))
    budget_exceeded = bool(budget_gb > 0 and used_bytes >= budget_gb * 1_000_000_000)

    rt = runtime or {}
    last_run_ts = rt.get("last_run_ts")
    if last_run_ts is None:
        last_run_ts = store.last_scheduled_ts()

    return {
        "enabled": enabled,
        "interval_hours": interval_hours,
        "provider": provider.id if provider is not None else "",
        "notice_ok": notice_ok,
        "monthly_bytes": used_bytes,
        "monthly_budget_gb": budget_gb,
        "budget_exceeded": budget_exceeded,
        "next_run_ts": rt.get("next_run_ts") if enabled else None,
        "last_run_ts": last_run_ts,
        "last_status": rt.get("last_status", "idle"),
        "last_reason": rt.get("last_reason", ""),
        "deferred_count": int(rt.get("deferred_count", 0)),
    }


class Scheduler:
    """Runs periodic tests honoring monthly traffic limits and NAS activity."""

    def __init__(self, cfg, store, runner, registry, *,
                 tick_interval=DEFAULT_TICK, busy_check=None, now_fn=None):
        self.cfg = cfg
        self.store = store
        self.runner = runner
        self.registry = registry
        self.tick_interval = float(tick_interval)
        self._now = now_fn or time.time
        self._stop = threading.Event()
        self._wakeup = threading.Event()
        self._busy_check = busy_check or (lambda: is_nas_busy(self._stop))
        self._lock = threading.Lock()
        self._thread = None
        try:
            self._last_run_ts = self.store.last_scheduled_ts()
        except StorageError:
            self._last_run_ts = None
        self._next_run_ts = None
        self._last_status = "idle"
        self._last_reason = ""
        self._deferred_count = 0
        self._enabled = False
        self._schedule_key = None
        self._recompute_next(initial=True)

    def _recompute_next(self, now=None, *, initial=False):
        try:
            settings = self.store.get_settings()
        except StorageError:
            return
        now = float(self._now() if now is None else now)
        key = _schedule_key(settings)
        enabled = key[0]
        interval_sec = key[1] * 3600
        with self._lock:
            if not initial and key == self._schedule_key:
                return
            self._schedule_key = key
            was_enabled = self._enabled
            self._enabled = enabled
            if not enabled:
                self._next_run_ts = None
                self._deferred_count = 0
                return
            if not was_enabled and not initial:
                self._last_status = "idle"
                self._last_reason = ""
                self._deferred_count = 0
            if self._last_run_ts is not None:
                candidate = self._last_run_ts + interval_sec
                if candidate <= now:
                    self._next_run_ts = int(now + INITIAL_GRACE)
                else:
                    self._next_run_ts = int(candidate)
            else:
                self._next_run_ts = int(now + INITIAL_GRACE)

    def start(self):
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._wakeup.clear()
            self._thread = threading.Thread(target=self._loop, name="scheduler", daemon=True)
            self._thread.start()

    def stop(self, timeout=2.0):
        self._stop.set()
        self._wakeup.set()
        with self._lock:
            thread = self._thread
        if thread is not None:
            thread.join(timeout)

    def notify_settings_changed(self):
        self._recompute_next(initial=False)
        self._wakeup.set()

    def status(self):
        with self._lock:
            runtime = {
                "last_run_ts": self._last_run_ts,
                "next_run_ts": self._next_run_ts,
                "last_status": self._last_status,
                "last_reason": self._last_reason,
                "deferred_count": self._deferred_count,
            }
        return build_status(self.store, self.registry, runtime, now=self._now())

    def _loop(self):
        while not self._stop.is_set():
            self._wakeup.clear()
            try:
                self.run_once()
            except Exception as exc:
                logger.warning("scheduler tick failed: %s", exc)
            if self._stop.is_set():
                break
            self._wakeup.wait(self.tick_interval)

    def _defer(self, now, reason):
        with self._lock:
            if not self._enabled:
                return
            self._next_run_ts = int(now + DEFER_SECONDS)
            self._last_status = "deferred"
            self._last_reason = reason
            self._deferred_count += 1

    def _skip(self, next_ts, reason):
        with self._lock:
            if not self._enabled:
                return
            self._next_run_ts = int(next_ts)
            self._last_status = "skipped"
            self._last_reason = reason
            self._deferred_count = 0

    def run_once(self):
        """Evaluate whether a scheduled test is due and start, skip or defer it."""
        now = float(self._now())
        try:
            settings = self.store.get_settings()
        except StorageError:
            return "storage_error"

        if not settings.get("schedule_enabled"):
            with self._lock:
                self._enabled = False
                self._next_run_ts = None
            return "disabled"

        with self._lock:
            due = self._next_run_ts
            self._enabled = True
            if due is None:
                self._next_run_ts = int(now + INITIAL_GRACE)
                return "scheduled"
            if now < due:
                return "waiting"

        interval_sec = int(settings.get("schedule_interval_hours") or 6) * 3600
        provider = _effective_provider(settings, self.registry)
        if provider is None:
            self._skip(now + interval_sec, "no_provider")
            return "skipped"

        accepted = settings.get("accepted_notices") or {}
        if provider.notice and not accepted.get(provider.notice):
            self._skip(now + interval_sec, "notice_required")
            return "skipped"

        budget_gb = int(settings.get("schedule_monthly_budget_gb") or 0)
        lt = time.localtime(now)
        if budget_gb > 0 and self.store.monthly_bytes((lt.tm_year, lt.tm_mon)) >= budget_gb * 1_000_000_000:
            self._skip(now + BUDGET_RECHECK_SECONDS, "budget_exceeded")
            return "skipped"

        if self.runner.running():
            self._defer(now, "test_running")
            return "deferred"

        if settings.get("schedule_defer_busy", True):
            busy, reason = self._busy_check()
            if self._stop.is_set():
                return "stopped"
            if busy:
                self._defer(now, reason or "nas_busy")
                return "deferred"

        with self._lock:
            if self._stop.is_set():
                return "stopped"
            if not self._enabled:
                return "disabled"

        opts = {
            "mode": settings.get("schedule_mode", "full"),
            "duration": settings.get("schedule_duration", "quick"),
        }
        if settings.get("source_ip"):
            opts["source_ip"] = settings["source_ip"]
        server_id = str(settings.get("schedule_server") or "")
        try:
            self.runner.start(provider.id, server_id, opts, watched=False, trigger="scheduled")
        except Exception as exc:
            code = getattr(exc, "code", "start_failed")
            if code == "busy":
                self._defer(now, "test_running")
                return "deferred"
            with self._lock:
                self._next_run_ts = int(now + interval_sec) if self._enabled else None
                self._last_status = "error"
                self._last_reason = str(code)
                self._deferred_count = 0
            return "error"

        with self._lock:
            self._last_run_ts = int(now)
            self._next_run_ts = int(now + interval_sec) if self._enabled else None
            self._last_status = "started"
            self._last_reason = ""
            self._deferred_count = 0
        logger.info("scheduled test started: provider=%s mode=%s duration=%s",
                    provider.id, opts["mode"], opts["duration"])
        return "started"
