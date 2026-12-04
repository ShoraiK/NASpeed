# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Latency measurement.

Latency is measured the same way for every provider: the time of the TCP
three-way handshake (SYN -> SYN/ACK) against the selected test server. That
is one network round trip with no application processing in it, so results
are directly comparable between providers.
"""

from __future__ import annotations

import socket
import statistics
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import netutil


def tcp_ping(endpoint, timeout=2.0):
    """Return one handshake time in milliseconds, or None on failure."""
    sock = socket.socket(endpoint.family or socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        source_ip = getattr(endpoint, "source_ip", "")
        if source_ip:
            sock.bind((source_ip, 0))
        start = time.perf_counter()
        sock.connect((endpoint.ip or endpoint.host, endpoint.port))
        return (time.perf_counter() - start) * 1000.0
    except OSError:
        return None
    finally:
        try:
            sock.close()
        except OSError:
            pass


_BUFFERBLOAT_GRADES = (
    (5.0, "A+"),
    (30.0, "A"),
    (60.0, "B"),
    (200.0, "C"),
    (400.0, "D"),
)


def _percentile(sorted_values, pct):
    if not sorted_values:
        return None
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    pos = (len(sorted_values) - 1) * (pct / 100.0)
    low = int(pos)
    high = min(low + 1, len(sorted_values) - 1)
    frac = pos - low
    return sorted_values[low] + (sorted_values[high] - sorted_values[low]) * frac


def summarize(values, attempts=None):
    """Ookla-style summary: median latency, P95, low/high and jitter.

    Jitter is the mean absolute difference between consecutive samples.
    """
    attempts = len(values) if attempts is None else attempts
    if not values:
        return {"latency": None, "p95": None, "low": None, "high": None, "jitter": None,
                "count": 0, "loss": 1.0 if attempts else 0.0}
    ordered = sorted(values)
    diffs = [abs(b - a) for a, b in zip(values, values[1:])]
    return {
        "latency": round(statistics.median(values), 2),
        "p95": round(_percentile(ordered, 95), 2),
        "low": round(ordered[0], 2),
        "high": round(ordered[-1], 2),
        "jitter": round(sum(diffs) / len(diffs), 2) if diffs else 0.0,
        "count": len(values),
        "loss": round(1.0 - len(values) / attempts, 3) if attempts else 0.0,
    }


def bufferbloat_grade(idle_ms, down_ms=None, up_ms=None):
    """Classify added latency under load from ``A+`` (best) to ``F``."""
    if idle_ms is None:
        return None
    down_delta = max(0.0, round(down_ms - idle_ms, 2)) if down_ms is not None else None
    up_delta = max(0.0, round(up_ms - idle_ms, 2)) if up_ms is not None else None
    deltas = [d for d in (down_delta, up_delta) if d is not None]
    if not deltas:
        return None
    worst = max(deltas)
    grade = "F"
    for limit, label in _BUFFERBLOAT_GRADES:
        if worst <= limit:
            grade = label
            break
    return {
        "grade": grade,
        "delta_ms": round(worst, 2),
        "down_delta_ms": down_delta,
        "up_delta_ms": up_delta,
    }


def measure(endpoint, count=12, interval=0.06, timeout=2.0, stop=None, on_sample=None):
    """Take ``count`` handshake samples. Returns ``(values, attempts)``."""
    values = []
    attempts = 0
    for _ in range(count):
        if stop is not None and stop.is_set():
            break
        attempts += 1
        value = tcp_ping(endpoint, timeout)
        if value is not None:
            values.append(value)
        if on_sample is not None:
            on_sample(values, attempts)
        if stop is not None:
            if stop.wait(interval):
                break
        else:
            time.sleep(interval)
    return values, attempts


class LoadedProbe(threading.Thread):
    """Samples latency in the background while a transfer is running, to show
    how much the connection degrades under load (bufferbloat)."""

    def __init__(self, endpoint, interval=0.25, timeout=2.0):
        super().__init__(name="loaded-probe", daemon=True)
        self.endpoint = endpoint
        self.interval = interval
        self.timeout = timeout
        self.values = []
        self.attempts = 0
        self._stop_event = threading.Event()
        self._collect = threading.Event()

    def begin_window(self):
        """Only samples taken inside the measurement window are kept."""
        self._collect.set()

    def run(self):
        while not self._stop_event.is_set():
            value = tcp_ping(self.endpoint, self.timeout)
            if self._collect.is_set() and not self._stop_event.is_set():
                self.attempts += 1
                if value is not None:
                    self.values.append(value)
            self._stop_event.wait(self.interval)

    def finish(self):
        self._stop_event.set()
        if self.ident is not None:  # the test can fail before the probe starts
            self.join(timeout=self.timeout + 1.0)
        return summarize(list(self.values), self.attempts)


def probe_host(scheme, host, port, ip_version="auto", samples=3, timeout=1.5, source_ip=""):
    """Resolve + pin a host and return ``(endpoint, best_ms)``.

    ``best_ms`` is None when the host could not be reached.
    """
    src = str(source_ip or "").strip()
    try:
        eff_version = netutil.effective_ip_version(ip_version, src)
        candidates = netutil.resolve(host, port, eff_version)
    except netutil.NetError:
        return None, None
    for family, ip in candidates:
        endpoint = netutil.Endpoint(scheme, host, port, ip, family, src)
        best = None
        for _ in range(samples):
            value = tcp_ping(endpoint, timeout)
            if value is None:
                break
            best = value if best is None else min(best, value)
        if best is not None:
            return endpoint, best
    return None, None


def probe_many(targets, ip_version="auto", samples=3, timeout=1.5, max_workers=16, source_ip=""):
    """Probe several hosts in parallel.

    ``targets`` maps a key to ``(scheme, host, port)``. Returns a dict mapping
    the same keys to ``(endpoint, best_ms)``.
    """
    results = {}
    if not targets:
        return results
    with ThreadPoolExecutor(max_workers=min(max_workers, len(targets))) as pool:
        futures = {
            key: (
                pool.submit(probe_host, scheme, host, port, ip_version, samples, timeout, source_ip)
                if source_ip else pool.submit(probe_host, scheme, host, port, ip_version, samples, timeout)
            )
            for key, (scheme, host, port) in targets.items()
        }
        for key, future in futures.items():
            try:
                results[key] = future.result()
            except Exception:
                results[key] = (None, None)
    return results
