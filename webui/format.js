// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
/* NASpeed - pure formatting, data-model and SVG geometry helpers. */
(() => {
  "use strict";

  function isNumber(value) {
    return typeof value === "number" && isFinite(value);
  }

  function joined(parts) {
    return parts.filter((part) => !!part).join(" · ");
  }

  function median(values) {
    const list = values.filter(isNumber).sort((a, b) => a - b);
    if (!list.length) {
      return null;
    }
    const middle = Math.floor(list.length / 2);
    return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
  }

  function speedOf(result, kind) {
    return result[kind] && isNumber(result[kind].mbps) ? result[kind].mbps : null;
  }

  function medianSpeed(results, kind) {
    return median(results.map((result) => speedOf(result, kind)));
  }

  function latencyOf(result) {
    return result.ping && isNumber(result.ping.latency) ? result.ping.latency : null;
  }

  function niceMax(value) {
    const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    const base = Math.pow(10, Math.floor(Math.log(value) / Math.LN10));
    for (let i = 0; i < steps.length; i += 1) {
      if (steps[i] * base >= value) {
        return steps[i] * base;
      }
    }
    return 10 * base;
  }

  function between(a, b, at) {
    const span = b[0] - a[0];
    return span > 0 ? a[1] + ((b[1] - a[1]) * (at - a[0])) / span : b[1];
  }

  /* Filled area under the points whose time lies in [from, to]. */
  function areaPath(points, from, to, domain, yMax, width, offset) {
    const sx = width / domain;
    const sy = 100 / yMax;
    const cut = [];
    let previous = null;
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i];
      if (point[0] < from) {
        previous = point;
        continue;
      }
      if (!cut.length && previous && point[0] > from) {
        cut.push([from, between(previous, point, from)]);
      }
      if (point[0] > to) {
        if (previous) {
          cut.push([to, between(previous, point, to)]);
        }
        break;
      }
      cut.push(point);
      previous = point;
    }
    if (cut.length < 2) {
      return "";
    }
    let path = "M" + (offset + cut[0][0] * sx).toFixed(1) + ",100";
    for (let i = 0; i < cut.length; i += 1) {
      path += "L" + (offset + cut[i][0] * sx).toFixed(1) + "," + (100 - Math.min(cut[i][1] * sy, 100)).toFixed(2);
    }
    return path + "L" + (offset + cut[cut.length - 1][0] * sx).toFixed(1) + ",100Z";
  }

  function peakSpeed(directions) {
    let peak = 1;
    directions.forEach((direction) => {
      if (direction) {
        direction.points.forEach((point) => {
          peak = Math.max(peak, point[1]);
        });
      }
    });
    return peak;
  }

  // At most seven page buttons, so the arrows stay put while paging: 1 2 3 4 5 … 9,
  // 1 … 4 5 6 … 9 or 1 … 5 6 7 8 9. A zero is a gap.
  function pageSlots(page, pages) {
    if (pages <= 7) {
      const slots = [];
      for (let p = 1; p <= pages; p += 1) {
        slots.push(p);
      }
      return slots;
    }
    if (page <= 4) {
      return [1, 2, 3, 4, 5, 0, pages];
    }
    if (page >= pages - 3) {
      return [1, 0, pages - 4, pages - 3, pages - 2, pages - 1, pages];
    }
    return [1, 0, page - 1, page, page + 1, 0, pages];
  }

  function directionFromLive(live) {
    if (!live) {
      return null;
    }
    const points = [[0, 0]].concat(live.series || []);
    const last = points[points.length - 1][0];
    const start = isNumber(live.window_start) ? live.window_start : null;
    let domain;
    if (live.done) {
      domain = Math.max(last, live.elapsed || 0, 0.5);
    } else {
      domain = Math.max(last, (start === null ? Math.max(1.5, last) : start) + (live.window || 8));
    }
    return {
      value: live.mbps,
      live: live.live_mbps,
      peak: live.peak_mbps,
      streams: live.done ? live.streams_used : live.streams,
      bytes: live.bytes,
      latency: live.done ? live.latency : null,
      latencyP95: live.done && isNumber(live.latency_p95) ? live.latency_p95 : null,
      cpu: (live.done && live.cpu) || null,
      tcp: (live.done && live.tcp) || null,
      serverMbps: live.done && isNumber(live.server_mbps) ? live.server_mbps : null,
      done: !!live.done,
      measuring: !!live.measuring,
      points,
      start,
      domain
    };
  }

  function directionFromResult(saved) {
    if (!saved) {
      return null;
    }
    const series = Array.isArray(saved.series) ? saved.series : [];
    const total = saved.elapsed || (saved.warmup || 0) + (saved.seconds || 0) || 1;
    const points = [[0, 0]];
    for (let i = 0; i < series.length; i += 1) {
      points.push([((i + 0.5) * total) / series.length, series[i]]);
    }
    if (series.length) {
      points.push([total, series[series.length - 1]]);
    }
    return {
      value: saved.mbps,
      live: 0,
      peak: saved.peak_mbps,
      streams: saved.streams,
      bytes: saved.bytes,
      latency: saved.latency,
      latencyP95: isNumber(saved.latency_p95) ? saved.latency_p95 : null,
      cpu: saved.cpu || null,
      tcp: saved.tcp || null,
      serverMbps: isNumber(saved.server_mbps) ? saved.server_mbps : null,
      done: true,
      measuring: false,
      points,
      start: isNumber(saved.warmup) ? saved.warmup : null,
      domain: total
    };
  }

  function modelFromLive(test) {
    return {
      kind: "live",
      trigger: test.trigger || "manual",
      status: test.status,
      phase: test.phase,
      mode: test.mode || (test.options && test.options.mode) || "full",
      progress: test.progress || 0,
      providerName: test.provider ? test.provider.name : "",
      server: test.server,
      client: test.client,
      family: test.ip_family,
      ping: test.ping,
      down: directionFromLive(test.download),
      up: directionFromLive(test.upload),
      bufferbloat: test.bufferbloat || (test.result && test.result.bufferbloat) || null,
      nic: test.nic || (test.result && test.result.nic) || null,
      sla: test.sla || (test.result && test.result.sla) || null,
      compare: test.compare || null,
      ts: test.started_at,
      elapsed: test.elapsed,
      saved: !!test.saved,
      saveError: test.save_error,
      error: test.error
    };
  }

  function modelFromResult(result, kind) {
    return {
      kind,
      trigger: result.trigger || "manual",
      status: "done",
      phase: "done",
      mode: result.mode || "full",
      progress: 1,
      providerName: result.provider_name || result.provider || "",
      server: result.server,
      client: result.client,
      family: result.ip_family,
      ping: result.ping,
      down: directionFromResult(result.download),
      up: directionFromResult(result.upload),
      bufferbloat: result.bufferbloat || null,
      nic: result.nic || null,
      sla: result.sla || null,
      note: result.note || "",
      compare: null,
      ts: result.ts,
      elapsed: result.duration,
      saved: true,
      error: null
    };
  }

  function serverLabel(server) {
    if (!server) {
      return "";
    }
    const parts = [];
    if (server.sponsor) {
      parts.push(server.sponsor);
    }
    if (server.name && server.name !== server.sponsor) {
      parts.push(server.name);
    }
    return parts.join(", ") || server.host || "";
  }

  function nicLabel(nic) {
    if (!nic || !nic.name) {
      return "";
    }
    const parts = [nic.name];
    if (isNumber(nic.speed_mbps) && nic.speed_mbps > 0) {
      parts.push(nic.speed_mbps >= 1000 ? (nic.speed_mbps / 1000) + " Gbps" : nic.speed_mbps + " Mbps");
    }
    if (nic.duplex) {
      parts.push(nic.duplex);
    }
    if (isNumber(nic.mtu) && nic.mtu > 0) {
      parts.push("MTU " + nic.mtu);
    }
    return parts.join(" · ");
  }

  function csvCell(value) {
    if (value === null || value === undefined) {
      return "";
    }
    let text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) {
      text = "'" + text;
    }
    if (/[",\r\n]/.test(text)) {
      text = '"' + text.replace(/"/g, '""') + '"';
    }
    return text;
  }

  function buildCsv(items) {
    const rows = [
      [
        "date",
        "provider",
        "server",
        "server_host",
        "distance_km",
        "isp",
        "ip",
        "ip_version",
        "latency_ms",
        "jitter_ms",
        "download_mbps",
        "upload_mbps",
        "download_peak_mbps",
        "upload_peak_mbps",
        "download_connections",
        "upload_connections",
        "download_bytes",
        "upload_bytes",
        "download_measured_bytes",
        "upload_measured_bytes",
        "download_loaded_latency_ms",
        "upload_loaded_latency_ms",
        "duration_s",
        "download_nas_cpu_percent",
        "upload_nas_cpu_percent",
        "download_nas_limit",
        "upload_nas_limit",
        "test_mode",
        "bufferbloat_grade",
        "bufferbloat_delta_ms",
        "download_loaded_p95_ms",
        "upload_loaded_p95_ms",
        "download_retrans",
        "upload_retrans",
        "upload_server_mbps",
        "trigger",
        "nic_name",
        "nic_speed_mbps",
        "nic_warnings",
        "sla_status",
        "sla_download_pct",
        "sla_upload_pct",
        "sla_breaches",
        "note"
      ]
    ];
    items.forEach((result) => {
      const server = result.server || {};
      const client = result.client || {};
      const ping = result.ping || {};
      const down = result.download || {};
      const up = result.upload || {};
      const downCpu = down.cpu || {};
      const upCpu = up.cpu || {};
      const downTcp = down.tcp || {};
      const upTcp = up.tcp || {};
      const bloat = result.bufferbloat || {};
      const nic = result.nic || {};
      const sla = result.sla || {};
      rows.push([
        isNumber(result.ts) ? new Date(result.ts * 1000).toISOString() : "",
        result.provider_name || result.provider,
        serverLabel(server),
        server.host,
        server.distance_km,
        client.isp,
        client.ip,
        result.ip_family,
        ping.latency,
        ping.jitter,
        down.mbps,
        up.mbps,
        down.peak_mbps,
        up.peak_mbps,
        down.streams,
        up.streams,
        down.bytes,
        up.bytes,
        down.measured_bytes,
        up.measured_bytes,
        down.latency,
        up.latency,
        result.duration,
        downCpu.busy,
        upCpu.busy,
        downCpu.limit,
        upCpu.limit,
        result.mode || "full",
        bloat.grade,
        bloat.delta_ms,
        down.latency_p95,
        up.latency_p95,
        downTcp.retrans,
        upTcp.retrans,
        up.server_mbps,
        result.trigger || "manual",
        nic.name,
        nic.speed_mbps,
        Array.isArray(nic.warnings) && nic.warnings.length ? nic.warnings.join(";") : "",
        sla.status,
        sla.download_pct,
        sla.upload_pct,
        Array.isArray(sla.breaches) && sla.breaches.length ? sla.breaches.join(";") : "",
        result.note || ""
      ]);
    });
    return rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  }

  function filterHistory(items, filters, nowSec) {
    const f = filters || {};
    const now = isNumber(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
    const rangeSec = f.range === "24h" ? 86400 : f.range === "7d" ? 7 * 86400 : f.range === "30d" ? 30 * 86400 : 0;
    return (items || []).filter((result) => {
      if (f.provider && result.provider !== f.provider) {
        return false;
      }
      if (f.trigger === "scheduled" && result.trigger !== "scheduled") {
        return false;
      }
      if (f.trigger === "manual" && result.trigger === "scheduled") {
        return false;
      }
      if (f.server && serverLabel(result.server) !== f.server) {
        return false;
      }
      if (rangeSec > 0 && (!isNumber(result.ts) || result.ts < now - rangeSec)) {
        return false;
      }
      return true;
    });
  }

  function computeTrends(items, mode) {
    const isDay = mode === "day";
    const count = isDay ? 7 : 24;
    const buckets = Array.from({ length: count }, (_, idx) => ({ key: idx, items: [] }));
    (items || []).forEach((item) => {
      if (!isNumber(item.ts)) {
        return;
      }
      const d = new Date(item.ts * 1000);
      const idx = isDay ? (d.getDay() + 6) % 7 : d.getHours();
      buckets[idx].items.push(item);
    });
    return buckets.map((b) => ({
      key: b.key,
      count: b.items.length,
      down: medianSpeed(b.items, "download"),
      up: medianSpeed(b.items, "upload")
    }));
  }

  function escXml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function bufferbloatPalette(grade) {
    const palettes = {
      "A+": { bg: "#2fd08a", fg: "#0a130e" },
      A: { bg: "#34c77b", fg: "#0a130e" },
      B: { bg: "#9fd645", fg: "#0a130e" },
      C: { bg: "#ffb52e", fg: "#0a130e" },
      D: { bg: "#f2742c", fg: "#0a130e" },
      F: { bg: "#e5484d", fg: "#ffffff" }
    };
    return palettes[grade] || { bg: "#2a352d", fg: "#ecf1eb" };
  }

  function fitCardText(text, maxChars) {
    const str = String(text || "");
    if (str.length <= maxChars) {
      return str;
    }
    return str.slice(0, maxChars - 1).replace(/[\s·,.-]+$/, "") + "\u2026";
  }

  function buildShareCardSvg(result, opts) {
    const o = opts || {};
    const hidePrivacy = o.hidePrivacy !== false;
    const res = result || {};
    const speedFmt = o.speedFmt || ((v) => (isNumber(v) ? v.toFixed(1) + " Mbps" : "—"));
    const msFmt = o.msFmt || ((v) => (isNumber(v) ? v.toFixed(1) + " ms" : "—"));
    const downVal = speedOf(res, "download");
    const upVal = speedOf(res, "upload");
    const pingVal = latencyOf(res);
    const jitterVal = res.ping && isNumber(res.ping.jitter) ? res.ping.jitter : null;
    const prov = res.provider_name || res.provider || "NASpeed";
    const srv = o.serverText !== undefined ? o.serverText : serverLabel(res.server);
    const dateStr = o.dateText !== undefined ? o.dateText : (isNumber(res.ts) ? new Date(res.ts * 1000).toISOString().slice(0, 16).replace("T", " ") : "");
    const headerMeta = fitCardText(joined([prov, srv, dateStr]), 88);
    const client = res.client || {};
    const bloat = res.bufferbloat && res.bufferbloat.grade ? res.bufferbloat : null;
    const footerParts = [];
    if (res.nic && res.nic.name) {
      footerParts.push(nicLabel(res.nic));
    }
    if (!hidePrivacy && (client.isp || client.ip)) {
      footerParts.push(joined([client.isp, client.ip]));
    }
    if (res.note) {
      footerParts.push(res.note);
    }
    const footerEls = ['<rect x="28" y="340" width="744" height="52" rx="10" fill="#18211b"/>'];
    if (bloat) {
      const pal = bufferbloatPalette(bloat.grade);
      const bloatDesc = joined([
        o.bloatLabel || "Bufferbloat",
        isNumber(bloat.delta_ms) ? "+" + msFmt(bloat.delta_ms) : ""
      ]);
      const rightParts = [bloatDesc].concat(footerParts);
      const footText = fitCardText(rightParts.join(" · "), 74);
      footerEls.push(
        '<rect x="42" y="351" width="46" height="30" rx="8" fill="' + pal.bg + '"/>',
        '<text x="65" y="371" text-anchor="middle" fill="' + pal.fg + '" font-family="system-ui,sans-serif" font-size="15" font-weight="700">' + escXml(bloat.grade) + "</text>",
        '<text x="100" y="371" clip-path="url(#card-foot-clip)" fill="#d2dad1" font-family="system-ui,sans-serif" font-size="14">' + escXml(footText) + "</text>"
      );
    } else {
      const footText = fitCardText(footerParts.join(" · ") || o.title || "NASpeed", 86);
      footerEls.push(
        '<text x="48" y="371" clip-path="url(#card-foot-clip)" fill="#d2dad1" font-family="system-ui,sans-serif" font-size="14">' + escXml(footText) + "</text>"
      );
    }
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 420" width="800" height="420">',
      '<defs><clipPath id="card-head-clip"><rect x="48" y="28" width="708" height="84"/></clipPath><clipPath id="card-foot-clip"><rect x="48" y="340" width="708" height="52"/></clipPath></defs>',
      '<rect width="800" height="420" rx="16" fill="#0e1410"/>',
      '<rect x="28" y="28" width="744" height="84" rx="10" fill="#18211b"/>',
      '<text x="48" y="64" fill="#ecf1eb" font-family="system-ui,sans-serif" font-size="24" font-weight="700">' + escXml(o.title || "NASpeed") + '</text>',
      '<text x="48" y="92" clip-path="url(#card-head-clip)" fill="#afb9b1" font-family="system-ui,sans-serif" font-size="14">' + escXml(headerMeta) + '</text>',
      '<rect x="28" y="128" width="240" height="196" rx="10" fill="#2fd08a"/>',
      '<text x="48" y="160" fill="#0a130e" font-family="system-ui,sans-serif" font-size="15" font-weight="600">' + escXml(o.downLabel || "Download") + '</text>',
      '<text x="48" y="236" fill="#0a130e" font-family="system-ui,sans-serif" font-size="38" font-weight="700">' + escXml(speedFmt(downVal)) + '</text>',
      '<rect x="280" y="128" width="240" height="196" rx="10" fill="#ffb52e"/>',
      '<text x="300" y="160" fill="#0a130e" font-family="system-ui,sans-serif" font-size="15" font-weight="600">' + escXml(o.upLabel || "Upload") + '</text>',
      '<text x="300" y="236" fill="#0a130e" font-family="system-ui,sans-serif" font-size="38" font-weight="700">' + escXml(speedFmt(upVal)) + '</text>',
      '<rect x="532" y="128" width="240" height="196" rx="10" fill="#18211b"/>',
      '<text x="552" y="160" fill="#afb9b1" font-family="system-ui,sans-serif" font-size="15" font-weight="600">' + escXml(o.pingLabel || "Latency") + '</text>',
      '<text x="552" y="236" fill="#ecf1eb" font-family="system-ui,sans-serif" font-size="38" font-weight="700">' + escXml(msFmt(pingVal)) + '</text>',
      '<text x="552" y="276" fill="#afb9b1" font-family="system-ui,sans-serif" font-size="14">' + escXml(isNumber(jitterVal) ? "Jitter " + msFmt(jitterVal) : "") + '</text>'
    ].concat(footerEls, ["</svg>"]).join("");
  }

  window.NASpeedFormat = {
    isNumber,
    joined,
    median,
    speedOf,
    medianSpeed,
    latencyOf,
    niceMax,
    between,
    areaPath,
    peakSpeed,
    pageSlots,
    directionFromLive,
    directionFromResult,
    modelFromLive,
    modelFromResult,
    serverLabel,
    nicLabel,
    csvCell,
    buildCsv,
    filterHistory,
    computeTrends,
    bufferbloatPalette,
    buildShareCardSvg
  };
})();
