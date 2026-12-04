# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Exercise the measurement engine against a local, rate-limited HTTP peer."""

import http.server
import json
import os
import socket
import struct
import sys
import threading
import time
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from naspeed.config import Config, detect_launcher
from naspeed.engine import netinfo, netutil, runner, sla, transfer
from naspeed.providers import Context
from naspeed.providers.base import HttpSession, Provider, ProviderError
from naspeed.providers.ookla import Ookla
from naspeed.store import Store


class LocalPeer(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle(self):
        try:
            super().handle()
        except ConnectionError:
            pass  # The client closes keep-alive sockets when a phase ends.

    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", str(8 << 20))
        self.end_headers()
        block = bytes(8192)
        try:
            for _ in range(1024):
                self.wfile.write(block)
                time.sleep(0.04)
        except OSError:
            pass  # The measurement deliberately ends during the response.

    def do_POST(self):
        size = int(self.headers["Content-Length"])
        self.server.posts.append(size)
        try:
            remaining = size
            while remaining:
                block = self.rfile.read(min(128 * 1024, remaining))
                if not block:
                    return
                remaining -= len(block)
                if self.path == "/accept":
                    time.sleep(0.006)
            status = 200
            if self.path == "/reject-all":
                status = 403
            elif self.path == "/reject-data" and size > transfer.UPLOAD_PROBE_BYTES:
                # This response arrives after half the measurement window.
                time.sleep(1.15)
                status = 403
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()
        except OSError:
            pass


class MeasurementTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.peer = http.server.ThreadingHTTPServer(("127.0.0.1", 0), LocalPeer)
        cls.peer.posts = []
        cls.thread = threading.Thread(target=cls.peer.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.peer.shutdown()
        cls.thread.join()
        cls.peer.server_close()

    def run_local_test(self, mode, path, upload_size=1 << 20):
        self.peer.posts.clear()
        endpoint = netutil.Endpoint("http", "localhost", self.peer.server_port, "127.0.0.1", socket.AF_INET)
        session = HttpSession({"id": "local"}, endpoint, download_path="/slow", upload_path=path,
                              download_size=8 << 20, upload_size=upload_size)
        provider = Provider()
        provider.id = "local"
        provider.open = lambda _ctx, _server: session
        cfg = Config(worker_mode=mode)
        cfg.launcher, cfg.launcher_env = detect_launcher()
        store = Store("", persistent=False)
        test = runner.TestRunner(cfg, store, {"local": provider})
        with mock.patch.dict(runner.DURATIONS, quick=1.6), mock.patch.object(runner, "WARMUP_MIN", 0.25), \
                mock.patch.object(runner, "NO_DATA_TIMEOUT", 3), mock.patch.object(runner, "PING_SAMPLES", 2):
            try:
                test.start("local", options={"duration": "quick", "connections": "1"})
                test._thread.join(15)
                self.assertFalse(test.running())
                return test.snapshot(), store.list_history()
            finally:
                test.shutdown()

    def test_slow_download_and_accepted_upload_in_each_worker_mode(self):
        for mode in ("thread", "process"):
            with self.subTest(mode=mode):
                # The probe completes, but the real upload body outlasts the
                # deadline. A successful measurement must still be possible.
                state, history = self.run_local_test(mode, "/accept", upload_size=256 << 20)
                self.assertEqual(state["status"], "done", state["error"])
                self.assertEqual(len(history), 1)
                down = history[0]["download"]
                self.assertLess(down["bytes"], transfer.RECV_BUFFER)
                self.assertGreater(down["bytes"], down["measured_bytes"])
                for direction in ("download", "upload"):
                    data = history[0][direction]
                    self.assertGreater(data["measured_bytes"], 0)
                    self.assertEqual(data["mbps"], round(data["measured_bytes"] * 8 / data["seconds"] / 1e6, 2))
                self.assertEqual(self.peer.posts, [transfer.UPLOAD_PROBE_BYTES, 64 << 20])

    def test_explicit_upload_rejection_never_enters_history(self):
        for mode, path in (("thread", "/reject-all"), ("thread", "/reject-data"),
                           ("process", "/reject-data")):
            with self.subTest(mode=mode, path=path):
                with self.assertLogs("runner", level="WARNING"):
                    state, history = self.run_local_test(mode, path)
                self.assertEqual(state["status"], "error")
                self.assertEqual(state["error"]["code"], "transfer_failed")
                self.assertIn("HTTP 403", state["error"]["detail"])
                self.assertEqual(history, [])
                self.assertEqual(len(self.peer.posts), 1 if path == "/reject-all" else 2)

    def test_ndt7_download_counts_only_data_frames(self):
        def ws_frame(opcode, payload):
            n = len(payload)
            if n < 126:
                head = bytes([0x80 | opcode, n])
            elif n < 65536:
                head = bytes([0x80 | opcode, 126]) + struct.pack("!H", n)
            else:
                head = bytes([0x80 | opcode, 127]) + struct.pack("!Q", n)
            return head + payload

        client_sock, peer_sock = socket.socketpair()
        try:
            info_msg = json.dumps({
                "ConnectionInfo": {"Client": "203.0.113.9:5555"},
                "TCPInfo": {"MinRTT": 12345},
            }).encode("utf-8")
            wire = (
                ws_frame(0x2, b"x" * 4096)
                + ws_frame(0x1, info_msg)
                + ws_frame(0x9, b"ping")
                + ws_frame(0x8, b"\x03\xe8done")
            )
            peer_sock.sendall(wire)
            peer_sock.shutdown(socket.SHUT_WR)
            ctr = transfer.Counters(1)
            stop = threading.Event()
            endpoint = netutil.Endpoint("wss", "example.invalid", 443, "127.0.0.1", socket.AF_INET)
            with mock.patch("naspeed.engine.transfer._ws_connect", return_value=(client_sock, b"")):
                transfer._ndt7_download({"path": "/ndt/v7/download"}, endpoint, 0, ctr, stop)
            peer_sock.settimeout(2.0)
            reply = bytearray()
            while True:
                chunk = peer_sock.recv(1024)
                if not chunk:
                    break
                reply += chunk
        finally:
            for sock in (client_sock, peer_sock):
                try:
                    sock.close()
                except OSError:
                    pass
        self.assertEqual(ctr.total(), 4096)
        self.assertEqual(ctr.info["client_ip"], "203.0.113.9")
        self.assertEqual(ctr.info["min_rtt_ms"], 12.345)
        self.assertEqual(len(reply), 10)
        self.assertEqual(reply[0] & 0x0F, 0xA)
        length = reply[1] & 0x7F
        self.assertEqual(length, 4)
        self.assertEqual(transfer._ws_mask(reply[6:10], reply[2:6]), b"ping")


class ProviderCacheTests(unittest.TestCase):
    def test_same_key_shares_result_and_failure_and_can_retry(self):
        for failure in (False, True):
            with self.subTest(failure=failure):
                provider = Provider()
                entered, waiting, release = threading.Event(), threading.Event(), threading.Event()

                class ObservedFuture(Future):
                    def result(self, timeout=None):
                        waiting.set()
                        return super().result(timeout)

                def load():
                    entered.set()
                    if not release.wait(3):
                        raise AssertionError("loader did not get released")
                    if failure:
                        raise ProviderError("provider_busy")
                    return "catalogue"

                loader = mock.Mock(side_effect=load)
                with mock.patch("naspeed.providers.base.Future", ObservedFuture), ThreadPoolExecutor(2) as pool:
                    owner = pool.submit(provider._cached, "query", loader)
                    try:
                        self.assertTrue(entered.wait(2))
                        waiter = pool.submit(provider._cached, "query", loader)
                        self.assertTrue(waiting.wait(2))
                        self.assertEqual(provider._cached("other", lambda: "independent"), "independent")
                    finally:
                        release.set()
                    for job in (owner, waiter):
                        if failure:
                            with self.assertRaises(ProviderError):
                                job.result(2)
                        else:
                            self.assertEqual(job.result(2), "catalogue")
                loader.assert_called_once()
                if failure:
                    self.assertEqual(provider._cached("query", lambda: "retried"), "retried")

    def test_expired_queries_and_least_recently_used_entries_are_evicted(self):
        provider = Provider()
        provider.cache_limit = 2
        with mock.patch("naspeed.providers.base.time.monotonic", return_value=1) as now:
            for key in ("a", "b", "a", "c"):
                provider._cached(key, lambda: key, ttl=10)
            self.assertEqual(list(provider._cache), ["a", "c"])
            now.return_value = 11
            provider._cached("d", lambda: "fresh")
            self.assertEqual(list(provider._cache), ["d"])

    def test_search_selection_stays_usable_when_probe_cache_expires(self):
        provider = Ookla()
        chosen = {"id": "42", "host": "localhost:8080", "name": "local"}
        endpoint = netutil.Endpoint("http", "localhost", 8080, "127.0.0.1", socket.AF_INET)

        def rank(servers, _targets, _family):
            for server in servers:
                server["latency_ms"] = 1
            return servers, {server["id"]: endpoint for server in servers}

        with mock.patch("naspeed.providers.ookla.netutil.fetch_json", side_effect=[[chosen], []]), \
                mock.patch("naspeed.providers.ookla.rank_servers", side_effect=rank), \
                mock.patch.object(provider, "_client", return_value={}), \
                mock.patch.object(provider, "_hello", return_value=True), \
                mock.patch("naspeed.providers.base.time.monotonic", return_value=0) as now:
            provider.list_servers(Context(), "local")
            now.return_value = 900
            self.assertEqual(provider.open(Context(), "42").endpoint, endpoint)


class Fase1EngineTests(unittest.TestCase):
    def test_partial_modes_download_and_ping(self):
        endpoint = netutil.Endpoint("http", "localhost", 8080, "127.0.0.1", socket.AF_INET)
        session = HttpSession({"id": "local", "name": "Local"}, endpoint, download_path="/dl",
                              upload_path="/ul", download_size=1 << 20, upload_size=1 << 20)
        provider = Provider()
        provider.id = "local"
        provider.name = "Local"
        provider.open = lambda _ctx, _srv: session
        cfg = Config(worker_mode="thread")
        store = Store("", persistent=False)
        test = runner.TestRunner(cfg, store, {"local": provider})

        ping_samples = [10.0, 11.0, 12.0, 15.0]
        loaded_down = {"latency": 22.0, "p95": 28.0, "mbps": 500.0, "bytes": 1000,
                       "measured_bytes": 900, "seconds": 1.0, "peak_mbps": 550.0, "streams": 4}
        with mock.patch.object(runner.latency, "measure", return_value=(ping_samples, 4)), \
                mock.patch.object(test, "_transfer", return_value=dict(loaded_down)) as transfer_mock:
            test.start("local", options={"mode": "download", "duration": "quick"})
            test._thread.join(5)
        snap = test.snapshot()
        self.assertEqual(snap["status"], "done")
        self.assertEqual(transfer_mock.call_args_list[0][0][0], "download")
        self.assertEqual(transfer_mock.call_count, 1)
        res = snap["result"]
        self.assertEqual(res["mode"], "download")
        self.assertIsNotNone(res["download"])
        self.assertIsNone(res["upload"])
        self.assertEqual(res["ping"]["p95"], 14.55)
        self.assertEqual(res["bufferbloat"]["grade"], "A")
        self.assertEqual(res["bufferbloat"]["delta_ms"], 10.5)

        with mock.patch.object(runner.latency, "measure", return_value=(ping_samples, 4)), \
                mock.patch.object(test, "_transfer") as transfer_mock:
            test.start("local", options={"mode": "ping", "duration": "quick"})
            test._thread.join(5)
        snap = test.snapshot()
        transfer_mock.assert_not_called()
        self.assertEqual(snap["result"]["mode"], "ping")
        self.assertIsNone(snap["result"]["download"])
        self.assertIsNone(snap["result"]["upload"])
        self.assertIsNone(snap["result"]["bufferbloat"])
        self.assertEqual(store.history_count(), 2)

    def test_mlab_server_side_throughput_extracted_in_finalize(self):
        cfg = Config(worker_mode="thread")
        store = Store("", persistent=False)
        test = runner.TestRunner(cfg, store, {})
        test._state = {"id": "mlab-1", "upload": {}}
        fake_snap = mock.Mock(
            info={"server_bytes_received": 125_000_000, "server_elapsed_us": 10_000_000,
                  "server_bytes_retrans": 4096, "min_rtt_ms": 9.5},
            tcp={"retrans": 2, "segs_out": 100, "retrans_pct": 2.0},
            errors=0, finished=False, last_error=""
        )
        fake_pool = mock.Mock(streams=1)
        fake_pool.snapshot.return_value = fake_snap
        session = mock.Mock(self_terminating=True)
        out = test._finalize_transfer(
            "upload", session, fake_pool, {"latency": 18.0, "p95": 24.0, "jitter": 1.2},
            (10.0, 130_000_000), fake_snap, (1.0, 10_000_000), (1.5, 20_000_000),
            110.0, [[1.5, 100.0]], None, None, {"retrans": 0, "segs_out": 10}, fake_snap.tcp
        )
        self.assertEqual(out["server_mbps"], 100.0)
        self.assertEqual(out["server_bytes"], 125_000_000)
        self.assertEqual(out["server_retrans_bytes"], 4096)
        self.assertEqual(out["latency_p95"], 24.0)
        self.assertEqual(out["tcp"]["retrans"], 2)

    def test_compare_runs_sequentially_and_survives_single_provider_failure(self):
        endpoint = netutil.Endpoint("http", "localhost", 8080, "127.0.0.1", socket.AF_INET)
        ok_session = HttpSession({"id": "ok", "name": "OK"}, endpoint, download_path="/dl",
                                 upload_path="/ul", download_size=1 << 20, upload_size=1 << 20)

        def make_prov(pid, fail=False):
            p = Provider()
            p.id = pid
            p.name = pid.upper()
            if fail:
                def explode(_ctx, _srv):
                    raise ProviderError("provider_unavailable", "down")
                p.open = explode
            else:
                p.open = lambda _ctx, _srv: ok_session
            return p

        registry = {"a": make_prov("a"), "b": make_prov("b", fail=True), "c": make_prov("c")}
        test = runner.TestRunner(Config(worker_mode="thread"), Store("", persistent=False), registry)
        fake_dir = {"mbps": 250.0, "bytes": 1000, "measured_bytes": 900, "seconds": 1.0,
                    "peak_mbps": 280.0, "streams": 4, "latency": 18.0, "latency_p95": 22.0}
        with mock.patch.object(runner.latency, "measure", return_value=([10.0, 12.0], 2)), \
                mock.patch.object(test, "_transfer", return_value=dict(fake_dir)):
            test.start_compare(["a", "b", "c"], options={"mode": "full", "duration": "quick"})
            test._thread.join(5)
        snap = test.snapshot()
        self.assertEqual(snap["status"], "done")
        cmp_data = snap["compare"]
        self.assertTrue(cmp_data["done"])
        self.assertEqual([r["provider"] for r in cmp_data["results"]], ["a", "c"])
        self.assertEqual(cmp_data["errors"]["b"]["code"], "provider_unavailable")
        self.assertEqual(test.store.history_count(), 2)


class Fase2RunnerIntegrationTests(unittest.TestCase):
    def test_runner_records_trigger_nic_sla_and_dispatches_webhook(self):
        endpoint = netutil.Endpoint("http", "localhost", 8080, "127.0.0.1", socket.AF_INET)
        session = HttpSession({"id": "local", "name": "Local"}, endpoint, download_path="/dl",
                              upload_path="/ul", download_size=1 << 20, upload_size=1 << 20)
        provider = Provider()
        provider.id = "local"
        provider.name = "Local"
        provider.open = lambda _ctx, _srv: session
        cfg = Config(worker_mode="thread")
        store = Store("", persistent=False)
        store.update_settings({
            "sla_download_mbps": 1000, "sla_upload_mbps": 500, "sla_warn_pct": 80,
            "webhook_enabled": True, "webhook_url": "https://hooks.example.com/123",
        })
        test = runner.TestRunner(cfg, store, {"local": provider})
        fake_iface = {"name": "eth0", "speed_mbps": 1000, "duplex": "full", "mtu": 1500, "warnings": []}
        fake_down = {"mbps": 600.0, "bytes": 1000, "measured_bytes": 900, "seconds": 1.0,
                     "peak_mbps": 650.0, "streams": 4, "latency": 12.0, "latency_p95": 15.0}
        fake_up = {"mbps": 450.0, "bytes": 800, "measured_bytes": 700, "seconds": 1.0,
                   "peak_mbps": 480.0, "streams": 4, "latency": 14.0, "latency_p95": 18.0}
        with mock.patch.object(netinfo, "find_interface", return_value=fake_iface), \
                mock.patch.object(netinfo, "snapshot_counters", side_effect=[
                    {"rx_errors": 0, "tx_errors": 0, "rx_dropped": 0, "tx_dropped": 0},
                    {"rx_errors": 1, "tx_errors": 0, "rx_dropped": 0, "tx_dropped": 0},
                ]), \
                mock.patch.object(runner.latency, "measure", return_value=([10.0, 11.0], 2)), \
                mock.patch.object(test, "_transfer", side_effect=[dict(fake_down), dict(fake_up)]), \
                mock.patch.object(sla, "dispatch_async") as dispatch_mock:
            test.start("local", options={"mode": "full", "duration": "quick"}, trigger="scheduled")
            test._thread.join(5)
        snap = test.snapshot()
        self.assertEqual(snap["status"], "done")
        self.assertEqual(snap["trigger"], "scheduled")
        res = snap["result"]
        self.assertEqual(res["trigger"], "scheduled")
        self.assertEqual(res["nic"]["name"], "eth0")
        self.assertEqual(res["nic"]["errors_delta"], 1)
        self.assertIn("nic_errors", res["nic"]["warnings"])
        self.assertEqual((res["sla"]["status"], res["sla"]["breaches"]), ("below", ["download"]))
        dispatch_mock.assert_called_once()
        self.assertEqual(dispatch_mock.call_args[1]["event"], "result")
