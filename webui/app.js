// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
/* NASpeed - web UI coordinator.
 *
 * The test itself runs on the NAS. This page only starts it, polls its state
 * through the TOS proxy and draws what comes back. */
(() => {
  "use strict";

  const APP_ID = "naspeed";
  const API = "/v2/proxy/" + APP_ID + "/api";
  // The TOS desktop and its login page. The web root only loads this address.
  const TOS_LOGIN_URL = "/tos/";
  const POLL_MS = 110;
  const PAGE_SIZES = [10, 25, 50, 100]; // results a page of the History list can hold
  const VIEWS = ["test", "history", "monitor", "settings"];

  const I18N = window.NASpeedI18n;
  const prefs = window.NASpeedPrefs;
  const startup = window.NASpeedStartup;
  const format = window.NASpeedFormat;
  const apiMod = window.NASpeedApi;
  const chartsMod = window.NASpeedCharts;
  const historyMod = window.NASpeedHistory;
  const settingsMod = window.NASpeedSettings;
  const lanMod = window.NASpeedLan;

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
  const showMiniTraces = window.matchMedia("(min-width: 1001px)");
  const touchScreen = window.matchMedia("(any-pointer: coarse)");

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = text;
    }
    return node;
  }

  function externalLink(text, href) {
    const link = el("a", "", text);
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function svgEl(tag, className) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (className) {
      node.setAttribute("class", className);
    }
    return node;
  }

  function savedPageSize() {
    const size = parseInt(prefs.get("historyPageSize"), 10);
    return PAGE_SIZES.indexOf(size) >= 0 ? size : PAGE_SIZES[0];
  }

  const state = {
    info: null,
    settings: {},
    providers: [],
    network: null,
    schedule: null,
    providerId: "",
    serverChoice: {}, // provider id -> {id, label, sub}
    confirmedLookups: {}, // permission to contact the catalogue in this tab
    serversToken: 0,
    view: "test",
    running: false,
    starting: false,
    stopping: false,
    startedTestId: null,
    startWarning: "",
    stopError: "",
    test: null, // live state of the test started or followed from this page
    compare: null, // active or last multi-provider comparison snapshot
    compareSelection: null, // array of selected provider IDs in #dlg-compare
    noticeAction: null, // callback when accepting the provider notice dialog
    pinned: null, // a saved result opened from the history
    lastResult: null,
    lastShown: null, // lastResult set aside while a test starts, back if the start fails
    model: null,
    history: null,
    historyRequest: 0,
    historyLoading: false,
    historyError: "",
    historyNotice: "",
    exporting: false,
    importing: false,
    historyCount: 0,
    historyFilter: "",
    historyRange: "all",
    historyTrigger: "all",
    historyServer: "",
    historyTrendMode: "hour",
    shareResult: null,
    lan: { status: "idle", phase: "", progress: 0, ping: null, down: null, up: null, elapsed: 0, error: null },
    historyPage: 1,
    historyPageSize: savedPageSize(),
    chartItems: [],
    chartIndex: -1,
    chartPicked: null,
    gate: "",
    polling: false,
    pollTimer: 0,
    pollFailures: 0,
    announced: ""
  };

  /* ---- Texts and formats ------------------------------------------------ */

  let lang = I18N.fallback;
  let dict = I18N.langs[lang].text;
  const fallbackDict = I18N.langs[I18N.fallback].text;
  let locale = I18N.langs[lang].locale;
  let plural = null;
  let numberFormats = {};
  let dateFormat = null;
  let historyLanguage = "";

  function has(key) {
    return Object.prototype.hasOwnProperty.call(dict, key) || Object.prototype.hasOwnProperty.call(fallbackDict, key);
  }

  function t(key, vars) {
    let text = dict[key];
    if (text === undefined) {
      text = fallbackDict[key];
    }
    if (text === undefined) {
      return key;
    }
    if (!vars) {
      return text;
    }
    return text.replace(/\{(\w+)\}/g, (_, name) => {
      return vars[name] === undefined || vars[name] === null ? "" : String(vars[name]);
    });
  }

  function tn(key, count, vars) {
    let form = "other";
    try {
      if (plural) {
        form = plural.select(count);
      }
    } catch (error) {
      form = count === 1 ? "one" : "other";
    }
    const base = has(key + "." + form) ? key + "." + form : key + ".other";
    const merged = { n: fmtInt(count) };
    if (vars) {
      Object.keys(vars).forEach((name) => {
        merged[name] = vars[name];
      });
    }
    return t(base, merged);
  }

  function number(value, digits) {
    if (!numberFormats[digits]) {
      numberFormats[digits] = new Intl.NumberFormat(locale, {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
      });
    }
    return numberFormats[digits].format(value);
  }

  function fmtInt(value) {
    return format.isNumber(value) ? number(Math.round(value), 0) : "—";
  }

  function currentSpeedUnit() {
    return prefs.speedUnit ? prefs.speedUnit() : "mbps";
  }

  function isAutoUnit() {
    return currentSpeedUnit() === "auto";
  }

  function useGbps(value) {
    return isAutoUnit() && format.isNumber(value) && value >= 1000;
  }

  function fmtSpeed(value) {
    if (!format.isNumber(value)) {
      return "—";
    }
    if (useGbps(value)) {
      return number(value / 1000, 2);
    }
    if (value >= 1000) {
      return number(value, 0);
    }
    return number(value, value >= 100 ? 1 : 2);
  }

  function fmtSpeedUnit(value) {
    return fmtSpeed(value) + " " + (useGbps(value) ? t("unit.speed.gb") : t("unit.speed"));
  }

  function fmtSpeedTable(value) {
    return isAutoUnit() && format.isNumber(value) ? fmtSpeedUnit(value) : fmtSpeed(value);
  }

  function fmtMs(value) {
    if (!format.isNumber(value)) {
      return "—";
    }
    return number(value, value >= 100 ? 0 : 1);
  }

  function fmtPercent(value) {
    if (!format.isNumber(value)) {
      return "—";
    }
    if (!numberFormats["%"]) {
      numberFormats["%"] = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
    }
    return numberFormats["%"].format(value / 100);
  }

  function fmtBytes(value) {
    if (!format.isNumber(value)) {
      return "—";
    }
    if (value >= 1e9) {
      return number(value / 1e9, 2) + " " + t("unit.gb");
    }
    return number(value / 1e6, value >= 1e8 ? 0 : 1) + " " + t("unit.mb");
  }

  function fmtSeconds(value) {
    if (!format.isNumber(value)) {
      return "—";
    }
    const seconds = Math.round(value);
    if (seconds < 60) {
      return seconds + " s";
    }
    return Math.floor(seconds / 60) + " min " + (seconds % 60) + " s";
  }

  function fmtDate(timestamp) {
    if (!format.isNumber(timestamp)) {
      return "";
    }
    if (!dateFormat) {
      dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    }
    return dateFormat.format(new Date(timestamp * 1000));
  }

  function matchLang(tag) {
    if (!tag) {
      return "";
    }
    const code = String(tag).toLowerCase().split(/[-_]/)[0];
    return I18N.langs[code] ? code : "";
  }

  function browserLang() {
    if (typeof navigator === "undefined") {
      return "";
    }
    const list = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : (navigator.language ? [navigator.language] : []);
    for (let i = 0; i < list.length; i += 1) {
      const hit = matchLang(list[i]);
      if (hit) {
        return hit;
      }
    }
    return "";
  }

  /* The language is saved in the NAS settings. The browser keeps a copy only
     to paint the first frame in the right language; if unset, follow browser. */
  function cachedLang() {
    return matchLang(prefs.get("language")) || matchLang(prefs.get("lang")) || browserLang() || I18N.fallback;
  }

  /* Follow the language saved on the NAS. A choice made with a version that
     kept it only in this browser ("lang") is moved to the NAS once. */
  function adoptSavedLanguage() {
    let saved = matchLang(state.settings.language);
    const legacy = matchLang(prefs.get("lang"));
    if (!saved && legacy) {
      saved = legacy;
      api("POST", "/settings", { language: legacy }).then(
        (settings) => {
          state.settings = settings;
          prefs.set("lang", "");
        },
        () => {
          /* Tried once; keeping it locally avoids surprising the user now. */
        }
      );
    } else if (saved && legacy) {
      prefs.set("lang", "");
    }
    saved = saved || browserLang() || I18N.fallback;
    prefs.set("language", saved);
    if (saved !== lang) {
      applyLanguage(saved);
      renderAll();
    }
  }

  function applyLanguage(code) {
    lang = I18N.langs[code] ? code : I18N.fallback;
    dict = I18N.langs[lang].text;
    locale = I18N.langs[lang].locale;
    numberFormats = {};
    dateFormat = null;
    try {
      plural = new Intl.PluralRules(locale);
    } catch (error) {
      plural = null;
    }
    document.documentElement.lang = I18N.langs[lang].tag;

    let nodes = document.querySelectorAll("[data-i18n]");
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i].textContent = t(nodes[i].getAttribute("data-i18n"));
    }
    nodes = document.querySelectorAll("[data-i18n-attr]");
    for (let i = 0; i < nodes.length; i += 1) {
      const pairs = nodes[i].getAttribute("data-i18n-attr").split(";");
      for (let j = 0; j < pairs.length; j += 1) {
        const parts = pairs[j].split(":");
        if (parts.length === 2) {
          nodes[i].setAttribute(parts[0].trim(), t(parts[1].trim()));
        }
      }
    }
    renderLanguageControls();
  }

  function renderLanguageControls() {
    settingsUi.buildSeg(
      "set-language",
      I18N.order.map((code) => ({ value: code, label: I18N.langs[code].name })),
      lang,
      pickLanguage
    );
  }

  function pickLanguage(code) {
    const focused = $("set-language").contains(document.activeElement);
    applyLanguage(code);
    prefs.set("language", lang);
    renderAll();
    const button = $("set-language").querySelector('[aria-checked="true"]');
    if (focused && button) {
      button.focus(); // built again in the new language; saveSetting keeps it in place
    }
    settingsUi.saveSetting({ language: lang });
  }

  /* Everything that carries text built at run time. */
  function renderAll() {
    charts.resetTweens();
    buildProviders();
    settingsUi.buildSettings();
    renderThemeControls();
    renderUnitControls();
    renderTest();
    if (state.view === "history") {
      renderHistory();
    }
    if (state.gate) {
      showGate(state.gate);
    }
  }

  function announce(text) {
    if (text && text !== state.announced) {
      state.announced = text;
      $("announce").textContent = text;
    }
  }

  /* ---- API -------------------------------------------------------------- */

  const apiClient = apiMod.createClient({
    baseUrl: API,
    getGate: () => state.gate,
    onGate: (kind) => { showGate(kind); }
  });

  function api(method, path, body) {
    return apiClient.request(method, path, body);
  }

  function goToLogin() {
    try {
      window.top.location.href = TOS_LOGIN_URL;
    } catch (error) {
      window.location.href = TOS_LOGIN_URL;
    }
  }

  /* Replaces the application: no session, no permission or no service. */
  function showGate(kind) {
    const first = state.gate !== kind;
    state.gate = kind;
    stopPolling();
    $("gate-title").textContent = t("gate." + kind + ".title");
    $("gate-body").textContent = t("gate." + kind + ".body");
    const button = $("gate-action");
    if (kind === "session") {
      button.hidden = false;
      button.textContent = t("gate.session.go");
      button.onclick = goToLogin;
      if (first) {
        window.setTimeout(goToLogin, 1500);
      }
    } else if (kind === "offline") {
      button.hidden = false;
      button.textContent = t("err.retry");
      button.onclick = () => {
        window.location.reload();
      };
    } else {
      button.hidden = true;
    }
    $("main").inert = true;
    $("gate").hidden = false;
  }

  function errorText(error) {
    if (!error) {
      return t("err.generic");
    }
    const text = has("err." + error.code) ? t("err." + error.code) : t("err.generic");
    return error.detail ? text + " (" + String(error.detail).slice(0, 120) + ")" : text;
  }

  /* ---- Modules ---------------------------------------------------------- */

  function setFacts(id, facts) {
    const list = $(id);
    const clean = facts.filter((item) => !!item);
    const signature = clean.join("|");
    if (list.dataset.sig === signature) {
      return;
    }
    list.dataset.sig = signature;
    list.textContent = "";
    clean.forEach((item) => {
      list.append(el("span", "", item));
    });
  }

  function setPairs(list, pairs) {
    const signature = pairs.map((pair) => {
      const val = pair[1];
      const sig = val && typeof val === "object" && "sig" in val ? val.sig : val;
      return pair[0] + "=" + sig;
    }).join("|");
    if (list.dataset.sig === signature) {
      return;
    }
    list.dataset.sig = signature;
    list.textContent = "";
    pairs.forEach((pair) => {
      const group = el("div");
      const val = pair[1];
      if (val && typeof val === "object" && val.node) {
        const dd = el("dd");
        dd.append(val.node);
        group.append(el("dt", "", pair[0]), dd);
      } else {
        group.append(el("dt", "", pair[0]), el("dd", String(val).length > 22 ? "long" : "", val));
      }
      list.append(group);
    });
  }

  function bloatBadge(bloat, includeDelta) {
    const wrap = el("span", "bloat-inline");
    wrap.title = t("bloat.tooltip");
    const grade = el("span", "bloat-grade", bloat.grade);
    grade.dataset.grade = bloat.grade;
    wrap.append(grade);
    if (includeDelta && format.isNumber(bloat.delta_ms)) {
      wrap.append(el("span", "bloat-delta", "+" + fmtMs(bloat.delta_ms) + " ms"));
    }
    return wrap;
  }

  function serverLine(server) {
    let label = format.serverLabel(server);
    if (label && format.isNumber(server.distance_km)) {
      label += " · " + t("server.distance", { v: fmtInt(server.distance_km) });
    }
    return label;
  }

  /* Why the NAS, rather than the line, may have set a result: the first reason
     either direction reports. */
  function cpuLimit(model) {
    const directions = [model.down, model.up];
    for (let i = 0; i < directions.length; i += 1) {
      const load = directions[i] && directions[i].cpu;
      if (load && load.limit && has("status.cpu." + load.limit)) {
        return load.limit;
      }
    }
    return null;
  }

  function cpuFacts(load) {
    if (!load) {
      return [];
    }
    return [
      format.isNumber(load.busy) ? t("fact.cpu", { v: fmtPercent(load.busy) }) : "",
      load.limit ? t("fact.limited") : ""
    ];
  }

  const charts = chartsMod.createCharts({
    state,
    $,
    el,
    svgEl,
    format,
    t,
    tn,
    fmtMs,
    fmtSpeed,
    fmtSpeedUnit,
    fmtInt,
    fmtDate,
    reduceMotion,
    useGbps,
    updateChartSteps: () => { updateChartSteps(); },
    onChartPick: (index, keep) => { historyUi.pickChart(index, keep); }
  });

  const historyUi = historyMod.createHistory({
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
    fmtSpeedTable,
    useGbps,
    isAutoUnit,
    copyResult: (button, result) => { copyResult(button, result); },
    fmtMs,
    fmtBytes,
    fmtSeconds,
    fmtDate,
    serverLine,
    setPairs,
    bloatBadge,
    cpuFacts,
    historyChangedError: () => new apiMod.ApiError(409, "history_changed"),
    markSeg: (id, value) => { settingsUi.markSeg(id, value); },
    api: (...args) => api(...args),
    confirmDialog: (...args) => confirmDialog(...args),
    renderHistory: (...args) => renderHistory(...args),
    renderTest: (...args) => renderTest(...args),
    showView: (...args) => showView(...args),
    loadLast: () => loadLast(),
    getLang: () => lang,
    getHistoryLanguage: () => historyLanguage,
    setHistoryLanguage: (value) => { historyLanguage = value; },
    openShare: (item) => { openShare(item); }
  });

  const settingsUi = settingsMod.createSettings({
    state,
    $,
    el,
    externalLink,
    t,
    has,
    fmtInt,
    fmtBytes,
    fmtDate,
    errorText,
    api: (...args) => api(...args),
    renderTest: (...args) => renderTest(...args)
  });

  /* ---- Theme ------------------------------------------------------------ */

  function currentTheme() {
    return prefs.theme() || (darkScheme.matches ? "dark" : "light");
  }

  function setTheme(value) {
    prefs.set("theme", value);
    prefs.applyTheme(value);
    renderThemeControls();
  }

  function renderThemeControls() {
    $("theme-toggle").setAttribute("aria-label", t(currentTheme() === "dark" ? "theme.toLight" : "theme.toDark"));
    $("theme-toggle").title = $("theme-toggle").getAttribute("aria-label");
    settingsUi.buildSeg(
      "set-theme",
      [
        { value: "", label: t("set.theme.auto") },
        { value: "light", label: t("set.theme.light") },
        { value: "dark", label: t("set.theme.dark") }
      ],
      prefs.theme(),
      setTheme
    );
  }

  function setSpeedUnit(value) {
    const next = value === "auto" ? "auto" : "mbps";
    prefs.set("speedUnit", next === "auto" ? "auto" : "");
    renderUnitControls();
    charts.resetTweens();
    renderTest();
    if (state.view === "history" && state.history) {
      renderHistory();
    }
  }

  function renderUnitControls() {
    settingsUi.buildSeg(
      "set-unit",
      [
        { value: "mbps", label: t("unit.speed") },
        { value: "auto", label: t("set.unit.auto") }
      ],
      currentSpeedUnit(),
      setSpeedUnit
    );
  }

  /* ---- Test view -------------------------------------------------------- */

  function copyText(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      const box = document.createElement("textarea");
      box.value = text;
      box.setAttribute("readonly", "");
      box.style.position = "fixed";
      box.style.opacity = "0";
      document.body.append(box);
      box.select();
      try {
        if (document.execCommand && document.execCommand("copy")) {
          resolve();
        } else {
          reject(new Error("copy_failed"));
        }
      } catch (error) {
        reject(error);
      } finally {
        box.remove();
      }
    });
  }

  function formatSummary(model) {
    const parts = [];
    if (model.down) {
      parts.push(t("hist.col.down") + ": " + fmtSpeedUnit(model.down.value));
    }
    if (model.up) {
      parts.push(t("hist.col.up") + ": " + fmtSpeedUnit(model.up.value));
    }
    const ping = model.ping && format.isNumber(model.ping.latency) ? fmtMs(model.ping.latency) + " ms" : "—";
    const jitter = model.ping && format.isNumber(model.ping.jitter)
      ? t("fact.jitter", { v: fmtMs(model.ping.jitter) })
      : "";
    parts.push(t("hist.col.ping") + ": " + format.joined([ping, jitter]));
    if (model.bufferbloat && model.bufferbloat.grade) {
      parts.push(t("fact.bloat", { grade: model.bufferbloat.grade, ms: fmtMs(model.bufferbloat.delta_ms) }));
    }
    if (model.nic && model.nic.name) {
      parts.push(t("route.nic") + ": " + format.nicLabel(model.nic));
    }
    if (model.sla && model.sla.status) {
      parts.push(t("hist.col.sla") + ": " + (
        model.sla.status === "below"
          ? t("hist.sla.below", { breaches: (model.sla.breaches || []).join(", ") })
          : t("hist.sla.ok")
      ));
    }
    return [
      format.joined(["NASpeed", fmtDate(model.ts), model.providerName, serverLine(model.server)]),
      parts.join(" · ")
    ].join("\n");
  }

  const copyTimers = new WeakMap();

  function copyWithFeedback(button, text) {
    if (!button || !text) {
      return;
    }
    copyText(text).then(() => {
      window.clearTimeout(copyTimers.get(button) || 0);
      button.textContent = t("action.copied");
      announce(t("action.copied"));
      copyTimers.set(button, window.setTimeout(() => {
        button.textContent = t("action.copy");
      }, 2000));
    }, () => {});
  }

  function copyResult(button, result) {
    copyWithFeedback(button, formatSummary(format.modelFromResult(result, "saved")));
  }

  function liveProgressNote(model) {
    const pct = Math.round(Math.max(0, Math.min(1, model.progress || 0)) * 100);
    const dir = model.phase === "download" ? model.down : model.phase === "upload" ? model.up : null;
    if (dir && dir.measuring && format.isNumber(dir.domain) && dir.points.length) {
      const left = Math.max(0, Math.ceil(dir.domain - dir.points[dir.points.length - 1][0]));
      return t("status.progress.left", { pct: fmtInt(pct), s: fmtInt(left) });
    }
    return pct > 0 ? fmtPercent(pct) : "";
  }

  function modelFromLive(test) {
    return format.modelFromLive(test);
  }

  function currentModel() {
    if (state.test && (state.running || !state.pinned)) {
      return modelFromLive(state.test);
    }
    if (state.pinned) {
      return format.modelFromResult(state.pinned, "saved");
    }
    if (state.lastResult) {
      return format.modelFromResult(state.lastResult, "last");
    }
    return null;
  }

  function renderStatus(model) {
    let title;
    let sub;
    let tone = "";
    let progress = 0;
    const cmp = model && model.compare ? model.compare : state.compare;
    if (!model) {
      title = state.starting ? t("status.init") : t("status.ready");
      sub = t("status.ready.sub");
    } else if (model.status === "running") {
      if (model.compare && !model.compare.done) {
        title = t("compare.running", {
          i: fmtInt((model.compare.index || 0) + 1),
          total: fmtInt(model.compare.total),
          name: model.providerName || ""
        });
      } else {
        title = has("status." + model.phase) ? t("status." + model.phase) : t("status.init");
      }
      sub = format.joined([model.providerName, serverLine(model.server), liveProgressNote(model), state.startWarning, state.stopError]);
      progress = model.progress;
      announce(title);
    } else if (model.status === "error") {
      title = t("status.error");
      sub = errorText(model.error);
      tone = "alert";
    } else if (model.status === "cancelled") {
      title = t("status.cancelled");
      sub = t("status.cancelled.sub");
    } else if (model.kind === "live") {
      title = t("status.done");
      sub = format.joined([model.providerName, serverLine(model.server),
        t(model.saveError ? "status.saveFailed" : model.saved ? "status.saved" : "status.unsaved")]);
    } else if (model.kind === "last") {
      title = t("status.last");
      sub = format.joined([fmtDate(model.ts), model.providerName, serverLine(model.server)]);
    } else {
      title = fmtDate(model.ts);
      sub = format.joined([model.providerName, serverLine(model.server)]);
    }
    const limit = model && model.status === "done" ? cpuLimit(model) : null;
    if (limit) {
      sub = format.joined([sub, t("status.cpu." + limit)]);
    }
    if (model && model.status === "done" && model.sla && model.sla.status === "below") {
      sub = format.joined([sub, t("status.sla.below")]);
    }
    if (model && model.status === "done" && model.nic && Array.isArray(model.nic.warnings) && model.nic.warnings.length) {
      sub = format.joined(
        [sub].concat(model.nic.warnings.map((w) => (has("status.nic." + w) ? t("status.nic." + w) : "")))
      );
    }
    $("status-title").textContent = title;
    $("status-sub").textContent = sub;
    $("tile-status").dataset.tone = tone;
    $("progress").style.transform = "scaleX(" + Math.max(0, Math.min(1, progress)).toFixed(4) + ")";
    const activePhase = model && model.status === "running" ? model.phase : "";
    [
      ["ping", "ping"],
      ["down", "download"],
      ["up", "upload"]
    ].forEach(([tile, phase]) => {
      $("tile-" + tile).dataset.active = String(activePhase === phase);
    });
    const canCompare = !!cmp && ((cmp.results && cmp.results.length > 0) || !!cmp.done);
    const canUnpin = !!model && model.kind === "saved";
    const canShare = !!model && model.status === "done";
    const canCopy = !!model && model.status === "done";
    $("status-compare").hidden = !canCompare;
    $("status-unpin").hidden = !canUnpin;
    $("status-share").hidden = !canShare;
    $("status-copy").hidden = !canCopy;
    const actionCount = (canCompare ? 1 : 0) + (canUnpin ? 1 : 0) + (canShare ? 1 : 0) + (canCopy ? 1 : 0);
    $("status-actions").dataset.multi = String(actionCount > 1);
    $("status-actions").dataset.count = String(actionCount);
    $("status-actions").hidden = actionCount === 0;
  }

  function renderPing(model, instant) {
    const ping = model && model.ping;
    const lit = !!ping && format.isNumber(ping.latency);
    const bloatNode = $("ping-bloat");
    $("tile-ping").dataset.lit = String(lit);
    if (!lit) {
      charts.setTween("ping", null, true);
      bloatNode.hidden = true;
      delete $("ping-bloat-grade").dataset.grade;
      return;
    }
    charts.setTween("ping", ping.latency, instant);
    const facts = [
      t("fact.jitter", { v: fmtMs(ping.jitter) })
    ];
    if (format.isNumber(ping.p95)) {
      facts.push(t("fact.p95", { v: fmtMs(ping.p95) }));
    }
    facts.push(t("fact.range", { low: fmtMs(ping.low), high: fmtMs(ping.high) }));
    if (ping.loss > 0 && ping.loss < 1 && ping.count) {
      facts.push(tn("fact.lost", Math.round((ping.count * ping.loss) / (1 - ping.loss))));
    }
    setFacts("ping-facts", facts);
    if (model.bufferbloat && model.bufferbloat.grade) {
      const bloat = model.bufferbloat;
      const gradeNode = $("ping-bloat-grade");
      gradeNode.textContent = bloat.grade;
      gradeNode.dataset.grade = bloat.grade;
      $("ping-bloat-label").textContent = t("compare.col.bloat");
      $("ping-bloat-meta").textContent = format.isNumber(bloat.delta_ms)
        ? "+" + fmtMs(bloat.delta_ms) + " ms"
        : "—";
      const dirParts = [];
      if (format.isNumber(bloat.down_delta_ms)) {
        dirParts.push("↓ +" + fmtMs(bloat.down_delta_ms) + " ms");
      }
      if (format.isNumber(bloat.up_delta_ms)) {
        dirParts.push("↑ +" + fmtMs(bloat.up_delta_ms) + " ms");
      }
      bloatNode.title = dirParts.length
        ? t("bloat.tooltip") + " (" + dirParts.join(" · ") + ")"
        : t("bloat.tooltip");
      bloatNode.hidden = false;
    } else {
      bloatNode.hidden = true;
      delete $("ping-bloat-grade").dataset.grade;
    }
  }

  function renderDirection(kind, model, instant) {
    const direction = model && model[kind];
    $("tile-" + kind).dataset.lit = String(!!direction);
    if (!direction) {
      charts.setTween(kind, null, true);
      return;
    }
    const caption = $("tile-" + kind).querySelector(".caption");
    if (caption) {
      caption.dataset.i18n = useGbps(direction.value) ? kind + ".caption.gb" : kind + ".caption";
      caption.textContent = t(caption.dataset.i18n);
    }
    charts.setTween(kind, direction.value || 0, instant);
    let facts = [];
    const running = model.status === "running";
    if (direction.done) {
      facts.push(t("fact.peak", { v: fmtSpeedUnit(direction.peak) }));
    } else if (!running) {
      // Stopped or failed half way: only what was really moved.
      facts.push(fmtBytes(direction.bytes));
    } else if (direction.measuring) {
      facts.push(t("fact.now", { v: fmtSpeedUnit(direction.live) }));
    } else {
      facts.push(t("fact.warming"));
    }
    if (direction.streams && (direction.done || running)) {
      facts.push(tn("fact.streams", direction.streams));
    }
    if (direction.done) {
      facts.push(fmtBytes(direction.bytes));
      if (format.isNumber(direction.latency)) {
        facts.push(t("fact.loaded", { v: fmtMs(direction.latency) }));
      }
      if (format.isNumber(direction.latencyP95)) {
        facts.push(t("fact.p95", { v: fmtMs(direction.latencyP95) }));
      }
      if (direction.tcp && direction.tcp.retrans > 0) {
        facts.push(tn("fact.retrans", direction.tcp.retrans));
      }
      if (format.isNumber(direction.serverMbps)) {
        facts.push(t("fact.serverMbps", { v: fmtSpeedUnit(direction.serverMbps) }));
      }
      if (model.sla) {
        const pct = kind === "down" ? model.sla.download_pct : kind === "up" ? model.sla.upload_pct : null;
        if (format.isNumber(pct)) {
          facts.push(t("fact.slaPct", { pct: fmtInt(pct) }));
        }
      }
      facts = facts.concat(cpuFacts(direction.cpu).filter(Boolean));
    }
    setFacts(kind + "-facts", facts);
  }

  /* With a test on the board: who and how much. Without one: what a test
     would use. */
  function renderRoute(model) {
    const pairs = [];
    if (model && model.status !== "error") {
      const client = model.client || {};
      const bytes = (model.down ? model.down.bytes || 0 : 0) + (model.up ? model.up.bytes || 0 : 0);
      pairs.push([t("route.isp"), client.isp || "—"]);
      pairs.push([
        model.family ? t("route.ip") + " (IPv" + model.family + ")" : t("route.ip"),
        client.ip || "—"
      ]);
      if (model.nic && model.nic.name) {
        pairs.push([t("route.nic"), format.nicLabel(model.nic)]);
      }
      pairs.push([t("route.data"), bytes ? fmtBytes(bytes) : "—"]);
      pairs.push([t("route.time"), fmtSeconds(model.elapsed)]);
    } else {
      const settings = state.settings || {};
      const durations = (state.info && state.info.options && state.info.options.durations) || {};
      const duration = settings.duration || "standard";
      const mode = settings.test_mode || "full";
      const modeLabel = mode !== "full" && has("mode." + mode) ? " · " + t("mode." + mode) : "";
      pairs.push([
        t("route.measure"),
        t("duration." + duration) + (durations[duration] ? " · " + durations[duration] + " s" : "") + modeLabel
      ]);
      pairs.push([
        t("route.connections"),
        !settings.connections || settings.connections === "auto" ? t("value.auto") : String(settings.connections)
      ]);
      pairs.push([
        t("route.protocol"),
        !settings.ip_version || settings.ip_version === "auto" ? t("value.anyip") : "IPv" + settings.ip_version
      ]);
      pairs.push([
        t("route.history"),
        settings.save_history === false
          ? t("value.off")
          : t("history.of", { n: fmtInt(state.historyCount), max: fmtInt(settings.history_limit || 0) })
      ]);
      if (settings.source_ip) {
        pairs.push([t("route.sourceIp"), settings.source_ip]);
      }
      if (settings.schedule_enabled) {
        const hrs = settings.schedule_interval_hours || 6;
        pairs.push([
          t("route.schedule"),
          hrs >= 24 && hrs % 24 === 0
            ? t("set.sched.days", { n: fmtInt(hrs / 24) })
            : t("set.sched.hours", { n: fmtInt(hrs) })
        ]);
      }
    }
    setPairs($("route-list"), pairs);
  }

  function currentProvider() {
    for (let i = 0; i < state.providers.length; i += 1) {
      if (state.providers[i].id === state.providerId) {
        return state.providers[i];
      }
    }
    return null;
  }

  function buildProviders() {
    const box = $("providers");
    box.textContent = "";
    state.providers.forEach((provider) => {
      const button = el("button", "tile prov");
      button.type = "button";
      button.setAttribute("role", "radio");
      button.dataset.id = provider.id;
      button.append(
        el("span", "prov-name", provider.name),
        el("span", "note", has("prov." + provider.id) ? t("prov." + provider.id) : "")
      );
      button.addEventListener("click", () => {
        selectProvider(provider.id);
      });
      box.append(button);
    });
    renderControls();
  }

  function selectProvider(id) {
    if (state.running || state.starting) {
      return;
    }
    state.providerId = id;
    renderControls();
  }

  function renderControls() {
    const busy = state.running || state.starting;
    const buttons = $("providers").children;
    for (let i = 0; i < buttons.length; i += 1) {
      const checked = buttons[i].dataset.id === state.providerId;
      buttons[i].setAttribute("aria-checked", String(checked));
      buttons[i].tabIndex = checked ? 0 : -1;
      buttons[i].disabled = busy;
    }

    const provider = currentProvider();
    const change = $("server-change");
    const choice = provider ? state.serverChoice[provider.id] : null;
    if (!provider || !provider.selectable_servers) {
      $("server-name").textContent = t("server.anycast");
      $("server-sub").textContent = t("server.anycast.sub");
      change.hidden = true;
    } else {
      $("server-name").textContent = choice ? choice.label : t("server.auto");
      $("server-sub").textContent = choice ? choice.sub : t("server.auto.sub");
      change.hidden = false;
      change.disabled = busy;
    }
    $("compare-open").disabled = busy || state.providers.length < 2;

    const action = $("action");
    action.textContent = t(state.running ? "action.stop" : state.starting ? "action.starting" : "action.start");
    action.setAttribute("aria-busy", String(state.starting || state.stopping));
    action.disabled = state.running ? state.stopping || !state.test || !state.test.id : state.starting || !state.info;
  }

  function renderTest() {
    const previous = state.model;
    const model = currentModel();
    state.model = model;
    $("view-test").dataset.setup = String(!model && !state.starting);
    // A saved result appears at once; a live one eases from its last value.
    const instant = !model || model.kind !== "live" || !previous || previous.kind !== "live";
    renderStatus(model);
    renderPing(model, instant);
    renderDirection("down", model, instant);
    renderDirection("up", model, instant);
    renderRoute(model);
    renderControls();
    if ($("dlg-compare").open) {
      renderCompareDialog();
    }
    charts.markTracesDirty();
  }

  /* ---- Running a test --------------------------------------------------- */

  let pollToken = 0;
  let lastSeq = 0;

  function stopPolling() {
    pollToken += 1;
    state.polling = false;
    if (state.pollTimer) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = 0;
    }
  }

  function startPolling() {
    if (state.polling) {
      return;
    }
    state.polling = true;
    state.pollFailures = 0;
    pollToken += 1;
    pollOnce(pollToken);
  }

  function pollOnce(token) {
    if (!state.polling || token !== pollToken) {
      return;
    }
    api("GET", "/state").then(
      (data) => {
        if (!state.polling || token !== pollToken) {
          return;
        }
        state.pollFailures = 0;
        if (data.test) {
          state.test = data.test;
          if (data.test.compare) {
            state.compare = data.test.compare;
          }
        }
        state.running = !!data.running;
        if (state.running) {
          renderTest();
          state.pollTimer = window.setTimeout(() => { pollOnce(token); }, POLL_MS);
          return;
        }
        stopPolling();
        testEnded();
      },
      () => {
        if (!state.polling || token !== pollToken || state.gate) {
          return;
        }
        state.pollFailures += 1;
        if (state.pollFailures >= 8) {
          stopPolling();
          state.running = false;
          state.stopping = false;
          state.startedTestId = null;
          state.test = {
            status: "error",
            phase: "done",
            provider: currentProvider(),
            error: { code: "offline", detail: "" }
          };
          renderTest();
          return;
        }
        state.pollTimer = window.setTimeout(() => { pollOnce(token); }, 600);
      }
    );
  }

  function testEnded() {
    state.stopping = false;
    state.startedTestId = null;
    state.stopError = "";
    const test = state.test;
    if (test && test.compare) {
      state.compare = test.compare;
    }
    renderTest();
    if (test && test.status === "done" && test.result) {
      const result = test.result;
      announce(
        t("announce.done", {
          down: fmtSpeedUnit(result.download && result.download.mbps),
          up: fmtSpeedUnit(result.upload && result.upload.mbps),
          ping: fmtMs(result.ping && result.ping.latency)
        }) + (test.save_error ? " " + t("status.saveFailed") : "")
      );
    } else if (test && test.status === "error") {
      announce(t("status.error") + ". " + errorText(test.error));
    } else if (test && test.status === "cancelled") {
      announce(t("status.cancelled"));
    }
    if (state.view === "history") {
      loadHistory();
    }
    loadLast().then(() => {
      renderRoute(state.model);
    });
  }

  function mirrorAcceptedNotice(provider, accepted, hide) {
    if (!accepted || !provider || !provider.notice) {
      return;
    }
    const notices = state.settings.accepted_notices || {};
    notices[provider.notice] = notices[provider.notice] || Math.floor(Date.now() / 1000);
    state.settings.accepted_notices = notices;
    if (hide) {
      state.settings.hidden_notices = state.settings.hidden_notices || {};
      state.settings.hidden_notices[provider.notice] = true;
      settingsUi.syncSettings();
    }
  }

  function beginStartState(clearCompare) {
    lastSeq += 1;
    showView("test");
    state.starting = true;
    state.startedTestId = null;
    state.startWarning = "";
    state.stopError = "";
    state.pinned = null;
    state.test = null;
    if (clearCompare) {
      state.compare = null;
    }
    state.lastShown = state.lastResult;
    state.lastResult = null;
    state.announced = "";
    renderTest();
  }

  function startTest(accepted, hide) {
    const provider = currentProvider();
    if (state.running || state.starting || !state.info || !provider) {
      return;
    }
    // The notice comes before every test until "Don't show this again" is ticked. If it was
    // never accepted, the server answers notice_required and the notice opens anyway.
    const hidden = state.settings.hidden_notices || {};
    if (provider.notice && !accepted && !hidden[provider.notice]) {
      openNotice(provider, (nextHide) => { startTest(true, nextHide); });
      return;
    }
    beginStartState(false);
    const choice = state.serverChoice[provider.id];
    api("POST", "/test/start", {
      provider: provider.id,
      server: choice ? choice.id : "",
      accept_notice: !!accepted,
      hide_notice: !!(accepted && hide)
    }).then(
      (data) => {
        mirrorAcceptedNotice(provider, accepted, hide);
        state.starting = false;
        state.test = data.test;
        state.startedTestId = data.test.id;
        state.startWarning = data.settings_error ? t("status.providerUnsaved") : "";
        state.running = true;
        renderTest();
        startPolling();
      },
      (error) => {
        state.starting = false;
        state.lastResult = state.lastShown || null;
        if (error.code === "notice_required") {
          renderTest();
          openNotice(provider, (nextHide) => { startTest(true, nextHide); });
        } else if (error.code === "busy") {
          // Someone else started a test: follow it.
          state.running = true;
          renderTest();
          startPolling();
        } else if (error.code !== "gated" && !state.gate) {
          state.test = {
            status: "error",
            phase: "done",
            provider: { id: provider.id, name: provider.name },
            error: { code: error.code, detail: error.detail }
          };
          renderTest();
        }
      }
    );
  }

  function stopTest() {
    if (!state.running || state.stopping || !state.test || !state.test.id) {
      return;
    }
    const targetId = state.test.id;
    state.stopping = true;
    state.stopError = "";
    renderControls();
    api("POST", "/test/stop", { id: targetId }).catch((error) => {
      if (!state.running || !state.test || state.test.id !== targetId) {
        return;
      }
      state.stopping = false;
      if (!state.gate) {
        state.stopError = errorText(error);
        announce(state.stopError);
        renderTest();
      }
    });
  }

  function loadLast() {
    const seq = ++lastSeq;
    return api("GET", "/history?limit=1").then(
      (data) => {
        if (seq !== lastSeq || state.running || state.starting) {
          return;
        }
        state.lastResult = (data.items && data.items[0]) || null;
        state.historyCount = data.count || 0;
      },
      () => {
        /* Not essential: the board simply opens empty. */
      }
    );
  }

  /* The window stays loaded while it is hidden or behind another. On coming
     back, follow a test that someone else started and show the latest result. */
  let resyncedAt = 0;

  function resync() {
    const now = Date.now();
    if (state.gate || state.running || state.starting || !state.info || now - resyncedAt < 3000) {
      return;
    }
    resyncedAt = now;
    api("GET", "/state")
      .then((live) => {
        if (state.gate || state.running || state.starting) {
          return null;
        }
        if (live.running && live.test) {
          state.test = live.test;
          if (live.test.compare) {
            state.compare = live.test.compare;
          }
          state.running = true;
          startPolling();
          return null;
        }
        return loadLast().then(() => {
          if (!state.running && !state.starting) {
            renderTest();
          }
          if (state.view === "history") {
            loadHistory();
          }
        });
      })
      .catch(() => {
        /* api() already shows the gate when the session or the service is gone. */
      });
  }

  /* ---- Multi-provider comparison --------------------------------------- */

  function selectedCompareIds() {
    if (!Array.isArray(state.compareSelection)) {
      const defaults = state.providers.filter((p) => !p.notice).map((p) => p.id);
      state.compareSelection = defaults.length >= 2
        ? defaults.slice(0, 4)
        : state.providers.slice(0, Math.min(4, state.providers.length)).map((p) => p.id);
    }
    return state.compareSelection.slice();
  }

  function formatCompareSummary(cmp) {
    if (!cmp || !cmp.results || !cmp.results.length) {
      return "";
    }
    return cmp.results.map((res) => {
      const down = res.download ? fmtSpeedUnit(res.download.mbps) : "—";
      const up = res.upload ? fmtSpeedUnit(res.upload.mbps) : "—";
      const ping = res.ping && format.isNumber(res.ping.latency) ? fmtMs(res.ping.latency) + " ms" : "—";
      const bloat = res.bufferbloat && res.bufferbloat.grade
        ? " · " + t("fact.bloat", { grade: res.bufferbloat.grade, ms: fmtMs(res.bufferbloat.delta_ms) })
        : "";
      return (res.provider_name || res.provider) + ": " + down + " / " + up + " · " + ping + bloat;
    }).join("\n");
  }

  function renderCompareDialog() {
    const selected = new Set(selectedCompareIds());
    const picks = $("compare-picks");
    picks.textContent = "";
    const busy = state.running || state.starting;
    state.providers.forEach((provider) => {
      const label = el("label", "compare-pick");
      const box = el("input");
      box.type = "checkbox";
      box.checked = selected.has(provider.id);
      box.disabled = busy;
      box.addEventListener("change", () => {
        const next = state.providers
          .map((p) => (p.id === provider.id ? (box.checked ? p.id : "") : (selected.has(p.id) ? p.id : "")))
          .filter(Boolean);
        state.compareSelection = next;
        renderCompareDialog();
      });
      label.append(box, el("span", "", provider.name));
      picks.append(label);
    });

    const cmp = (state.test && state.test.compare) || state.compare;
    const results = (cmp && cmp.results) || [];
    const errors = (cmp && cmp.errors) || {};
    const errKeys = Object.keys(errors);
    const body = $("compare-body");
    body.textContent = "";
    results.forEach((res) => {
      const row = el("tr");
      const bloatCell = el("td");
      if (res.bufferbloat && res.bufferbloat.grade) {
        bloatCell.append(bloatBadge(res.bufferbloat, true));
      } else {
        bloatCell.textContent = "—";
      }
      row.append(
        el("td", "", res.provider_name || res.provider),
        el("td", "num", res.download ? fmtSpeedTable(res.download.mbps) : "—"),
        el("td", "num", res.upload ? fmtSpeedTable(res.upload.mbps) : "—"),
        el("td", "num", res.ping && format.isNumber(res.ping.latency) ? fmtMs(res.ping.latency) + " ms" : "—"),
        bloatCell
      );
      body.append(row);
    });
    errKeys.forEach((pid) => {
      const prov = state.providers.find((p) => p.id === pid);
      const row = el("tr", "compare-err");
      row.append(el("td", "", prov ? prov.name : pid));
      const msg = el("td", "", errorText(errors[pid]));
      msg.setAttribute("colspan", "4");
      row.append(msg);
      body.append(row);
    });
    $("compare-table-wrap").hidden = results.length === 0 && errKeys.length === 0;
    $("compare-copy").hidden = results.length === 0;

    let statusText = "";
    if (busy && cmp && !cmp.done) {
      const cur = (cmp.providers && cmp.providers[cmp.index || 0]) || {};
      statusText = t("compare.running", {
        i: fmtInt((cmp.index || 0) + 1),
        total: fmtInt(cmp.total || 0),
        name: cur.name || ""
      });
    } else if (selected.size < 2 || selected.size > 4) {
      statusText = t("compare.min");
    }
    $("compare-status").textContent = statusText;
    $("compare-start").disabled = busy || selected.size < 2 || selected.size > 4;
  }

  function openCompare() {
    if (!state.info || state.providers.length < 2) {
      return;
    }
    renderCompareDialog();
    $("dlg-compare").showModal();
  }

  function startCompare(accepted, hide) {
    const selected = selectedCompareIds();
    if (state.running || state.starting || !state.info || selected.length < 2 || selected.length > 4) {
      return;
    }
    const chosen = selected.map((id) => state.providers.find((p) => p.id === id)).filter(Boolean);
    const hidden = state.settings.hidden_notices || {};
    const noticed = chosen.find((p) => p.notice && !accepted && !hidden[p.notice]);
    if (noticed) {
      $("dlg-compare").close();
      openNotice(noticed, (nextHide) => { startCompare(true, nextHide); });
      return;
    }
    $("dlg-compare").close();
    beginStartState(true);
    api("POST", "/compare/start", {
      providers: selected,
      accept_notice: !!accepted,
      hide_notice: !!(accepted && hide)
    }).then(
      (data) => {
        if (accepted) {
          chosen.forEach((p) => { mirrorAcceptedNotice(p, accepted, hide); });
        }
        state.starting = false;
        state.test = data.test;
        state.compare = data.test.compare || null;
        state.startedTestId = data.test.id;
        state.running = true;
        renderTest();
        startPolling();
      },
      (error) => {
        state.starting = false;
        state.lastResult = state.lastShown || null;
        if (error.code === "notice_required") {
          const noticeProv = chosen.find((p) => p.notice) || currentProvider();
          renderTest();
          if (noticeProv) {
            openNotice(noticeProv, (nextHide) => { startCompare(true, nextHide); });
          }
        } else if (error.code === "busy") {
          state.running = true;
          renderTest();
          startPolling();
        } else if (error.code !== "gated" && !state.gate) {
          state.test = {
            status: "error",
            phase: "done",
            provider: chosen[0] || currentProvider(),
            error: { code: error.code, detail: error.detail }
          };
          renderTest();
        }
      }
    );
  }

  /* ---- Share card & LAN test ------------------------------------------- */

  let lanRunner = null;

  function normalizeShareItem(item) {
    if (!item) {
      return null;
    }
    if (item.download || item.upload) {
      return item;
    }
    return {
      ts: item.ts,
      provider: item.provider,
      provider_name: item.provider_name || item.providerName || item.provider,
      server: item.server,
      client: item.client,
      ping: item.ping,
      download: item.down ? { mbps: item.down.value } : null,
      upload: item.up ? { mbps: item.up.value } : null,
      bufferbloat: item.bufferbloat,
      nic: item.nic,
      note: item.note || ""
    };
  }

  function renderShareCard() {
    if (!state.shareResult) {
      return;
    }
    const hidePrivacy = $("share-hide-privacy").getAttribute("aria-checked") !== "false";
    const item = state.shareResult;
    const svg = format.buildShareCardSvg(item, {
      hidePrivacy,
      title: "NASpeed",
      downLabel: t("hist.col.down"),
      upLabel: t("hist.col.up"),
      pingLabel: t("hist.col.ping"),
      bloatLabel: t("compare.col.bloat"),
      speedFmt: fmtSpeedUnit,
      msFmt: (v) => (format.isNumber(v) ? fmtMs(v) + " ms" : "—"),
      dateText: format.isNumber(item.ts) ? fmtDate(item.ts) : "",
      serverText: serverLine(item.server)
    });
    const uri = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    $("share-img").src = uri;
    $("share-dl-svg").href = uri;
    $("share-note").textContent = t(hidePrivacy ? "share.privacy_hidden" : "share.privacy_shown");
  }

  function openShare(item) {
    const norm = normalizeShareItem(item);
    if (!norm) {
      return;
    }
    state.shareResult = norm;
    $("share-hide-privacy").setAttribute("aria-checked", "true");
    renderShareCard();
    $("dlg-share").showModal();
  }

  function downloadSharePng() {
    const href = $("share-dl-svg").href;
    if (!href) {
      return;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = 420;
      const ctx = canvas.getContext && canvas.getContext("2d");
      if (!ctx || typeof Image !== "function") {
        $("share-note").textContent = t("share.png_fallback");
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          ctx.drawImage(img, 0, 0, 800, 420);
          const pngUrl = canvas.toDataURL("image/png");
          const link = document.createElement("a");
          link.href = pngUrl;
          link.download = "naspeed-card.png";
          document.body.append(link);
          link.click();
          link.remove();
        } catch (err) {
          $("share-note").textContent = t("share.png_fallback");
        }
      };
      img.onerror = () => {
        $("share-note").textContent = t("share.png_fallback");
      };
      img.src = href;
    } catch (err) {
      $("share-note").textContent = t("share.png_fallback");
    }
  }

  function ensureLanRunner() {
    if (!lanRunner) {
      lanRunner = lanMod.createLanRunner({
        baseUrl: API,
        requestOptions: apiMod.requestOptions,
        onUpdate: (snap) => {
          state.lan = snap;
          renderLan();
        }
      });
    }
    return lanRunner;
  }

  function renderLan() {
    const snap = state.lan || {};
    const isRunning = snap.status === "running";
    const downMbps = snap.down && format.isNumber(snap.down.mbps) ? snap.down.mbps : null;
    const upMbps = snap.up && format.isNumber(snap.up.mbps) ? snap.up.mbps : null;
    $("lan-down-val").textContent = format.isNumber(downMbps) ? fmtSpeedUnit(downMbps) : "—";
    $("lan-up-val").textContent = format.isNumber(upMbps) ? fmtSpeedUnit(upMbps) : "—";
    if (snap.ping && format.isNumber(snap.ping.latency)) {
      $("lan-ping-val").textContent = format.joined([
        fmtMs(snap.ping.latency) + " ms",
        format.isNumber(snap.ping.jitter) ? t("fact.jitter", { v: fmtMs(snap.ping.jitter) }) : ""
      ]);
    } else {
      $("lan-ping-val").textContent = "—";
    }
    const pct = Math.max(0, Math.min(100, Math.round((snap.progress || 0) * 100)));
    $("lan-progress").style.width = pct + "%";
    $("lan-start").textContent = t(isRunning ? "lan.stop" : "lan.start");
    if (snap.status === "error") {
      $("lan-status").textContent = t("lan.error", {
        detail: snap.error ? errorText(snap.error) : t("err.generic")
      });
    } else if (isRunning) {
      $("lan-status").textContent = has("lan.phase." + snap.phase) ? t("lan.phase." + snap.phase) : "";
    } else if (snap.status === "cancelled") {
      $("lan-status").textContent = t("lan.cancelled");
    } else if (snap.status === "done") {
      $("lan-status").textContent = t("lan.done");
    } else {
      $("lan-status").textContent = "";
    }
    $("lan-copy").hidden = isRunning || (!format.isNumber(downMbps) && !format.isNumber(upMbps));
  }

  function openLan() {
    ensureLanRunner();
    renderLan();
    $("dlg-lan").showModal();
  }

  function toggleLan() {
    const runner = ensureLanRunner();
    if (runner.running()) {
      runner.stop();
    } else {
      runner.start();
    }
  }

  function formatLanSummary() {
    const snap = state.lan || {};
    const downMbps = snap.down && format.isNumber(snap.down.mbps) ? snap.down.mbps : null;
    const upMbps = snap.up && format.isNumber(snap.up.mbps) ? snap.up.mbps : null;
    const parts = [];
    if (format.isNumber(downMbps)) {
      parts.push(t("hist.col.down") + ": " + fmtSpeedUnit(downMbps));
    }
    if (format.isNumber(upMbps)) {
      parts.push(t("hist.col.up") + ": " + fmtSpeedUnit(upMbps));
    }
    if (snap.ping && format.isNumber(snap.ping.latency)) {
      parts.push(t("hist.col.ping") + ": " + fmtMs(snap.ping.latency) + " ms");
    }
    return t("lan.title") + "\n" + parts.join(" · ");
  }

  /* ---- Dialogs ---------------------------------------------------------- */

  function openNotice(provider, onAccept) {
    state.noticeAction = typeof onAccept === "function"
      ? onAccept
      : (hide) => { startTest(true, hide); };
    const base = "notice." + provider.notice;
    $("dlg-notice-title").textContent = has(base + ".title") ? t(base + ".title") : (provider.name || "");
    $("dlg-notice-body").textContent = has(base + ".body") ? t(base + ".body") : (has(base) ? t(base) : "");
    const link = $("dlg-notice-link");
    const safe = /^https:\/\//.test(provider.notice_url || "");
    link.parentElement.hidden = !safe;
    if (safe) {
      link.href = provider.notice_url;
    }
    $("dlg-notice-hide").checked = false;
    $("dlg-notice").showModal();
  }

  let confirmDone = null;

  function confirmDialog(title, body, okLabel, destructive) {
    if (confirmDone) {
      const previous = confirmDone;
      confirmDone = null;
      previous(false);
    }
    $("dlg-confirm-title").textContent = title;
    $("dlg-confirm-body").textContent = body;
    $("dlg-confirm-ok").textContent = okLabel;
    $("dlg-confirm-ok").className = destructive ? "btn btn-alert" : "btn btn-ink";
    return new Promise((resolve) => {
      confirmDone = resolve;
      const dialog = $("dlg-confirm");
      if (!dialog.open) {
        dialog.showModal();
      }
    });
  }

  function serverRow(provider, server, checked) {
    const row = el("button", "row");
    row.type = "button";
    row.setAttribute("role", "radio");
    row.setAttribute("aria-checked", String(checked));
    row.tabIndex = checked ? 0 : -1;
    const text = el("span");
    if (!server) {
      text.append(el("span", "row-main", t("servers.auto")));
      row.append(text);
    } else {
      text.append(
        el("span", "row-main", format.serverLabel(server)),
        el("span", "row-sub", format.joined([server.custom ? t("servers.customTag") : server.country, server.host]))
      );
      row.append(
        text,
        el("span", "row-num", format.isNumber(server.distance_km) ? fmtInt(server.distance_km) + " km" : ""),
        el("span", "row-num", format.isNumber(server.latency_ms) ? fmtMs(server.latency_ms) + " ms" : t("servers.noreply"))
      );
    }
    row.addEventListener("click", () => {
      if (server) {
        state.serverChoice[provider.id] = {
          id: String(server.id),
          label: format.serverLabel(server),
          sub: format.joined([
            format.isNumber(server.distance_km) ? t("server.distance", { v: fmtInt(server.distance_km) }) : "",
            server.host
          ])
        };
      } else {
        delete state.serverChoice[provider.id];
      }
      $("dlg-servers").close();
      renderControls();
    });
    return row;
  }

  function renderServerRows(provider, servers, status) {
    const list = $("servers-list");
    const choice = state.serverChoice[provider.id];
    list.setAttribute("aria-busy", String(status === "loading"));
    $("servers-refresh").disabled = status === "loading";
    $("servers-refresh").setAttribute("aria-busy", String(status === "loading"));
    list.textContent = "";
    const automatic = serverRow(provider, null, !choice);
    if (!choice || !servers.some((server) => choice.id === String(server.id))) {
      automatic.tabIndex = 0;
    }
    list.append(automatic);
    if (status === "failed") {
      const box = el("div", "rows-status");
      const retry = el("button", "btn", t("err.retry"));
      retry.type = "button";
      retry.addEventListener("click", () => {
        loadServers(provider, ($("servers-q").value || "").trim());
      });
      box.append(el("p", "note rows-note", t("servers.failed")), retry);
      list.append(box);
      return;
    }
    if (status) {
      const note = el("p", "note rows-note", t("servers." + status));
      if (status === "loading") {
        note.dataset.loading = "true";
      }
      list.append(note);
      return;
    }
    if (!servers.length) {
      list.append(el("p", "note rows-note", t("servers.empty")));
      return;
    }
    servers.forEach((server) => {
      list.append(serverRow(provider, server, !!choice && choice.id === String(server.id)));
    });
  }

  function loadServers(provider, query) {
    state.serversToken += 1;
    const token = state.serversToken;
    renderServerRows(provider, [], "loading");
    let path = "/servers?provider=" + encodeURIComponent(provider.id);
    if (query) {
      path += "&q=" + encodeURIComponent(query);
    }
    const lookup = provider.notice && state.confirmedLookups[provider.id];
    api(lookup ? "POST" : "GET", path, lookup ? { accept_lookup: true } : undefined).then(
      (data) => {
        if (token === state.serversToken) {
          renderServerRows(provider, data.servers || [], "");
        }
      },
      () => {
        if (token === state.serversToken) {
          renderServerRows(provider, [], "failed");
        }
      }
    );
  }

  function openServers() {
    const provider = currentProvider();
    if (!provider || !provider.selectable_servers || state.running || state.starting) {
      return;
    }
    if (provider.notice && !state.confirmedLookups[provider.id]) {
      confirmDialog(t("lookup.title"), t("lookup.mlab"), t("lookup.allow")).then((accepted) => {
        if (accepted && state.providerId === provider.id) {
          state.confirmedLookups[provider.id] = true;
          openServers();
        }
      });
      return;
    }
    const input = $("servers-q");
    input.value = "";
    input.hidden = !provider.searchable;
    $("dlg-servers").showModal();
    loadServers(provider, "");
    if (provider.searchable) {
      input.focus();
    } else {
      const first = $("servers-list").querySelector("button[role='radio']");
      if (first) {
        first.focus();
      }
    }
  }

  /* ---- Delegates kept top-level for views, events and tests ------------- */

  function renderHistory(motion) {
    historyUi.renderHistory(motion);
  }

  function renderHistoryList(items, motion) {
    historyUi.renderHistoryList(items, motion);
  }

  function drawSkyline(items) {
    charts.drawSkyline(items);
  }

  function loadHistory(notice) {
    return historyUi.loadHistory(notice);
  }

  function loadDetails(ids) {
    return historyUi.loadDetails(ids);
  }

  function exportCsv() {
    historyUi.exportCsv();
  }

  function clearHistory() {
    historyUi.clearHistory();
  }

  /* ---- Views and events ------------------------------------------------- */

  function updateChartSteps() {
    $("h-chart-step").hidden = state.chartItems.length < 2 || !touchScreen.matches;
  }

  function showView(name) {
    if (VIEWS.indexOf(name) < 0) {
      return;
    }
    const changed = state.view !== name;
    state.view = name;
    if (name !== "history") {
      historyUi.disconnectObserver();
      historyUi.resetDownload();
      historyUi.resetJsonDownload();
    }
    VIEWS.forEach((view) => {
      $("view-" + view).hidden = view !== name;
    });
    const buttons = $("nav").querySelectorAll("button");
    for (let i = 0; i < buttons.length; i += 1) {
      if (buttons[i].dataset.view === name) {
        buttons[i].setAttribute("aria-current", "page");
      } else {
        buttons[i].removeAttribute("aria-current");
      }
    }
    if (name === "history") {
      const backToFirst = changed && state.historyPage !== 1;
      if (backToFirst) {
        state.historyPage = 1;
      }
      if (!state.history || historyLanguage !== lang) {
        renderHistory();
      } else if (backToFirst || (showMiniTraces.matches && !historyUi.showsTraces())) {
        renderHistoryList(historyUi.filteredHistory());
      }
      updateChartSteps();
      loadHistory();
    }
    if (name === "monitor" && state.info && !state.gate) {
      settingsUi.loadSchedule();
      settingsUi.loadNetwork();
    }
    if (name === "test") {
      renderTest();
    }
    if (changed) {
      // Inside TOS the body is what scrolls (see the stylesheet).
      window.scrollTo(0, 0);
      document.body.scrollTop = 0;
    }
  }

  function bind() {
    $("nav").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-view]");
      if (button) {
        showView(button.dataset.view);
      }
    });

    $("action").addEventListener("click", () => {
      if (state.running) {
        stopTest();
      } else {
        startTest(false);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        resync();
      }
    });
    window.addEventListener("focus", resync);
    window.addEventListener("resize", () => {
      charts.invalidateChartBox();
    });
    // Only the window that started this test should stop it on close.
    window.addEventListener("pagehide", () => {
      if (state.running && !state.gate && state.startedTestId && state.test && state.test.id === state.startedTestId) {
        apiClient.stopOnExit(state.startedTestId);
      }
      if (lanRunner && lanRunner.running()) {
        lanRunner.stop();
      }
    });

    $("theme-toggle").addEventListener("click", () => {
      setTheme(currentTheme() === "dark" ? "light" : "dark");
    });
    const schemeChanged = () => {
      renderThemeControls();
    };
    if (darkScheme.addEventListener) {
      darkScheme.addEventListener("change", schemeChanged);
    }
    if (showMiniTraces.addEventListener) {
      showMiniTraces.addEventListener("change", () => {
        if (showMiniTraces.matches && state.view === "history" && state.history) {
          renderHistoryList(historyUi.filteredHistory());
        }
      });
    }
    if (touchScreen.addEventListener) {
      touchScreen.addEventListener("change", updateChartSteps);
    }

    // Arrow keys move between providers and servers, as in any radio group.
    settingsUi.bindRadioGroupKeys($("providers"), {
      canMove: () => !state.running && !state.starting && state.providers.length > 0,
      currentIndex: (radios) => radios.findIndex((radio) => radio.dataset.id === state.providerId),
      onMove: (next) => { selectProvider(next.dataset.id); }
    });

    settingsUi.bindRadioGroupKeys($("servers-list"), {
      onMove: (next, radios) => {
        radios.forEach((radio) => {
          radio.tabIndex = radio === next ? 0 : -1;
        });
      }
    });

    $("server-change").addEventListener("click", openServers);
    $("servers-refresh").addEventListener("click", () => {
      const provider = currentProvider();
      if (provider) {
        loadServers(provider, ($("servers-q").value || "").trim());
      }
    });
    let searchTimer = 0;
    $("servers-q").addEventListener("input", (event) => {
      window.clearTimeout(searchTimer);
      const value = event.target.value.trim();
      searchTimer = window.setTimeout(() => {
        const provider = currentProvider();
        if (provider && $("dlg-servers").open) {
          loadServers(provider, value);
        }
      }, 350);
    });

    // Dialogs close with their own buttons and with a click outside them.
    const dialogs = document.querySelectorAll("dialog");
    for (let i = 0; i < dialogs.length; i += 1) {
      dialogs[i].addEventListener("click", (event) => {
        const dialog = event.currentTarget;
        const box = dialog.getBoundingClientRect();
        const outside =
          event.target === dialog &&
          (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
        if (outside || event.target.closest("[data-close]")) {
          dialog.close();
        }
      });
    }
    $("dlg-notice-ok").addEventListener("click", () => {
      const hide = $("dlg-notice-hide").checked;
      $("dlg-notice").close();
      const action = state.noticeAction;
      state.noticeAction = null;
      if (action) {
        action(hide);
      } else {
        startTest(true, hide);
      }
    });
    $("dlg-confirm-ok").addEventListener("click", () => {
      const done = confirmDone;
      confirmDone = null;
      $("dlg-confirm").close();
      if (done) {
        done(true);
      }
    });
    $("dlg-confirm").addEventListener("close", () => {
      const done = confirmDone;
      confirmDone = null;
      if (done) {
        done(false);
      }
    });

    $("compare-open").addEventListener("click", openCompare);
    $("status-compare").addEventListener("click", openCompare);
    $("compare-start").addEventListener("click", () => { startCompare(false); });
    $("compare-copy").addEventListener("click", () => {
      const cmp = (state.test && state.test.compare) || state.compare;
      copyWithFeedback($("compare-copy"), formatCompareSummary(cmp));
    });
    $("custom-srv-add").addEventListener("click", () => {
      settingsUi.addCustomServer();
    });

    $("status-unpin").addEventListener("click", () => {
      state.pinned = null;
      renderTest();
      $("status-title").focus();
    });
    $("status-share").addEventListener("click", () => {
      openShare(state.model);
    });
    $("status-copy").addEventListener("click", () => {
      if (state.model) {
        copyWithFeedback($("status-copy"), formatSummary(state.model));
      }
    });
    $("share-hide-privacy").addEventListener("click", () => {
      const btn = $("share-hide-privacy");
      btn.setAttribute("aria-checked", String(btn.getAttribute("aria-checked") !== "true"));
      renderShareCard();
    });
    $("share-dl-png").addEventListener("click", downloadSharePng);
    $("lan-open").addEventListener("click", openLan);
    $("mon-lan-open").addEventListener("click", openLan);
    $("lan-start").addEventListener("click", toggleLan);
    $("lan-copy").addEventListener("click", () => {
      copyWithFeedback($("lan-copy"), formatLanSummary());
    });
    $("dlg-lan").addEventListener("close", () => {
      if (lanRunner && lanRunner.running()) {
        lanRunner.stop();
      }
    });

    $("h-filter").addEventListener("change", (event) => {
      historyUi.setFilter(event.target.value);
    });
    $("h-range-filter").addEventListener("change", (event) => {
      historyUi.setFilters({ range: event.target.value });
    });
    $("h-trigger-filter").addEventListener("change", (event) => {
      historyUi.setFilters({ trigger: event.target.value });
    });
    $("h-server-filter").addEventListener("change", (event) => {
      historyUi.setFilters({ server: event.target.value });
    });
    $("h-filter-clear").addEventListener("click", () => {
      historyUi.setFilters({ provider: "", range: "all", trigger: "all", server: "" });
    });
    $("h-trend-mode").addEventListener("change", (event) => {
      historyUi.setTrendMode(event.target.value);
    });
    $("h-compare-open").addEventListener("click", () => {
      historyUi.openHistCompare();
    });
    $("hc-select-a").addEventListener("change", () => { historyUi.renderHistCompare(); });
    $("hc-select-b").addEventListener("change", () => { historyUi.renderHistCompare(); });
    $("h-export-json").addEventListener("click", () => { historyUi.exportJson(); });
    $("h-download-json").addEventListener("click", () => { historyUi.scheduleJsonReset(); });
    $("h-import-json").addEventListener("click", () => { $("h-import-file").click(); });
    $("h-import-file").addEventListener("change", (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = "";
      if (file) {
        historyUi.importJsonFile(file);
      }
    });
    $("h-skyline").addEventListener("keydown", (event) => {
      if (!state.chartItems.length) {
        return;
      }
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (step) {
        event.preventDefault();
        const next = Math.max(0, Math.min(state.chartItems.length - 1, state.chartIndex + step));
        if (state.chartPicked) {
          historyUi.pickChart(next, true);
        } else {
          state.chartIndex = next;
          charts.announceChartSelection();
        }
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        historyUi.pickChart(state.chartIndex);
      }
    });
    $("h-skyline").addEventListener("focus", () => { charts.announceChartSelection(); });
    $("h-skyline").addEventListener("blur", () => { charts.announceChartSelection(); });
    $("h-chart-reset").addEventListener("click", () => { historyUi.clearChartPick(); });
    $("h-download").addEventListener("click", () => { historyUi.scheduleDownloadReset(); });
    $("h-export").addEventListener("click", exportCsv);
    $("h-chart-prev").addEventListener("click", () => { historyUi.pickChart(state.chartIndex - 1, true); });
    $("h-chart-next").addEventListener("click", () => { historyUi.pickChart(state.chartIndex + 1, true); });
    $("h-retry").addEventListener("click", () => { loadHistory(); });
    $("h-clear").addEventListener("click", clearHistory);
    $("h-page-prev").addEventListener("click", () => { historyUi.turnPage(state.historyPage - 1); });
    $("h-page-next").addEventListener("click", () => { historyUi.turnPage(state.historyPage + 1); });
    settingsUi.buildSeg(
      "h-page-size",
      PAGE_SIZES.map((size) => ({ value: size, label: String(size) })),
      state.historyPageSize,
      (size) => { historyUi.pickPageSize(size); }
    );

    $("set-history").addEventListener("click", () => {
      settingsUi.saveSetting({ save_history: $("set-history").getAttribute("aria-checked") !== "true" });
    });
    $("set-notice").addEventListener("click", () => {
      const button = $("set-notice");
      const hidden = {};
      // The switch reads "warn before every test", so turning it off hides the notice.
      hidden[button.getAttribute("data-notice")] = button.getAttribute("aria-checked") === "true";
      settingsUi.saveSetting({ hidden_notices: hidden });
    });
    $("set-limit").addEventListener("change", (event) => {
      const max = (state.info && state.info.options && state.info.options.history_max) || 1000;
      const value = parseInt(event.target.value, 10);
      if (!format.isNumber(value)) {
        settingsUi.syncSettings();
        return;
      }
      const next = Math.max(10, Math.min(max, value));
      const excess = state.historyCount - next;
      const applyLimit = () => {
        settingsUi.saveSetting({ history_limit: next }).then((ok) => {
          if (ok && state.historyCount > next) {
            state.historyCount = next;
            state.history = null;
          }
        });
      };
      if (excess > 0) {
        confirmDialog(
          t("set.limit.confirm.title"),
          tn("set.limit.confirm.body", excess, { limit: fmtInt(next) }),
          t("set.limit.confirm.ok"),
          true
        ).then((yes) => {
          if (yes) {
            applyLimit();
          } else {
            settingsUi.syncSettings();
          }
        });
        return;
      }
      applyLimit();
    });

    $("set-sched-enabled").addEventListener("click", () => {
      $("sched-status").textContent = "";
      const next = $("set-sched-enabled").getAttribute("aria-checked") !== "true";
      settingsUi.saveSetting({ schedule_enabled: next }, (err) => {
        $("sched-status").textContent = err && err.code === "notice_required" ? t("err.sched_notice") : errorText(err);
      });
    });
    $("set-sched-provider").addEventListener("change", (event) => {
      $("sched-status").textContent = "";
      settingsUi.saveSetting({ schedule_provider: event.target.value }, (err) => {
        $("sched-status").textContent = err && err.code === "notice_required" ? t("err.sched_notice") : errorText(err);
      });
    });
    $("set-sched-server").addEventListener("change", (event) => {
      settingsUi.saveSetting({ schedule_server: (event.target.value || "").trim() });
    });
    $("set-sched-mode").addEventListener("change", (event) => {
      settingsUi.saveSetting({ schedule_mode: event.target.value });
    });
    $("set-sched-duration").addEventListener("change", (event) => {
      settingsUi.saveSetting({ schedule_duration: event.target.value });
    });
    $("set-sched-budget").addEventListener("change", (event) => {
      const value = parseInt(event.target.value, 10);
      if (!format.isNumber(value)) {
        settingsUi.syncSettings();
        return;
      }
      settingsUi.saveSetting({ schedule_monthly_budget_gb: Math.max(0, Math.min(10000, value)) });
    });
    $("set-sched-defer").addEventListener("click", () => {
      settingsUi.saveSetting({ schedule_defer_busy: $("set-sched-defer").getAttribute("aria-checked") !== "true" });
    });

    [
      ["set-sla-down", "sla_download_mbps", 100000],
      ["set-sla-up", "sla_upload_mbps", 100000],
      ["set-sla-ping", "sla_max_ping_ms", 10000]
    ].forEach(([id, key, maxVal]) => {
      $(id).addEventListener("change", (event) => {
        const value = parseFloat(event.target.value);
        if (!format.isNumber(value)) {
          settingsUi.syncSettings();
          return;
        }
        settingsUi.saveSetting({ [key]: Math.round(Math.max(0, Math.min(maxVal, value)) * 100) / 100 });
      });
    });
    $("set-sla-pct").addEventListener("change", (event) => {
      const value = parseInt(event.target.value, 10);
      if (!format.isNumber(value)) {
        settingsUi.syncSettings();
        return;
      }
      settingsUi.saveSetting({ sla_warn_pct: Math.max(10, Math.min(100, value)) });
    });

    $("set-webhook-enabled").addEventListener("click", () => {
      settingsUi.saveSetting({ webhook_enabled: $("set-webhook-enabled").getAttribute("aria-checked") !== "true" });
    });
    $("webhook-save").addEventListener("click", () => {
      settingsUi.saveWebhookUrl();
    });
    $("webhook-test").addEventListener("click", () => {
      settingsUi.testWebhook();
    });

    $("net-refresh").addEventListener("click", () => {
      settingsUi.loadNetwork();
    });
    $("set-source-ip").addEventListener("change", (event) => {
      settingsUi.saveSetting({ source_ip: event.target.value });
    });

    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || state.gate) {
        return;
      }
      if (document.querySelectorAll("dialog[open]").length > 0) {
        return;
      }
      const target = event.target;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (event.key === "1") {
        showView("test");
      } else if (event.key === "2") {
        showView("history");
      } else if (event.key === "3") {
        showView("monitor");
      } else if (event.key === "4") {
        showView("settings");
      } else if ((event.key === "r" || event.key === "R") && state.view === "test") {
        event.preventDefault();
        if (!$("action").disabled) {
          if (state.running) {
            stopTest();
          } else {
            startTest(false);
          }
        }
      }
    });
  }

  function init() {
    applyLanguage(cachedLang());
    bind();
    renderThemeControls();
    renderUnitControls();
    renderTest();
    api("GET", "/info")
      .then((info) => {
        if (!startup.isInfoResponse(info, APP_ID)) {
          showGate("unexpected");
          return null;
        }
        const refresh = startup.refreshForVersion(
          info.version,
          $("app").getAttribute("data-version")
        );
        if (refresh !== "current") {
          if (refresh === "stale") {
            showGate("outdated");
          }
          return null;
        }
        state.info = info;
        state.settings = info.settings || {};
        state.providers = info.providers || [];
        state.historyCount = info.history_count || 0;
        // The provider of the last test, else LibreSpeed, else the first one.
        const ids = state.providers.map((provider) => provider.id);
        const wanted = [state.settings.default_provider, "librespeed"].filter((id) => ids.indexOf(id) >= 0);
        state.providerId = wanted.length ? wanted[0] : ids[0] || "";
        adoptSavedLanguage();
        buildProviders();
        settingsUi.buildSettings();
        return api("GET", "/state");
      })
      .then((live) => {
        if (!state.info) {
          return null;
        }
        if (live.running && live.test) {
          state.test = live.test;
          if (live.test.compare) {
            state.compare = live.test.compare;
          }
          state.running = true;
          startPolling();
          return null;
        }
        return state.historyCount > 0 ? loadLast() : null;
      })
      .then(
        () => {
          if (state.info) {
            renderTest();
          }
        },
        () => {
          if (!state.gate) {
            showGate("offline");
          }
        }
      );
  }

  init();
})();
