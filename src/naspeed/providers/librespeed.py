# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""LibreSpeed public servers (https://librespeed.org).

LibreSpeed is an open-source speed test. Its public server list is meant to
be used by clients; each server exposes a handful of small PHP endpoints.
"""

from __future__ import annotations

import http.client
import json
import re
import urllib.parse

from ..engine import netutil
from ..store import DEFAULT_CUSTOM_DL, DEFAULT_CUSTOM_IP, DEFAULT_CUSTOM_UL
from .base import HttpSession, Provider, ProviderError, ensure_family, pick_server, rank_servers

LIST_URL = "https://librespeed.org/backend-servers/servers.php"
DOWNLOAD_SIZE = 100 * (1 << 20)   # ckSize=100, the value the official client uses
UPLOAD_SIZE = 20 * (1 << 20)      # same as the official client's upload blob


def _join(base, relative):
    return urllib.parse.urljoin(base if base.endswith("/") else base + "/", relative or "")


def _with_query(url, query):
    return url + ("&" if "?" in url else "?") + query


def _parse_server_item(item, fallback_id, *, custom=False):
    if not isinstance(item, dict) or not item.get("server"):
        return None
    base = str(item["server"]).strip()
    if base.startswith("//"):
        base = "https:" + base
    parts = urllib.parse.urlsplit(base)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    port = parts.port or (443 if parts.scheme == "https" else 80)
    server_id = str(item.get("id") or fallback_id)
    dl_rel = item.get("dlURL") or (DEFAULT_CUSTOM_DL if custom else "")
    ul_rel = item.get("ulURL") or (DEFAULT_CUSTOM_UL if custom else "")
    ip_rel = item.get("getIpURL") or (DEFAULT_CUSTOM_IP if custom else "")
    route = {
        "dl": _join(base, dl_rel),
        "ul": _join(base, ul_rel),
        "ip": _join(base, ip_rel),
    }
    name = str(item.get("name") or parts.hostname).strip()
    sponsor = str(item.get("sponsorName") or ("Custom" if custom else "")).strip()
    if not custom:
        # Names look like "Amsterdam, Netherlands (Clouvider)": split host org.
        match = re.match(r"^(.*\S)\s*\(([^()]+)\)$", name)
        if match:
            name = match.group(1)
            sponsor = sponsor or match.group(2)
    server = {
        "id": server_id,
        "name": name,
        "sponsor": sponsor,
        "country": "",
        "cc": "",
        "host": parts.hostname,
    }
    if custom:
        server["custom"] = True
    return server, (parts.scheme, parts.hostname, port), route


class LibreSpeed(Provider):
    id = "librespeed"
    name = "LibreSpeed"
    homepage = "https://librespeed.org"

    def _load(self, ctx):
        src = getattr(ctx, "source_ip", "")
        data = netutil.fetch_json(LIST_URL, source_ip=src) if src else netutil.fetch_json(LIST_URL)
        if not isinstance(data, list):
            raise ProviderError("bad_response", "server list")
        servers = []
        targets = {}
        routes = {}
        for item in data:
            parsed = _parse_server_item(item, len(servers), custom=False)
            if not parsed:
                continue
            server, target, route = parsed
            servers.append(server)
            targets[server["id"]] = target
            routes[server["id"]] = route
        ranked, endpoints = (
            rank_servers(servers, targets, ctx.ip_version, source_ip=src)
            if src else rank_servers(servers, targets, ctx.ip_version)
        )
        return ranked, endpoints, routes

    def _rank_custom(self, ctx):
        src = getattr(ctx, "source_ip", "")
        raw = (ctx.settings or {}).get("custom_librespeed_servers") or ()
        if not raw:
            return [], {}, {}
        servers = []
        targets = {}
        routes = {}
        for index, item in enumerate(raw):
            parsed = _parse_server_item(item, "custom:%d" % index, custom=True)
            if not parsed:
                continue
            server, target, route = parsed
            servers.append(server)
            targets[server["id"]] = target
            routes[server["id"]] = route
        if not servers:
            return [], {}, {}
        ranked, endpoints = (
            rank_servers(servers, targets, ctx.ip_version, source_ip=src)
            if src else rank_servers(servers, targets, ctx.ip_version)
        )
        return ranked, endpoints, routes

    def _custom_catalogue(self, ctx):
        src = getattr(ctx, "source_ip", "")
        raw = (ctx.settings or {}).get("custom_librespeed_servers") or ()
        if not raw:
            return [], {}, {}
        sig = tuple(
            (str(s.get("id", "")), str(s.get("name", "")), str(s.get("server", "")),
             str(s.get("dlURL", "")), str(s.get("ulURL", "")), str(s.get("getIpURL", "")))
            for s in raw if isinstance(s, dict)
        )
        key = ("custom", ctx.ip_version, src, sig) if src else ("custom", ctx.ip_version, sig)
        return self._cached(key, lambda: self._rank_custom(ctx), 60)

    def _catalogue(self, ctx):
        src = getattr(ctx, "source_ip", "")
        key = ("servers", ctx.ip_version, src) if src else ("servers", ctx.ip_version)
        try:
            return self._cached(key, lambda: self._load(ctx), 600)
        except netutil.NetError as exc:
            raise ProviderError("provider_unavailable", exc.detail)

    def list_servers(self, ctx, query=""):
        custom_servers, _, _ = self._custom_catalogue(ctx)
        try:
            public_servers, _, _ = self._catalogue(ctx)
        except ProviderError:
            if custom_servers:
                return [dict(s) for s in custom_servers]
            raise
        return [dict(s) for s in custom_servers] + [dict(s) for s in public_servers]

    def _client(self, endpoint, url):
        """Ask the server for our public IP and operator."""
        if not url:
            return {}
        path = urllib.parse.urlsplit(_with_query(url, "isp=true&distance=km"))
        try:
            status, body = netutil.pinned_get(endpoint, path.path + "?" + path.query,
                                              {"Accept": "application/json"}, timeout=6.0, limit=65536)
        except (OSError, ValueError, http.client.HTTPException, netutil.NetError):
            return {}
        if status != 200:
            return {}
        text = body.decode("utf-8", "replace").strip()
        processed = text
        isp = ""
        country = ""
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                processed = str(data.get("processedString") or "")
                raw = data.get("rawIspInfo")
                if isinstance(raw, dict):
                    isp = str(raw.get("org") or raw.get("isp") or "")
                    country = str(raw.get("country") or "")
        except ValueError:
            pass
        # processedString looks like "203.0.113.7 - Operator name, ES (123 km)".
        ip, _sep, rest = processed.partition(" - ")
        if not isp and rest:
            isp = re.sub(r"\s*\([^)]*\)\s*$", "", rest).strip()
            match = re.search(r",\s*([A-Z]{2})$", isp)
            if match:
                country = country or match.group(1)
                isp = isp[: match.start()].strip()
        isp = re.sub(r"^AS\d+\s+", "", isp)
        if isp.lower().startswith("unknown"):
            isp = ""
        return {"ip": ip.strip(), "isp": isp, "country": country}

    def open(self, ctx, server_id=""):
        src = getattr(ctx, "source_ip", "")
        req = str(server_id or "")
        custom_servers, custom_endpoints, custom_routes = self._custom_catalogue(ctx)
        if req.startswith("custom:"):
            servers, endpoints, routes = custom_servers, custom_endpoints, custom_routes
        elif req:
            servers, endpoints, routes = self._catalogue(ctx)
        else:
            try:
                pub_servers, pub_endpoints, pub_routes = self._catalogue(ctx)
            except ProviderError:
                if not custom_servers:
                    raise
                pub_servers, pub_endpoints, pub_routes = [], {}, {}
            servers = list(custom_servers) + list(pub_servers)
            servers.sort(key=lambda s: (s["latency_ms"] is None, s["latency_ms"] or 0.0))
            endpoints = {**pub_endpoints, **custom_endpoints}
            routes = {**pub_routes, **custom_routes}
        server = pick_server(servers, req)
        raw = routes.get(server["id"])
        endpoint = endpoints.get(server["id"])
        if raw is None or endpoint is None or server.get("latency_ms") is None:
            raise ProviderError("server_unreachable", server.get("host", ""))
        endpoint = ensure_family(endpoint, ctx.ip_version, src) if src else ensure_family(endpoint, ctx.ip_version)
        download = urllib.parse.urlsplit(_with_query(raw["dl"], "ckSize={size_mib}&r={rand}"))
        upload = urllib.parse.urlsplit(_with_query(raw["ul"], "r={rand}"))
        return HttpSession(
            dict(server), endpoint, self._client(endpoint, raw["ip"]),
            download_path=download.path + "?" + download.query,
            upload_path=upload.path + "?" + upload.query,
            download_size=DOWNLOAD_SIZE,
            upload_size=UPLOAD_SIZE,
        )
