// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
/* NASpeed - history view, chart picking, lazy thumbnails and CSV export. */
(() => {
  "use strict";

  function createHistory(deps) {
    const {
      state,
      PAGE_SIZES,
      $,
      el,
      svgEl,
      format,
      prefs,
      charts,
      reduceMotion,
      showMiniTraces,
      t,
      tn,
      announce,
      errorText,
      fmtInt,
      fmtSpeed,
      fmtSpeedUnit,
      fmtMs,
      fmtBytes,
      fmtSeconds,
      fmtDate,
      serverLine,
      setPairs,
      cpuFacts,
      markSeg
    } = deps;

    // Results are immutable except user notes; cache details and track note values.
    const detailCache = new Map();
    const cachedNotes = new Map();
    let listShowsTraces = false;
    let listSwap = 0;
    let thumbnailObserver = null;
    let medianCache = { items: null, values: null };
    let histCompareToken = 0;

    function disconnectObserver() {
      window.clearTimeout(listSwap);
      listSwap = 0;
      delete $("h-list").dataset.leaving;
      if (thumbnailObserver) {
        thumbnailObserver.disconnect();
        thumbnailObserver = null;
      }
    }

    function showsTraces() {
      return listShowsTraces;
    }

    function filteredHistory() {
      const items = (state.history && state.history.items) || [];
      return format.filterHistory(items, {
        range: state.historyRange || "all",
        trigger: state.historyTrigger || "all",
        provider: state.historyFilter || "",
        server: state.historyServer || ""
      });
    }

    function historyMedians(items) {
      if (medianCache.items === items) {
        return medianCache.values;
      }
      const values = {
        down: format.medianSpeed(items, "download"),
        up: format.medianSpeed(items, "upload"),
        ping: format.median(items.map(format.latencyOf))
      };
      medianCache = { items, values };
      return values;
    }

    function loadDetails(ids) {
      const missing = ids.filter((id) => !detailCache.has(id));
      if (missing.length) {
        const batch = deps.api("GET", "/history?ids=" + missing.map(encodeURIComponent).join(",")).then((data) => {
          return new Map(data.items.map((item) => [item.id, item]));
        });
        missing.forEach((id) => {
          const entry = batch.then((items) => {
            if (!items.has(id)) {
              throw deps.historyChangedError();
            }
            const item = items.get(id);
            cachedNotes.set(id, item.note || "");
            return item;
          }).catch((error) => {
            if (detailCache.get(id) === entry) {
              detailCache.delete(id);
              cachedNotes.delete(id);
            }
            throw error;
          });
          detailCache.set(id, entry);
        });
      }
      return ids.map((id) => detailCache.get(id));
    }

    function historyFeedback() {
      const unavailable = !state.history || state.historyLoading || !!state.historyError;
      $("h-clear").disabled = unavailable;
      $("h-export").disabled = unavailable || state.exporting;
      $("h-export-json").disabled = unavailable || state.exporting;
      $("h-import-json").disabled = !state.history || state.historyLoading || !!state.importing;
      $("h-compare-open").disabled = unavailable || !state.history || state.history.items.length < 2;
      $("h-filter").disabled = state.exporting;
      $("h-range-filter").disabled = state.exporting;
      $("h-trigger-filter").disabled = state.exporting;
      $("h-server-filter").disabled = state.exporting;
      $("h-trend-mode").disabled = unavailable;
      let message = state.historyError || state.historyNotice;
      if (!message && state.historyLoading && !state.history) {
        message = t("hist.loading");
      }
      $("h-feedback").hidden = !message;
      $("h-feedback-text").textContent = message;
      $("h-retry").hidden = !state.historyError;
    }

    function loadHistory(notice) {
      const request = ++state.historyRequest;
      state.historyLoading = true;
      state.historyError = "";
      state.historyNotice = notice || "";
      historyFeedback();
      return deps.api("GET", "/history?summary=1").then(
        (data) => {
          if (request !== state.historyRequest) {
            return;
          }
          const previous = state.history;
          state.historyLoading = false;
          state.history = data;
          state.historyCount = data.count || 0;
          const ids = new Set(data.items.map((item) => item.id));
          const freshNotes = new Map(data.items.map((item) => [item.id, item.note || ""]));
          const prevNotes = new Map(
            previous && Array.isArray(previous.items)
              ? previous.items.map((item) => [item.id, item.note || ""])
              : []
          );
          detailCache.forEach((_, id) => {
            const noteChanged =
              (cachedNotes.has(id) && cachedNotes.get(id) !== freshNotes.get(id)) ||
              (prevNotes.has(id) && prevNotes.get(id) !== freshNotes.get(id));
            if (!ids.has(id) || noteChanged) {
              detailCache.delete(id);
              cachedNotes.delete(id);
            }
          });
          if (state.pinned) {
            if (!ids.has(state.pinned.id)) {
              state.pinned = null;
            } else {
              state.pinned.note = freshNotes.get(state.pinned.id);
            }
          }
          if (state.lastResult) {
            if (!ids.has(state.lastResult.id)) {
              state.lastResult = null;
              if (data.items.length && !state.running) {
                deps.loadLast();
              }
            } else {
              state.lastResult.note = freshNotes.get(state.lastResult.id);
            }
          }
          historyFeedback();
          if (!previous || !data.revision || previous.revision !== data.revision || previous.limit !== data.limit ||
              previous.enabled !== data.enabled || deps.getHistoryLanguage() !== deps.getLang()) {
            resetDownload();
            resetJsonDownload();
            if (state.view === "history") {
              deps.renderHistory();
            } else {
              deps.setHistoryLanguage(""); // The new snapshot has not been drawn yet.
            }
          }
        },
        (error) => {
          if (request !== state.historyRequest || state.gate) {
            return;
          }
          state.historyLoading = false;
          state.historyError = t("hist.loadFailed") + " " + errorText(error);
          historyFeedback();
        }
      );
    }

    function pinResult(result) {
      if (state.running) {
        return;
      }
      state.pinned = result;
      deps.showView("test");
      deps.renderTest();
      $("status-title").focus();
    }

    function renderHistoryFigures(items) {
      const picked = state.chartPicked ? state.chartItems[state.chartIndex] : null;
      const medians = picked ? null : historyMedians(items);
      charts.setChartContext(picked);
      [
        ["h-down", picked ? format.speedOf(picked, "download") : medians.down, fmtSpeed, "down", true],
        ["h-up", picked ? format.speedOf(picked, "upload") : medians.up, fmtSpeed, "up", true],
        ["h-ping", picked ? format.latencyOf(picked) : medians.ping, fmtMs, "ping", false]
      ].forEach((figure) => {
        const caption = $(figure[0]).querySelector(".caption");
        const suffix = figure[4] && deps.useGbps(figure[1]) ? ".gb" : "";
        caption.dataset.i18n = (picked ? figure[3] + ".caption" : "hist.median." + figure[3]) + suffix;
        caption.textContent = t(caption.dataset.i18n);
        charts.tweenFigure($(figure[0] + "-value"), figure[1], figure[2]);
      });
    }

    // A column picked in the chart shows its result in the three tiles above it; picking
    // it again brings back the medians. With keep, the arrow keys move the pick along.
    function pickChart(index, keep) {
      const result = state.chartItems[index];
      if (!result) {
        return;
      }
      state.chartPicked = !keep && state.chartPicked === result.id ? null : result.id;
      state.chartIndex = index;
      charts.announceChartSelection();
      renderHistoryFigures(state.chartItems);
    }

    function clearChartPick() {
      if (!state.chartPicked) {
        return;
      }
      state.chartPicked = null;
      charts.announceChartSelection();
      renderHistoryFigures(state.chartItems);
    }

    function setFilter(providerId) {
      const next = providerId || "";
      if (state.historyFilter === next) {
        return;
      }
      resetDownload();
      state.historyFilter = next;
      state.historyPage = 1;
      deps.renderHistory("fresh");
    }

    function setFilters(patch) {
      const p = patch || {};
      let changed = false;
      if (p.provider !== undefined && p.provider !== state.historyFilter) {
        state.historyFilter = p.provider || "";
        changed = true;
      }
      if (p.range !== undefined && p.range !== state.historyRange) {
        state.historyRange = p.range || "all";
        changed = true;
      }
      if (p.trigger !== undefined && p.trigger !== state.historyTrigger) {
        state.historyTrigger = p.trigger || "all";
        changed = true;
      }
      if (p.server !== undefined && p.server !== state.historyServer) {
        state.historyServer = p.server || "";
        changed = true;
      }
      if (!changed) {
        return;
      }
      resetDownload();
      state.historyPage = 1;
      deps.renderHistory("fresh");
    }

    function setTrendMode(mode) {
      const next = mode === "day" ? "day" : "hour";
      if (state.historyTrendMode === next) {
        return;
      }
      state.historyTrendMode = next;
      renderHistory();
    }

    function renderProviderTable(items) {
      const groups = {};
      const order = [];
      items.forEach((result) => {
        if (!groups[result.provider]) {
          groups[result.provider] = { name: result.provider_name || result.provider, items: [] };
          order.push(result.provider);
        }
        groups[result.provider].items.push(result);
      });
      order.sort((a, b) => groups[b].items.length - groups[a].items.length);
      const body = $("h-table-body");
      body.textContent = "";
      order.forEach((id) => {
        const group = groups[id];
        const active = state.historyFilter === id;
        const row = el("tr");
        row.dataset.active = String(active);
        const nameCell = el("td");
        const filterButton = el("button", "prov-filter", group.name);
        filterButton.type = "button";
        filterButton.setAttribute("aria-pressed", String(active));
        filterButton.addEventListener("click", () => {
          setFilter(state.historyFilter === id ? "" : id);
        });
        nameCell.append(filterButton);
        row.append(
          nameCell,
          el("td", "num", fmtInt(group.items.length)),
          el("td", "num", deps.fmtSpeedTable(format.medianSpeed(group.items, "download"))),
          el("td", "num", deps.fmtSpeedTable(format.medianSpeed(group.items, "upload"))),
          el("td", "num", fmtMs(format.median(group.items.map(format.latencyOf))))
        );
        body.append(row);
      });
    }

    function directionFacts(direction) {
      if (!direction) {
        return "—";
      }
      const tcp = direction.tcp || {};
      const facts = [
        fmtSpeedUnit(direction.mbps),
        t("fact.peak", { v: fmtSpeed(direction.peak_mbps) }),
        direction.streams ? tn("fact.streams", direction.streams) : "",
        format.isNumber(direction.latency) ? t("fact.loaded", { v: fmtMs(direction.latency) }) : "",
        format.isNumber(direction.latency_p95) ? t("fact.p95", { v: fmtMs(direction.latency_p95) }) : "",
        tcp.retrans > 0 ? tn("fact.retrans", tcp.retrans) : "",
        format.isNumber(direction.server_mbps) ? t("fact.serverMbps", { v: fmtSpeedUnit(direction.server_mbps) }) : ""
      ];
      return format.joined(facts.concat(cpuFacts(direction.cpu)));
    }

    /* A delete that did not go through: say so in the history feedback banner. */
    function historyFailed(error) {
      if (!state.gate) {
        const text = errorText(error);
        state.historyNotice = text;
        historyFeedback();
        announce(text);
      }
    }

    function fillPanel(bar, result) {
      const client = result.client || {};
      const ping = result.ping || {};
      const bytes = ((result.download && result.download.bytes) || 0) + ((result.upload && result.upload.bytes) || 0);
      const panel = el("dl", "pairs bar-panel");
      const rows = [
        [t("hist.col.server"), format.joined([serverLine(result.server), result.server && result.server.host]) || "—"],
        [t("route.isp"), client.isp || "—"],
        [result.ip_family ? t("route.ip") + " (IPv" + result.ip_family + ")" : t("route.ip"), client.ip || "—"],
        [t("hist.col.ping"), format.joined([
          fmtMs(ping.latency) + " ms",
          format.isNumber(ping.p95) ? t("fact.p95", { v: fmtMs(ping.p95) }) : "",
          t("fact.jitter", { v: fmtMs(ping.jitter) })
        ])],
        [t("hist.col.down"), directionFacts(result.download)],
        [t("hist.col.up"), directionFacts(result.upload)],
        [t("route.data"), bytes ? fmtBytes(bytes) : "—"],
        [t("route.time"), fmtSeconds(result.duration)]
      ];
      if (result.bufferbloat && result.bufferbloat.grade) {
        rows.push([
          t("compare.col.bloat"),
          {
            node: deps.bloatBadge(result.bufferbloat, true),
            sig: result.bufferbloat.grade + ":" + result.bufferbloat.delta_ms
          }
        ]);
      }
      if (result.trigger === "scheduled") {
        rows.push([t("hist.col.trigger"), t("hist.trigger.scheduled")]);
      }
      if (result.nic && result.nic.name) {
        const nicParts = [format.nicLabel(result.nic)];
        if (Array.isArray(result.nic.warnings) && result.nic.warnings.length) {
          result.nic.warnings.forEach((w) => {
            nicParts.push(t("status.nic." + w));
          });
        }
        rows.push([t("route.nic"), format.joined(nicParts)]);
      }
      if (result.sla && result.sla.status) {
        const slaText = result.sla.status === "below"
          ? t("hist.sla.below", { breaches: (result.sla.breaches || []).join(", ") })
          : t("hist.sla.ok");
        rows.push([t("hist.col.sla"), slaText]);
      }
      setPairs(panel, rows);
      const noteRow = el("div", "note-row");
      const noteInput = el("input", "field note-input");
      noteInput.type = "text";
      noteInput.maxLength = 140;
      noteInput.value = result.note || "";
      noteInput.placeholder = t("hist.note.placeholder");
      noteInput.setAttribute("aria-label", t("hist.col.note"));
      const noteSave = el("button", "btn", t("hist.note.save"));
      noteSave.type = "button";
      const noteStatus = el("span", "note");
      noteStatus.setAttribute("role", "status");
      noteStatus.setAttribute("aria-live", "polite");
      noteSave.addEventListener("click", () => {
        const clean = noteInput.value.trim();
        noteSave.disabled = true;
        noteStatus.textContent = "";
        deps.api("POST", "/history/note", { id: result.id, note: clean }).then((res) => {
          const saved = res && res.item ? (res.item.note || "") : clean;
          result.note = saved;
          noteInput.value = saved;
          detailCache.set(result.id, Promise.resolve(result));
          cachedNotes.set(result.id, saved);
          if (state.history) {
            if (res && res.revision) {
              state.history.revision = res.revision;
            }
            if (Array.isArray(state.history.items)) {
              const match = state.history.items.find((item) => item.id === result.id);
              if (match) {
                match.note = saved;
              }
            }
          }
          if (state.pinned && state.pinned.id === result.id) {
            state.pinned.note = saved;
          }
          if (state.lastResult && state.lastResult.id === result.id) {
            state.lastResult.note = saved;
          }
          const provCell = bar.querySelector("summary .bar-prov");
          if (provCell) {
            const existing = provCell.querySelector(".badge-note");
            if (existing) {
              existing.remove();
            }
            if (saved) {
              const badge = el("span", "badge badge-note", saved);
              badge.title = saved;
              provCell.append(badge);
            }
          }
          noteStatus.textContent = t("hist.note.saved");
        }, (error) => {
          noteStatus.textContent = errorText(error);
        }).finally(() => {
          noteSave.disabled = false;
        });
      });
      noteInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          noteSave.click();
        }
      });
      noteRow.append(noteInput, noteSave, noteStatus);
      panel.append(noteRow);

      const actions = el("div", "bar-actions");
      const open = el("button", "btn", t("hist.open"));
      open.type = "button";
      open.addEventListener("click", () => {
        pinResult(result);
      });
      const share = el("button", "btn", t("share.open"));
      share.type = "button";
      share.addEventListener("click", () => {
        deps.openShare(result);
      });
      const cmp = el("button", "btn", t("hist.compare.row"));
      cmp.type = "button";
      cmp.hidden = !state.history || state.history.items.length < 2;
      cmp.addEventListener("click", () => {
        openHistCompare(result.id);
      });
      const copy = el("button", "btn", t("action.copy"));
      copy.type = "button";
      copy.addEventListener("click", () => {
        deps.copyResult(copy, result);
      });
      const remove = el("button", "btn btn-danger", t("hist.delete"));
      remove.type = "button";
      remove.addEventListener("click", () => {
        deps.confirmDialog(t("hist.delete.title"), t("hist.delete.body"), t("hist.delete"), true).then((yes) => {
          if (!yes) {
            return;
          }
          deps.api("POST", "/history/delete", { id: result.id }).then(() => {
            if (state.pinned && state.pinned.id === result.id) {
              state.pinned = null;
            }
            loadHistory();
          }, historyFailed);
        });
      });
      actions.append(open, share, cmp, copy, remove);
      panel.append(actions);
      bar.append(panel);
    }

    function attachThumbnails(visible) {
      const promises = loadDetails(visible.map((item) => item.id));
      visible.forEach((item, index) => {
        promises[index].then((detail) => {
          if (item.thumbnail.isConnected) {
            item.thumbnail.replaceWith(charts.miniTrace(detail));
          }
        }).catch(() => {
          // Thumbnails are decorative. Opening the row retries and reports a detail error.
        });
      });
    }

    function renderHistoryList(items, motion) {
      disconnectObserver();
      const animate = Boolean(motion) && !reduceMotion.matches;
      const size = state.historyPageSize;
      clampPage(items.length);
      const first = (state.historyPage - 1) * size;
      const list = $("h-list");
      list.textContent = "";
      list.dataset.motion = animate ? motion : "";
      const autoUnit = deps.isAutoUnit();
      const head = el("div", "h-list-head");
      head.append(
        el("span", "", ""),
        el("span", "", format.joined([t("hist.col.provider"), t("hist.col.server")])),
        el("span", "", ""),
        el("span", "num", autoUnit ? t("hist.col.down") : t("hist.col.down") + " (" + t("unit.speed") + ")"),
        el("span", "num", autoUnit ? t("hist.col.up") : t("hist.col.up") + " (" + t("unit.speed") + ")"),
        el("span", "num", t("hist.col.ping") + " (ms)")
      );
      list.append(head);
      const page = items.slice(first, first + size);
      listShowsTraces = showMiniTraces.matches && state.view === "history";
      const useObserver = listShowsTraces && typeof window.IntersectionObserver === "function";
      const pendingThumbs = new Map();
      if (useObserver) {
        thumbnailObserver = new window.IntersectionObserver((entries, observer) => {
          const visible = [];
          entries.forEach((entry) => {
            if (!entry.isIntersecting) {
              return;
            }
            observer.unobserve(entry.target);
            const target = pendingThumbs.get(entry.target);
            if (target) {
              pendingThumbs.delete(entry.target);
              visible.push(target);
            }
          });
          if (visible.length) {
            attachThumbnails(visible);
          }
        }, { rootMargin: "200px 0px" });
      }
      const eagerItems = [];
      const unit = t("unit.speed");
      page.forEach((result, index) => {
        const bar = el("details", animate ? "bar row-in" : "bar");
        if (animate) {
          bar.style.setProperty("--i", String(Math.min(index, 12))); // one after another
        }
        const summary = el("summary");
        const thumbnail = svgEl("svg", "mini");
        thumbnail.setAttribute("aria-hidden", "true");
        const downValue = format.speedOf(result, "download");
        const upValue = format.speedOf(result, "upload");
        const downCell = el("span", "bar-num bar-down", autoUnit ? deps.fmtSpeedTable(downValue) : fmtSpeed(downValue));
        const upCell = el("span", "bar-num bar-up", autoUnit ? deps.fmtSpeedTable(upValue) : fmtSpeed(upValue));
        if (autoUnit) {
          downCell.dataset.hasUnit = "true";
          upCell.dataset.hasUnit = "true";
        } else {
          downCell.dataset.unit = unit;
          upCell.dataset.unit = unit;
        }
        const provCell = el(
          "span",
          "bar-prov",
          format.joined([result.provider_name || result.provider, format.serverLabel(result.server)])
        );
        if (result.trigger === "scheduled") {
          provCell.append(el("span", "badge badge-auto", t("hist.badge.auto")));
        }
        if (result.sla && result.sla.status === "below") {
          provCell.append(el("span", "badge badge-warn", t("hist.badge.slaBelow")));
        }
        if (result.note) {
          const noteBadge = el("span", "badge badge-note", result.note);
          noteBadge.title = result.note;
          provCell.append(noteBadge);
        }
        summary.append(
          el("span", "bar-date", fmtDate(result.ts)),
          provCell,
          thumbnail,
          downCell,
          upCell,
          el("span", "bar-num bar-ping", fmtMs(format.latencyOf(result)))
        );
        if (thumbnailObserver) {
          pendingThumbs.set(bar, { id: result.id, thumbnail });
          thumbnailObserver.observe(bar);
        } else if (listShowsTraces) {
          eagerItems.push({ id: result.id, thumbnail });
        }
        bar.append(summary);
        bar.addEventListener("toggle", function loadPanel() {
          if (!bar.open || bar.dataset.filled) {
            return;
          }
          bar.dataset.filled = "1";
          const status = el("div", "bar-actions");
          const note = el("span", "note", t("hist.loading"));
          note.setAttribute("role", "status");
          status.append(note);
          bar.append(status);
          loadDetails([result.id])[0].then((detail) => {
            if (bar.isConnected) {
              status.remove();
              fillPanel(bar, detail);
            }
          }, (error) => {
            if (!bar.isConnected || state.gate) {
              return;
            }
            note.textContent = errorText(error);
            const retry = el("button", "btn", t("err.retry"));
            retry.type = "button";
            retry.addEventListener("click", () => {
              status.remove();
              delete bar.dataset.filled;
              if (error.code === "history_changed") {
                loadHistory(t("err.history_changed"));
              } else {
                loadPanel();
              }
            });
            status.append(retry);
          });
        });
        list.append(bar);
      });
      if (eagerItems.length) {
        attachThumbnails(eagerItems);
      }
      renderPager(items.length);
    }

    // Keeps the page on show within the results there are; returns how many pages.
    function clampPage(count) {
      const pages = Math.max(1, Math.ceil(count / state.historyPageSize));
      state.historyPage = Math.min(Math.max(1, state.historyPage), pages);
      return pages;
    }

    // The bar under the History list: the pages, the results on show and how many a page
    // holds. It hides while everything fits on the smallest page.
    function renderPager(total) {
      const pager = $("h-pager");
      pager.hidden = total <= PAGE_SIZES[0];
      if (pager.hidden) {
        return;
      }
      const pages = clampPage(total);
      const page = state.historyPage;
      const first = (page - 1) * state.historyPageSize;
      const box = $("h-page-nums");
      const focused = box.contains(document.activeElement) ? document.activeElement.dataset.page : "";
      box.textContent = "";
      format.pageSlots(page, pages).forEach((number) => {
        if (!number) {
          const gap = el("span", "pg-gap", "…");
          gap.setAttribute("aria-hidden", "true");
          box.append(gap);
          return;
        }
        const button = el("button", "pg", fmtInt(number));
        button.type = "button";
        button.dataset.page = String(number);
        button.setAttribute("aria-label", t("hist.page.number", { page: fmtInt(number) }));
        if (number === page) {
          button.setAttribute("aria-current", "page");
        }
        button.addEventListener("click", () => {
          turnPage(number);
        });
        box.append(button);
      });
      if (focused) {
        (box.querySelector('[data-page="' + focused + '"]') || box.querySelector("[aria-current]")).focus();
      }
      $("h-page-turn").hidden = pages <= 1;
      $("h-page-prev").disabled = page <= 1;
      $("h-page-next").disabled = page >= pages;
      $("h-page-status").textContent = t("hist.page.status", { page: fmtInt(page), pages: fmtInt(pages) });
      $("h-range").textContent = t("hist.page.range", {
        from: fmtInt(first + 1),
        to: fmtInt(Math.min(total, first + state.historyPageSize)),
        total: fmtInt(total)
      });
    }

    // Another page of the History list: the pager answers at once, the rows on show slip
    // away and the new ones come in one after another.
    function swapHistoryList(motion) {
      const list = $("h-list");
      const top = document.querySelector(".top");
      if (list.getBoundingClientRect().top < Math.max(0, top ? top.getBoundingClientRect().bottom : 0)) {
        list.scrollIntoView({ block: "start", behavior: reduceMotion.matches ? "auto" : "smooth" });
      }
      const items = filteredHistory();
      const pages = clampPage(items.length);
      announce(t("hist.page.status", { page: fmtInt(state.historyPage), pages: fmtInt(pages) }));
      renderPager(items.length);
      window.clearTimeout(listSwap);
      if (reduceMotion.matches) {
        renderHistoryList(items);
        return;
      }
      list.dataset.leaving = motion;
      listSwap = window.setTimeout(() => {
        delete list.dataset.leaving;
        renderHistoryList(items, motion);
      }, 140);
    }

    function turnPage(page) {
      const pages = clampPage(filteredHistory().length);
      const next = Math.min(Math.max(1, page), pages);
      if (next !== state.historyPage) {
        const motion = next > state.historyPage ? "next" : "prev";
        state.historyPage = next;
        swapHistoryList(motion);
      }
    }

    function pickPageSize(size) {
      if (size === state.historyPageSize) {
        return;
      }
      const first = (state.historyPage - 1) * state.historyPageSize;
      state.historyPageSize = size;
      state.historyPage = Math.floor(first / size) + 1; // the first result on show stays on show
      prefs.set("historyPageSize", size);
      markSeg("h-page-size", size);
      swapHistoryList("fresh");
    }

    function renderHistory(motion) {
      const data = state.history;
      deps.setHistoryLanguage(deps.getLang());
      const all = data ? data.items : [];
      const empty = !all.length;
      ["h-down", "h-up", "h-ping", "h-list"].forEach((id) => {
        $(id).hidden = empty;
      });
      ["h-head", "h-chart", "h-table"].forEach((name) => {
        document.querySelector("." + name).hidden = empty;
      });
      $("h-empty").hidden = !empty || !data;
      if (empty) {
        disconnectObserver();
        $("h-pager").hidden = true;
        $("h-trends").hidden = true;
        $("h-compare-open").hidden = true;
        if (!data) {
          return;
        }
        $("h-empty-title").textContent = t(data.enabled === false ? "hist.disabled" : "hist.empty");
        $("h-empty-sub").textContent = data.enabled === false ? "" : t("hist.empty.sub");
        return;
      }

      // Provider and server filters, rebuilt from what the history holds.
      const filter = $("h-filter");
      const names = {};
      const servers = new Set();
      all.forEach((result) => {
        names[result.provider] = result.provider_name || result.provider;
        const srvLabel = format.serverLabel(result.server);
        if (srvLabel) {
          servers.add(srvLabel);
        }
      });
      if (state.historyFilter && !names[state.historyFilter]) {
        state.historyFilter = "";
      }
      if (state.historyServer && !servers.has(state.historyServer)) {
        state.historyServer = "";
      }
      filter.textContent = "";
      const first = el("option", "", t("hist.all"));
      first.value = "";
      filter.append(first);
      Object.keys(names).forEach((id) => {
        const option = el("option", "", names[id]);
        option.value = id;
        filter.append(option);
      });
      filter.value = state.historyFilter;

      const srvFilter = $("h-server-filter");
      srvFilter.textContent = "";
      const firstSrv = el("option", "", t("hist.server.all"));
      firstSrv.value = "";
      srvFilter.append(firstSrv);
      Array.from(servers).sort().forEach((name) => {
        const option = el("option", "", name);
        option.value = name;
        srvFilter.append(option);
      });
      srvFilter.value = state.historyServer || "";
      $("h-range-filter").value = state.historyRange || "all";
      $("h-trigger-filter").value = state.historyTrigger || "all";

      const hasActiveFilter = !!(
        state.historyFilter ||
        state.historyServer ||
        (state.historyRange && state.historyRange !== "all") ||
        (state.historyTrigger && state.historyTrigger !== "all")
      );
      $("h-filter-clear").hidden = !hasActiveFilter;
      $("h-compare-open").hidden = all.length < 2;

      const items = filteredHistory();
      $("h-count").textContent = tn("hist.count", all.length);
      $("h-limit").textContent =
        data.enabled === false ? t("hist.disabled") : t("hist.limit", { max: fmtInt(data.limit) });
      charts.drawSkyline(items);

      const trendBox = $("h-trends");
      const trendMode = state.historyTrendMode === "day" ? "day" : "hour";
      $("h-trend-mode").value = trendMode;
      const buckets = format.computeTrends(items, trendMode);
      const activeBuckets = buckets.filter((b) => b.count > 0);
      trendBox.hidden = activeBuckets.length < 1;
      if (!trendBox.hidden) {
        const dayLabels = trendMode === "day" ? t("hist.trend.weekdays").split(",") : null;
        const summaryNote = t(
          trendMode === "day" ? "hist.trend.note_day" : "hist.trend.note_hour",
          { n: fmtInt(items.length) }
        );
        charts.drawTrends(buckets, trendMode, dayLabels, summaryNote);
      }

      renderHistoryFigures(state.chartItems);
      renderProviderTable(all);
      renderHistoryList(items, motion);
    }

    function createDownloadSlot(exportId, linkId) {
      let timer = 0;
      const reset = () => {
        window.clearTimeout(timer);
        timer = 0;
        const link = $(linkId);
        if (link.hasAttribute("href")) {
          const url = link.href;
          link.removeAttribute("href");
          if (URL.revokeObjectURL) {
            window.setTimeout(() => { URL.revokeObjectURL(url); }, 2000);
          }
        }
        link.hidden = true;
        $(exportId).hidden = false;
      };
      const scheduleReset = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(reset, 2000);
      };
      const publish = (blob) => {
        reset();
        const url = URL.createObjectURL(blob);
        const link = $(linkId);
        link.href = url;
        // The link also works with a fresh user gesture when a browser blocks the synthetic click.
        $(exportId).hidden = true;
        link.hidden = false;
        link.click();
      };
      return { reset, scheduleReset, publish };
    }

    const csvSlot = createDownloadSlot("h-export", "h-download");
    const jsonSlot = createDownloadSlot("h-export-json", "h-download-json");
    const resetDownload = csvSlot.reset;
    const scheduleDownloadReset = csvSlot.scheduleReset;
    const resetJsonDownload = jsonSlot.reset;
    const scheduleJsonReset = jsonSlot.scheduleReset;

    function downloadCsv(items) {
      const csv = format.buildCsv(items);
      csvSlot.publish(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
    }

    function exportCsv() {
      if (!state.history || state.historyLoading || state.historyError || state.exporting) {
        return;
      }
      const filter = state.historyFilter;
      const filters = {
        range: state.historyRange || "all",
        trigger: state.historyTrigger || "all",
        provider: filter || "",
        server: state.historyServer || ""
      };
      state.exporting = true;
      state.historyNotice = t("hist.exporting");
      resetDownload();
      historyFeedback();
      deps.api("GET", "/history").then((data) => {
        if (state.view !== "history" || state.gate) {
          state.historyNotice = "";
          return;
        }
        const items = format.filterHistory(data.items || [], filters);
        if (!items.length) {
          return loadHistory(t("err.history_changed"));
        }
        downloadCsv(items);
        state.historyNotice = "";
      }).catch((error) => {
        state.historyNotice = errorText(error);
      }).finally(() => {
        state.exporting = false;
        historyFeedback();
      });
    }

    function exportJson() {
      if (!state.history || state.historyLoading || state.historyError || state.exporting) {
        return;
      }
      state.exporting = true;
      state.historyNotice = t("hist.exporting_json");
      resetJsonDownload();
      historyFeedback();
      deps.api("GET", "/history").then((data) => {
        if (state.view !== "history" || state.gate) {
          state.historyNotice = "";
          return;
        }
        const payload = {
          format: "naspeed-history-v1",
          exported_at: new Date().toISOString(),
          count: (data.items || []).length,
          items: data.items || []
        };
        jsonSlot.publish(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" }));
        state.historyNotice = "";
      }).catch((error) => {
        state.historyNotice = errorText(error);
      }).finally(() => {
        state.exporting = false;
        historyFeedback();
      });
    }

    function importJsonFile(file) {
      if (!file || state.importing || !state.history || state.historyLoading) {
        return Promise.resolve();
      }
      state.importing = true;
      historyFeedback();
      const readText = typeof file.text === "function"
        ? file.text()
        : Promise.reject(new Error("unreadable"));
      return readText.then((raw) => {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          state.historyNotice = t("hist.import.invalid");
          return null;
        }
        const items = Array.isArray(parsed)
          ? parsed
          : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
        if (!items || !items.length) {
          state.historyNotice = t("hist.import.invalid");
          return null;
        }
        return deps.confirmDialog(
          t("hist.import.title"),
          tn("hist.import.body", items.length),
          t("hist.import.ok"),
          false
        ).then((yes) => {
          if (!yes) {
            return null;
          }
          state.historyNotice = t("hist.importing");
          historyFeedback();
          return deps.api("POST", "/history/import", { items, mode: "merge" }).then(
            (res) => loadHistory(tn("hist.import.done", (res && res.imported) || 0)),
            (error) => { historyFailed(error); }
          );
        });
      }, () => {
        state.historyNotice = t("hist.import.invalid");
      }).catch((error) => {
        historyFailed(error);
      }).finally(() => {
        state.importing = false;
        historyFeedback();
      });
    }

    function signedDelta(diff, fmtValue, unit) {
      if (!format.isNumber(diff)) {
        return "—";
      }
      const sign = diff > 0 ? "+" : (diff < 0 ? "-" : "");
      return sign + fmtValue(Math.abs(diff)) + (unit ? " " + unit : "");
    }

    function renderHistCompare() {
      const aId = $("hc-select-a").value;
      const bId = $("hc-select-b").value;
      if (!aId || !bId) {
        return Promise.resolve();
      }
      histCompareToken += 1;
      const token = histCompareToken;
      const body = $("hc-table-body");
      body.textContent = "";
      $("hc-note").textContent = t("hist.loading");
      return Promise.all(loadDetails([aId, bId])).then(([a, b]) => {
        if (token !== histCompareToken) {
          return;
        }
        body.textContent = "";
        const rows = [
          [t("hist.col.date"), fmtDate(a.ts), fmtDate(b.ts), "—"],
          [
            t("hist.col.down"),
            fmtSpeedUnit(format.speedOf(a, "download")),
            fmtSpeedUnit(format.speedOf(b, "download")),
            format.isNumber(format.speedOf(a, "download")) && format.isNumber(format.speedOf(b, "download"))
              ? signedDelta(format.speedOf(b, "download") - format.speedOf(a, "download"), fmtSpeedUnit, "")
              : "—"
          ],
          [
            t("hist.col.up"),
            fmtSpeedUnit(format.speedOf(a, "upload")),
            fmtSpeedUnit(format.speedOf(b, "upload")),
            format.isNumber(format.speedOf(a, "upload")) && format.isNumber(format.speedOf(b, "upload"))
              ? signedDelta(format.speedOf(b, "upload") - format.speedOf(a, "upload"), fmtSpeedUnit, "")
              : "—"
          ],
          [
            t("hist.col.ping"),
            fmtMs(format.latencyOf(a)) + " ms",
            fmtMs(format.latencyOf(b)) + " ms",
            format.isNumber(format.latencyOf(a)) && format.isNumber(format.latencyOf(b))
              ? signedDelta(format.latencyOf(b) - format.latencyOf(a), fmtMs, "ms")
              : "—"
          ],
          [
            t("compare.col.bloat"),
            a.bufferbloat && a.bufferbloat.grade ? { node: deps.bloatBadge(a.bufferbloat, false) } : "—",
            b.bufferbloat && b.bufferbloat.grade ? { node: deps.bloatBadge(b.bufferbloat, false) } : "—",
            a.bufferbloat && b.bufferbloat && format.isNumber(a.bufferbloat.delta_ms) && format.isNumber(b.bufferbloat.delta_ms)
              ? signedDelta(b.bufferbloat.delta_ms - a.bufferbloat.delta_ms, fmtMs, "ms")
              : "—"
          ]
        ];
        rows.forEach((cols) => {
          const tr = el("tr");
          cols.forEach((col, idx) => {
            const td = el("td", idx > 0 ? "num" : "");
            if (col && typeof col === "object" && col.node) {
              td.append(col.node);
            } else {
              td.textContent = col;
            }
            tr.append(td);
          });
          body.append(tr);
        });
        charts.drawCompareOverlay($("hc-svg"), a.download, b.download);
        $("hc-note").textContent = t("hist.compare.note");
      }, (error) => {
        if (token === histCompareToken) {
          $("hc-note").textContent = errorText(error);
        }
      });
    }

    function openHistCompare(presetId) {
      const all = (state.history && state.history.items) || [];
      if (all.length < 2) {
        return;
      }
      const selA = $("hc-select-a");
      const selB = $("hc-select-b");
      selA.textContent = "";
      selB.textContent = "";
      all.forEach((r) => {
        const label = format.joined([
          fmtDate(r.ts),
          r.provider_name || r.provider,
          format.serverLabel(r.server)
        ]);
        const optA = el("option", "", label);
        optA.value = r.id;
        const optB = el("option", "", label);
        optB.value = r.id;
        selA.append(optA);
        selB.append(optB);
      });
      selA.value = presetId && all.some((r) => r.id === presetId) ? presetId : all[0].id;
      const other = all.find((r) => r.id !== selA.value) || all[1];
      selB.value = other.id;
      $("dlg-hist-compare").showModal();
      renderHistCompare();
    }

    function clearHistory() {
      const data = state.history;
      if (!data || !data.items.length || state.historyLoading || state.historyError) {
        return;
      }
      deps.confirmDialog(t("hist.clear.title"), tn("hist.clear.body", data.items.length), t("hist.clear"), true).then((yes) => {
        if (!yes) {
          return;
        }
        deps.api("POST", "/history/clear", { revision: data.revision }).then(() => {
          state.pinned = null;
          state.lastResult = null;
          loadHistory();
        }, (error) => {
          if (error.code === "history_changed") {
            loadHistory(t("err.history_changed"));
          } else {
            historyFailed(error);
          }
        });
      });
    }

    return {
      filteredHistory,
      setFilter,
      setFilters,
      setTrendMode,
      loadDetails,
      loadHistory,
      renderHistory,
      renderHistoryList,
      renderProviderTable,
      pickChart,
      clearChartPick,
      turnPage,
      pickPageSize,
      resetDownload,
      scheduleDownloadReset,
      resetJsonDownload,
      scheduleJsonReset,
      exportCsv,
      exportJson,
      importJsonFile,
      openHistCompare,
      renderHistCompare,
      clearHistory,
      showsTraces,
      disconnectObserver
    };
  }

  window.NASpeedHistory = { createHistory };
})();
