// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
/* NASpeed - client-to-NAS local network (LAN) speed test using 4 MB HTTP chunks. */
(() => {
  "use strict";

  const CHUNK_BYTES = 4 * 1024 * 1024;
  const STREAMS = 4;
  const PING_SAMPLES = 12;
  const WARMUP_MS = 1000;
  const MEASURE_MS = 5000;
  const SAMPLE_TICK_MS = 100;

  let cachedUploadBuf = null;

  function uploadBuffer() {
    if (cachedUploadBuf) {
      return cachedUploadBuf;
    }
    const buf = new Uint8Array(CHUNK_BYTES);
    const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
      for (let off = 0; off < buf.length; off += 65536) {
        cryptoObj.getRandomValues(buf.subarray(off, Math.min(off + 65536, buf.length)));
      }
    } else {
      let seed = 0x12345678;
      for (let i = 0; i < buf.length; i += 1) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        buf[i] = seed & 0xff;
      }
    }
    cachedUploadBuf = buf;
    return buf;
  }

  function summarizePing(values) {
    if (!values.length) {
      return null;
    }
    const ordered = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(ordered.length / 2);
    const median = ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
    const p95Idx = Math.min(ordered.length - 1, Math.floor((ordered.length - 1) * 0.95));
    let diffSum = 0;
    for (let i = 1; i < values.length; i += 1) {
      diffSum += Math.abs(values[i] - values[i - 1]);
    }
    return {
      latency: Math.round(median * 100) / 100,
      p95: Math.round(ordered[p95Idx] * 100) / 100,
      low: Math.round(ordered[0] * 100) / 100,
      high: Math.round(ordered[ordered.length - 1] * 100) / 100,
      jitter: values.length > 1 ? Math.round((diffSum / (values.length - 1)) * 100) / 100 : 0
    };
  }

  function createLanRunner(deps) {
    const { baseUrl, requestOptions, onUpdate } = deps;
    const fetchFn = deps.fetch || ((...args) => fetch(...args));
    const nowFn = deps.now || (() => performance.now());

    let active = false;
    let controller = null;
    let snap = null;

    function emit() {
      if (onUpdate && snap) {
        onUpdate(snapshot());
      }
    }

    function snapshot() {
      return snap ? { ...snap, ping: snap.ping ? { ...snap.ping } : null, down: snap.down ? { ...snap.down } : null, up: snap.up ? { ...snap.up } : null } : null;
    }

    async function measurePing(signal) {
      const samples = [];
      for (let i = 0; i < PING_SAMPLES; i += 1) {
        if (signal.aborted) {
          return null;
        }
        const opts = requestOptions("GET");
        opts.signal = signal;
        const t0 = nowFn();
        const resp = await fetchFn(baseUrl + "/lan/ping?r=" + i + "_" + Date.now(), opts);
        if (!resp.ok) {
          throw { status: resp.status, code: "http_" + resp.status };
        }
        await resp.json().catch(() => null);
        const rtt = Math.max(0.01, nowFn() - t0);
        if (i > 0 || PING_SAMPLES === 1) {
          samples.push(rtt);
        }
        snap.ping = summarizePing(samples);
        snap.progress = 0.02 + 0.12 * ((i + 1) / PING_SAMPLES);
        emit();
      }
      return snap.ping;
    }

    async function measureTransfer(direction, baseProg, spanProg, signal) {
      if (signal.aborted) {
        return null;
      }
      const t0 = nowFn();
      const totalDuration = WARMUP_MS + MEASURE_MS;
      let totalBytes = 0;
      let warmBytes = null;
      let warmMs = null;
      let peakMbps = 0;
      const samples = [[0, 0]];
      let failed = null;
      let stopped = false;

      const phaseCtrl = new AbortController();
      const onOuterAbort = () => phaseCtrl.abort();
      signal.addEventListener("abort", onOuterAbort, { once: true });

      const updateMetrics = () => {
        const elapsed = Math.max(1, nowFn() - t0);
        if (warmBytes === null && elapsed >= WARMUP_MS && totalBytes > 0) {
          warmBytes = totalBytes;
          warmMs = elapsed;
        }
        samples.push([elapsed, totalBytes]);
        while (samples.length > 2 && samples[1][0] <= elapsed - 1000) {
          samples.shift();
        }
        const winDt = elapsed - samples[0][0];
        const live = winDt >= 150 ? ((totalBytes - samples[0][1]) * 8) / (winDt / 1000) / 1e6 : 0;
        let avg = live;
        if (warmBytes !== null && elapsed - warmMs >= 150) {
          avg = ((totalBytes - warmBytes) * 8) / ((elapsed - warmMs) / 1000) / 1e6;
          peakMbps = Math.max(peakMbps, live);
        }
        const rounded = Math.round(avg * 100) / 100;
        snap[direction] = {
          mbps: rounded,
          live_mbps: Math.round(live * 100) / 100,
          peak_mbps: Math.round(Math.max(peakMbps, rounded) * 100) / 100,
          bytes: totalBytes
        };
        snap.progress = Math.min(1, baseProg + spanProg * Math.min(1, elapsed / totalDuration));
        emit();
      };

      async function downloadWorker(workerId) {
        let seq = 0;
        while (!stopped && !phaseCtrl.signal.aborted && nowFn() - t0 < totalDuration) {
          seq += 1;
          const opts = requestOptions("GET");
          opts.signal = phaseCtrl.signal;
          const resp = await fetchFn(baseUrl + "/lan/down?size=" + CHUNK_BYTES + "&r=" + workerId + "_" + seq, opts);
          if (!resp.ok) {
            const errData = await resp.json().catch(() => null);
            throw { status: resp.status, code: (errData && errData.error) || "http_" + resp.status };
          }
          if (resp.body && typeof resp.body.getReader === "function") {
            const reader = resp.body.getReader();
            let streamDone = false;
            try {
              while (!stopped && !phaseCtrl.signal.aborted && nowFn() - t0 < totalDuration) {
                const chunk = await reader.read();
                if (chunk.done) {
                  streamDone = true;
                  break;
                }
                if (chunk.value) {
                  totalBytes += chunk.value.byteLength || chunk.value.length || 0;
                }
              }
            } finally {
              if (!streamDone) {
                reader.cancel().catch(() => {});
              }
            }
          } else {
            const buf = await resp.arrayBuffer();
            totalBytes += buf.byteLength || 0;
          }
        }
      }

      async function uploadWorker(workerId) {
        const payload = uploadBuffer();
        let seq = 0;
        while (!stopped && !phaseCtrl.signal.aborted && nowFn() - t0 < totalDuration) {
          seq += 1;
          const opts = requestOptions("POST");
          opts.headers["Content-Type"] = "application/octet-stream";
          opts.body = payload;
          opts.signal = phaseCtrl.signal;
          const resp = await fetchFn(baseUrl + "/lan/up?r=" + workerId + "_" + seq, opts);
          if (!resp.ok) {
            const errData = await resp.json().catch(() => null);
            throw { status: resp.status, code: (errData && errData.error) || "http_" + resp.status };
          }
          const data = await resp.json().catch(() => null);
          totalBytes += data && typeof data.bytes === "number" ? data.bytes : CHUNK_BYTES;
        }
      }

      const workers = [];
      for (let w = 0; w < STREAMS; w += 1) {
        const fn = direction === "down" ? downloadWorker(w) : uploadWorker(w);
        workers.push(
          fn.catch((err) => {
            if (!stopped && !signal.aborted && !failed) {
              failed = err;
              phaseCtrl.abort();
            }
          })
        );
      }

      const timer = setInterval(() => {
        if (!stopped && !phaseCtrl.signal.aborted) {
          updateMetrics();
          if (nowFn() - t0 >= totalDuration) {
            stopped = true;
            phaseCtrl.abort();
          }
        }
      }, SAMPLE_TICK_MS);

      const watchdog = setTimeout(() => {
        stopped = true;
        phaseCtrl.abort();
      }, totalDuration + 250);

      try {
        await Promise.all(workers);
      } finally {
        clearInterval(timer);
        clearTimeout(watchdog);
        signal.removeEventListener("abort", onOuterAbort);
      }

      if (failed) {
        throw failed;
      }
      updateMetrics();
      return snap[direction];
    }

    async function start() {
      if (active) {
        return snapshot();
      }
      active = true;
      controller = new AbortController();
      const tStart = nowFn();
      snap = {
        status: "running",
        phase: "ping",
        progress: 0,
        ping: null,
        down: null,
        up: null,
        elapsed: 0,
        error: null
      };
      emit();
      function finish(status) {
        snap.status = status;
        snap.phase = "done";
        if (status === "done") {
          snap.progress = 1;
        }
        snap.elapsed = Math.round(((nowFn() - tStart) / 1000) * 10) / 10;
        emit();
        return snapshot();
      }
      try {
        await measurePing(controller.signal);
        if (controller.signal.aborted) {
          return finish("cancelled");
        }
        snap.phase = "download";
        emit();
        await measureTransfer("down", 0.14, 0.43, controller.signal);
        if (controller.signal.aborted) {
          return finish("cancelled");
        }
        snap.phase = "upload";
        emit();
        await measureTransfer("up", 0.57, 0.43, controller.signal);
        return finish(controller.signal.aborted ? "cancelled" : "done");
      } catch (err) {
        if (controller.signal.aborted) {
          return finish("cancelled");
        }
        snap.error = { code: (err && err.code) || "offline", detail: (err && err.detail) || "" };
        return finish("error");
      } finally {
        active = false;
        controller = null;
      }
    }

    function stop() {
      if (controller) {
        controller.abort();
      }
    }

    return {
      running: () => active,
      start,
      stop,
      snapshot
    };
  }

  window.NASpeedLan = {
    CHUNK_BYTES,
    STREAMS,
    PING_SAMPLES,
    createLanRunner,
    summarizePing
  };
})();
