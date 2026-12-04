# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Linux kernel TCP_INFO telemetry helpers."""

from __future__ import annotations

import socket
import statistics
import struct
import sys

SUPPORTED = sys.platform.startswith("linux") and hasattr(socket, "TCP_INFO")

_HDR_FMT = "=8B24I"  # 104 bytes: state..tcpi_total_retrans
_EXT_FMT = "=4Q4I"   # 48 bytes at offset 104: pacing..tcpi_min_rtt
_HDR_SIZE = struct.calcsize(_HDR_FMT)
_EXT_OFFSET = _HDR_SIZE
_EXT_END = _EXT_OFFSET + struct.calcsize(_EXT_FMT)
_BUFSIZE = 256
_INT_FIELDS = ("retrans", "segs_out", "segs_in", "bytes_acked", "bytes_received")


def parse(raw):
    """Parse raw Linux ``struct tcp_info`` bytes into a summary dict."""
    if not raw or len(raw) < _HDR_SIZE:
        return None
    hdr = struct.unpack_from(_HDR_FMT, raw, 0)
    snap = {
        "rtt_ms": round(hdr[23] / 1000.0, 3) if hdr[23] > 0 else None,
        "rttvar_ms": round(hdr[24] / 1000.0, 3) if hdr[24] > 0 else None,
        "retrans": int(hdr[31]),
    }
    if len(raw) >= _EXT_END:
        ext = struct.unpack_from(_EXT_FMT, raw, _EXT_OFFSET)
        snap["bytes_acked"] = int(ext[2])
        snap["bytes_received"] = int(ext[3])
        snap["segs_out"] = int(ext[4])
        snap["segs_in"] = int(ext[5])
        snap["min_rtt_ms"] = round(ext[7] / 1000.0, 3) if ext[7] > 0 else None
    return snap


def read_socket(sock):
    """Read and parse ``TCP_INFO`` from a connected Linux socket, or None."""
    if not SUPPORTED or sock is None:
        return None
    try:
        raw = sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, _BUFSIZE)
    except (OSError, ValueError):
        return None
    return parse(raw)


def merge(snaps):
    """Aggregate multiple TCP_INFO snapshots across streams or worker processes."""
    valid = [s for s in (snaps or ()) if isinstance(s, dict)]
    if not valid:
        return None
    out = {}
    for key in _INT_FIELDS:
        if any(key in s and s[key] is not None for s in valid):
            out[key] = sum(int(s[key]) for s in valid if key in s and s[key] is not None)
    rtts = [float(s["rtt_ms"]) for s in valid if s.get("rtt_ms") is not None and s["rtt_ms"] > 0]
    min_rtts = [float(s["min_rtt_ms"]) for s in valid if s.get("min_rtt_ms") is not None and s["min_rtt_ms"] > 0]
    out["rtt_ms"] = round(statistics.median(rtts), 3) if rtts else None
    out["min_rtt_ms"] = round(min(min_rtts), 3) if min_rtts else None
    return out


def window_summary(start, end):
    """Return non-negative window deltas between ``start`` and ``end`` snapshots."""
    if not isinstance(end, dict):
        return None
    base = start if isinstance(start, dict) else {}
    retrans = max(0, int(end.get("retrans", 0)) - int(base.get("retrans", 0)))
    out = {"retrans": retrans}
    if end.get("segs_out") is not None:
        segs_out = max(0, int(end["segs_out"]) - int(base.get("segs_out", 0)))
        out["segs_out"] = segs_out
        out["retrans_pct"] = round(100.0 * retrans / segs_out, 3) if segs_out > 0 else 0.0
    if end.get("bytes_acked") is not None:
        out["bytes_acked"] = max(0, int(end["bytes_acked"]) - int(base.get("bytes_acked", 0)))
    if end.get("bytes_received") is not None:
        out["bytes_received"] = max(0, int(end["bytes_received"]) - int(base.get("bytes_received", 0)))
    if end.get("rtt_ms") is not None:
        out["rtt_ms"] = end["rtt_ms"]
    if end.get("min_rtt_ms") is not None:
        out["min_rtt_ms"] = end["min_rtt_ms"]
    return out
