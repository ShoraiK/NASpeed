# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""SLA threshold evaluation and opt-in webhook notifications."""

from __future__ import annotations

import http.client
import ipaddress
import json
import math
import threading
import urllib.parse

from .. import APP_NAME, __version__, log
from . import netutil

logger = log.get("sla")

WEBHOOK_TRIGGERS = ("sla_breach", "always")
WEBHOOK_FORMATS = ("generic", "discord", "slack", "ntfy", "gotify", "telegram")
WEBHOOK_TIMEOUT = 10.0
WEBHOOK_MAX_URL = 512
WEBHOOK_MAX_RESPONSE = 4096
SLA_MAX_MBPS = 100000.0
SLA_MAX_PING_MS = 10000.0

_JSON_HEADERS = {"Content-Type": "application/json; charset=utf-8"}
_WEBHOOK_SLOTS = threading.BoundedSemaphore(4)


def _is_forbidden_ip(ip_text):
    try:
        addr = ipaddress.ip_address(str(ip_text or "").split("%", 1)[0])
    except ValueError:
        return True
    mapped = getattr(addr, "ipv4_mapped", None)
    if mapped is not None:
        addr = mapped
    return addr.is_loopback or addr.is_unspecified or addr.is_multicast


def _validate_webhook_url(raw, *, allow_loopback=False):
    text = str(raw or "").strip()
    if not text:
        return "", None
    if len(text) > WEBHOOK_MAX_URL:
        return None, "webhook URL exceeds %d characters" % WEBHOOK_MAX_URL
    if any(ch.isspace() or ord(ch) < 32 for ch in text):
        return None, "webhook URL must not contain spaces or control characters"
    parts = urllib.parse.urlsplit(text)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.hostname:
        return None, "webhook URL must use http or https with a host"
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        return None, "webhook URL must not include credentials"
    try:
        _ = parts.port
    except ValueError:
        return None, "invalid port in webhook URL"
    host_l = parts.hostname.rstrip(".").lower()
    if not allow_loopback:
        if host_l == "localhost" or host_l.endswith(".localhost"):
            return None, "loopback hosts are not allowed"
        try:
            addr = ipaddress.ip_address(host_l)
        except ValueError:
            addr = None
        if addr is not None and _is_forbidden_ip(str(addr)):
            return None, "loopback or unspecified address is not allowed"
    cleaned = urllib.parse.urlunsplit((scheme, parts.netloc, parts.path or "", parts.query, ""))
    return cleaned, None


def validate_webhook_url(raw):
    """Return ``(cleaned_url, None)`` or ``(None, error_detail)``."""
    return _validate_webhook_url(raw, allow_loopback=False)


def mask_url(url):
    """Return ``scheme://host[:port]/...`` without sensitive path/query tokens."""
    if not url:
        return ""
    try:
        parts = urllib.parse.urlsplit(str(url))
    except ValueError:
        return ""
    if not parts.scheme or not parts.netloc:
        return ""
    return "%s://%s/..." % (parts.scheme.lower(), parts.netloc)


def _clean_positive(value, limit):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if not math.isfinite(value) or value <= 0:
        return 0.0
    return float(min(value, limit))


def evaluate(result, settings):
    """Evaluate configured SLA targets against a completed test result."""
    if not isinstance(result, dict) or not isinstance(settings, dict):
        return None
    dl_target = _clean_positive(settings.get("sla_download_mbps", 0), SLA_MAX_MBPS)
    ul_target = _clean_positive(settings.get("sla_upload_mbps", 0), SLA_MAX_MBPS)
    ping_target = _clean_positive(settings.get("sla_max_ping_ms", 0), SLA_MAX_PING_MS)
    if dl_target <= 0 and ul_target <= 0 and ping_target <= 0:
        return None

    raw_pct = settings.get("sla_warn_pct", 80)
    warn_pct = int(raw_pct) if isinstance(raw_pct, (int, float)) and not isinstance(raw_pct, bool) else 80
    warn_pct = max(10, min(100, warn_pct))

    down = result.get("download")
    up = result.get("upload")
    ping = result.get("ping")
    down_mbps = down.get("mbps") if isinstance(down, dict) and isinstance(down.get("mbps"), (int, float)) else None
    up_mbps = up.get("mbps") if isinstance(up, dict) and isinstance(up.get("mbps"), (int, float)) else None
    ping_ms = ping.get("latency") if isinstance(ping, dict) and isinstance(ping.get("latency"), (int, float)) else None

    evaluated = False
    breaches = []
    dl_pct = None
    ul_pct = None

    if dl_target > 0 and down_mbps is not None:
        evaluated = True
        dl_pct = round(down_mbps * 100.0 / dl_target, 1)
        if down_mbps < dl_target * (warn_pct / 100.0):
            breaches.append("download")

    if ul_target > 0 and up_mbps is not None:
        evaluated = True
        ul_pct = round(up_mbps * 100.0 / ul_target, 1)
        if up_mbps < ul_target * (warn_pct / 100.0):
            breaches.append("upload")

    if ping_target > 0 and ping_ms is not None:
        evaluated = True
        if ping_ms > ping_target:
            breaches.append("ping")

    if not evaluated:
        return None

    return {
        "status": "below" if breaches else "ok",
        "warn_pct": warn_pct,
        "download_target_mbps": round(dl_target, 2) if dl_target > 0 else None,
        "upload_target_mbps": round(ul_target, 2) if ul_target > 0 else None,
        "max_ping_ms": round(ping_target, 2) if ping_target > 0 else None,
        "download_pct": dl_pct,
        "upload_pct": ul_pct,
        "breaches": breaches,
    }


