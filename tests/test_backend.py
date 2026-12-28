# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Backend tests that need no network: access control, routing, settings
and history.

Run from the project root:

    python -m unittest discover -s tests -v
"""

import contextlib
import email.message
import http.client
import http.server
import io
import json
import os
import re
import socket
import sys
import tarfile
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src"))

from naspeed import BETA, __version__, auth, cli, config  # noqa: E402
from naspeed.api import App, StaticFiles, strip_prefix  # noqa: E402
from naspeed.config import Config, _checkout_root, build_parser, load_config  # noqa: E402
from naspeed.engine import cpu, latency, netinfo, netutil, scheduler, sla, tcpinfo  # noqa: E402
from naspeed.engine import runner as runner_module  # noqa: E402
from naspeed.engine.runner import (  # noqa: E402
    StreamScaler, TestError, TestRunner, _recent_rate, _resample, streams_for_speed)
from naspeed import httpd  # noqa: E402
from naspeed.httpd import Request  # noqa: E402
from naspeed.providers import Context, ProviderError, build_registry  # noqa: E402
from naspeed.providers.librespeed import LibreSpeed  # noqa: E402
from naspeed.store import StorageError, Store  # noqa: E402

SESSION = {"X-Csrf-Token": "tok123", "Cookie": "TMSESSNAME=sess-1; X-Csrf-Token=tok123;"}


def make_request(method="GET", path="/", headers=None, body=None, transport="unix",
                 client_ip="", query=None):
    message = email.message.Message()
    for name, value in (headers or {}).items():
        message[name] = value
    raw = b"" if body is None else json.dumps(body).encode("utf-8")
    return Request(method, path, query or {}, message, raw, transport, client_ip)


class FakeRunner:
    """Stands in for the real runner so no test traffic is generated."""

    def __init__(self):
        self.started = []
        self.compared = []
        self.stopped = 0
        self.busy = False

    def running(self):
        return self.busy

    def snapshot(self):
        return {"status": "running"} if self.busy else None

    def start(self, provider_id, server_id="", options=None, watched=False, trigger="manual"):
        if self.busy:
            raise TestError("busy")
        self.started.append((provider_id, server_id, options))
        self.watched = watched
        self.trigger = trigger
        self.busy = True
        return {"status": "running", "provider": {"id": provider_id}}

    def start_compare(self, provider_ids, options=None, watched=False):
        if self.busy:
            raise TestError("busy")
        self.compared.append((list(provider_ids), options))
        self.watched = watched
        self.busy = True
        return {"status": "running", "compare": {"providers": [{"id": pid} for pid in provider_ids]}}

    def stop(self):
        self.stopped += 1
        self.busy = False


class AppCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = Config(app_dir=self.tmp.name, data_dir=os.path.join(self.tmp.name, "data"),
                          webui_dir=os.path.join(self.tmp.name, "webui"))
        self.cfg.finalize()
        os.makedirs(self.cfg.webui_dir)
        with open(os.path.join(self.cfg.webui_dir, "index.html"), "w", encoding="utf-8") as handle:
            handle.write("<!doctype html><title>NASpeed __VERSION__</title>")
        with open(os.path.join(self.tmp.name, "secret.txt"), "w", encoding="utf-8") as handle:
            handle.write("outside the web root")
        self.store = Store(self.cfg.data_dir)
        self.runner = FakeRunner()
        self.app = App(self.cfg, self.store, self.runner, build_registry())

    def tearDown(self):
        self.tmp.cleanup()

    def call(self, method, path, body=None, headers=SESSION, **kwargs):
        response = self.app.handle(make_request(method, path, headers, body, **kwargs))
        raw_body = b"".join(response.body) if isinstance(response.body, (list, tuple)) else response.body
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except ValueError:
            payload = raw_body
        return response.status, payload, response


class PlatformAuthTests(AppCase):
    def test_both_session_headers_are_required(self):
        api = "/v2/proxy/naspeed/api/info"
        self.assertEqual(self.call("GET", api, headers={})[0], 401)
        self.assertEqual(self.call("GET", api, headers={"Cookie": SESSION["Cookie"]})[0], 401)
        self.assertEqual(self.call("GET", api, headers={"X-Csrf-Token": "tok123"})[0], 401)
        self.assertEqual(self.call("GET", api, headers=SESSION)[0], 200)

    def test_token_must_match_the_cookie(self):
        headers = {"X-Csrf-Token": "other", "Cookie": SESSION["Cookie"]}
        self.assertEqual(self.call("GET", "/api/info", headers=headers)[0], 401)

    def test_session_cookie_is_required(self):
        headers = {"X-Csrf-Token": "tok123", "Cookie": "X-Csrf-Token=tok123"}
        self.assertEqual(self.call("GET", "/api/info", headers=headers)[0], 401)

    def test_post_is_rejected_without_a_session(self):
        self.assertEqual(self.call("POST", "/api/test/stop", {}, headers={})[0], 401)
        self.assertEqual(self.runner.stopped, 0)

    def test_health_needs_no_session(self):
        status, payload, _ = self.call("GET", "/v2/proxy/naspeed/health", headers={})
        self.assertEqual((status, payload["status"]), (200, "ok"))

    def test_auth_can_be_switched_off(self):
        self.cfg.platform_auth = False
        self.assertEqual(self.call("GET", "/api/info", headers={})[0], 200)


class PortModeTests(AppCase):
    def call_tcp(self, method, path, body=None, headers=None, client_ip="192.168.1.20"):
        base = {"Host": "192.168.1.5:18321"}
        base.update(headers or {})
        return self.call(method, path, body, base, transport="tcp", client_ip=client_ip)

    def test_lan_clients_are_allowed(self):
        self.assertEqual(self.call_tcp("GET", "/api/info")[0], 200)
        self.assertEqual(self.call_tcp("GET", "/api/info", client_ip="127.0.0.1")[0], 200)
        self.assertEqual(self.call_tcp("GET", "/api/info", client_ip="fd00::5")[0], 200)

    def test_public_clients_are_rejected(self):
        status, payload, _ = self.call_tcp("GET", "/api/info", client_ip="8.8.8.8")
        self.assertEqual((status, payload["error"]), (403, "forbidden_network"))
        self.assertEqual(self.call_tcp("GET", "/", client_ip="8.8.8.8")[0], 403)

    def test_public_clients_allowed_when_configured(self):
        self.cfg.allow_remote = True
        self.assertEqual(self.call_tcp("GET", "/api/info", client_ip="8.8.8.8")[0], 200)

    def test_public_host_names_are_rejected(self):
        status, payload, _ = self.call_tcp("GET", "/api/info", headers={"Host": "attacker.example.com"})
        self.assertEqual((status, payload["error"]), (403, "forbidden_host"))
        self.assertEqual(self.call_tcp("GET", "/api/info", headers={"Host": "nas.local:18321"})[0], 200)
        self.assertEqual(self.call_tcp("GET", "/api/info", headers={"Host": "nas"})[0], 200)

    def test_post_needs_the_custom_header(self):
        self.assertEqual(self.call_tcp("POST", "/api/test/stop", {})[0], 403)
        ok = {"X-Requested-With": "NASpeed"}
        self.assertEqual(self.call_tcp("POST", "/api/test/stop", {}, ok)[0], 200)

    def test_post_from_another_origin_is_rejected(self):
        headers = {"X-Requested-With": "NASpeed", "Origin": "http://evil.example"}
        self.assertEqual(self.call_tcp("POST", "/api/test/stop", {}, headers)[0], 403)


class RoutingTests(AppCase):
    def test_proxy_prefixes_are_stripped(self):
        self.assertEqual(strip_prefix("/v2/proxy/naspeed/api/state"), "/api/state")
        self.assertEqual(strip_prefix("/naspeed/api/state"), "/api/state")
        self.assertEqual(strip_prefix("/naspeed/"), "/")
        self.assertEqual(strip_prefix("/naspeed"), "/")
        self.assertEqual(strip_prefix("/api/state"), "/api/state")
        self.assertEqual(strip_prefix("/naspeedy/api"), "/naspeedy/api")

    def test_unknown_route_and_wrong_method(self):
        self.assertEqual(self.call("GET", "/api/nothing")[0], 404)
        self.assertEqual(self.call("GET", "/api/test/start")[0], 405)
        self.assertEqual(self.call("POST", "/health")[0], 405)

    def test_info_lists_the_providers(self):
        _status, payload, _ = self.call("GET", "/api/info")
        self.assertEqual([p["id"] for p in payload["providers"]], ["ookla", "cloudflare", "mlab", "librespeed"])
        self.assertEqual(payload["mode"], "platform")
        self.assertFalse(payload["running"])

    def test_static_files_and_traversal(self):
        status, body, response = self.call("GET", "/naspeed/")
        self.assertEqual(status, 200)
        self.assertNotIn(b"__VERSION__", body)
        self.assertIn("Content-Security-Policy", response.headers)
        self.assertEqual(self.call("GET", "/../secret.txt")[0], 404)
        self.assertEqual(self.call("GET", "/missing.js")[0], 404)

    def test_static_files_load_archive_lazily(self):
        archive_path = os.path.join(self.tmp.name, "webui.bz2")
        payload = b"<!doctype html><title>NASpeed __VERSION__</title>"
        with tarfile.open(archive_path, "w:bz2") as archive:
            info = tarfile.TarInfo("index.html")
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        cfg = Config(app_dir=self.tmp.name, data_dir=self.cfg.data_dir, webui_archive=archive_path)
        cfg.finalize()
        with mock.patch.object(StaticFiles, "_load_archive", autospec=True,
                               side_effect=StaticFiles._load_archive) as loader:
            static = StaticFiles(cfg)
            self.assertEqual(loader.call_count, 0)
            self.assertEqual(static.files, {})
            first = static.serve("/")
            second = static.serve("/index.html")
        self.assertEqual(loader.call_count, 1)
        self.assertEqual(first.status, 200)
        self.assertIn(b"<title>NASpeed ", first.body)
        self.assertEqual(second.body, first.body)

    def test_preflight(self):
        headers = {"Origin": "http://nas.local:8181", "Host": "nas.local:8181"}
        status, _payload, response = self.call("OPTIONS", "/v2/proxy/naspeed/api/state", headers=headers)
        self.assertEqual(status, 204)
        self.assertEqual(response.headers["Access-Control-Allow-Origin"], "http://nas.local:8181")
        self.assertIn("X-Csrf-Token", response.headers["Access-Control-Allow-Headers"])
        self.assertEqual(response.headers["Access-Control-Allow-Methods"], "GET, POST, OPTIONS")

    def test_foreign_origin_gets_no_cors_headers(self):
        headers = dict(SESSION, Origin="http://evil.example", Host="nas.local:8181")
        _status, _payload, response = self.call("GET", "/api/state", headers=headers)
        self.assertNotIn("Access-Control-Allow-Origin", response.headers)


class TestFlowTests(AppCase):
    def test_start_stop_and_busy(self):
        status, payload, _ = self.call("POST", "/api/test/start", {"provider": "cloudflare", "server": "ZZZ"})
        self.assertEqual(status, 200)
        self.assertTrue(payload["running"])
        self.assertEqual(self.runner.started[0][:2], ("cloudflare", "ZZZ"))
        self.assertTrue(self.runner.watched)  # stops by itself if the window goes away
        status, payload, _ = self.call("POST", "/api/test/start", {"provider": "ookla"})
        self.assertEqual((status, payload["error"]), (409, "busy"))
        self.assertEqual(self.call("POST", "/api/test/stop", {})[0], 200)
        self.assertEqual(self.runner.stopped, 1)

    def test_unknown_provider(self):
        status, payload, _ = self.call("POST", "/api/test/start", {"provider": "fast"})
        self.assertEqual((status, payload["error"]), (400, "unknown_provider"))

    def test_last_provider_is_remembered(self):
        self.assertEqual(self.store.get_settings()["default_provider"], "librespeed")
        self.call("POST", "/api/test/start", {"provider": "cloudflare"})
        self.assertEqual(self.store.get_settings()["default_provider"], "cloudflare")
        self.assertEqual(Store(self.cfg.data_dir).get_settings()["default_provider"], "cloudflare")

    def test_mlab_needs_the_privacy_notice(self):
        status, payload, _ = self.call("POST", "/api/test/start", {"provider": "mlab"})
        self.assertEqual((status, payload["error"], payload["notice"]), (412, "notice_required", "mlab_privacy"))
        self.assertEqual(self.runner.started, [])
        status, _payload, _ = self.call("POST", "/api/test/start", {"provider": "mlab", "accept_notice": True})
        self.assertEqual(status, 200)
        self.assertIn("mlab_privacy", self.store.get_settings()["accepted_notices"])
        # Once accepted it is not asked again.
        self.runner.busy = False
        self.assertEqual(self.call("POST", "/api/test/start", {"provider": "mlab"})[0], 200)

    def test_notices_cannot_be_accepted_through_settings(self):
        self.call("POST", "/api/settings", {"accepted_notices": {"mlab_privacy": 1}})
        self.assertEqual(self.store.get_settings()["accepted_notices"], {})

    def test_server_lookup_requires_separate_consent_and_never_starts_a_test(self):
        query = {"provider": "mlab"}
        with mock.patch.object(self.app.registry["mlab"], "list_servers", return_value=[]) as lookup:
            for method, body in (("GET", None), ("POST", {}), ("POST", {"accept_lookup": "true"})):
                self.assertEqual(self.call(method, "/api/servers", body, query=query)[0], 412)
            lookup.assert_not_called()
            self.assertEqual(self.call("POST", "/api/servers", {"accept_lookup": True}, query=query)[0], 200)
            lookup.assert_called_once()
        self.assertEqual(self.store.get_settings()["accepted_notices"], {})
        self.assertEqual(self.call("POST", "/api/test/start", {"provider": "mlab"})[0], 412)
        self.assertFalse(self.runner.running())

    def test_the_notice_is_hidden_only_when_accepted(self):
        start = {"provider": "mlab", "hide_notice": True}
        self.assertEqual(self.call("POST", "/api/test/start", start)[0], 412)
        self.assertEqual(self.store.get_settings()["hidden_notices"], {})
        self.assertEqual(self.call("POST", "/api/test/start", {"provider": "mlab", "accept_notice": True})[0], 200)
        self.assertEqual(self.store.get_settings()["hidden_notices"], {})
        # Accepted before: ticking "Don't show this again" in a later notice still hides it.
        self.runner.busy = False
        start["accept_notice"] = True
        self.assertEqual(self.call("POST", "/api/test/start", start)[0], 200)
        self.assertEqual(self.store.get_settings()["hidden_notices"], {"mlab_privacy": True})

    def test_hidden_notices_can_be_changed_through_settings(self):
        hide = {"hidden_notices": {"mlab_privacy": "yes", "made_up": True}}
        self.assertEqual(self.call("POST", "/api/settings", hide)[1]["hidden_notices"], {})
        hide = {"hidden_notices": {"mlab_privacy": True}}
        self.assertEqual(self.call("POST", "/api/settings", hide)[1]["hidden_notices"], {"mlab_privacy": True})
        show = {"hidden_notices": {"mlab_privacy": False}}
        self.assertEqual(self.call("POST", "/api/settings", show)[1]["hidden_notices"], {})

    def test_invalid_json_body(self):
        request = make_request("POST", "/api/settings", SESSION)
        request.body = b"{broken"
        self.assertEqual(self.app.handle(request).status, 400)


class SettingsAndHistoryTests(AppCase):
    def result(self, index):
        return {"id": "id%03d" % index, "ts": 1000 + index, "provider": "cloudflare",
                "download": {"mbps": float(index)}, "upload": {"mbps": 1.0}}

    def test_settings_are_validated(self):
        _status, payload, _ = self.call("POST", "/api/settings", {
            "duration": "long", "connections": 8, "ip_version": "6", "history_limit": 5,
            "save_history": False, "bogus": 1})
        self.assertEqual(payload["duration"], "long")
        self.assertEqual(payload["connections"], "8")
        self.assertEqual(payload["ip_version"], "6")
        self.assertEqual(payload["history_limit"], 10)       # clamped to the minimum
        self.assertFalse(payload["save_history"])
        self.assertNotIn("bogus", payload)
        _status, payload, _ = self.call("POST", "/api/settings", {
            "duration": "forever", "connections": "3", "ip_version": "5", "history_limit": 10 ** 6})
        self.assertEqual((payload["duration"], payload["connections"], payload["ip_version"]), ("long", "8", "6"))
        self.assertEqual(payload["history_limit"], 1000)     # clamped to the maximum

    def test_settings_survive_a_restart(self):
        self.call("POST", "/api/settings", {"history_limit": 40, "duration": "quick"})
        again = Store(self.cfg.data_dir).get_settings()
        self.assertEqual((again["history_limit"], again["duration"]), (40, "quick"))

    def test_language_is_unset_until_chosen_and_persists(self):
        self.assertNotIn("language", self.call("GET", "/api/info")[1]["settings"])
        self.assertEqual(self.call("POST", "/api/settings", {"language": "es"})[1]["language"], "es")
        self.assertEqual(self.call("POST", "/api/settings", {"language": "xx"})[1]["language"], "es")
        self.assertEqual(Store(self.cfg.data_dir).get_settings()["language"], "es")

    def test_history_is_capped_and_newest_first(self):
        self.store.update_settings({"history_limit": 10})
        for index in range(15):
            self.store.add_result(self.result(index))
        _status, payload, _ = self.call("GET", "/api/history")
        self.assertEqual(payload["count"], 10)
        self.assertEqual(payload["limit"], 10)
        self.assertEqual(payload["items"][0]["id"], "id014")
        self.assertEqual(payload["items"][-1]["id"], "id005")

    def test_lowering_the_limit_trims_at_once(self):
        for index in range(30):
            self.store.add_result(self.result(index))
        self.call("POST", "/api/settings", {"history_limit": 12})
        self.assertEqual(self.store.history_count(), 12)
        self.assertEqual(self.store.list_history()[0]["id"], "id029")

    def test_delete_and_clear(self):
        for index in range(3):
            self.store.add_result(self.result(index))
        self.assertEqual(self.call("POST", "/api/history/delete", {"id": "id001"})[1], {"ok": True})
        self.assertEqual(self.call("POST", "/api/history/delete", {"id": "nope"})[1], {"ok": False})
        self.assertEqual(self.call("POST", "/api/history/delete", {})[0], 400)
        self.assertEqual(self.store.history_count(), 2)
        self.call("POST", "/api/history/clear", {})
        self.assertEqual(self.store.history_count(), 0)

    def test_history_reports_whether_saving_is_enabled(self):
        self.call("POST", "/api/settings", {"save_history": False})
        self.assertFalse(self.call("GET", "/api/history")[1]["enabled"])

    def test_data_files_are_private(self):
        self.call("POST", "/api/settings", {"duration": "quick"})
        path = os.path.join(self.cfg.data_dir, "settings.json")
        self.assertTrue(os.path.exists(path))
        if os.name == "posix":
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_corrupt_file_falls_back_to_defaults(self):
        os.makedirs(self.cfg.data_dir, exist_ok=True)
        with open(os.path.join(self.cfg.data_dir, "history.json"), "w", encoding="utf-8") as handle:
            handle.write("{not json")
        store = Store(self.cfg.data_dir)
        self.assertEqual(store.list_history(), [])
        self.assertTrue(os.path.exists(os.path.join(self.cfg.data_dir, "history.json.corrupt")))

    def test_history_revision_is_cached_and_updated_on_mutations(self):
        data_dir = os.path.join(self.tmp.name, "rev_cache")
        with mock.patch.object(Store, "_revision", side_effect=Store._revision) as rev_mock:
            store = Store(data_dir)
            first_rev = store.history_page()["revision"]
            self.assertEqual(store.history_page()["revision"], first_rev)
            self.assertEqual(store.history_page()["revision"], first_rev)
            self.assertEqual(rev_mock.call_count, 1)
            store.add_result(self.result(1))
            added_rev = store.history_page()["revision"]
            self.assertNotEqual(added_rev, first_rev)
            self.assertEqual(store.history_page()["revision"], added_rev)
            self.assertEqual(rev_mock.call_count, 2)
            self.assertTrue(store.delete_result("id001"))
            self.assertEqual(store.history_page()["revision"], first_rev)
            self.assertEqual(rev_mock.call_count, 3)
            self.assertTrue(store.clear_history(first_rev))
            self.assertEqual(rev_mock.call_count, 4)


class AccessHelperTests(unittest.TestCase):
    def test_local_addresses(self):
        for ip in ("127.0.0.1", "10.1.2.3", "192.168.1.9", "172.16.0.1", "169.254.1.1",
                   "100.64.0.7", "::1", "fe80::1", "fd12::1", "::ffff:192.168.1.9"):
            self.assertTrue(auth.client_is_local(ip), ip)
        for ip in ("8.8.8.8", "1.1.1.1", "2606:4700::1111", "::ffff:8.8.8.8", "not-an-ip", ""):
            self.assertFalse(auth.client_is_local(ip), ip)

    def test_host_names(self):
        for host in ("192.168.1.5", "192.168.1.5:18321", "[fd00::1]:18321", "localhost:1", "nas",
                     "nas.local", "nas.lan:80", "tnas.home.arpa"):
            self.assertTrue(auth.host_is_allowed(host), host)
        for host in ("example.com", "evil.example.com:80", "", "nas.local.evil.com"):
            self.assertFalse(auth.host_is_allowed(host), host)
        self.assertTrue(auth.host_is_allowed("nas.example.com", ("nas.example.com",)))


class HttpdHardeningTests(unittest.TestCase):
    @staticmethod
    def _exchange(port, payload):
        with socket.create_connection(("127.0.0.1", port), timeout=5.0) as sock:
            sock.sendall(payload)
            sock.shutdown(socket.SHUT_WR)
            chunks = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
        raw = b"".join(chunks)
        head, _sep, body = raw.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        status = int(lines[0].split(" ", 2)[1])
        headers = {}
        for line in lines[1:]:
            name, _colon, value = line.partition(":")
            headers[name.strip().lower()] = value.strip()
        return status, headers, body

    def test_chunked_body_validation_bounds_and_truncation(self):
        read_chunked = lambda raw: httpd._Handler._read_chunked(types.SimpleNamespace(rfile=io.BytesIO(raw)))
        self.assertEqual(read_chunked(b"0\r\n\r\n"), b"")
        self.assertEqual(read_chunked(b"2;a=1\r\nhi\r\n1\r\n!\r\n0\r\nX-A: 1\r\n\r\n"), b"hi!")
        too_many_chunks = b"1\r\na\r\n" * (httpd.MAX_CHUNKS + 1) + b"0\r\n\r\n"
        too_many_trailers = b"0\r\n" + (b"X-T: 1\r\n" * (httpd.MAX_TRAILERS + 1)) + b"\r\n"
        long_line = (b"1;" + b"a" * (httpd.MAX_LINE + 10) + b"\r\n")
        for bad in (b"-1\r\n", b"+1\r\n", b"1_0\r\n", b"5\r\nabc", b"2\r\n{}xx\r\n0\r\n\r\n",
                    b"", too_many_chunks, too_many_trailers, long_line):
            with self.subTest(bad=bad[:24]):
                with self.assertRaises(ValueError):
                    read_chunked(bad)
        with self.assertRaises(httpd._BodyTooLarge):
            read_chunked(b"%x\r\n" % (httpd.MAX_BODY + 1))
        over_total = b"8000\r\n" + (b"a" * 0x8000) + b"\r\n8001\r\n" + (b"b" * 0x8001) + b"\r\n0\r\n\r\n"
        with self.assertRaises(httpd._BodyTooLarge):
            read_chunked(over_total)

    def test_tcp_server_rejects_malformed_requests_unsupported_methods_and_busy_pool(self):
        entered = threading.Event()
        release = threading.Event()

        class StubApp:
            def handle(self, req):
                if req.path == "/slow":
                    entered.set()
                    release.wait(3.0)
                    return httpd.Response.json({"ok": "slow"})
                return httpd.Response.json({"path": req.path, "len": len(req.body)})

        server = httpd.tcp_server("127.0.0.1", 0, StubApp(), max_workers=1)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            cases = [
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: abc\r\n\r\n",
                 400, "bad_request"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\n\r\n",
                 400, "bad_request"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n",
                 400, "bad_request"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 70000\r\n\r\n",
                 413, "body_too_large"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\n\r\n{}",
                 400, "bad_request"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
                 400, "bad_request"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n10001\r\n",
                 413, "body_too_large"),
                (b"POST /api/settings HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: gzip\r\n\r\n",
                 411, "length_required"),
            ]
            for payload, expected_status, expected_error in cases:
                with self.subTest(expected=(expected_status, expected_error)):
                    status, headers, body = self._exchange(port, payload)
                    self.assertEqual(status, expected_status)
                    self.assertEqual(headers.get("connection"), "close")
                    self.assertEqual(json.loads(body.decode("utf-8"))["error"], expected_error)

            for method in ("PUT", "DELETE", "PATCH", "TRACE"):
                with self.subTest(method=method):
                    status, headers, body = self._exchange(
                        port, ("%s /api/info HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n" % method).encode("ascii"))
                    self.assertEqual(status, 405)
                    self.assertIn("application/json", headers.get("content-type", ""))
                    self.assertEqual(headers.get("allow"), "GET, POST, HEAD, OPTIONS")
                    self.assertEqual(json.loads(body.decode("utf-8"))["error"], "method_not_allowed")

            with socket.create_connection(("127.0.0.1", port), timeout=5.0) as slow_sock:
                slow_sock.sendall(b"GET /slow HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
                self.assertTrue(entered.wait(2.0))
                status, headers, body = self._exchange(
                    port, b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                self.assertEqual(status, 503)
                self.assertEqual(headers.get("connection"), "close")
                self.assertEqual(json.loads(body.decode("utf-8"))["error"], "server_busy")
                release.set()
                slow_resp = b""
                while True:
                    chunk = slow_sock.recv(4096)
                    if not chunk:
                        break
                    slow_resp += chunk
                self.assertTrue(slow_resp.startswith(b"HTTP/1.1 200"))

            deadline = time.monotonic() + 1.0
            while True:
                status, _headers, _body = self._exchange(
                    port, b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                if status == 200 or time.monotonic() >= deadline:
                    break
                time.sleep(0.01)
            self.assertEqual(status, 200)
        finally:
            release.set()
            server.shutdown()
            thread.join(2.0)
            server.server_close()


class EngineMathTests(unittest.TestCase):
    def test_latency_summary(self):
        summary = latency.summarize([10.0, 12.0, 11.0, 30.0], attempts=5)
        self.assertEqual(summary["latency"], 11.5)           # median
        self.assertEqual((summary["low"], summary["high"]), (10.0, 30.0))
        self.assertEqual(summary["jitter"], round((2 + 1 + 19) / 3, 2))
        self.assertEqual(summary["loss"], 0.2)
        self.assertIsNone(latency.summarize([], attempts=3)["latency"])

    def test_chunked_body_is_read(self):
        # Some proxies send even an empty POST body in chunks.
        reader = types.SimpleNamespace(rfile=io.BytesIO(b"2;x=1\r\n{}\r\n0\r\nX-Trailer: 1\r\n\r\n"))
        self.assertEqual(httpd._Handler._read_chunked(reader), b"{}")
        for bad in (b"zz\r\n", b"%x\r\n" % (httpd.MAX_BODY + 1)):
            with self.assertRaises(ValueError):
                httpd._Handler._read_chunked(types.SimpleNamespace(rfile=io.BytesIO(bad)))

    def test_unwatched_test_is_stopped(self):
        runner = TestRunner.__new__(TestRunner)
        runner._polled = time.monotonic() - runner_module.UNWATCHED_TIMEOUT - 1
        stop = threading.Event()
        thread = threading.Thread(target=stop.wait, daemon=True)
        thread.start()
        runner._watch(stop, thread)
        self.assertTrue(stop.is_set())

    def test_runner_snapshot_is_isolated_from_transfer_updates(self):
        runner = TestRunner.__new__(TestRunner)
        runner._lock = threading.Lock()
        runner._polled = 0.0
        runner._t0 = time.perf_counter()
        runner._state = {
            "id": "t1", "status": "running", "phase": "download", "progress": 0.2,
            "client": {"ip": "1.2.3.4"},
            "download": {"live_mbps": 10.0, "mbps": 9.0, "bytes": 1000, "streams": 4,
                         "measuring": False, "peak_mbps": 10.0, "series": [[0.1, 10.0]],
                         "window": 8, "window_start": None},
        }
        before = runner.snapshot()
        self.assertNotIn("elapsed", runner._state)
        runner._update_live_transfer(
            "download", window=8, window_start=(1.0, 500), live=50.0, average=40.0,
            snap=types.SimpleNamespace(bytes=2000, active=8, info={"client_ip": "5.6.7.8"}),
            peak=50.0, series=[[0.1, 10.0], [0.2, 50.0]], grown=True, fraction=0.5, client={},
        )
        after = runner.snapshot()
        self.assertEqual(before["download"]["live_mbps"], 10.0)
        self.assertEqual(before["download"]["series"], [[0.1, 10.0]])
        self.assertEqual(before["client"], {"ip": "1.2.3.4"})
        self.assertEqual(after["download"]["live_mbps"], 50.0)
        self.assertEqual(after["download"]["series"], [[0.1, 10.0], [0.2, 50.0]])
        self.assertEqual(after["client"], {"ip": "5.6.7.8"})

    def test_probe_that_never_started_finishes_cleanly(self):
        # A test can fail while it opens its connections, before the probe starts.
        probe = latency.LoadedProbe(None)
        self.assertIsNone(probe.finish()["latency"])

    def test_connection_scaling(self):
        self.assertEqual([streams_for_speed(v) for v in (10, 149, 150, 599, 600, 2499, 2500, 5999, 6000, 10000)],
                         [4, 4, 8, 8, 16, 16, 24, 24, 32, 32])

    def test_scaler_keeps_adding_while_each_connection_is_limited(self):
        # A service that gives every connection 33 Mbit/s on a much faster line,
        # as Cloudflare's upload once did: each step doubles the speed.
        scaler = StreamScaler(cap=16)
        steps, streams = [], 4
        for _ in range(3):
            streams = scaler.wanted(33.0 * streams, streams)
            steps.append(streams)
        self.assertEqual(steps, [8, 16, 16])
        self.assertTrue(scaler.growing)

    def test_scaler_stops_once_the_line_is_full(self):
        # A 100 Mbit/s line: the trial step to 8 connections brings nothing.
        scaler = StreamScaler(cap=16)
        self.assertEqual(scaler.wanted(95.0, 4), 8)
        self.assertEqual(scaler.wanted(97.0, 8), 8)
        self.assertFalse(scaler.growing)
        self.assertEqual(scaler.wanted(99.0, 8), 8)

    def test_scaler_follows_the_speed_on_fast_lines(self):
        # A 1 Gbit/s line: the speed rule jumps to 16 and growth stops there.
        scaler = StreamScaler(cap=16)
        self.assertEqual(scaler.wanted(800.0, 4), 16)
        self.assertEqual(scaler.wanted(950.0, 16), 16)
        self.assertFalse(scaler.growing)
        # The speed rule still applies once growth has stopped.
        scaler = StreamScaler(cap=32)
        self.assertEqual(scaler.wanted(1800.0, 4), 16)
        self.assertEqual(scaler.wanted(2000.0, 16), 16)
        self.assertEqual(scaler.wanted(3000.0, 16), 24)

    def test_scaler_waits_for_data_and_respects_the_cap(self):
        scaler = StreamScaler(cap=16)
        self.assertEqual(scaler.wanted(0.0, 4), 4)
        self.assertEqual(scaler.wanted(120.0, 4), 8)
        self.assertEqual(StreamScaler(cap=4).wanted(120.0, 4), 4)

    def test_stream_cap_respects_cgroup_memory_limit(self):
        with mock.patch("naspeed.engine.runner.os.cpu_count", return_value=8), \
                mock.patch("naspeed.engine.runner.cpu.memory_limit_bytes",
                           side_effect=[None, 512 << 20, 256 << 20, 128 << 20, 128 << 20]):
            self.assertEqual([runner_module.stream_cap(True) for _ in range(4)], [16, 16, 12, 4])
            self.assertEqual(runner_module.stream_cap(False), 32)

    def test_recent_rate(self):
        # 125 000 bytes every 0.1 s is exactly 10 Mbit/s.
        samples = [(round(i * 0.1, 1), i * 125000) for i in range(21)]
        self.assertAlmostEqual(_recent_rate(samples, 2.0, 0.5), 10.0, places=6)
        self.assertEqual(_recent_rate(samples[:1], 0.0, 0.5), 0.0)

    def test_resample(self):
        series = [[i * 0.1, float(i)] for i in range(100)]
        self.assertEqual(len(_resample(series, 48)), 48)
        self.assertEqual(_resample(series[:5], 48), [0.0, 1.0, 2.0, 3.0, 4.0])


class CpuLoadTests(unittest.TestCase):
    """Processor use over a measurement window, from fake /proc and cgroup files."""

    def reading(self, folder, name, cores, cgroup=None):
        # cores: [(busy, idle), ...] in clock ticks, split over the /proc/stat columns.
        def line(label, busy, idle):
            return "%s %d 0 %d %d 0 0 0 0 0 0\n" % (label, busy - busy // 2, busy // 2, idle)
        stat = os.path.join(folder, name + ".stat")
        with open(stat, "w", encoding="ascii") as handle:
            handle.write(line("cpu ", sum(b for b, _ in cores), sum(i for _, i in cores)))
            for index, (busy, idle) in enumerate(cores):
                handle.write(line("cpu%d" % index, busy, idle))
            handle.write("intr 12345 0 0\nctxt 999\n")
        files = []
        if cgroup is not None:
            files.append(os.path.join(folder, name + ".cgroup"))
            with open(files[0], "w", encoding="ascii") as handle:
                handle.write("".join("%s %d\n" % item for item in cgroup.items()))
        return cpu.sample(stat, files)

    def window(self, start_cores, end_cores, start_cgroup=None, end_cgroup=None, seconds=2.0):
        with tempfile.TemporaryDirectory() as folder:
            start = self.reading(folder, "start", start_cores, start_cgroup)
            end = self.reading(folder, "end", end_cores, end_cgroup)
        end.time = start.time + seconds
        return cpu.summarize(start, end)

    def test_an_idle_processor_does_not_limit_the_result(self):
        load = self.window([(100, 900), (100, 900)], [(120, 1080), (110, 1090)])
        self.assertEqual((load["busy"], load["peak_core"], load["cores"]), (7.5, 10.0, 2))
        self.assertIsNone(load["limit"])
        self.assertIsNone(load["app"])

    def test_a_saturated_core_or_processor_is_reported(self):
        core = self.window([(100, 900), (100, 900)], [(200, 900), (100, 1000)])
        self.assertEqual((core["busy"], core["peak_core"], core["limit"]), (50.0, 100.0, "core"))
        whole = self.window([(0, 0), (0, 0)], [(95, 5), (95, 5)])
        self.assertEqual((whole["busy"], whole["limit"]), (95.0, "cpu"))

    def test_platform_throttling_comes_first_and_service_use_is_in_cpus(self):
        load = self.window(
            [(0, 1000), (0, 1000)], [(100, 1000), (100, 1000)],
            {"usage_usec": 1000000, "nr_periods": 100, "nr_throttled": 4},
            {"usage_usec": 4000000, "nr_periods": 120, "nr_throttled": 6},
        )
        self.assertEqual((load["app"], load["throttled"], load["limit"]), (1.5, 10.0, "quota"))

    def test_no_reading_without_proc_stat(self):
        self.assertIsNone(cpu.sample(os.path.join(ROOT, "missing", "stat"), []))
        self.assertIsNone(cpu.summarize(None, None))

    def test_the_service_cgroup_is_found_in_v2_and_v1_layouts(self):
        def found(proc, root):
            return [os.path.normpath(path) for path in cpu._cgroup_stat_files(proc, root)]

        with tempfile.TemporaryDirectory() as root:
            for parts in (("system.slice", "naspeed.service"),
                          ("cpu,cpuacct", "system.slice", "naspeed.service")):
                os.makedirs(os.path.join(root, *parts))
                with open(os.path.join(root, *parts, "cpu.stat"), "w", encoding="ascii") as handle:
                    handle.write("usage_usec 1\n")
            proc = os.path.join(root, "cgroup")
            with open(proc, "w", encoding="ascii") as handle:
                handle.write("0::/system.slice/naspeed.service\n")
            self.assertEqual(found(proc, root),
                             [os.path.join(root, "system.slice", "naspeed.service", "cpu.stat")])
            with open(proc, "w", encoding="ascii") as handle:
                handle.write("4:cpu,cpuacct:/system.slice/naspeed.service\n1:name=systemd:/\n0::/\n")
            self.assertEqual(found(proc, root),
                             [os.path.join(root, "cpu,cpuacct", "system.slice", "naspeed.service",
                                           "cpu.stat")])
            with open(proc, "w", encoding="ascii") as handle:
                handle.write("0::/\n")
            self.assertEqual(found(proc, root), [])

    def test_memory_limit_is_read_from_cgroup_v2_and_v1(self):
        with tempfile.TemporaryDirectory() as root:
            v2_unit = os.path.join(root, "system.slice", "naspeed.service")
            v1_unit = os.path.join(root, "memory", "system.slice", "naspeed.service")
            os.makedirs(v2_unit)
            os.makedirs(v1_unit)
            proc = os.path.join(root, "cgroup")

            with open(proc, "w", encoding="ascii") as handle:
                handle.write("0::/system.slice/naspeed.service\n")
            with open(os.path.join(v2_unit, "memory.max"), "w", encoding="ascii") as handle:
                handle.write("268435456\n")
            self.assertEqual(cpu.memory_limit_bytes(proc, root), 268435456)

            with open(os.path.join(v2_unit, "memory.max"), "w", encoding="ascii") as handle:
                handle.write("max\n")
            with open(os.path.join(root, "system.slice", "memory.max"), "w", encoding="ascii") as handle:
                handle.write("200000000\n")
            self.assertEqual(cpu.memory_limit_bytes(proc, root), 200000000)

            with open(os.path.join(root, "system.slice", "memory.max"), "w", encoding="ascii") as handle:
                handle.write("max\n")
            self.assertIsNone(cpu.memory_limit_bytes(proc, root))

            with open(proc, "w", encoding="ascii") as handle:
                handle.write("5:memory:/system.slice/naspeed.service\n")
            with open(os.path.join(v1_unit, "memory.limit_in_bytes"), "w", encoding="ascii") as handle:
                handle.write("536870912\n")
            self.assertEqual(cpu.memory_limit_bytes(proc, root), 536870912)

            with open(os.path.join(v1_unit, "memory.limit_in_bytes"), "w", encoding="ascii") as handle:
                handle.write("9223372036854771712\n")
            self.assertIsNone(cpu.memory_limit_bytes(proc, root))

            with open(proc, "w", encoding="ascii") as handle:
                handle.write("0::/\n")
            self.assertIsNone(cpu.memory_limit_bytes(proc, root))


class DevModeTests(unittest.TestCase):
    def test_a_fresh_clone_is_a_checkout(self):
        # packaging/ only holds empty folders for now, so a clone does not have it.
        with tempfile.TemporaryDirectory() as root:
            pkg = os.path.join(root, "src", "naspeed")
            os.makedirs(pkg)
            os.makedirs(os.path.join(root, "webui"))
            open(os.path.join(root, "webui", "index.html"), "w").close()
            self.assertEqual(_checkout_root(pkg), root)
            installed = os.path.join(root, "lib", "site-packages", "naspeed")
            os.makedirs(installed)
            self.assertEqual(_checkout_root(installed), "")

    def test_dev_mode_stays_inside_the_checkout(self):
        with tempfile.TemporaryDirectory() as root:
            pkg = os.path.join(root, "src", "naspeed")
            webui = os.path.join(root, "webui")
            os.makedirs(pkg)
            os.makedirs(webui)
            open(os.path.join(webui, "index.html"), "w").close()
            with mock.patch.object(config, "__file__", os.path.join(pkg, "config.py")), \
                    mock.patch.dict(os.environ, {}, clear=True):
                for argv in (["--dev"], ["serve", "--dev"]):
                    with self.subTest(argv=argv):
                        cfg = load_config(build_parser().parse_args(argv))
                        self.assertEqual(cfg.webui_dir, webui)
                        self.assertEqual(cfg.data_dir, os.path.join(root, ".devdata"))
                        self.assertEqual(cfg.log_dir, os.path.join(root, ".devdata", "logs"))
                        self.assertEqual(cfg.http_bind, "127.0.0.1")
                        self.assertEqual(cfg.http_port, config.DEFAULT_DEV_PORT)
                        self.assertEqual(cfg.socket_path, "")
                        self.assertFalse(cfg.platform_auth)

    def test_dev_paths_respect_environment_and_cli_overrides(self):
        env = {"NASPEED_DATA_DIR": "env-data", "NASPEED_WEBUI_DIR": "env-webui"}
        with mock.patch.dict(os.environ, env, clear=True):
            cfg = load_config(build_parser().parse_args(["--dev"]))
            self.assertEqual((cfg.data_dir, cfg.webui_dir), ("env-data", "env-webui"))
            cfg = load_config(build_parser().parse_args([
                "--dev", "--data-dir", "cli-data", "--webui", "cli-webui"]))
            self.assertEqual((cfg.data_dir, cfg.webui_dir), ("cli-data", "cli-webui"))


class CommandLineTests(unittest.TestCase):
    def run_test_command(self, *argv):
        args = build_parser().parse_args(["test"] + list(argv))
        # A stand-in runner: no test traffic, and the test ends as cancelled.
        with mock.patch.object(cli, "TestRunner") as runner_class, \
                mock.patch.object(cli.log, "setup_logging"), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            runner_class.return_value.snapshot.return_value = {
                "status": "cancelled", "phase": "done", "error": {"code": "cancelled", "detail": ""}}
            code = cli.run("test", Config(), args)
        return code, output.getvalue(), runner_class

    def test_mlab_needs_the_privacy_notice(self):
        for flags in ([], ["--json"], ["--list-servers"]):
            with self.subTest(flags=flags):
                code, output, runner_class = self.run_test_command("--provider", "mlab", *flags)
                self.assertEqual(code, 2)
                self.assertIn("--accept-notice", output)
                self.assertIn("public IP address", output)
                self.assertIn("https://www.measurementlab.net/privacy/", output)
                runner_class.assert_not_called()

    def test_cli_lookup_acceptance_only_lists_servers(self):
        with mock.patch.object(cli, "_list_servers", return_value=0) as lookup:
            code, _, runner = self.run_test_command("--provider", "mlab", "--list-servers", "--accept-notice")
        self.assertEqual(code, 0)
        lookup.assert_called_once()
        runner.assert_not_called()

    def test_mlab_with_consent_starts(self):
        code, _output, runner = self.run_test_command("--provider", "mlab", "--accept-notice")
        self.assertEqual(code, 1)
        runner.return_value.start.assert_called_once_with(
            "mlab", "", {"mode": "full", "duration": "standard", "connections": "auto", "ip_version": "auto"})

    def test_cli_mode_flag_forwards_partial_modes(self):
        for mode in ("download", "ping"):
            with self.subTest(mode=mode):
                _code, _output, runner = self.run_test_command("--provider", "cloudflare", "--mode", mode)
                self.assertEqual(runner.return_value.start.call_args[0][2]["mode"], mode)

    def test_providers_without_a_notice_need_no_flag(self):
        for provider in ("cloudflare", "ookla", "librespeed"):
            with self.subTest(provider=provider):
                _code, _output, runner = self.run_test_command("--provider", provider)
                self.assertEqual(runner.return_value.start.call_args[0][0], provider)

    def test_listing_servers_does_not_start_a_test(self):
        with mock.patch.object(cli, "_list_servers", return_value=0) as list_servers:
            code, _output, runner = self.run_test_command("--provider", "ookla", "--list-servers")
        self.assertEqual(code, 0)
        list_servers.assert_called_once()
        runner.assert_not_called()

    def test_list_servers_reports_network_errors(self):
        provider = mock.Mock()
        provider.list_servers.side_effect = netutil.NetError("dns_failed", "example.com")
        args = build_parser().parse_args(["test", "--provider", "ookla", "--list-servers"])
        with contextlib.redirect_stdout(io.StringIO()) as output:
            code = cli._list_servers(provider, args)
        self.assertEqual(code, 1)
        self.assertIn("error: dns_failed: example.com", output.getvalue())


    def test_missing_latency_prints_a_dash(self):
        self.assertEqual(cli._fmt_ms(None), "-")
        self.assertEqual(cli._fmt_ms(12.5), "12.5")


class ProviderFallbackTests(unittest.TestCase):
    def test_cloudflare_falls_back_when_a_lookup_gets_a_malformed_reply(self):
        provider = build_registry()["cloudflare"]
        replies = [http.client.IncompleteRead(b""), (200, b"ip=192.0.2.1\nloc=ZZ\ncolo=ZZZ\n")]

        def fake_get(_endpoint, _path):
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply

        with mock.patch.object(provider, "_get", side_effect=fake_get):
            server, client = provider._describe_connection(None)
        self.assertEqual(server["id"], "ZZZ")
        self.assertEqual(client["ip"], "192.0.2.1")
        with mock.patch.object(provider, "_get", side_effect=http.client.BadStatusLine("")):
            server, client = provider._describe_connection(None)
        self.assertEqual((server["id"], client), ("anycast", {}))

    def test_cloudflare_server_list_reports_an_unreachable_service(self):
        provider = build_registry()["cloudflare"]
        error = netutil.NetError("dns_failed", "speed.cloudflare.com")
        with mock.patch.object(provider, "_endpoint", side_effect=error):
            with self.assertRaises(ProviderError) as caught:
                provider.list_servers(Context())
        self.assertEqual(caught.exception.code, "provider_unavailable")


class PinnedRequestTests(unittest.TestCase):
    def test_pinned_get_sends_our_headers_and_caps_the_body(self):
        seen = {}

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.update(path=self.path, agent=self.headers.get("User-Agent"),
                            accept=self.headers.get("Accept"), host=self.headers.get("Host"))
                body = b"hello world"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            # Pinned to 127.0.0.1 while the Host header keeps the name.
            endpoint = netutil.Endpoint("http", "localhost", port, "127.0.0.1", socket.AF_INET)
            status, body = netutil.pinned_get(endpoint, "/hello?x=1", {"Accept": "text/plain"},
                                              timeout=5.0, limit=5)
        finally:
            thread.join(5)
            server.server_close()
        self.assertEqual((status, body), (200, b"hello"))
        self.assertEqual(seen, {"path": "/hello?x=1", "agent": netutil.USER_AGENT,
                                "accept": "text/plain", "host": "localhost:%d" % port})


class VersionTests(unittest.TestCase):
    def test_version_is_comparable_by_the_app_center_and_the_readme_matches(self):
        # The App Center only offers updates between plain numeric versions of 1 to 3 segments.
        self.assertRegex(__version__, r"^\d+(\.\d+){0,2}$")
        with open(os.path.join(ROOT, "README.md"), encoding="utf-8") as handle:
            readme = handle.read()
        badges = re.findall(r"img\.shields\.io/badge/version-([^-?]+)-", readme)
        self.assertEqual(badges, [__version__ + ("%20beta" if BETA else "")])
        self.assertIn("The current version is **%s**" % __version__, readme)


class TcpInfoAndBloatTests(unittest.TestCase):
    def test_tcpinfo_parse_merge_and_window_summary(self):
        import struct

        def pack_sample(rtt_us, rttvar_us, retrans, bytes_acked, bytes_recv, segs_out, segs_in, min_rtt_us):
            vals_i = [0] * 24
            vals_i[15] = rtt_us
            vals_i[16] = rttvar_us
            vals_i[23] = retrans
            return struct.pack("=8B24I4Q4I", *([0] * 8 + vals_i + [0, 0, bytes_acked, bytes_recv, segs_out, segs_in, 0, min_rtt_us]))

        s1 = tcpinfo.parse(pack_sample(12000, 1500, 1, 1000, 500, 20, 10, 9000))
        s2 = tcpinfo.parse(pack_sample(16000, 2000, 3, 2500, 1100, 50, 20, 11000))
        self.assertEqual((s1["rtt_ms"], s1["retrans"], s1["bytes_acked"], s1["min_rtt_ms"]), (12.0, 1, 1000, 9.0))
        merged = tcpinfo.merge([s1, s2])
        self.assertEqual((merged["retrans"], merged["bytes_acked"], merged["segs_out"], merged["min_rtt_ms"]), (4, 3500, 70, 9.0))
        self.assertEqual(merged["rtt_ms"], 14.0)
        summary = tcpinfo.window_summary(s1, merged)
        self.assertEqual((summary["retrans"], summary["segs_out"], summary["bytes_acked"]), (3, 50, 2500))
        self.assertEqual(summary["retrans_pct"], 6.0)
        self.assertIsNone(tcpinfo.parse(b"short"))

    @unittest.skipUnless(tcpinfo.SUPPORTED, "Linux TCP_INFO required")
    def test_real_linux_socket_tcp_info(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        cli = socket.create_connection(("127.0.0.1", srv.getsockname()[1]))
        conn, _ = srv.accept()
        try:
            cli.sendall(b"hello" * 2048)
            conn.recv(65536)
            snap = tcpinfo.read_socket(cli)
            self.assertIsNotNone(snap)
            self.assertIn("retrans", snap)
            self.assertGreater(snap["segs_out"], 0)
        finally:
            conn.close()
            cli.close()
            srv.close()

    def test_latency_p95_and_bufferbloat_grades(self):
        s = latency.summarize([10.0, 20.0, 30.0, 40.0, 100.0])
        self.assertEqual(s["latency"], 30.0)
        self.assertEqual(s["p95"], 88.0)
        for idle, down, up, expected in (
            (10.0, 13.0, 14.0, "A+"),
            (10.0, 35.0, None, "A"),
            (10.0, 25.0, 65.0, "B"),
            (10.0, 180.0, 50.0, "C"),
            (10.0, 350.0, 100.0, "D"),
            (10.0, 500.0, 20.0, "F"),
        ):
            out = latency.bufferbloat_grade(idle, down, up)
            self.assertEqual(out["grade"], expected)
        self.assertIsNone(latency.bufferbloat_grade(10.0, None, None))


class CustomLibreSpeedAndCompareTests(AppCase):
    def test_custom_servers_and_test_mode_validation(self):
        status, data, _ = self.call("POST", "/api/settings", {
            "test_mode": "download",
            "custom_librespeed_servers": [
                {"name": "My NAS", "server": "https://speed.lan:8443/app", "dlURL": "dl.php"}
            ],
        })
        self.assertEqual(status, 200)
        self.assertEqual(data["test_mode"], "download")
        custom = data["custom_librespeed_servers"]
        self.assertEqual(len(custom), 1)
        self.assertTrue(custom[0]["id"].startswith("custom:"))
        self.assertEqual(custom[0]["dlURL"], "dl.php")

        for bad in (
            [{"name": "", "server": "https://ok.lan"}],
            [{"name": "Creds", "server": "https://user:pass@bad.lan"}],
            [{"name": "BadPath", "server": "https://ok.lan", "dlURL": "https://evil.invalid/dl"}],
        ):
            status, payload, _ = self.call("POST", "/api/settings", {"custom_librespeed_servers": bad})
            self.assertEqual((status, payload["error"]), (400, "invalid_custom_server"))

    def test_librespeed_uses_custom_servers_offline_without_public_catalogue(self):
        provider = LibreSpeed()
        endpoint = netutil.Endpoint("https", "speed.lan", 8443, "192.0.2.10", socket.AF_INET)

        def fake_rank(servers, _targets, _fam):
            for srv in servers:
                srv["latency_ms"] = 2.5
            return servers, {srv["id"]: endpoint for srv in servers}

        ctx = Context(settings={"custom_librespeed_servers": [{
            "id": "custom:lab1", "name": "Lab", "server": "https://speed.lan:8443",
            "dlURL": "garbage.php", "ulURL": "empty.php", "getIpURL": "getIP.php",
        }]})
        with mock.patch("naspeed.providers.librespeed.rank_servers", side_effect=fake_rank), \
                mock.patch.object(provider, "_catalogue", side_effect=ProviderError("provider_unavailable", "offline")), \
                mock.patch.object(provider, "_client", return_value={"ip": "192.0.2.1"}):
            listed = provider.list_servers(ctx)
            self.assertEqual(len(listed), 1)
            self.assertTrue(listed[0]["custom"])
            session = provider.open(ctx, "custom:lab1")
            self.assertEqual(session.endpoint, endpoint)
            self.assertIn("/garbage.php?", session.download_path)

    def test_compare_start_validation_and_mlab_notice(self):
        status, data, _ = self.call("POST", "/api/compare/start", {"providers": ["ookla"]})
        self.assertEqual((status, data["error"]), (400, "bad_request"))

        status, data, _ = self.call("POST", "/api/compare/start", {"providers": ["cloudflare", "mlab"]})
        self.assertEqual((status, data["error"]), (412, "notice_required"))

        status, data, _ = self.call("POST", "/api/compare/start", {
            "providers": ["ookla", "cloudflare", "ookla", "librespeed"]})
        self.assertEqual(status, 200)
        self.assertTrue(data["running"])
        self.assertEqual(self.runner.compared[0][0], ["ookla", "cloudflare", "librespeed"])


class NetInfoAndSourceIpTests(AppCase):
    def test_source_ip_validation_and_family_resolution(self):
        self.assertEqual(netinfo.validate_source_ip(""), ("", 0, None))
        self.assertEqual(netinfo.validate_source_ip("192.168.1.20"), ("192.168.1.20", socket.AF_INET, None))
        self.assertEqual(netinfo.validate_source_ip("2001:db8::5"), ("2001:db8::5", socket.AF_INET6, None))
        for bad in ("not-an-ip", "127.0.0.1", "::1", "0.0.0.0", "fe80::1", "224.0.0.1"):
            ip_val, _fam, err = netinfo.validate_source_ip(bad)
            self.assertIsNone(ip_val)
            self.assertIsNotNone(err)

        self.assertEqual(netutil.effective_ip_version("auto", "192.168.1.20"), "4")
        self.assertEqual(netutil.effective_ip_version("auto", "2001:db8::5"), "6")
        with self.assertRaises(netutil.NetError) as caught:
            netutil.effective_ip_version("6", "192.168.1.20")
        self.assertEqual(caught.exception.code, "source_ip_family")

    def test_sysfs_proc_diagnostics_and_warnings(self):
        with tempfile.TemporaryDirectory() as root:
            sys_net = os.path.join(root, "sys_net")
            for name, props in (
                ("lo", {"operstate": "unknown", "mtu": "65536"}),
                ("eth0", {"operstate": "up", "carrier": "1", "speed": "100", "duplex": "full", "mtu": "1500"}),
                ("eth1", {"operstate": "up", "carrier": "1", "speed": "1000", "duplex": "half", "mtu": "9000"}),
            ):
                os.makedirs(os.path.join(sys_net, name))
                for key, val in props.items():
                    with open(os.path.join(sys_net, name, key), "w", encoding="ascii") as fh:
                        fh.write(val + "\n")

            proc_route = os.path.join(root, "route")
            with open(proc_route, "w", encoding="ascii") as fh:
                fh.write("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n")
                fh.write("eth0\t00000000\t0101A8C0\t0003\t0\t0\t10\t00000000\t0\t0\t0\n")

            proc_dev = os.path.join(root, "dev")
            dev_tpl = (
                "Inter-|   Receive |  Transmit\n"
                " face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n"
                "  eth0: 1000 10 %d %d 0 0 0 0 2000 20 0 0 0 0 0 0\n"
                "  eth1: 500 5 0 0 0 0 0 0 500 5 0 0 0 0 0 0\n"
            )
            with open(proc_dev, "w", encoding="ascii") as fh:
                fh.write(dev_tpl % (1, 0))

            addrs = {"eth0": ["192.168.1.50", "127.0.0.1", "fe80::1"], "eth1": ["10.0.0.2"]}
            ifaces = netinfo.list_interfaces(sys_net=sys_net, proc_route=proc_route,
                                             proc_net_dev=proc_dev, addrs=addrs)
            self.assertEqual([i["name"] for i in ifaces], ["eth0", "eth1"])
            self.assertTrue(ifaces[0]["is_default"])
            self.assertEqual(ifaces[0]["ipv4"], ["192.168.1.50"])
            self.assertEqual(ifaces[0]["ipv6"], [])
            self.assertEqual(ifaces[0]["warnings"], ["nic_100m"])
            self.assertEqual(ifaces[1]["warnings"], ["nic_half_duplex"])

            picked = netinfo.find_interface("10.0.0.2", interfaces=ifaces)
            self.assertEqual(picked["name"], "eth1")

            start_ctr = netinfo.snapshot_counters("eth0", proc_net_dev=proc_dev)
            with open(proc_dev, "w", encoding="ascii") as fh:
                fh.write(dev_tpl % (3, 1))
            end_ctr = netinfo.snapshot_counters("eth0", proc_net_dev=proc_dev)
            summary = netinfo.summarize_test(ifaces[0], start_ctr, end_ctr, down_mbps=94.0, up_mbps=80.0,
                                             source_ip="192.168.1.50")
            self.assertEqual((summary["errors_delta"], summary["dropped_delta"]), (2, 1))
            self.assertEqual(summary["source_ip"], "192.168.1.50")
            self.assertEqual(set(summary["warnings"]), {"nic_100m", "nic_link_cap", "nic_errors"})

    def test_network_api_and_cli_source_ip(self):
        fake_ifaces = [{"name": "eth0", "operstate": "up", "speed_mbps": 2500, "duplex": "full",
                        "mtu": 1500, "is_default": True, "ipv4": ["192.168.1.50"], "ipv6": [],
                        "counters": {"rx_errors": 0, "tx_errors": 0, "rx_dropped": 0, "tx_dropped": 0},
                        "warnings": []}]
        with mock.patch("naspeed.engine.netinfo.list_interfaces", return_value=fake_ifaces):
            status, data, _ = self.call("GET", "/api/network")
        self.assertEqual(status, 200)
        self.assertEqual(data["interfaces"], fake_ifaces)

        status, err, _ = self.call("POST", "/api/settings", {"source_ip": "127.0.0.1"})
        self.assertEqual((status, err["error"]), (400, "invalid_source_ip"))
        status, ok, _ = self.call("POST", "/api/settings", {"source_ip": "192.168.1.50"})
        self.assertEqual((status, ok["source_ip"]), (200, "192.168.1.50"))

        parser = build_parser()
        with mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(cli.run("test", Config(), parser.parse_args(["test", "--source-ip", "127.0.0.1"])), 2)
            self.assertEqual(cli.run("test", Config(), parser.parse_args(["test", "--source-ip", "192.0.2.5", "--ip-version", "6"])), 2)

        fake_runner = FakeRunner()
        fake_runner.snapshot = lambda: {"status": "done", "phase": "done", "result": {
            "ping": {"latency": 5, "p95": 6, "low": 4, "high": 7, "jitter": 0.5},
            "download": {"mbps": 900, "peak_mbps": 950, "streams": 4, "measured_bytes": 1e6,
                         "seconds": 1.0, "latency": 8, "errors": 0},
            "upload": None,
            "nic": {"name": "eth0", "speed_mbps": 2500, "duplex": "full", "warnings": []},
            "sla": {"status": "ok", "breaches": []},
        }}
        args = parser.parse_args(["test", "--provider", "cloudflare", "--source-ip", "192.0.2.5", "--json"])
        with mock.patch("naspeed.cli.TestRunner", return_value=fake_runner), \
                mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(cli.run("test", Config(), args), 0)
        self.assertEqual(fake_runner.started[0][2]["source_ip"], "192.0.2.5")

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux netinfo required")
    def test_real_linux_list_interfaces(self):
        ifaces = netinfo.list_interfaces()
        self.assertIsInstance(ifaces, list)
        for iface in ifaces:
            for key in ("name", "operstate", "ipv4", "ipv6", "counters", "warnings"):
                self.assertIn(key, iface)


class SlaAndWebhookTests(AppCase):
    def test_sla_evaluation_and_partial_mode(self):
        settings = {"sla_download_mbps": 1000, "sla_upload_mbps": 500, "sla_max_ping_ms": 20, "sla_warn_pct": 80}
        res_ok = {"download": {"mbps": 850.0}, "upload": {"mbps": 450.0}, "ping": {"latency": 12.0}}
        out_ok = sla.evaluate(res_ok, settings)
        self.assertEqual((out_ok["status"], out_ok["download_pct"], out_ok["upload_pct"], out_ok["breaches"]),
                         ("ok", 85.0, 90.0, []))

        res_bad = {"download": {"mbps": 750.0}, "upload": {"mbps": 420.0}, "ping": {"latency": 35.0}}
        out_bad = sla.evaluate(res_bad, settings)
        self.assertEqual((out_bad["status"], out_bad["breaches"]), ("below", ["download", "ping"]))

        # Partial ping-only test without latency SLA must not trigger a false breach.
        self.assertIsNone(sla.evaluate({"download": None, "upload": None, "ping": {"latency": 12.0}},
                                       {"sla_download_mbps": 1000, "sla_upload_mbps": 500, "sla_max_ping_ms": 0}))

    def test_webhook_validation_masking_and_formats(self):
        self.assertEqual(sla.validate_webhook_url(""), ("", None))
        cleaned, err = sla.validate_webhook_url("http://192.168.1.20:8123/api/webhook/secret")
        self.assertEqual((cleaned, err), ("http://192.168.1.20:8123/api/webhook/secret", None))
        self.assertEqual(sla.mask_url("https://hooks.example.com/services/secret?tok=1"),
                         "https://hooks.example.com/...")
        for bad in ("http://localhost/hook", "http://127.0.0.1:8080/h", "https://u:p@example.com/h", "ftp://example.com/h"):
            url_val, err_msg = sla.validate_webhook_url(bad)
            self.assertIsNone(url_val)
            self.assertIsNotNone(err_msg)

        sample_res = {"ts": 100, "provider": "cloudflare", "provider_name": "Cloudflare",
                      "download": {"mbps": 700, "bytes": 1000}, "upload": {"mbps": 400, "bytes": 500},
                      "ping": {"latency": 15}, "sla": {"status": "below", "breaches": ["download"]}}
        for fmt in ("generic", "discord", "slack", "ntfy", "gotify", "telegram"):
            body, headers = sla.format_payload(sample_res, fmt, event="result")
            self.assertTrue(len(body) > 0)
            if fmt == "generic":
                self.assertEqual(json.loads(body.decode("utf-8"))["event"], "result")
            elif fmt == "discord":
                self.assertIn("content", json.loads(body.decode("utf-8")))
            elif fmt == "slack":
                self.assertIn("text", json.loads(body.decode("utf-8")))
            elif fmt == "ntfy":
                self.assertEqual(headers["Priority"], "high")
            elif fmt == "gotify":
                parsed = json.loads(body.decode("utf-8"))
                self.assertTrue("title" in parsed and "message" in parsed and parsed["priority"] >= 5)
            elif fmt == "telegram":
                parsed = json.loads(body.decode("utf-8"))
                self.assertTrue("text" in parsed and parsed["disable_web_page_preview"] is True)
                status_cfg, cfg_res, _ = self.call("POST", "/api/settings", {"webhook_format": "telegram"})
                self.assertEqual((status_cfg, cfg_res["webhook_format"]), (200, "telegram"))

    def test_webhook_live_delivery_and_redirect_rejection(self):
        received = []

        class HookHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                if self.path == "/redir":
                    self.send_response(302)
                    self.send_header("Location", "/ok")
                    self.end_headers()
                    return
                received.append((self.path, body.decode("utf-8")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), HookHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            body, hdrs = sla.format_payload({}, "generic", event="test")
            ok_res = sla.send_webhook("http://127.0.0.1:%d/ok" % port, body, hdrs, allow_loopback=True)
            self.assertEqual((ok_res["ok"], ok_res["status"]), (True, 200))
            redir_res = sla.send_webhook("http://127.0.0.1:%d/redir" % port, body, hdrs, allow_loopback=True)
            self.assertEqual((redir_res["ok"], redir_res["status"]), (False, 302))
            self.assertEqual(len(received), 1)
            self.assertEqual(json.loads(received[0][1])["event"], "test")
        finally:
            server.shutdown()
            thread.join(2)
            server.server_close()

        status, bad, _ = self.call("POST", "/api/webhook/test", {"webhook_url": "http://127.0.0.1/hook"})
        self.assertEqual((status, bad["error"]), (400, "invalid_webhook_url"))
        with mock.patch("naspeed.engine.sla.send_webhook", return_value={"ok": True, "status": 204, "error": ""}) as send_mock:
            status, sent, _ = self.call("POST", "/api/webhook/test", {
                "webhook_url": "https://hooks.example.com/123", "webhook_format": "discord"
            })
        self.assertEqual((status, sent["ok"], sent["status"]), (200, True, 204))
        send_mock.assert_called_once()


class SchedulerTests(AppCase):
    def test_is_nas_busy_cpu_net_and_idle(self):
        with tempfile.TemporaryDirectory() as folder:
            stat1 = os.path.join(folder, "s1")
            stat2 = os.path.join(folder, "s2")
            dev1 = os.path.join(folder, "d1")
            dev2 = os.path.join(folder, "d2")
            with open(stat1, "w", encoding="ascii") as fh:
                fh.write("cpu  100 0 0 900 0 0 0 0 0 0\n")
            with open(stat2, "w", encoding="ascii") as fh:
                fh.write("cpu  190 0 0 910 0 0 0 0 0 0\n")
            with open(dev1, "w", encoding="ascii") as fh:
                fh.write("Inter-|\n face |\n  eth0: 1000 1 0 0 0 0 0 0 1000 1 0 0 0 0 0 0\n")
            with open(dev2, "w", encoding="ascii") as fh:
                fh.write("Inter-|\n face |\n  eth0: 2001000 100 0 0 0 0 0 0 1000 1 0 0 0 0 0 0\n")
            c1 = cpu.sample(stat1, [])
            c2 = cpu.sample(stat2, [])
            c2.time = c1.time + 1.0
            n1 = netinfo.read_dev_counters(dev1)
            n2 = netinfo.read_dev_counters(dev2)
            n_idle = dict(n1)

        with mock.patch("naspeed.engine.cpu.sample", side_effect=[c1, c2]), \
                mock.patch("naspeed.engine.netinfo.read_dev_counters", side_effect=[n1, n_idle]):
            self.assertEqual(scheduler.is_nas_busy(sample_seconds=0), (True, "cpu_busy"))

        c_idle2 = cpu.Sample({"cpu": (c1.cpus["cpu"][0] + 1, c1.cpus["cpu"][1] + 100)}, None)
        c_idle2.time = c1.time + 1.0
        with mock.patch("naspeed.engine.cpu.sample", side_effect=[c1, c_idle2]), \
                mock.patch("naspeed.engine.netinfo.read_dev_counters", side_effect=[n1, n2]):
            self.assertEqual(scheduler.is_nas_busy(sample_seconds=0), (True, "net_busy"))

        with mock.patch("naspeed.engine.cpu.sample", side_effect=[c1, c_idle2]), \
                mock.patch("naspeed.engine.netinfo.read_dev_counters", side_effect=[n1, n_idle]):
            self.assertEqual(scheduler.is_nas_busy(sample_seconds=0), (False, ""))

    def test_scheduler_guards_budget_notice_busy_and_launch(self):
        # API blocks enabling schedule on unaccepted M-Lab notice.
        status, err, _ = self.call("POST", "/api/settings", {
            "schedule_enabled": True, "schedule_provider": "mlab"
        })
        self.assertEqual((status, err["error"], err["notice"]), (412, "notice_required", "mlab_privacy"))

        now_val = [1_700_000_000.0]
        busy_val = [(False, "")]
        sched = scheduler.Scheduler(
            self.cfg, self.store, self.runner, self.app.registry,
            busy_check=lambda: busy_val[0], now_fn=lambda: now_val[0],
        )
        self.app.scheduler = sched
        self.assertEqual(sched.run_once(), "disabled")

        status, _, _ = self.call("POST", "/api/settings", {
            "schedule_enabled": True, "schedule_provider": "cloudflare",
            "schedule_interval_hours": 1, "schedule_monthly_budget_gb": 1,
        })
        self.assertEqual(status, 200)
        self.assertEqual(sched.run_once(), "waiting")

        # Advance past grace period while NAS busy -> defer.
        now_val[0] += scheduler.INITIAL_GRACE + 1
        busy_val[0] = (True, "cpu_busy")
        self.assertEqual(sched.run_once(), "deferred")
        self.assertEqual((sched.status()["last_status"], sched.status()["last_reason"]), ("deferred", "cpu_busy"))

        # Running test -> defer.
        busy_val[0] = (False, "")
        self.runner.busy = True
        now_val[0] += scheduler.DEFER_SECONDS + 1
        self.assertEqual(sched.run_once(), "deferred")
        self.assertEqual(sched.status()["last_reason"], "test_running")
        self.runner.busy = False

        # Exceeded monthly budget -> skip.
        self.store.add_result({"id": "b1", "ts": int(now_val[0]), "download": {"bytes": 1_500_000_000}})
        now_val[0] += scheduler.DEFER_SECONDS + 1
        self.assertEqual(sched.run_once(), "skipped")
        self.assertEqual(sched.status()["last_reason"], "budget_exceeded")

        # Increase budget + bind specific schedule_server -> launches test with server_id.
        status_srv, updated_cfg, _ = self.call("POST", "/api/settings", {
            "schedule_monthly_budget_gb": 100, "schedule_server": "12345"
        })
        self.assertEqual((status_srv, updated_cfg["schedule_server"]), (200, "12345"))
        now_val[0] += scheduler.INITIAL_GRACE + 1
        self.assertEqual(sched.run_once(), "started")
        self.assertFalse(self.runner.watched)
        self.assertEqual(self.runner.trigger, "scheduled")
        self.assertEqual(self.runner.started[-1][0], "cloudflare")
        self.assertEqual(self.runner.started[-1][1], "12345")
        status, info, _ = self.call("GET", "/api/schedule")
        self.assertEqual((status, info["enabled"], info["last_status"]), (200, True, "started"))


class LanEndpointsTests(AppCase):
    def test_lan_ping_down_up_and_pre_body_auth(self):
        status, _, _ = self.call("GET", "/api/lan/ping", headers={})
        self.assertEqual(status, 401)
        status, ping, _ = self.call("GET", "/api/lan/ping")
        self.assertEqual(status, 200)
        self.assertTrue(ping["ok"] and isinstance(ping["ts"], (int, float)))

        status, _, resp = self.call("GET", "/api/lan/down", query={"size": "65536"})
        self.assertEqual(status, 200)
        self.assertEqual(resp.content_type, "application/octet-stream")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")
        self.assertEqual(resp.headers.get("Content-Encoding"), "identity")
        total_bytes = sum(len(c) for c in resp.body) if isinstance(resp.body, (list, tuple)) else len(resp.body)
        self.assertEqual(total_bytes, 65536)

        for bad_size in ("10", "99999999", "abc"):
            st, err, _ = self.call("GET", "/api/lan/down", query={"size": bad_size})
            self.assertEqual((st, err["error"]), (400, "bad_request"))

        pre_denied = self.app.check_pre_body("POST", "/api/lan/up", email.message.Message(), "unix", "")
        self.assertIsNotNone(pre_denied)
        self.assertEqual(pre_denied.status, 401)

        server = httpd.tcp_server("127.0.0.1", 0, self.app, max_workers=4)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            try:
                conn.request("GET", "/api/lan/down?size=65536", headers=SESSION)
                down_res = conn.getresponse()
                down_body = down_res.read()
                self.assertEqual((down_res.status, len(down_body)), (200, 65536))
                self.assertEqual(down_res.getheader("Cache-Control"), "no-store")

                payload = b"z" * (4 * 1024 * 1024)
                up_headers = {**SESSION, "X-Requested-With": "NASpeed", "Content-Type": "application/octet-stream"}
                conn.request("POST", "/api/lan/up", body=payload, headers=up_headers)
                up_res = conn.getresponse()
                up_json = json.loads(up_res.read().decode("utf-8"))
                self.assertEqual((up_res.status, up_json["ok"], up_json["bytes"]), (200, True, len(payload)))
            finally:
                conn.close()

            # Oversized upload rejected cleanly with 413 without buffering full body.
            def recv_all(s):
                chunks = []
                while True:
                    part = s.recv(4096)
                    if not part:
                        break
                    chunks.append(part)
                return b"".join(chunks)

            with socket.create_connection(("127.0.0.1", port), timeout=5.0) as sock:
                req = (
                    "POST /api/lan/up HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                    "X-Requested-With: NASpeed\r\n"
                    "X-Csrf-Token: tok123\r\nCookie: %s\r\n"
                    "Content-Length: 17000000\r\n\r\n" % SESSION["Cookie"]
                ).encode("ascii")
                sock.sendall(req)
                raw = recv_all(sock)
                self.assertIn(b"413", raw.splitlines()[0])
                self.assertIn(b"body_too_large", raw)

            # Missing CSRF header on TCP POST rejected at check_pre_body with 403 before reading body.
            with socket.create_connection(("127.0.0.1", port), timeout=5.0) as sock:
                req = (
                    "POST /api/lan/up HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                    "Content-Length: 4194304\r\n\r\n"
                ).encode("ascii")
                sock.sendall(req)
                raw = recv_all(sock)
                self.assertIn(b"403", raw.splitlines()[0])
        finally:
            server.shutdown()
            thread.join(2)
            server.server_close()


class HistoryNotesAndImportTests(AppCase):
    def test_history_note_persistence_validation_and_limits(self):
        self.store.add_result({
            "id": "n1", "ts": 1000, "provider": "cloudflare", "provider_name": "Cloudflare",
            "download": {"mbps": 500}, "upload": {"mbps": 300}, "ping": {"latency": 10},
        })
        long_note = "  " + ("x" * 200) + "\r\nline2  "
        status, res, _ = self.call("POST", "/api/history/note", {"id": "n1", "note": long_note})
        self.assertEqual(status, 200)
        self.assertEqual(len(res["item"]["note"]), 140)
        self.assertNotIn("\n", res["item"]["note"])

        st, summary, _ = self.call("GET", "/api/history", query={"summary": "1"})
        self.assertEqual(st, 200)
        self.assertEqual(len(summary["items"][0]["note"]), 140)

        st, cleared, _ = self.call("POST", "/api/history/note", {"id": "n1", "note": "   "})
        self.assertEqual(st, 200)
        self.assertNotIn("note", cleared["item"])

        self.assertEqual(self.call("POST", "/api/history/note", {"id": "missing", "note": "hi"})[0], 404)
        self.assertEqual(self.call("POST", "/api/history/note", {"id": "n1", "note": 123})[0], 400)

    def test_history_import_merge_replace_and_large_tcp_backup(self):
        self.store.add_result({"id": "orig", "ts": 100, "provider": "cloudflare", "download": {"mbps": 100}})
        imported_items = [
            {"id": "orig", "ts": 999, "provider": "ookla", "download": {"mbps": 999}},
            {"id": "imp1", "ts": 200, "provider": "librespeed", "download": {"mbps": 250}, "note": "migrated"},
            "bad-entry",
        ]
        st, merged, _ = self.call("POST", "/api/history/import", {"items": imported_items, "mode": "merge"})
        self.assertEqual((st, merged["imported"], merged["total"]), (200, 1, 2))
        _, hist_after, _ = self.call("GET", "/api/history", query={"summary": "1"})
        ids = [item["id"] for item in hist_after["items"]]
        self.assertEqual(ids, ["imp1", "orig"])

        self.assertEqual(self.call("POST", "/api/history/import", {"items": [], "mode": "bogus"})[0], 400)

        st, replaced, _ = self.call("POST", "/api/history/import", {
            "items": [{"id": "rep1", "ts": 500, "provider": "cloudflare", "download": {"mbps": 888}}],
            "mode": "replace",
        })
        self.assertEqual((st, replaced["imported"], replaced["total"]), (200, 1, 1))

        # Large >75 KiB backup accepted via /api/history/import over real TCP server.
        big_items = [
            {"id": "bulk_%d" % i, "ts": 1000 + i, "provider": "cloudflare",
             "download": {"mbps": 500, "bytes": 1000}, "note": "b" * 120,
             "server": {"name": "Edge " + ("S" * 180)}}
            for i in range(250)
        ]
        raw_json = json.dumps({"items": big_items, "mode": "merge"}).encode("utf-8")
        self.assertGreater(len(raw_json), 75_000)

        server = httpd.tcp_server("127.0.0.1", 0, self.app, max_workers=4)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            try:
                conn.request("POST", "/api/history/import", body=raw_json,
                             headers={**SESSION, "X-Requested-With": "NASpeed", "Content-Type": "application/json"})
                resp = conn.getresponse()
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual((resp.status, data["imported"], data["total"]), (200, 250, 251))
            finally:
                conn.close()
        finally:
            server.shutdown()
            thread.join(2)
            server.server_close()


class OptimizationAndRaceTests(AppCase):
    def test_librespeed_open_preserves_source_ip_on_endpoint(self):
        provider = LibreSpeed()
        src = "192.0.2.55"
        ctx = Context(ip_version="4", source_ip=src, settings={
            "custom_librespeed_servers": [{
                "id": "custom:lab", "name": "Lab", "server": "https://speed.lan:8443",
                "dlURL": "dl.php", "ulURL": "ul.php", "getIpURL": "ip.php",
            }],
        })
        pinned = netutil.Endpoint("https", "speed.lan", 8443, "192.0.2.10", socket.AF_INET, src)

        def fake_rank(servers, _targets, _fam, source_ip=""):
            self.assertEqual(source_ip, src)
            for srv in servers:
                srv["latency_ms"] = 1.5
            return servers, {srv["id"]: pinned for srv in servers}

        with mock.patch("naspeed.providers.librespeed.rank_servers", side_effect=fake_rank), \
                mock.patch("naspeed.engine.netutil.pin_endpoint", side_effect=AssertionError("unexpected re-pin")), \
                mock.patch.object(provider, "_client", return_value={"ip": src}):
            session = provider.open(ctx, "custom:lab")
        self.assertEqual(session.endpoint.source_ip, src)

        # If cached endpoint lacked source_ip or family differed, ensure_family passes source_ip.
        unpinned_src = netutil.Endpoint("https", "speed.lan", 8443, "192.0.2.10", socket.AF_INET, "")
        with mock.patch("naspeed.engine.netutil.pin_endpoint", return_value=pinned) as repin_mock, \
                mock.patch.object(provider, "_custom_catalogue", return_value=(
                    [{"id": "custom:lab", "name": "Lab", "host": "speed.lan", "latency_ms": 1.5}],
                    {"custom:lab": unpinned_src},
                    {"custom:lab": {"dl": "https://speed.lan:8443/dl.php", "ul": "https://speed.lan:8443/ul.php", "ip": ""}},
                )), \
                mock.patch.object(provider, "_client", return_value={}):
            session2 = provider.open(ctx, "custom:lab")
        repin_mock.assert_called_once()
        self.assertEqual(repin_mock.call_args.kwargs.get("source_ip"), src)
        self.assertEqual(session2.endpoint.source_ip, src)

    def test_note_updates_revision_and_monthly_cache_stays_consistent(self):
        now_ts = int(time.time())
        lt = time.localtime(now_ts)
        ym = (lt.tm_year, lt.tm_mon)
        self.store.add_result({
            "id": "m1", "ts": now_ts, "provider": "cloudflare",
            "download": {"mbps": 500, "bytes": 1_200_000},
            "upload": {"mbps": 200, "bytes": 800_000},
        })
        self.assertEqual(self.store.monthly_bytes(ym), 2_000_000)
        self.assertEqual(self.store.monthly_bytes(ym), 2_000_000)

        rev_before = self.call("GET", "/api/history", query={"summary": "1"})[1]["revision"]
        status, note_res, _ = self.call("POST", "/api/history/note", {"id": "m1", "note": "ñóté 1"})
        self.assertEqual(status, 200)
        self.assertNotEqual(note_res["revision"], rev_before)
        self.assertEqual(self.call("GET", "/api/history", query={"summary": "1"})[1]["revision"], note_res["revision"])

        self.store.add_result({
            "id": "m2", "ts": now_ts, "provider": "cloudflare",
            "download": {"mbps": 500, "bytes": 500_000},
        })
        self.assertEqual(self.store.monthly_bytes(ym), 2_500_000)
        self.assertTrue(self.store.delete_result("m1"))
        self.assertEqual(self.store.monthly_bytes(ym), 500_000)
        self.assertTrue(self.store.clear_history())
        self.assertEqual(self.store.monthly_bytes(ym), 0)

    def test_scheduler_disable_during_busy_check_and_loop_wakeup(self):
        now_val = [1_700_000_000.0]
        self.call("POST", "/api/settings", {
            "schedule_enabled": True, "schedule_provider": "cloudflare", "schedule_interval_hours": 1
        })

        def disable_during_check():
            self.call("POST", "/api/settings", {"schedule_enabled": False})
            sched.notify_settings_changed()
            return False, ""

        sched = scheduler.Scheduler(
            self.cfg, self.store, self.runner, self.app.registry,
            busy_check=disable_during_check, now_fn=lambda: now_val[0],
        )
        self.assertEqual(sched.run_once(), "waiting")
        now_val[0] += scheduler.INITIAL_GRACE + 1
        self.assertEqual(sched.run_once(), "disabled")
        self.assertEqual(self.runner.started, [])
        self.assertIsNone(sched.status()["next_run_ts"])

        # notify_settings_changed() arriving mid-run_once must wake _loop immediately.
        self.call("POST", "/api/settings", {"schedule_enabled": True, "schedule_provider": "cloudflare"})
        now_val[0] += scheduler.INITIAL_GRACE + 5
        tick_count = [0]
        run_count = [0]
        in_busy = threading.Event()
        release_busy = threading.Event()
        second_tick = threading.Event()

        def slow_busy():
            tick_count[0] += 1
            if tick_count[0] == 1:
                in_busy.set()
                release_busy.wait(2.0)
            return True, "cpu_busy"

        sched2 = scheduler.Scheduler(
            self.cfg, self.store, self.runner, self.app.registry,
            tick_interval=10.0, busy_check=slow_busy, now_fn=lambda: now_val[0],
        )
        orig_run_once = sched2.run_once

        def counted_run_once():
            res = orig_run_once()
            run_count[0] += 1
            if run_count[0] >= 2:
                second_tick.set()
            return res

        sched2.run_once = counted_run_once
        with sched2._lock:
            sched2._next_run_ts = int(now_val[0] - 1)
        sched2.start()
        try:
            self.assertTrue(in_busy.wait(2.0))
            sched2.notify_settings_changed()
            release_busy.set()
            self.assertTrue(second_tick.wait(2.0))
        finally:
            release_busy.set()
            sched2.stop(timeout=2.0)

    def test_runner_compare_recovers_if_get_settings_fails(self):
        runner = TestRunner(self.cfg, self.store, self.app.registry)
        real_get = self.store.get_settings
        calls = [0]

        def flaky_get():
            calls[0] += 1
            if calls[0] >= 2:
                raise StorageError("disk failure")
            return real_get()

        with mock.patch.object(self.store, "get_settings", side_effect=flaky_get):
            runner.start_compare(["cloudflare", "librespeed"])
            deadline = time.monotonic() + 3.0
            while runner.running() and time.monotonic() < deadline:
                time.sleep(0.02)
        snap = runner.snapshot()
        self.assertFalse(runner.running())
        self.assertEqual(snap["status"], "error")
        self.assertEqual(snap["error"]["code"], "internal_error")
        self.assertTrue(snap["compare"]["done"])

    def test_sla_webhook_single_resolve_and_bounded_dispatch(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        real_resolve = netutil.resolve
        try:
            body, hdrs = sla.format_payload({}, "generic", event="test")
            with mock.patch("naspeed.engine.netutil.resolve",
                            side_effect=lambda *a, **kw: real_resolve("127.0.0.1", port, "4")) as res_mock:
                out = sla.send_webhook("http://hook.invalid:%d/post" % port, body, hdrs, allow_loopback=True)
            self.assertEqual((out["ok"], out["status"]), (True, 200))
            self.assertEqual(res_mock.call_count, 1)
        finally:
            server.shutdown()
            thread.join(2)
            server.server_close()

        gate = threading.Event()
        entered = threading.Event()
        started_count = [0]
        count_lock = threading.Lock()

        def blocking_send(*_args, **_kwargs):
            with count_lock:
                started_count[0] += 1
                if started_count[0] >= 4:
                    entered.set()
            gate.wait(2.0)
            return {"ok": True, "status": 200, "error": ""}

        settings = {"webhook_enabled": True, "webhook_url": "https://hooks.example.com/1", "webhook_on": "always"}
        try:
            with mock.patch("naspeed.engine.sla.send_webhook", side_effect=blocking_send):
                threads = [sla.dispatch_async({}, settings, event="result") for _ in range(4)]
                self.assertTrue(all(t is not None for t in threads))
                self.assertTrue(entered.wait(2.0))
                dropped = sla.dispatch_async({}, settings, event="result")
                self.assertIsNone(dropped)
                gate.set()
                for th in threads:
                    th.join(2.0)
                sixth = sla.dispatch_async({}, settings, event="result")
                self.assertIsNotNone(sixth)
                sixth.join(2.0)
        finally:
            gate.set()

    def test_lan_slots_enforced_around_http_transfer_lifecycle(self):
        server = httpd.tcp_server("127.0.0.1", 0, self.app, max_workers=4)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        acquired = 0
        try:
            while self.app._lan_slots.acquire(blocking=False):
                acquired += 1
            self.assertEqual(acquired, 8)

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            try:
                # TCP auth/CSRF rejection runs before slot acquisition -> 403 rather than 503.
                conn.request("POST", "/api/lan/up", body=b"test",
                             headers={"Host": "127.0.0.1:%d" % port, "Content-Type": "application/octet-stream"})
                r_unauth = conn.getresponse()
                r_unauth.read()
                self.assertEqual(r_unauth.status, 403)

                # Unix socket auth check inside acquire_request_slot rejects before taking a slot -> 401.
                msg = email.message.Message()
                msg["Host"] = "localhost"
                denied, rel = self.app.acquire_request_slot("GET", "/api/lan/down", msg, "unix", "")
                self.assertIsNotNone(denied)
                self.assertIsNone(rel)
                self.assertEqual(denied.status, 401)

                conn.request("GET", "/api/lan/down?size=65536", headers={"Host": "127.0.0.1:%d" % port})
                r_busy = conn.getresponse()
                err_body = json.loads(r_busy.read().decode("utf-8"))
                self.assertEqual((r_busy.status, err_body["error"]), (503, "busy"))

                # Free one slot -> download succeeds and returns the slot afterward.
                self.app._lan_slots.release()
                acquired -= 1
                conn.request("GET", "/api/lan/down?size=65536", headers={"Host": "127.0.0.1:%d" % port})
                r_ok = conn.getresponse()
                payload = r_ok.read()
                self.assertEqual((r_ok.status, len(payload)), (200, 65536))
                self.assertTrue(self.app._lan_slots.acquire(timeout=2.0))
                acquired += 1
            finally:
                conn.close()
        finally:
            while acquired > 0:
                self.app._lan_slots.release()
                acquired -= 1
            server.shutdown()
            thread.join(2)
            server.server_close()

    def test_netutil_openers_are_thread_safe_and_bounded(self):
        orig_opener = netutil._opener
        orig_bound = dict(netutil._bound_openers)
        try:
            netutil._opener = None
            netutil._bound_openers.clear()
            ctrl = netutil._control_opener()
            self.assertIsNotNone(ctrl)
            op1 = netutil._bound_opener("192.0.2.10")
            op2 = netutil._bound_opener("192.0.2.10")
            self.assertIs(op1, op2)
            for idx in range(10):
                netutil._bound_opener("192.0.2.%d" % (20 + idx))
            self.assertLessEqual(len(netutil._bound_openers), 8)
        finally:
            netutil._opener = orig_opener
            netutil._bound_openers.clear()
            netutil._bound_openers.update(orig_bound)

    def test_rework_134_ipv4_mapped_guards_scheduler_scope_and_http_hygiene(self):
        # 1. IPv4-mapped IPv6 loopback/unspecified/multicast rejected by sla and netinfo.
        self.assertTrue(sla._is_forbidden_ip("::ffff:127.0.0.1"))
        self.assertTrue(sla._is_forbidden_ip("::ffff:0.0.0.0"))
        self.assertTrue(sla._is_forbidden_ip("::ffff:224.0.0.1"))
        url_val, url_err = sla.validate_webhook_url("http://[::ffff:127.0.0.1]/hook")
        self.assertIsNone(url_val)
        self.assertIsNotNone(url_err)
        for bad_src in ("::ffff:127.0.0.1", "::ffff:0.0.0.0", "::ffff:224.0.0.1"):
            ip_val, _fam, err = netinfo.validate_source_ip(bad_src)
            self.assertIsNone(ip_val)
            self.assertIsNotNone(err)
        self.assertIsNone(netinfo._filter_usable_ip(socket.AF_INET6, "::ffff:127.0.0.1"))

        # send_webhook forwards source_ip onto the pinned Endpoint.
        seen_endpoints = []

        class FakeConn:
            def __init__(self, endpoint, timeout=10.0, verify=True):
                seen_endpoints.append(endpoint)

            def connect(self):
                pass

            def request(self, *_args, **_kwargs):
                pass

            def getresponse(self):
                return mock.Mock(status=204, read=lambda _n: b"")

            def close(self):
                pass

        with mock.patch("naspeed.engine.netutil.resolve", return_value=[(socket.AF_INET, "203.0.113.10")]), \
                mock.patch("naspeed.engine.netutil.PinnedHTTPConnection", FakeConn):
            body, hdrs = sla.format_payload({}, "generic", event="test")
            out = sla.send_webhook("https://hooks.example.com/1", body, hdrs, source_ip="192.0.2.44")
        self.assertTrue(out["ok"])
        self.assertEqual(seen_endpoints[0].source_ip, "192.0.2.44")

        # 2. Unrelated settings do not reset scheduler next_run_ts or deferred_count.
        now_val = [1_700_000_000.0]
        self.call("POST", "/api/settings", {
            "schedule_enabled": True, "schedule_provider": "cloudflare", "schedule_interval_hours": 6,
        })
        sched = scheduler.Scheduler(
            self.cfg, self.store, self.runner, self.app.registry,
            busy_check=lambda: (True, "cpu_busy"), now_fn=lambda: now_val[0],
        )
        self.app.scheduler = sched
        now_val[0] += scheduler.INITIAL_GRACE + 1
        self.assertEqual(sched.run_once(), "deferred")
        deferred_next = sched.status()["next_run_ts"]
        deferred_count = sched.status()["deferred_count"]
        self.assertEqual(deferred_count, 1)

        st_lang, _, _ = self.call("POST", "/api/settings", {"language": "es", "sla_download_mbps": 500})
        self.assertEqual(st_lang, 200)
        self.assertEqual(sched.status()["next_run_ts"], deferred_next)
        self.assertEqual(sched.status()["deferred_count"], deferred_count)

        # Changing a schedule setting still recomputes next_run_ts.
        st_int, _, _ = self.call("POST", "/api/settings", {"schedule_interval_hours": 12})
        self.assertEqual(st_int, 200)
        self.assertNotEqual(sched.status()["next_run_ts"], deferred_next)

        # 3. Changing default_provider to M-Lab while scheduler inherits default_provider requires notice.
        self.call("POST", "/api/settings", {"schedule_provider": "", "default_provider": "cloudflare"})
        st_mlab, mlab_err, _ = self.call("POST", "/api/settings", {"default_provider": "mlab"})
        self.assertEqual((st_mlab, mlab_err["error"], mlab_err["notice"]), (412, "notice_required", "mlab_privacy"))

        # 4. Malformed Origin header, /api/* 405 Allow header, static 405 Allow, and pre-body Cache-Control.
        bad_origin_hdrs = email.message.Message()
        bad_origin_hdrs["Host"] = "127.0.0.1:18321"
        bad_origin_hdrs["X-Requested-With"] = "NASpeed"
        bad_origin_hdrs["Origin"] = "http://[::1"
        tcp_cfg = Config(dev=False, platform_auth=True, allow_remote=False)
        req_bad_post = httpd.Request("POST", "/api/settings", {}, bad_origin_hdrs, b"{}", "tcp", "127.0.0.1")
        denied_post = auth.check_api(req_bad_post, tcp_cfg)
        self.assertIsNotNone(denied_post)
        self.assertEqual(denied_post.status, 403)

        req_bad_get = httpd.Request("GET", "/api/info", {}, bad_origin_hdrs, b"", "tcp", "127.0.0.1")
        self.assertEqual(self.app._same_origin(req_bad_get), "")

        st_405, _, resp_405 = self.call("GET", "/api/test/start")
        self.assertEqual(st_405, 405)
        self.assertIn("POST", resp_405.headers.get("Allow", ""))
        self.assertIn("OPTIONS", resp_405.headers.get("Allow", ""))

        req_static_del = httpd.Request("DELETE", "/index.html", {}, email.message.Message(), b"", "unix", "")
        resp_static = self.app.handle(req_static_del)
        self.assertEqual(resp_static.status, 405)
        self.assertEqual(resp_static.headers.get("Allow"), "GET, HEAD, OPTIONS")
        self.assertEqual(resp_static.headers.get("Cache-Control"), "no-store")

        pre_hdrs = email.message.Message()
        pre_hdrs["Origin"] = "http://127.0.0.1"
        pre_hdrs["Host"] = "127.0.0.1"
        pre_denied = self.app.check_pre_body("POST", "/api/lan/up", pre_hdrs, "unix", "")
        self.assertEqual(pre_denied.status, 401)
        self.assertEqual(pre_denied.headers.get("Cache-Control"), "no-store")
        self.assertEqual(pre_denied.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1")


if __name__ == "__main__":
    unittest.main()
