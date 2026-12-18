// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
/* NASpeed - radio groups, settings panel and about metadata. */
(() => {
  "use strict";

  const ARROW_STEPS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

  function createSettings(deps) {
    const { state, $, el, externalLink, t, has, fmtInt } = deps;
    const fmtBytes = deps.fmtBytes || String;
    const fmtDate = deps.fmtDate || String;
    const segConfigs = new WeakMap();
    let flashTimer = 0;
    let saveQueue = Promise.resolve();
    let saveSeq = 0;
    let networkSeq = 0;
    let scheduleSeq = 0;
    let webhookTestSeq = 0;
    let addingCustom = false;

    function flash(text) {
      $("set-status").textContent = text;
      $("mon-status").textContent = text;
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => {
        $("set-status").textContent = "";
        $("mon-status").textContent = "";
      }, 2500);
    }

    function bindRadioGroupKeys(container, options) {
      container.addEventListener("keydown", (event) => {
        const step = ARROW_STEPS[event.key];
        if (!step || (options.canMove && !options.canMove())) {
          return;
        }
        const radios = Array.from(container.querySelectorAll("button[role='radio']"));
        if (!radios.length) {
          return;
        }
        event.preventDefault();
        let index = options.currentIndex ? options.currentIndex(radios, event) : radios.indexOf(event.target);
        if (index < 0) {
          index = 0;
        }
        const next = radios[(index + step + radios.length) % radios.length];
        if (options.onMove) {
          options.onMove(next, radios);
        }
        let target = next;
        if (next.isConnected === false && options.findReplacement) {
          target = options.findReplacement(Array.from(container.querySelectorAll("button[role='radio']")), next) || next;
        }
        if (target && target.focus) {
          target.focus();
        }
      });
    }

    function buildSeg(id, options, current, onPick) {
      const box = $(id);
      box.textContent = "";
      segConfigs.set(box, { options, onPick });
      if (!box.dataset.segBound) {
        box.dataset.segBound = "1";
        bindRadioGroupKeys(box, {
          onMove: (next) => {
            const active = segConfigs.get(box);
            const picked = active && active.options[Number(next.dataset.index)];
            if (picked) {
              active.onPick(picked.value);
            }
          },
          findReplacement: (radios, previous) => {
            return radios.find((radio) => radio.dataset.value === previous.dataset.value);
          }
        });
      }
      options.forEach((option, index) => {
        const button = el("button", "", option.label);
        const selected = String(option.value) === String(current);
        button.type = "button";
        button.setAttribute("role", "radio");
        button.setAttribute("aria-checked", String(selected));
        button.tabIndex = selected ? 0 : -1;
        button.dataset.value = String(option.value);
        button.dataset.index = String(index);
        button.addEventListener("click", () => {
          onPick(option.value);
        });
        box.append(button);
      });
    }

    // Moves the choice of a group built by buildSeg without building it again.
    function markSeg(id, value) {
      const buttons = $(id).querySelectorAll("button[role='radio']");
      for (let i = 0; i < buttons.length; i += 1) {
        const on = buttons[i].dataset.value === String(value);
        buttons[i].setAttribute("aria-checked", String(on));
        buttons[i].tabIndex = on ? 0 : -1;
      }
    }

    function renderCustomServers() {
      const box = $("custom-srv-list");
      box.textContent = "";
      const list = Array.isArray(state.settings.custom_librespeed_servers)
        ? state.settings.custom_librespeed_servers
        : [];
      list.forEach((srv, index) => {
        const row = el("div", "custom-row");
        const info = el("div", "custom-row-info");
        info.append(
          el("span", "custom-row-name", srv.name || srv.server),
          el("span", "note custom-row-url", srv.server || "")
        );
        const del = el("button", "btn btn-danger", t("hist.delete"));
        del.type = "button";
        del.addEventListener("click", () => {
          const next = list.filter((_item, i) => i !== index);
          $("custom-srv-err").textContent = "";
          saveSetting({ custom_librespeed_servers: next });
        });
        row.append(info, del);
        box.append(row);
      });
    }

    function addCustomServer() {
      if (addingCustom) {
        return Promise.resolve(false);
      }
      const name = ($("custom-srv-name").value || "").trim();
      const server = ($("custom-srv-url").value || "").trim();
      const dlURL = ($("custom-srv-dl").value || "").trim();
      const ulURL = ($("custom-srv-ul").value || "").trim();
      const getIpURL = ($("custom-srv-ip").value || "").trim();
      const errNode = $("custom-srv-err");
      errNode.textContent = "";
      if (!name || !/^https?:\/\/[^/\s]+/i.test(server)) {
        errNode.textContent = t("set.custom.invalid");
        return Promise.resolve(false);
      }
      const list = Array.isArray(state.settings.custom_librespeed_servers)
        ? state.settings.custom_librespeed_servers
        : [];
      const entry = { name, server };
      if (dlURL) {
        entry.dlURL = dlURL;
      }
      if (ulURL) {
        entry.ulURL = ulURL;
      }
      if (getIpURL) {
        entry.getIpURL = getIpURL;
      }
      addingCustom = true;
      const addBtn = $("custom-srv-add");
      addBtn.disabled = true;
      return saveSetting({ custom_librespeed_servers: list.concat([entry]) }, (err) => {
        errNode.textContent = deps.errorText ? deps.errorText(err) : t("set.custom.invalid");
      }).then((ok) => {
        if (ok) {
          $("custom-srv-name").value = "";
          $("custom-srv-url").value = "";
          $("custom-srv-dl").value = "";
          $("custom-srv-ul").value = "";
          $("custom-srv-ip").value = "";
          errNode.textContent = "";
        }
        return ok;
      }).finally(() => {
        addingCustom = false;
        addBtn.disabled = false;
      });
    }

    function intervalLabel(hours) {
      if (hours >= 24 && hours % 24 === 0) {
        return t("set.sched.days", { n: fmtInt(hours / 24) });
      }
      return t("set.sched.hours", { n: fmtInt(hours) });
    }

    function renderScheduleStatus() {
      const node = $("sched-status");
      const sched = state.schedule;
      if (!sched) {
        node.textContent = "";
        return;
      }
      const parts = [];
      if (sched.enabled && sched.next_run_ts) {
        parts.push(t("set.sched.next", { date: fmtDate(sched.next_run_ts) }));
      }
      const usedText = fmtBytes(sched.monthly_bytes || 0);
      if (sched.monthly_budget_gb > 0) {
        parts.push(t("set.sched.used", { used: usedText, budget: fmtInt(sched.monthly_budget_gb) }));
      } else {
        parts.push(t("set.sched.usedUnlim", { used: usedText }));
      }
      if (sched.last_status === "deferred" && sched.last_reason) {
        const rk = "set.sched.reason." + sched.last_reason;
        parts.push(t("set.sched.state.deferred", { reason: has(rk) ? t(rk) : sched.last_reason }));
      } else if (sched.last_status === "skipped" && sched.last_reason) {
        const rk = "set.sched.reason." + sched.last_reason;
        parts.push(t("set.sched.state.skipped", { reason: has(rk) ? t(rk) : sched.last_reason }));
      }
      node.textContent = parts.join(" · ");
    }

    function renderNetwork() {
      const box = $("net-ifaces");
      const empty = $("net-empty");
      const select = $("set-source-ip");
      const data = state.network;
      const ifaces = (data && Array.isArray(data.interfaces)) ? data.interfaces : [];
      box.textContent = "";
      empty.hidden = ifaces.length > 0;

      const selectedIp = (state.settings && state.settings.source_ip) || "";
      select.textContent = "";
      const autoOpt = el("option", "", t("value.auto"));
      autoOpt.value = "";
      select.append(autoOpt);
      const seenIps = new Set();

      ifaces.forEach((iface) => {
        const row = el("div", "nic-row");
        const main = el("div", "nic-main");
        const title = el("div", "nic-name");
        const label = iface.name + (iface.speed_mbps ? " · " + (iface.speed_mbps >= 1000 ? (iface.speed_mbps / 1000) + " Gbps" : iface.speed_mbps + " Mbps") : "");
        title.append(el("span", "", label));
        if (iface.is_default) {
          title.append(el("span", "badge", t("set.net.defaultTag")));
        }
        (iface.warnings || []).forEach((w) => {
          title.append(el("span", "badge badge-warn", t("status.nic." + w)));
        });
        const ips = (iface.ipv4 || []).concat(iface.ipv6 || []);
        const metaParts = [t(iface.operstate === "up" ? "set.net.up" : "set.net.down")];
        if (iface.duplex) {
          const duplexKey = "set.net.duplex." + String(iface.duplex).toLowerCase();
          metaParts.push(has(duplexKey) ? t(duplexKey) : iface.duplex);
        }
        if (iface.mtu) {
          metaParts.push("MTU " + iface.mtu);
        }
        if (ips.length) {
          metaParts.push(ips.join(", "));
        }
        main.append(title, el("div", "note nic-ips", metaParts.join(" · ")));
        row.append(main);
        box.append(row);

        ips.forEach((ip) => {
          if (seenIps.has(ip)) {
            return;
          }
          seenIps.add(ip);
          const opt = el("option", "", iface.name + " · " + ip);
          opt.value = ip;
          select.append(opt);
        });
      });

      if (selectedIp && !seenIps.has(selectedIp)) {
        const extra = el("option", "", selectedIp);
        extra.value = selectedIp;
        select.append(extra);
      }
      select.value = selectedIp;
    }

    function loadNetwork() {
      const seq = ++networkSeq;
      return deps.api("GET", "/network").then(
        (data) => {
          if (seq !== networkSeq) {
            return state.network;
          }
          state.network = data;
          renderNetwork();
          return data;
        },
        () => null
      );
    }

    function loadSchedule() {
      const seq = ++scheduleSeq;
      return deps.api("GET", "/schedule").then(
        (data) => {
          if (seq !== scheduleSeq) {
            return state.schedule;
          }
          state.schedule = data;
          renderScheduleStatus();
          return data;
        },
        () => null
      );
    }

    function syncSettings() {
      if (!state.info) {
        return;
      }
      const settings = state.settings;
      const options = state.info.options || {};
      markSeg("set-mode", settings.test_mode || "full");
      markSeg("set-duration", settings.duration);
      markSeg("set-connections", String(settings.connections));
      markSeg("set-ip", String(settings.ip_version));
      const saveOn = settings.save_history !== false;
      $("set-history").setAttribute("aria-checked", String(saveOn));
      $("set-history-state").textContent = t(saveOn ? "value.on" : "value.off");
      const noticeButton = $("set-notice");
      const noticeName = noticeButton.getAttribute("data-notice");
      if (noticeName) {
        noticeButton.setAttribute("aria-checked", String(!(settings.hidden_notices || {})[noticeName]));
      }
      const limit = $("set-limit");
      limit.max = String(options.history_max || 1000);
      limit.value = String(settings.history_limit);
      renderCustomServers();

      const schedOn = !!settings.schedule_enabled;
      $("set-sched-enabled").setAttribute("aria-checked", String(schedOn));
      $("set-sched-enabled-state").textContent = t(schedOn ? "value.on" : "value.off");
      markSeg("set-sched-interval", String(settings.schedule_interval_hours || 6));
      $("set-sched-provider").value = settings.schedule_provider || "";
      const schedList = $("sched-server-list");
      schedList.textContent = "";
      const seenSchedServers = new Set();
      (Array.isArray(settings.custom_librespeed_servers) ? settings.custom_librespeed_servers : []).forEach((s) => {
        if (!s || !s.id) {
          return;
        }
        const rawId = String(s.id);
        const sid = rawId.indexOf("custom:") === 0 ? rawId : "custom:" + rawId;
        seenSchedServers.add(sid);
        const opt = el("option", "", s.name || sid);
        opt.value = sid;
        schedList.append(opt);
      });
      if (state.serverChoice) {
        Object.keys(state.serverChoice).forEach((pid) => {
          const ch = state.serverChoice[pid];
          if (ch && ch.id && !seenSchedServers.has(String(ch.id))) {
            seenSchedServers.add(String(ch.id));
            const opt = el("option", "", ch.label || String(ch.id));
            opt.value = String(ch.id);
            schedList.append(opt);
          }
        });
      }
      $("set-sched-server").value = settings.schedule_server || "";
      $("set-sched-mode").value = settings.schedule_mode || "full";
      $("set-sched-duration").value = settings.schedule_duration || "quick";
      $("set-sched-budget").value = String(settings.schedule_monthly_budget_gb ?? 50);
      const deferOn = settings.schedule_defer_busy !== false;
      $("set-sched-defer").setAttribute("aria-checked", String(deferOn));
      $("set-sched-defer-state").textContent = t(deferOn ? "value.on" : "value.off");

      $("set-sla-down").value = String(settings.sla_download_mbps || 0);
      $("set-sla-up").value = String(settings.sla_upload_mbps || 0);
      $("set-sla-ping").value = String(settings.sla_max_ping_ms || 0);
      $("set-sla-pct").value = String(settings.sla_warn_pct ?? 80);

      const hookOn = !!settings.webhook_enabled;
      $("set-webhook-enabled").setAttribute("aria-checked", String(hookOn));
      $("set-webhook-enabled-state").textContent = t(hookOn ? "value.on" : "value.off");
      $("set-webhook-url").value = settings.webhook_url || "";
      markSeg("set-webhook-on", settings.webhook_on || "sla_breach");
      markSeg("set-webhook-format", settings.webhook_format || "generic");

      renderScheduleStatus();
      renderNetwork();
    }

    function saveSetting(patch, onError) {
      const seq = ++saveSeq;
      const run = () => deps.api("POST", "/settings", patch).then(
        (settings) => {
          state.settings = settings;
          if (seq === saveSeq) {
            flash(t("set.saved"));
            syncSettings();
            if (state.view === "test") {
              deps.renderTest();
            }
          }
          if (
            "schedule_enabled" in patch ||
            "schedule_interval_hours" in patch ||
            "schedule_provider" in patch ||
            "schedule_server" in patch ||
            "schedule_monthly_budget_gb" in patch
          ) {
            loadSchedule();
          }
          return true;
        },
        (error) => {
          if (onError) {
            onError(error);
          }
          if (!state.gate && seq === saveSeq) {
            flash(t("set.failed"));
            syncSettings();
          }
          return false;
        }
      );
      const next = saveQueue.then(run, run);
      saveQueue = next.catch(() => {});
      return next;
    }

    function saveWebhookUrl() {
      const statusNode = $("webhook-status");
      statusNode.textContent = "";
      statusNode.dataset.tone = "";
      const url = ($("set-webhook-url").value || "").trim();
      return saveSetting({ webhook_url: url }, (err) => {
        statusNode.dataset.tone = "alert";
        statusNode.textContent = deps.errorText ? deps.errorText(err) : t("set.failed");
      });
    }

    function testWebhook() {
      const seq = ++webhookTestSeq;
      const statusNode = $("webhook-status");
      const btn = $("webhook-test");
      statusNode.textContent = "";
      statusNode.dataset.tone = "";
      btn.disabled = true;
      const url = ($("set-webhook-url").value || "").trim();
      return deps.api("POST", "/webhook/test", {
        webhook_url: url,
        webhook_format: (state.settings && state.settings.webhook_format) || "generic"
      }).then(
        (res) => {
          if (seq !== webhookTestSeq) {
            return false;
          }
          if (res && res.ok) {
            statusNode.dataset.tone = "";
            statusNode.textContent = t("set.webhook.testOk", { status: res.status || 200 });
            return true;
          }
          statusNode.dataset.tone = "alert";
          statusNode.textContent = t("set.webhook.testFail", {
            detail: (res && res.error) || (res && res.status ? "HTTP " + res.status : t("err.generic"))
          });
          return false;
        },
        (err) => {
          if (seq !== webhookTestSeq) {
            return false;
          }
          statusNode.dataset.tone = "alert";
          statusNode.textContent = deps.errorText ? deps.errorText(err) : t("err.generic");
          return false;
        }
      ).finally(() => {
        if (seq === webhookTestSeq) {
          btn.disabled = false;
        }
      });
    }

    function buildSettings() {
      if (!state.info) {
        return;
      }
      const settings = state.settings;
      const options = state.info.options || {};
      const modes = options.test_modes || ["full", "download", "ping"];
      buildSeg(
        "set-mode",
        modes.map((value) => ({ value, label: has("mode." + value) ? t("mode." + value) : value })),
        settings.test_mode || "full",
        (value) => { saveSetting({ test_mode: value }); }
      );
      const durations = options.durations || {};
      buildSeg(
        "set-duration",
        ["quick", "standard", "long"]
          .filter((key) => durations[key] !== undefined)
          .map((key) => ({ value: key, label: t("duration." + key) + " · " + durations[key] + " s" })),
        settings.duration,
        (value) => { saveSetting({ duration: value }); }
      );
      buildSeg(
        "set-connections",
        (options.connections || []).map((value) => ({
          value,
          label: value === "auto" ? t("value.auto") : value
        })),
        String(settings.connections),
        (value) => { saveSetting({ connections: value }); }
      );
      buildSeg(
        "set-ip",
        (options.ip_versions || []).map((value) => ({
          value,
          label: value === "auto" ? t("value.auto") : "IPv" + value
        })),
        String(settings.ip_version),
        (value) => { saveSetting({ ip_version: value }); }
      );

      buildSeg(
        "set-sched-interval",
        (options.schedule_intervals || [1, 2, 4, 6, 12, 24, 168]).map((hours) => ({
          value: String(hours),
          label: intervalLabel(hours)
        })),
        String(settings.schedule_interval_hours || 6),
        (value) => { saveSetting({ schedule_interval_hours: Number(value) }); }
      );
      const provSelect = $("set-sched-provider");
      provSelect.textContent = "";
      const defOpt = el("option", "", t("set.sched.defaultProv"));
      defOpt.value = "";
      provSelect.append(defOpt);
      state.providers.forEach((p) => {
        const opt = el("option", "", p.name || p.id);
        opt.value = p.id;
        provSelect.append(opt);
      });
      const modeSelect = $("set-sched-mode");
      modeSelect.textContent = "";
      modes.forEach((value) => {
        const opt = el("option", "", has("mode." + value) ? t("mode." + value) : value);
        opt.value = value;
        modeSelect.append(opt);
      });
      const durSelect = $("set-sched-duration");
      durSelect.textContent = "";
      ["quick", "standard", "long"]
        .filter((key) => durations[key] !== undefined)
        .forEach((key) => {
          const opt = el("option", "", t("duration." + key) + " · " + durations[key] + " s");
          opt.value = key;
          durSelect.append(opt);
        });

      buildSeg(
        "set-webhook-on",
        (options.webhook_triggers || ["sla_breach", "always"]).map((value) => ({
          value,
          label: has("set.webhook.on." + value) ? t("set.webhook.on." + value) : value
        })),
        settings.webhook_on || "sla_breach",
        (value) => { saveSetting({ webhook_on: value }); }
      );
      buildSeg(
        "set-webhook-format",
        (options.webhook_formats || ["generic", "discord", "slack", "ntfy", "gotify", "telegram"]).map((value) => ({
          value,
          label: has("set.webhook.fmt." + value) ? t("set.webhook.fmt." + value) : value
        })),
        settings.webhook_format || "generic",
        (value) => { saveSetting({ webhook_format: value }); }
      );

      if (state.info.schedule && !state.schedule) {
        state.schedule = state.info.schedule;
      }

      // Only M-Lab has a notice today; the switch follows the first provider that has one.
      const noticed = state.providers.filter((provider) => provider.notice)[0];
      $("notice-row").hidden = !noticed;
      if (noticed) {
        $("set-notice").setAttribute("data-notice", noticed.notice);
      }
      syncSettings();
      $("set-limit-help").textContent = t("set.limit.help", { max: fmtInt(options.history_max || 1000) });

      const version = state.info.version;
      $("about-version").textContent = "NASpeed " + (state.info.beta ? t("about.beta", { version }) : version);
      $("about-mode").textContent = has("about.mode." + state.info.mode) ? t("about.mode." + state.info.mode) : "";
      const licenseParts = t("about.license").split("{license}");
      const licenseLink = externalLink("GPL-3.0-only", "https://www.gnu.org/licenses/gpl-3.0.html");
      $("about-license").textContent = "";
      $("about-license").append(licenseParts[0], licenseLink, licenseParts.slice(1).join(""));
      const list = $("about-providers");
      list.textContent = "";
      state.providers.forEach((provider) => {
        const name = el("dt");
        if (/^https:\/\//.test(provider.homepage || "")) {
          name.append(externalLink(provider.name, provider.homepage));
        } else {
          name.textContent = provider.name;
        }
        const item = el("div", "s-prov");
        item.append(name, el("dd", "", has("about.prov." + provider.id) ? t("about.prov." + provider.id) : ""));
        list.append(item);
      });
    }

    return {
      flash,
      bindRadioGroupKeys,
      buildSeg,
      markSeg,
      syncSettings,
      saveSetting,
      buildSettings,
      addCustomServer,
      loadNetwork,
      loadSchedule,
      saveWebhookUrl,
      testWebhook
    };
  }

  window.NASpeedSettings = { createSettings };
})();
