# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Command-line front end, mainly for development and troubleshooting.

    naspeed providers
    naspeed test --provider cloudflare
    naspeed test --provider ookla --list-servers
    naspeed test --provider mlab --accept-notice
"""

from __future__ import annotations

import json
import sys
import time

from . import log
from .engine import netinfo, netutil
from .engine.runner import TestRunner
from .providers import Context, ProviderError, build_registry
from .store import Store

# Same notices the web UI asks the user to accept before the first test.
NOTICE_TEXTS = {
    "mlab_privacy": ("Looking up servers shares your public IP address and the NASpeed version "
                     "with M-Lab and probes candidate servers. Running a test also publishes "
                     "the results, timestamp and public IP address as open data indefinitely."),
}


def _out(text=""):
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def _fmt_ms(value):
    return "-" if value is None else "%s" % value


def _fmt_speed(mbps):
    if mbps is None:
        return "-"
    if mbps >= 1000:
        return "%.2f Gbps" % (mbps / 1000.0)
    return "%.1f Mbps" % mbps


def _list_servers(provider, args):
    src = getattr(args, "source_ip", "")
    try:
        ctx = Context(ip_version=args.ip_version, source_ip=src) if src else Context(ip_version=args.ip_version)
        servers = provider.list_servers(ctx)
    except (ProviderError, netutil.NetError) as exc:
        _out("error: %s" % exc)
        return 1
    _out("%-10s %8s  %-28s %s" % ("id", "ms", "location", "sponsor / host"))
    for server in servers:
        latency = "-" if server.get("latency_ms") is None else "%.1f" % server["latency_ms"]
        _out("%-10s %8s  %-28s %s (%s)" % (
            server["id"][:10], latency, server.get("name", "")[:28],
            server.get("sponsor", ""), server.get("host", "")))
    return 0


def run(command, cfg, args):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    log.setup_logging("WARNING")
    registry = build_registry()

    if command == "providers":
        for provider in registry.values():
            info = provider.describe()
            _out("%-12s %-18s official_api=%s notice=%s" % (
                info["id"], info["name"], info["official_api"], info["notice"] or "-"))
        return 0

    src_ip, _src_fam, src_err = netinfo.validate_source_ip(getattr(args, "source_ip", ""))
    if src_err:
        _out("error: invalid --source-ip (%s)" % src_err)
        return 2
    if src_ip:
        try:
            netutil.effective_ip_version(args.ip_version, src_ip)
        except netutil.NetError as exc:
            _out("error: %s" % exc)
            return 2

    provider = registry.get(args.provider)
    if provider is None:
        _out("unknown provider %r; try: %s" % (args.provider, ", ".join(registry)))
        return 2
    if provider.notice and not getattr(args, "accept_notice", False):
        _out("Before contacting %s:" % provider.name)
        _out("  " + NOTICE_TEXTS.get(provider.notice, provider.notice))
        if provider.notice_url:
            _out("  Details: " + provider.notice_url)
        _out("Repeat the command with --accept-notice to continue.")
        return 2
    if args.list_servers:
        return _list_servers(provider, args)

    store = Store("", persistent=False)
    runner = TestRunner(cfg, store, registry)
    opts = {
        "mode": getattr(args, "mode", "full"),
        "duration": args.duration,
        "connections": args.connections,
        "ip_version": args.ip_version,
    }
    if src_ip:
        opts["source_ip"] = src_ip
    runner.start(provider.id, args.server, opts)
    last_phase = None
    last_print = 0.0
    try:
        while True:
            state = runner.snapshot()
            phase = state["phase"]
            if phase != last_phase:
                if last_phase == "init" and state.get("server"):
                    server = state["server"]
                    client = state.get("client") or {}
                    if not args.json:
                        _out("server: %s - %s (%s)" % (
                            server.get("sponsor", ""), server.get("name", ""), server.get("host", "")))
                        if client.get("isp"):
                            _out("client: %s" % client["isp"])
                if not args.json and phase != "done":
                    _out("[%s]" % phase)
                last_phase = phase
            now = time.monotonic()
            if not args.json and phase in ("download", "upload") and now - last_print >= 1.0:
                last_print = now
                data = state.get(phase) or {}
                _out("  %-9s live %-12s avg %-12s conns %-2s %s" % (
                    phase, _fmt_speed(data.get("live_mbps")), _fmt_speed(data.get("mbps")),
                    data.get("streams", 0), "measuring" if data.get("measuring") else "warm-up"))
            if state["status"] != "running":
                break
            time.sleep(0.1)
    except KeyboardInterrupt:
        runner.shutdown()
        _out("cancelled")
        return 130

    state = runner.snapshot()
    if state["status"] != "done":
        error = state.get("error") or {"code": state["status"], "detail": ""}
        _out("test failed: %s %s" % (error["code"], error.get("detail", "")))
        return 1
    result = state["result"]
    if args.json:
        _out(json.dumps(result, indent=2, ensure_ascii=False))
        return 0
    ping = result["ping"]
    _out("")
    _out("ping      %s ms (p95 %s, low %s, high %s, jitter %s)" % (
        _fmt_ms(ping["latency"]), _fmt_ms(ping.get("p95")), _fmt_ms(ping["low"]),
        _fmt_ms(ping["high"]), _fmt_ms(ping["jitter"])))
    for direction in ("download", "upload"):
        data = result.get(direction)
        if not data:
            continue
        extras = []
        if data.get("latency_p95") is not None:
            extras.append("p95 %s ms" % _fmt_ms(data["latency_p95"]))
        tcp = data.get("tcp")
        if tcp and tcp.get("retrans"):
            extras.append("retrans %d" % tcp["retrans"])
        if data.get("server_mbps") is not None:
            extras.append("server %s" % _fmt_speed(data["server_mbps"]))
        extra_str = (", " + ", ".join(extras)) if extras else ""
        _out("%-9s %-12s peak %-12s %d conns, %.1f MB in %.1f s, loaded ping %s ms, errors %d%s" % (
            direction, _fmt_speed(data["mbps"]), _fmt_speed(data["peak_mbps"]), data["streams"],
            data["measured_bytes"] / 1e6, data["seconds"], _fmt_ms(data["latency"]), data["errors"], extra_str))
        load = data.get("cpu")
        if load:
            _out("%-9s NAS CPU %s%%, busiest core %s%%%s" % (
                "", load["busy"], "-" if load["peak_core"] is None else load["peak_core"],
                "; the NAS may have limited this result (%s)" % load["limit"] if load["limit"] else ""))
    bloat = result.get("bufferbloat")
    if bloat:
        _out("bloat     %s (+%s ms)" % (bloat["grade"], _fmt_ms(bloat["delta_ms"])))
    nic = result.get("nic")
    if nic:
        nic_parts = [nic.get("name") or "-"]
        if nic.get("speed_mbps"):
            nic_parts.append("%d Mbps" % nic["speed_mbps"])
        if nic.get("duplex"):
            nic_parts.append(nic["duplex"])
        if nic.get("warnings"):
            nic_parts.append("warnings: %s" % ",".join(nic["warnings"]))
        _out("nic       %s" % ", ".join(nic_parts))
    sla = result.get("sla")
    if sla:
        sla_note = sla.get("status", "ok")
        if sla.get("breaches"):
            sla_note += " (%s)" % ", ".join(sla["breaches"])
        _out("sla       %s" % sla_note)
    return 0