def should_notify(result, settings, event="result"):
    """True when settings enable webhooks for this event."""
    if not isinstance(settings, dict):
        return False
    if not settings.get("webhook_enabled") or not str(settings.get("webhook_url") or "").strip():
        return False
    if event == "test":
        return True
    trigger = settings.get("webhook_on", "sla_breach")
    if trigger == "always":
        return True
    if trigger == "sla_breach":
        if event == "error":
            return True
        sla = result.get("sla") if isinstance(result, dict) else None
        return isinstance(sla, dict) and sla.get("status") == "below"
    return False


def _fmt_speed(mbps):
    if mbps is None:
        return "-"
    return "%.2f Gbps" % (mbps / 1000.0) if mbps >= 1000 else "%.1f Mbps" % mbps


def _summary_text(result, event):
    if event == "test":
        return "%s %s: test webhook notification OK." % (APP_NAME, __version__)
    provider = result.get("provider_name") or result.get("provider") or "NASpeed"
    if event == "error":
        err = result.get("error") or {}
        code = err.get("code", "error")
        detail = err.get("detail", "")
        return "%s (%s) test failed: %s%s" % (
            APP_NAME, provider, code, " - %s" % detail if detail else ""
        )
    parts = ["%s (%s)" % (APP_NAME, provider)]
    down = result.get("download")
    up = result.get("upload")
    ping = result.get("ping")
    if isinstance(down, dict) and down.get("mbps") is not None:
        parts.append("Down %s" % _fmt_speed(down["mbps"]))
    if isinstance(up, dict) and up.get("mbps") is not None:
        parts.append("Up %s" % _fmt_speed(up["mbps"]))
    if isinstance(ping, dict) and ping.get("latency") is not None:
        parts.append("Ping %s ms" % ping["latency"])
    sla = result.get("sla")
    if isinstance(sla, dict) and sla.get("status") == "below":
        parts.append("SLA BELOW (%s)" % ", ".join(sla.get("breaches") or ()))
    nic = result.get("nic")
    if isinstance(nic, dict) and nic.get("warnings"):
        parts.append("NIC: %s" % ", ".join(nic["warnings"]))
    return " | ".join(parts)


def _json_payload(payload, *, compact=False):
    kw = {"separators": (",", ":")} if compact else {}
    return json.dumps(payload, ensure_ascii=False, **kw).encode("utf-8"), dict(_JSON_HEADERS)


def format_payload(result, fmt="generic", *, event="result"):
    """Format a notification payload as ``(body_bytes, headers)``."""
    fmt = fmt if fmt in WEBHOOK_FORMATS else "generic"
    res = result if isinstance(result, dict) else {}
    if fmt == "generic":
        body = {
            "event": event,
            "app": APP_NAME,
            "version": __version__,
            "ts": res.get("ts"),
            "trigger": res.get("trigger", "manual"),
            "provider": res.get("provider"),
            "provider_name": res.get("provider_name"),
            "server": res.get("server"),
            "mode": res.get("mode", "full"),
            "ping": res.get("ping"),
            "download": (
                {k: res["download"].get(k) for k in ("mbps", "peak_mbps", "bytes", "latency")}
                if isinstance(res.get("download"), dict) else None
            ),
            "upload": (
                {k: res["upload"].get(k) for k in ("mbps", "peak_mbps", "bytes", "latency")}
                if isinstance(res.get("upload"), dict) else None
            ),
            "bufferbloat": res.get("bufferbloat"),
            "sla": res.get("sla"),
            "nic": res.get("nic"),
            "error": res.get("error"),
        }
        return _json_payload(body, compact=True)

    text = _summary_text(res, event)
    sla = res.get("sla") if isinstance(res.get("sla"), dict) else {}
    is_alert = event == "error" or sla.get("status") == "below"
    title = "%s SLA Alert" % APP_NAME if is_alert else "%s Speed Test" % APP_NAME
    if fmt == "discord":
        return _json_payload({"content": text})
    if fmt == "slack":
        return _json_payload({"text": text})
    if fmt == "gotify":
        return _json_payload({
            "title": title,
            "message": text,
            "priority": 7 if is_alert else 4,
        })
    if fmt == "telegram":
        return _json_payload({
            "text": text,
            "disable_web_page_preview": True,
        })

    return text.encode("utf-8"), {
        "Content-Type": "text/plain; charset=utf-8",
        "Title": title,
        "Priority": "high" if is_alert else "default",
        "Tags": "warning" if is_alert else "white_check_mark",
    }


def send_webhook(url, payload_bytes, headers, timeout=WEBHOOK_TIMEOUT, *, allow_loopback=False, source_ip=""):
    """Send a single webhook POST using a pinned resolved IP without redirects."""
    cleaned, err = _validate_webhook_url(url, allow_loopback=allow_loopback)
    if err or not cleaned:
        return {"ok": False, "status": 0, "error": err or "webhook URL is required"}

    src = str(source_ip or "").strip()
    parts = urllib.parse.urlsplit(cleaned)
    port = parts.port or (443 if parts.scheme == "https" else 80)
    try:
        eff_ver = netutil.effective_ip_version("auto", src) if src else "auto"
        addrs = netutil.resolve(parts.hostname, port, eff_ver)
    except netutil.NetError as exc:
        return {"ok": False, "status": 0, "error": str(exc)[:200]}

    if not allow_loopback and any(_is_forbidden_ip(ip) for _fam, ip in addrs):
        return {"ok": False, "status": 0, "error": "loopback or unspecified address is not allowed"}

    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query

    hdrs = {"User-Agent": netutil.USER_AGENT}
    hdrs.update(headers or {})
    body = payload_bytes or b""

    last_err = None
    conn = None
    for family, ip in addrs:
        endpoint = netutil.Endpoint(parts.scheme, parts.hostname, port, ip, family, src)
        candidate = netutil.PinnedHTTPConnection(endpoint, timeout=timeout, verify=True)
        try:
            candidate.connect()
            conn = candidate
            break
        except (OSError, ValueError, netutil.NetError) as exc:
            last_err = exc
            try:
                candidate.close()
            except OSError:
                pass
    if conn is None:
        return {"ok": False, "status": 0, "error": str(last_err or "connect failed")[:200]}

    try:
        conn.request("POST", path, body=body, headers=hdrs)
        resp = conn.getresponse()
        resp.read(WEBHOOK_MAX_RESPONSE)
        ok = 200 <= resp.status < 300
        return {"ok": ok, "status": resp.status, "error": "" if ok else "HTTP %d" % resp.status}
    except (OSError, ValueError, http.client.HTTPException, netutil.NetError) as exc:
        return {"ok": False, "status": 0, "error": str(exc)[:200]}
    finally:
        try:
            conn.close()
        except OSError:
            pass


def dispatch_async(result, settings, event="result"):
    """Dispatch a webhook notification in a bounded daemon thread if enabled."""
    if not should_notify(result, settings, event):
        return None
    url = str(settings.get("webhook_url") or "")
    fmt = str(settings.get("webhook_format") or "generic")
    src = str(settings.get("source_ip") or "").strip()
    res_copy = dict(result) if isinstance(result, dict) else {}
    if not _WEBHOOK_SLOTS.acquire(blocking=False):
        logger.warning("webhook queue busy; dropping notification (%s)", mask_url(url))
        return None

    def worker():
        try:
            body, hdrs = format_payload(res_copy, fmt, event=event)
            outcome = send_webhook(url, body, hdrs, source_ip=src) if src else send_webhook(url, body, hdrs)
            if not outcome.get("ok"):
                logger.warning("webhook delivery failed (%s): %s",
                               mask_url(url), outcome.get("error") or outcome.get("status"))
        except Exception as exc:
            logger.warning("webhook dispatch crashed (%s): %s", mask_url(url), exc)
        finally:
            _WEBHOOK_SLOTS.release()

    try:
        thread = threading.Thread(target=worker, name="webhook", daemon=True)
        thread.start()
        return thread
    except BaseException:
        _WEBHOOK_SLOTS.release()
        raise
