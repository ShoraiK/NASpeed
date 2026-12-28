// SPDX-FileCopyrightText: 2026 NASpeed contributors
// SPDX-License-Identifier: GPL-3.0-only
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const web = name => fs.readFileSync(path.join(__dirname, "..", "webui", name), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the real handlers without a browser or network. Only the unrelated board
// painting and the modal's user response are replaced in the isolated VM.
function fixture(options = false) {
  const opts = typeof options === "boolean" ? { desktop: options } : (options || {});
  let desktop = !!opts.desktop;
  const nodes = new Map(), events = {}, docEvents = {}, requests = [], dialogs = [], downloads = [], paints = [], copied = [];
  const prefStore = {};
  let testRenders = 0;
  let answer = () => Promise.resolve({}), confirmation = () => Promise.resolve(true);
  function element(tag) {
    const attrs = {}, listeners = {};
    return {
      tag, value: "", style: {}, children: [], dataset: {}, listeners, isConnected: true,
      classList: { add() {}, remove() {} },
      closest() { return this; },
      contains(node) { return this.children.includes(node); },
      remove() {},
      replaceWith() {},
      set textContent(value) { this.text = value; this.children = []; },
      get textContent() { return this.text || ""; },
      setAttribute(key, value) { attrs[key] = String(value); },
      getAttribute(key) { return attrs[key]; },
      hasAttribute(key) { return key === "href" ? !!this.href : key in attrs; },
      removeAttribute(key) { delete attrs[key]; delete this[key]; },
      append(...items) { this.children.push(...items); },
      addEventListener(type, fn) { listeners[type] = fn; },
      querySelectorAll() { return this.children; },
      querySelector(selector) {
        if (selector && selector.includes("radio") && this.children.length) {
          return this.children[0];
        }
        return element("span");
      },
      cloneNode() { return element(tag); },
      close() { this.open = false; },
      showModal() { this.open = true; },
      click() { if (listeners.click) listeners.click({target:this}); },
      focus() { document.activeElement = this; },
      getBoundingClientRect() { return {left:0, width:1000}; }
    };
  }
  const document = {
    cookie: "", body: {}, documentElement: {},
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element("div"));
      return nodes.get(id);
    },
    createElement: element, createElementNS: (_, tag) => element(tag),
    querySelector: () => element("div"),
    querySelectorAll(sel) {
      if (sel === "dialog[open]") return [...nodes.values()].filter(n => n.open);
      return [];
    },
    addEventListener(type, fn) { docEvents[type] = fn; }
  };
  function request(method, endpoint, body) {
    requests.push({method, endpoint, body});
    return answer(method, endpoint, body);
  }
  const window = {
    matchMedia: query => ({get matches() { return query.includes("min-width") ? desktop : query.includes("coarse") && !desktop; }}),
    NASpeedPrefs:{
      get: k => (k in prefStore ? prefStore[k] : null),
      speedUnit: () => speedPref,
      theme: () => "",
      applyTheme() {},
      set: (k, v) => { if (k === "speedUnit") speedPref = v || ""; else if (v) prefStore[k] = v; else delete prefStore[k]; }
    },
    IntersectionObserver: opts.IntersectionObserver,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {}, scrollTo() {},
    setTimeout() {}, clearTimeout() {}, addEventListener(type, fn) { events[type] = fn; }
  };
  let speedPref = "";
  const navObj = Object.assign({ clipboard: { writeText(text) { copied.push(text); return Promise.resolve(); } } }, opts.navigator || {});
  const context = {
    window, document, Intl, URL:{createObjectURL(blob){downloads.push(blob);return "blob:csv";}},
    Blob, AbortController, setInterval, clearInterval, setTimeout, clearTimeout,
    Uint8Array, ArrayBuffer, request, paint(data) { paints.push(data); }, countRender() { testRenders += 1; },
    navigator: navObj,
    confirm(title, body) { dialogs.push(body); return confirmation(); },
    fetch(url, options) { return request(options.method, url, JSON.parse(options.body)); }
  };
  for (const name of ["i18n.js", "format.js", "api.js", "charts.js", "history.js", "settings.js", "lan.js"]) {
    vm.runInNewContext(web(name), context);
  }
  vm.runInNewContext(web("app.js").replace("  init();", `
    const realConfirmDialog = confirmDialog;
    const realRenderControls = renderControls;
    const realRenderHistory = renderHistory;
    const realRenderRoute = renderRoute;
    api = request;
    renderTest = countRender;
    renderRoute = renderControls = function () {};
    renderHistory = function () { historyLanguage = lang; paint(state.history); };
    confirmDialog = confirm;
    window.testUI = { state, bind, testEnded, loadHistory, exportCsv, clearHistory, showView, renderHistoryList,
      renderServerRows, drawSkyline, drawPing: ping => charts.drawPing(ping), loadDetails, startTest, renderStatus, renderPing, modelFromLive,
      buildProviders, realConfirmDialog, realRenderControls, realRenderHistory, realRenderRoute, openServers,
      setSpeedUnit, fmtSpeedUnit, renderDirection,
      openCompare, startCompare, formatCompareSummary,
      buildSettings: () => settingsUi.buildSettings(),
      addCustomServer: () => settingsUi.addCustomServer(),
      loadNetwork: () => settingsUi.loadNetwork(),
      loadSchedule: () => settingsUi.loadSchedule(),
      saveSetting: (patch, onErr) => settingsUi.saveSetting(patch, onErr),
      saveWebhookUrl: () => settingsUi.saveWebhookUrl(),
      testWebhook: () => settingsUi.testWebhook(),
      loadLast,
      resync,
      pickPageSize: size => historyUi.pickPageSize(size),
      pickChart: (index, keep) => historyUi.pickChart(index, keep),
      clearChartPick: () => historyUi.clearChartPick(),
      renderProviderTable: items => historyUi.renderProviderTable(items),
      setFilter: id => historyUi.setFilter(id),
      setFilters: p => historyUi.setFilters(p),
      setTrendMode: m => historyUi.setTrendMode(m),
      openHistCompare: id => historyUi.openHistCompare(id),
      exportJson: () => historyUi.exportJson(),
      importJsonFile: file => historyUi.importJsonFile(file),
      cachedLang,
      adoptSavedLanguage,
      openShare,
      renderShareCard,
      openLan,
      toggleLan,
      renderLan,
      formatLanSummary,
      NASpeedLan: window.NASpeedLan,
      NASpeedFormat: window.NASpeedFormat };
  `), context);
  const ui = window.testUI;
  ui.bind();
  return {ui, state:ui.state, window, node:id => document.getElementById(id), document, events, docEvents, requests,
    dialogs, downloads, paints, copied, get testRenders() { return testRenders; },
    api(fn) { answer = fn; }, confirmWith(fn) { confirmation = fn; },
    setDesktop(value) { desktop = value; }};
}

function snapshot(revision, items) {
  return {revision, items, count:items.length, limit:1000, enabled:true};
}
const old = {id:"first", ts:123, provider:"librespeed", download:{mbps:10}, upload:{mbps:8}};
const fresh = {id:"second", ts:124, provider:"ookla", download:{mbps:20, peak_mbps:22}, upload:{mbps:16}};

async function historyActions() {
  const f = fixture();
  f.state.view = "history";
  f.state.history = snapshot("old", [old]);
  let finish, failFirst = true;
  f.api(async (method, endpoint) => {
    if (endpoint === "/history?summary=1") return new Promise(resolve => { finish = resolve; });
    if (endpoint === "/history?limit=1") return snapshot("new", [fresh]);
    if (endpoint === "/history") return snapshot("new", [fresh, old]);
    if (endpoint === "/history/clear" && failFirst) {
      failFirst = false;
      throw {code:"history_changed"};
    }
    return {};
  });
  f.ui.testEnded();
  assert.equal(f.state.history.items.length, 1);
  f.ui.clearHistory();
  f.ui.exportCsv();
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.downloads.length, 0);
  finish(snapshot("new", [fresh, old]));
  await flush();
  assert.equal(f.paints.at(-1).items.length, 2);
  f.state.historyFilter = "ookla";
  f.ui.exportCsv();
  await flush();
  const csv = await f.downloads[0].text();
  assert.equal(csv.trim().split("\r\n").length, 2);
  assert.match(csv, /download_measured_bytes,upload_measured_bytes/);
  assert.match(csv, /ookla/);
  assert.match(csv, /20,16,22/);
  assert.doesNotMatch(csv, /librespeed/);
  assert.equal(f.node("h-download").hidden, false);
  assert.equal(f.node("h-export").hidden, true);
  f.ui.clearHistory();
  await flush();
  assert.match(f.dialogs[0], /2 results/);
  assert.equal(f.requests.find(r => r.endpoint === "/history/clear").body.revision, "new");
  finish(snapshot("newer", [fresh, old, {id:"third"}]));
  await flush();
  assert.equal(f.dialogs.length, 1);
  assert.match(f.node("h-feedback-text").textContent, /changed/);
  f.ui.clearHistory();
  assert.match(f.dialogs[1], /3 results/);
  await flush();
}

async function loadingAndDetails() {
  const f = fixture();
  f.api(async () => { throw {code:"offline"}; });
  await f.ui.loadHistory();
  assert.equal(f.state.history, null);
  assert.match(f.state.historyError, /could not be loaded/);
  assert.equal(f.node("h-retry").hidden, false);
  const newData = snapshot("revision", [fresh, old]);
  f.api(async () => newData);
  f.node("h-retry").click();
  await flush();
  assert.equal(f.state.history, newData);
  assert.equal(f.node("h-retry").hidden, true);
  const details = await Promise.all(f.ui.loadDetails(["first", "second"]));
  assert.deepEqual(Array.from(details, entry => entry.id), ["first", "second"]);
  await Promise.all(f.ui.loadDetails(["second"]));
  assert.equal(f.requests.filter(r => r.endpoint.includes("ids=")).length, 1);
  // A late request cannot overwrite a newer history or resurrect a deleted result.
  let earlier;
  f.api(() => new Promise(resolve => { earlier = resolve; }));
  const pending = f.ui.loadHistory();
  f.api(async () => snapshot("reduced", [old]));
  await f.ui.loadHistory();
  earlier(newData);
  await pending;
  assert.equal(f.state.history.revision, "reduced");
  await assert.rejects(f.ui.loadDetails(["second"])[0], e => e.code === "history_changed");
}

async function pickingAndOwnership() {
  const f = fixture();
  const provider = {id:"local"};
  const list = f.node("servers-list"), dlg = f.node("dlg-servers");
  f.ui.renderServerRows(provider, [{id:"a", name:"A"}, {id:"b", name:"B"}], "");
  dlg.open = true;
  list.listeners.keydown({key:"ArrowDown", target:list.children[0], preventDefault(){}});
  assert.equal(dlg.open, true);
  assert.equal(f.document.activeElement, list.children[1]);
  assert.equal(f.state.serverChoice.local, undefined);
  list.children[1].click();
  assert.equal(dlg.open, false);
  assert.equal(f.state.serverChoice.local.id, "a");
  f.ui.renderServerRows(provider, [{id:"b", name:"B"}], "");
  assert.equal(list.children.filter(row => row.tabIndex === 0).length, 1);
  assert.equal(list.children[0].getAttribute("aria-checked"), "false");

  f.state.running = true;
  f.state.test = {id:"observed"};
  f.events.pagehide();
  assert.equal(f.requests.length, 0);
  f.state.startedTestId = "previous";
  f.events.pagehide();
  assert.equal(f.requests.length, 0);
  f.state.startedTestId = "observed";
  f.events.pagehide();
  assert.equal(f.requests[0].body.id, "observed");
  assert.ok(f.requests[0].endpoint.endsWith("/test/stop"));
}

async function serverLookupConsent() {
  const f = fixture();
  f.state.providers = [{id:"mlab", notice:"mlab_privacy", selectable_servers:true}];
  f.state.providerId = "mlab";
  f.confirmWith(() => Promise.resolve(false));
  f.node("server-change").click();
  await flush();
  assert.equal(f.requests.length, 0);
  assert.equal(f.dialogs.length, 1);
  f.confirmWith(() => Promise.resolve(true));
  f.node("server-change").click();
  await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, "POST");
  assert.equal(f.requests[0].endpoint, "/servers?provider=mlab");
  assert.equal(f.requests[0].body.accept_lookup, true);
  assert.equal(f.state.settings.accepted_notices, undefined);
  f.node("dlg-servers").close();
  f.node("server-change").click();
  await flush();
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.requests.length, 2);
}

async function chartAndWarning() {
  const f = fixture();
  const many = Array.from({length:1000}, (_, index) => ({...old, id:String(index)}));
  f.ui.drawSkyline(many);
  const chart = f.node("h-skyline");
  assert.equal(chart.children.filter(item => item.tag === "path").length, 2);
  assert.ok(chart.children.length < 10);
  assert.equal(f.node("h-chart-step").hidden, false);
  chart.listeners.keydown({key:"ArrowLeft", preventDefault(){}});
  assert.equal(f.state.chartIndex, 998);
  chart.children.at(-1).listeners.click({clientX:267.5});
  assert.equal(f.state.chartIndex, 267);
  f.node("h-chart-next").click();
  assert.equal(f.state.chartIndex, 268);
  assert.equal(f.state.chartPicked, many[999 - 268].id);
  // A finished test keeps its measurements even when persistence failed.
  const test = {status:"done", save_error:"storage_error", saved:false, result:fresh};
  const model = f.ui.modelFromLive(test);
  f.node("progress").style = {};
  f.ui.renderStatus(model);
  assert.match(f.node("status-sub").textContent, /could not be saved/);
  f.state.test = test;
  f.api(async () => snapshot("old", [old]));
  f.ui.testEnded();
  await flush();
  assert.match(f.node("announce").textContent, /could not be saved/);
}

async function hiddenHistoryAndThumbnails() {
  for (const desktop of [false, true]) {
    const f = fixture(desktop);
    const data = snapshot("latest", [old, fresh]);
    let respond;
    f.api((method, endpoint) => {
      if (endpoint === "/history?summary=1") return new Promise(resolve => { respond = resolve; });
      return Promise.resolve(data);
    });
    f.ui.showView("history");
    f.ui.showView("settings");
    respond(data);
    await flush();
    assert.equal(f.paints.filter(result => result === data).length, 0);
    f.ui.showView("history");
    assert.equal(f.paints.at(-1), data);
    respond(data);
    await flush();
    f.state.historyPage = 2;
    f.ui.showView("settings");
    f.ui.showView("history");
    assert.equal(f.state.historyPage, 1);
    assert.equal(f.requests.filter(r => r.endpoint.includes("ids=")).length, desktop ? 1 : 0);
    respond(data);
    await flush();
    if (!desktop) {
      f.ui.showView("settings");
      f.setDesktop(true);
      f.ui.showView("history");
      assert.equal(f.requests.filter(r => r.endpoint.includes("ids=")).length, 1);
      respond(data);
      await flush();
    }
  }
}

async function reentrantConfirmAndProviderKeys() {
  const f = fixture();
  const first = f.ui.realConfirmDialog("One", "First", "OK");
  assert.equal(f.node("dlg-confirm").open, true);
  const second = f.ui.realConfirmDialog("Two", "Second", "OK", true);
  assert.equal(await first, false);
  f.node("dlg-confirm-ok").click();
  assert.equal(await second, true);

  f.state.providers = [{id:"a", name:"A"}, {id:"b", name:"B"}];
  f.state.providerId = "a";
  f.ui.buildProviders();
  const providers = f.node("providers");
  providers.listeners.keydown({key:"ArrowRight", target:providers.children[0], preventDefault(){}});
  assert.equal(f.state.providerId, "b");
  assert.equal(f.document.activeElement, providers.children[1]);
}

async function optimizationsAndModules() {
  // 2.6: drawSkyline caches chart bounding rect during hover moves until resize/leave.
  const f1 = fixture();
  const chart = f1.node("h-skyline");
  let rectCalls = 0;
  chart.getBoundingClientRect = () => { rectCalls += 1; return { left: 0, width: 1000 }; };
  f1.ui.drawSkyline([old, fresh]);
  const surface = chart.children.at(-1);
  surface.listeners.pointerenter();
  surface.listeners.pointermove({ clientX: 100 });
  surface.listeners.pointermove({ clientX: 600 });
  surface.listeners.pointermove({ clientX: 900 });
  assert.equal(rectCalls, 1);
  f1.events.resize();
  surface.listeners.pointermove({ clientX: 250 });
  assert.equal(rectCalls, 2);

  // 2.7: IntersectionObserver defers detail fetches to visible history rows.
  const observers = [];
  class FakeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.unobserved = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.observed.push(target); }
    unobserve(target) { this.unobserved.push(target); }
    disconnect() { this.disconnected = true; }
    trigger(entries) { this.cb(entries, this); }
  }
  const third = { id: "third", ts: 125, provider: "cloudflare", download: { mbps: 30 }, upload: { mbps: 25 } };
  const f2 = fixture({ desktop: true, IntersectionObserver: FakeObserver });
  f2.state.view = "history";
  f2.api(async () => ({ items: [third, fresh] }));
  f2.ui.renderHistoryList([third, fresh, old]);
  const obs = observers.at(-1);
  assert.equal(obs.observed.length, 3);
  assert.equal(f2.requests.length, 0);
  obs.trigger([
    { target: obs.observed[0], isIntersecting: true },
    { target: obs.observed[1], isIntersecting: true },
    { target: obs.observed[2], isIntersecting: false }
  ]);
  await flush();
  assert.equal(obs.unobserved.length, 2);
  assert.equal(f2.requests.length, 1);
  assert.equal(f2.requests[0].endpoint, "/history?ids=third,second");
  f2.ui.showView("settings");
  assert.equal(obs.disconnected, true);

  // 2.8: saveSetting updates controls in place without rebuilding DOM or rendering hidden Test view.
  const f3 = fixture();
  f3.state.info = {
    version: "1.0.1",
    options: { durations: { quick: 5, standard: 8 }, connections: ["auto", "4"], ip_versions: ["auto", "4"], history_max: 1000 }
  };
  f3.state.settings = { duration: "standard", connections: "auto", ip_version: "auto", save_history: true, history_limit: 300 };
  f3.state.view = "settings";
  f3.ui.buildSettings();
  const quickBtn = f3.node("set-duration").children[0];
  f3.api(async () => ({ ...f3.state.settings, duration: "quick" }));
  quickBtn.click();
  await flush();
  assert.equal(f3.node("set-duration").children[0], quickBtn);
  assert.equal(quickBtn.getAttribute("aria-checked"), "true");
  assert.equal(f3.testRenders, 0);

  // Toggling picked chart column restores medians cleanly.
  f3.ui.drawSkyline([old, fresh]);
  f3.ui.pickChart(0);
  assert.equal(f3.state.chartPicked, fresh.id);
  f3.ui.pickChart(0);
  assert.equal(f3.state.chartPicked, null);
}

async function uiFixesPoint3() {
  // 3.1 & 3.2: chart cursor stays hidden without selection, shows picked bar context & reset button.
  const f = fixture();
  f.state.view = "history";
  f.ui.drawSkyline([old, fresh]);
  assert.equal(f.node("h-chart-cursor").getAttribute("visibility"), "hidden");
  assert.equal(f.node("h-chart-reset").hidden, true);
  assert.equal(f.node("h-chart-note").dataset.picked, undefined);
  f.ui.pickChart(0);
  assert.equal(f.node("h-chart-cursor").getAttribute("visibility"), "visible");
  assert.equal(f.node("h-chart-reset").hidden, false);
  assert.equal(f.node("h-chart-note").dataset.picked, "true");
  assert.match(f.node("h-chart-note").textContent, /ookla/);
  f.node("h-chart-reset").click();
  assert.equal(f.state.chartPicked, null);
  assert.equal(f.node("h-chart-cursor").getAttribute("visibility"), "hidden");
  assert.equal(f.node("h-chart-reset").hidden, true);
  assert.equal(f.node("h-chart-note").dataset.picked, undefined);

  // 3.3 & 3.4: leaving History resets CSV button; historyFailed writes to #h-feedback, not #h-limit.
  f.node("h-download").hidden = false;
  f.node("h-export").hidden = true;
  f.ui.showView("test");
  assert.equal(f.node("h-download").hidden, true);
  assert.equal(f.node("h-export").hidden, false);

  f.state.view = "history";
  f.state.history = snapshot("r1", [fresh, old]);
  f.node("h-limit").textContent = "Up to 300 are kept.";
  f.confirmWith(() => Promise.resolve(true));
  f.api(async (_m, ep) => {
    if (ep === "/history/clear") throw { code: "storage_error" };
    return {};
  });
  f.ui.clearHistory();
  await flush();
  assert.equal(f.node("h-limit").textContent, "Up to 300 are kept.");
  assert.equal(f.node("h-feedback").hidden, false);
  assert.ok(f.node("h-feedback-text").textContent.length > 0);

  // 3.5: lowering history_limit below historyCount prompts before trimming.
  f.state.info = { options: { history_max: 1000 } };
  f.state.settings = { duration: "standard", connections: "auto", ip_version: "auto", save_history: true, history_limit: 300 };
  f.state.historyCount = 120;
  f.requests.length = 0;
  f.dialogs.length = 0;
  f.confirmWith(() => Promise.resolve(false));
  f.node("set-limit").listeners.change({ target: { value: "50" } });
  await flush();
  assert.equal(f.dialogs.length, 1);
  assert.match(f.dialogs[0], /70/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.node("set-limit").value, "300");

  f.confirmWith(() => Promise.resolve(true));
  f.api(async (_m, _ep, body) => ({ ...f.state.settings, ...body }));
  f.node("set-limit").listeners.change({ target: { value: "50" } });
  await flush();
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.requests[0].endpoint, "/settings");
  assert.equal(f.requests[0].body.history_limit, 50);
  assert.equal(f.state.historyCount, 50);
  assert.equal(f.state.history, null);

  f.node("set-limit").listeners.change({ target: { value: "400" } });
  await flush();
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.requests[1].body.history_limit, 400);

  // 3.7: openServers focuses #servers-q when searchable, else first server row.
  f.state.providers = [
    { id: "ookla", selectable_servers: true, searchable: true },
    { id: "librespeed", selectable_servers: true, searchable: false }
  ];
  f.state.providerId = "ookla";
  f.api(async () => ({ servers: [] }));
  f.ui.openServers();
  assert.equal(f.document.activeElement, f.node("servers-q"));
  f.node("dlg-servers").close();
  f.state.providerId = "librespeed";
  f.ui.openServers();
  assert.equal(f.document.activeElement, f.node("servers-list").children[0]);
  await flush();

  // 3.8: starting label + aria-busy, disabled pager buttons, speed units on list rows.
  f.state.starting = true;
  f.state.running = false;
  f.ui.realRenderControls();
  assert.equal(f.node("action").textContent, "Starting…");
  assert.equal(f.node("action").getAttribute("aria-busy"), "true");
  assert.equal(f.node("action").disabled, true);

  const pageItems = Array.from({ length: 12 }, (_, i) => ({ ...old, id: "p" + i }));
  f.ui.renderHistoryList(pageItems);
  assert.equal(f.node("h-page-prev").disabled, true);
  assert.equal(f.node("h-page-prev").getAttribute("aria-disabled"), undefined);
  assert.equal(f.node("h-page-next").disabled, false);
  const firstRowSummary = f.node("h-list").children[1].children[0];
  assert.equal(firstRowSummary.children[3].dataset.unit, "Mbps");
  assert.equal(firstRowSummary.children[4].dataset.unit, "Mbps");
}

async function uiImprovementsPoint4() {
  // 4.1 & 4.6: pinned status offers back-to-latest + copy summary, and copies via clipboard.
  const f = fixture();
  const saved = {
    ...fresh,
    download: { mbps: 2350, bytes: 120000000, measured_bytes: 100000000, series: [2000, 2350] },
    upload: { mbps: 450, bytes: 30000000, measured_bytes: 25000000, series: [400, 450] },
    ping: { latency: 11.5, jitter: 1.2, low: 10, high: 13, values: [11, 12] }
  };
  f.state.pinned = saved;
  f.node("progress").style = {};
  f.ui.renderStatus({
    kind: "saved", status: "done", phase: "done", progress: 1,
    providerName: "Ookla", server: { sponsor: "ISP", name: "Madrid" },
    down: { value: 2350 }, up: { value: 450 }, ping: saved.ping, ts: 124, elapsed: 18
  });
  assert.equal(f.node("status-actions").hidden, false);
  assert.equal(f.node("status-unpin").hidden, false);
  assert.equal(f.node("status-copy").hidden, false);
  assert.equal(f.node("status-actions").dataset.multi, "true");
  f.state.model = {
    kind: "saved", status: "done", phase: "done", providerName: "Ookla",
    server: { sponsor: "ISP", name: "Madrid" }, down: { value: 2350 }, up: { value: 450 },
    ping: saved.ping, ts: 124
  };
  f.node("status-copy").click();
  await flush();
  assert.equal(f.copied.length, 1);
  assert.match(f.copied[0], /Ookla/);
  assert.match(f.copied[0], /2,350 Mbps/);
  assert.match(f.copied[0], /450\.0 Mbps/);
  assert.equal(f.node("status-copy").textContent, "Copied");

  f.node("status-unpin").click();
  assert.equal(f.state.pinned, null);

  // 4.4: live running status highlights active tile and shows progress/remaining time.
  f.ui.renderStatus({
    kind: "live", status: "running", phase: "download", progress: 0.52,
    providerName: "Ookla",
    down: { measuring: true, domain: 10, points: [[0, 0], [3.2, 500]] },
    up: null
  });
  assert.equal(f.node("status-actions").dataset.multi, "false");
  assert.equal(f.node("tile-down").dataset.active, "true");
  assert.equal(f.node("tile-up").dataset.active, "false");
  assert.equal(f.node("tile-ping").dataset.active, "false");
  assert.match(f.node("status-sub").textContent, /52%.*~7 s/);

  // 4.3: server picker shows busy state, retry on failure, and refresh reloads list.
  const provider = { id: "ookla", selectable_servers: true, searchable: true };
  f.state.providers = [provider];
  f.state.providerId = "ookla";
  f.ui.renderServerRows(provider, [], "loading");
  assert.equal(f.node("servers-list").getAttribute("aria-busy"), "true");
  assert.equal(f.node("servers-refresh").disabled, true);
  f.ui.renderServerRows(provider, [], "failed");
  assert.equal(f.node("servers-refresh").disabled, false);
  const failedBox = f.node("servers-list").children[1];
  assert.equal(failedBox.className, "rows-status");
  f.requests.length = 0;
  f.api(async () => ({ servers: [] }));
  f.node("servers-refresh").click();
  await flush();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].endpoint, "/servers?provider=ookla");

  // 4.5: clicking a provider in median table filters history and shows clear filter chip.
  f.state.view = "history";
  f.state.history = snapshot("r4", [saved, old]);
  f.ui.realRenderHistory();
  assert.equal(f.node("h-filter-clear").hidden, true);
  const tableRows = f.node("h-table-body").children;
  const ooklaBtn = tableRows[0].children[0].children[0];
  ooklaBtn.click();
  assert.equal(f.state.historyFilter, "ookla");
  f.ui.realRenderHistory();
  assert.equal(f.node("h-filter-clear").hidden, false);
  assert.equal(f.node("h-table-body").children[0].dataset.active, "true");
  f.node("h-filter-clear").click();
  assert.equal(f.state.historyFilter, "");

  // 4.7: automatic Gbps speed unit formatting and measured_bytes CSV export.
  f.ui.setSpeedUnit("auto");
  assert.equal(f.ui.fmtSpeedUnit(2350), "2.35 Gbps");
  assert.equal(f.ui.fmtSpeedUnit(450), "450.0 Mbps");
  f.ui.renderDirection("down", { status: "done", down: { value: 2350, done: true, peak: 2500, bytes: 120000000, points: [[0, 0], [1, 2350]], domain: 1, start: 0 } }, true);
  f.requests.length = 0;
  f.api(async () => ({ items: [saved] }));
  f.ui.exportCsv();
  await flush();
  const csv = await f.downloads.at(-1).text();
  assert.match(csv, /download_measured_bytes,upload_measured_bytes/);
  assert.match(csv, /120000000,30000000,100000000,25000000/);
}

async function fase1MotorAndFeatures() {
  // Telemetry facts: Bufferbloat grade, loaded P95, TCP retransmissions, M-Lab server Mbps.
  const f = fixture();
  f.state.providers = [
    { id: "ookla", name: "Ookla Speedtest", selectable_servers: true, searchable: true },
    { id: "cloudflare", name: "Cloudflare", selectable_servers: false },
    { id: "mlab", name: "M-Lab NDT7", selectable_servers: true, notice: "mlab_privacy" },
    { id: "librespeed", name: "LibreSpeed", selectable_servers: true }
  ];
  f.state.info = {
    version: "1.3.4",
    mode: "platform",
    options: { durations: { quick: 5, standard: 8, long: 15 }, connections: ["auto", "4"], ip_versions: ["auto", "4"], test_modes: ["full", "download", "ping"], history_max: 1000 }
  };
  f.state.settings = { test_mode: "full", duration: "standard", connections: "auto", ip_version: "auto", history_limit: 300, save_history: true, custom_librespeed_servers: [] };
  f.ui.buildSettings();

  const fullModel = f.ui.modelFromLive({
    status: "done",
    phase: "done",
    mode: "full",
    provider: { id: "mlab", name: "M-Lab NDT7" },
    ping: { latency: 12.0, p95: 15.0, jitter: 0.8, low: 11.0, high: 16.0, values: [11, 12] },
    download: { done: true, mbps: 900, peak_mbps: 950, bytes: 1e8, streams_used: 1, latency: 20, latency_p95: 25, tcp: { retrans: 2 } },
    upload: { done: true, mbps: 800, peak_mbps: 850, bytes: 9e7, streams_used: 1, latency: 30, latency_p95: 38, server_mbps: 790, tcp: { retrans: 0 } },
    bufferbloat: { grade: "A", delta_ms: 18.0 },
    started_at: 200,
    elapsed: 20
  });
  f.state.test = null;
  f.ui.renderDirection("up", fullModel, true);
  const upText = f.node("up-facts").children.map(c => c.textContent).join(" | ");
  assert.match(upText, /P95 38\.0 ms/);
  assert.match(upText, /Server 790\.0 Mbps/);
  assert.doesNotMatch(upText, /retransmission/);

  f.ui.renderDirection("down", fullModel, true);
  const downText = f.node("down-facts").children.map(c => c.textContent).join(" | ");
  assert.match(downText, /2 TCP retransmissions/);

  // Custom LibreSpeed servers add & validation in Settings.
  f.node("custom-srv-name").value = "Bad";
  f.node("custom-srv-url").value = "ftp://bad.local";
  await f.ui.addCustomServer();
  assert.match(f.node("custom-srv-err").textContent, /valid http/);

  f.requests.length = 0;
  f.api(async (_m, _e, body) => ({ ...f.state.settings, ...body }));
  f.node("custom-srv-name").value = "Lab Node";
  f.node("custom-srv-url").value = "https://speed.lab.lan";
  const ok = await f.ui.addCustomServer();
  assert.equal(ok, true);
  assert.equal(f.state.settings.custom_librespeed_servers.length, 1);
  assert.equal(f.state.settings.custom_librespeed_servers[0].server, "https://speed.lab.lan");

  // CSV export includes new telemetry columns.
  f.state.view = "history";
  f.state.history = snapshot("r_f1", [{ id: "r1", ts: 300, provider: "mlab" }]);
  f.api(async () => ({ items: [{
    id: "r1", ts: 300, provider: "mlab", mode: "download",
    ping: { latency: 12, jitter: 1 },
    download: { mbps: 500, peak_mbps: 520, streams: 4, bytes: 1e7, measured_bytes: 8e6, latency: 20, latency_p95: 25, tcp: { retrans: 3 } },
    upload: null,
    bufferbloat: { grade: "A+", delta_ms: 4 }
  }] }));
  f.ui.exportCsv();
  await flush();
  const csv = await f.downloads.at(-1).text();
  assert.match(csv, /test_mode,bufferbloat_grade,bufferbloat_delta_ms,download_loaded_p95_ms/);
  assert.match(csv, /download,A\+,4,25,,3,,/);

  // Compare dialog starts sequential comparison via POST /compare/start.
  f.ui.openCompare();
  assert.equal(f.node("dlg-compare").open, true);
  f.requests.length = 0;
  f.api(async () => ({ running: true, test: { id: "cmp1", status: "running", compare: { id: "cmp1", index: 0, total: 3, done: false, results: [], errors: {} } } }));
  f.ui.startCompare(false);
  await flush();
  const postCmp = f.requests.find(r => r.endpoint === "/compare/start");
  assert.ok(postCmp);
  assert.deepEqual(postCmp.body.providers, ["ookla", "cloudflare", "librespeed"]);
  const cmpText = f.ui.formatCompareSummary({
    results: [{ provider_name: "Cloudflare", download: { mbps: 900 }, upload: { mbps: 500 }, ping: { latency: 12 }, bufferbloat: { grade: "A", delta_ms: 12 } }]
  });
  assert.match(cmpText, /Cloudflare: 900\.0 Mbps \/ 500\.0 Mbps .* Bufferbloat A \(\+12\.0 ms\)/);
}

async function fase2NasFeatures() {
  const f = fixture();
  f.state.providers = [
    { id: "ookla", name: "Ookla Speedtest", selectable_servers: true },
    { id: "cloudflare", name: "Cloudflare", selectable_servers: false },
    { id: "mlab", name: "M-Lab NDT7", selectable_servers: true, notice: "mlab_privacy" },
    { id: "librespeed", name: "LibreSpeed", selectable_servers: true }
  ];
  f.state.info = {
    version: "1.3.4",
    mode: "platform",
    options: {
      durations: { quick: 5, standard: 8, long: 15 },
      connections: ["auto", "4"],
      ip_versions: ["auto", "4"],
      test_modes: ["full", "download", "ping"],
      schedule_intervals: [1, 6, 24, 168],
      webhook_triggers: ["sla_breach", "always"],
      webhook_formats: ["generic", "discord", "slack", "ntfy"],
      history_max: 1000
    },
    schedule: { enabled: false, interval_hours: 6, monthly_bytes: 250000000, monthly_budget_gb: 50, last_status: "idle" }
  };
  f.state.settings = {
    test_mode: "full", duration: "standard", connections: "auto", ip_version: "auto",
    history_limit: 300, save_history: true, custom_librespeed_servers: [],
    schedule_enabled: true, schedule_interval_hours: 6, schedule_provider: "cloudflare",
    schedule_mode: "full", schedule_duration: "quick", schedule_monthly_budget_gb: 50,
    schedule_defer_busy: true,
    sla_download_mbps: 1000, sla_upload_mbps: 500, sla_max_ping_ms: 20, sla_warn_pct: 80,
    webhook_enabled: true, webhook_url: "https://hooks.example.com/123",
    webhook_on: "sla_breach", webhook_format: "discord", source_ip: ""
  };
  f.ui.buildSettings();
  assert.match(f.node("sched-status").textContent, /250 MB \/ 50 GB/);

  // Load network interfaces and populate #set-source-ip.
  f.api(async (_m, ep) => {
    if (ep === "/network") {
      return {
        source_ip: "",
        interfaces: [{
          name: "eth0", operstate: "up", speed_mbps: 2500, duplex: "full", mtu: 1500,
          is_default: true, ipv4: ["192.168.1.50"], ipv6: [], warnings: ["nic_100m"]
        }]
      };
    }
    return {};
  });
  await f.ui.loadNetwork();
  assert.equal(f.node("net-ifaces").children.length, 1);
  assert.equal(f.node("net-empty").hidden, true);
  assert.ok(f.node("set-source-ip").children.some(opt => opt.value === "192.168.1.50"));

  // Test webhook button sends POST /webhook/test and shows status.
  f.requests.length = 0;
  f.api(async (_m, ep) => ep === "/webhook/test" ? { ok: true, status: 204, error: "" } : {});
  f.node("set-webhook-url").value = "https://hooks.example.com/123";
  const ok = await f.ui.testWebhook();
  assert.equal(ok, true);
  assert.equal(f.requests[0].endpoint, "/webhook/test");
  assert.match(f.node("webhook-status").textContent, /204/);

  // Live model displays SLA breach and NIC warnings + percentage facts.
  const warnModel = f.ui.modelFromLive({
    status: "done", phase: "done", trigger: "scheduled", mode: "full", saved: true,
    provider: { id: "cloudflare", name: "Cloudflare" },
    ping: { latency: 12, jitter: 1, low: 10, high: 14, values: [12] },
    download: { done: true, mbps: 600, peak_mbps: 650, bytes: 1e8, streams_used: 8 },
    upload: { done: true, mbps: 450, peak_mbps: 480, bytes: 8e7, streams_used: 8 },
    sla: { status: "below", download_pct: 60.0, upload_pct: 90.0, breaches: ["download"] },
    nic: { name: "eth0", speed_mbps: 1000, duplex: "full", mtu: 1500, warnings: ["nic_link_cap"] },
    started_at: 400, elapsed: 18
  });
  f.node("progress").style = {};
  f.ui.renderStatus(warnModel);
  assert.match(f.node("status-sub").textContent, /SLA target/);
  assert.match(f.node("status-sub").textContent, /physical NIC/);
  f.ui.renderDirection("down", warnModel, true);
  assert.match(f.node("down-facts").children.map(c => c.textContent).join(" "), /SLA 60%/);

  // History badges and CSV columns include trigger, nic and sla.
  f.state.view = "history";
  f.state.history = snapshot("r_f2", [{
    id: "r2", ts: 500, provider: "cloudflare", provider_name: "Cloudflare",
    trigger: "scheduled", download: { mbps: 600 }, upload: { mbps: 450 }, ping: { latency: 12 },
    sla: { status: "below", breaches: ["download"], download_pct: 60, upload_pct: 90 },
    nic: { name: "eth0", speed_mbps: 1000, warnings: ["nic_link_cap"] }
  }]);
  f.ui.realRenderHistory();
  const barSummary = f.node("h-list").children[1].children[0];
  const provBadges = barSummary.children[1].children.map(c => c.textContent);
  assert.deepEqual(provBadges, ["Auto", "SLA ↓"]);

  f.api(async () => ({ items: f.state.history.items }));
  f.ui.exportCsv();
  await flush();
  const csv = await f.downloads.at(-1).text();
  assert.match(csv, /trigger,nic_name,nic_speed_mbps,nic_warnings,sla_status,sla_download_pct,sla_upload_pct,sla_breaches,note/);
  assert.match(csv, /scheduled,eth0,1000,nic_link_cap,below,60,90,download,/);
}

async function punto1Y3Completos() {
  const f = fixture(true);
  const nowSec = Math.floor(Date.now() / 1000);
  f.state.view = "history";
  f.state.settings = { sla_download_mbps: 1000, sla_upload_mbps: 500, sla_warn_pct: 80 };
  const items = [
    {
      id: "h1", ts: nowSec - 3600, provider: "cloudflare", provider_name: "Cloudflare",
      server: { name: "Madrid" }, client: { ip: "198.51.100.9", isp: "FiberCo" },
      trigger: "manual", download: { mbps: 900, points: [[0, 700], [5, 900]], domain: 10 },
      upload: { mbps: 480 }, ping: { latency: 8 }, bufferbloat: { grade: "A", delta_ms: 4 },
      note: "fiber baseline"
    },
    {
      id: "h2", ts: nowSec - 10 * 86400, provider: "ookla", provider_name: "Speedtest",
      server: { name: "Paris" }, client: { ip: "198.51.100.9", isp: "FiberCo" },
      trigger: "scheduled", download: { mbps: 400, points: [[0, 300], [5, 400]], domain: 10 },
      upload: { mbps: 200 }, ping: { latency: 25 }, bufferbloat: { grade: "C", delta_ms: 42 },
      note: ""
    }
  ];
  f.state.history = snapshot("r_p3", items);
  f.api(async (_m, ep, body) => {
    if (ep.startsWith("/history?ids=")) return { items };
    if (ep === "/history/note") return { ok: true, item: { ...items[0], note: body.note } };
    if (ep === "/history?summary=1") return snapshot("r_p3_n", items);
    if (ep === "/history") return { items };
    return {};
  });

  // 1. SLA reference lines on skyline + trends chart (hourly & daily).
  f.ui.realRenderHistory();
  await flush();
  const skyClasses = f.node("h-skyline").children.map(c => c.getAttribute("class") || "");
  assert.ok(skyClasses.includes("sk-sla sk-sla-down"));
  assert.ok(skyClasses.includes("sk-sla sk-sla-up"));
  assert.equal(f.node("h-trends").hidden, false);
  assert.ok(f.node("h-trend-ymax").textContent.length > 0);
  assert.ok(f.node("h-trend-ymid").textContent.length > 0);
  assert.equal(f.node("h-trend-axis").dataset.mode, "hour");
  assert.equal(f.node("h-trend-axis").children.length, 24);
  const trendClasses = f.node("h-trend-svg").children.map(c => c.getAttribute("class") || "");
  assert.ok(trendClasses.includes("trend-tracks"));
  assert.ok(trendClasses.includes("sk-down"));
  assert.ok(trendClasses.includes("sk-up"));
  assert.ok(f.node("h-trend-note").textContent.length > 0);
  f.ui.setTrendMode("day");
  assert.equal(f.node("h-trend-mode").value, "day");
  assert.equal(f.node("h-trend-axis").dataset.mode, "day");
  assert.equal(f.node("h-trend-axis").children.length, 7);

  // 2. Combined filters + clear filter reset.
  f.ui.setFilters({ range: "24h", trigger: "manual", provider: "cloudflare", server: "Madrid" });
  f.ui.realRenderHistory();
  assert.equal(f.node("h-list").children.length, 2); // header + 1 matching row
  assert.equal(f.node("h-filter-clear").hidden, false);
  f.node("h-filter-clear").click();
  f.ui.realRenderHistory();
  assert.equal(f.state.historyRange, "all");
  assert.equal(f.node("h-list").children.length, 3); // header + 2 rows

  // 3. Inline note persistence & CSV column.
  const bar1 = f.node("h-list").children[1];
  assert.equal(bar1.children[0].children[1].children.map(c => c.textContent).includes("fiber baseline"), true);
  bar1.open = true;
  await bar1.listeners.toggle();
  await flush();
  const noteRow = bar1.children.find(c => c.tag === "dl").children.find(c => c.className === "note-row");
  noteRow.children[0].value = "updated night check";
  noteRow.children[1].click();
  await flush();
  assert.equal(items[0].note, "updated night check");

  // 4. Side-by-side 2-measurement comparison dialog + overlay traces.
  f.api(async (_m, ep) => ep.includes("h2") ? { items: [items[0], items[1]] } : { items: [items[0]] });
  f.ui.openHistCompare("h1");
  await flush();
  assert.equal(f.node("dlg-hist-compare").open, true);
  assert.equal(f.node("hc-table-body").children.length, 5);
  assert.deepEqual(f.node("hc-svg").children.map(c => c.getAttribute("class")), ["hc-line-a", "hc-line-b"]);
  f.node("dlg-hist-compare").close();

  // 5. JSON backup export & import.
  f.api(async () => ({ items }));
  f.ui.exportJson();
  await flush();
  const exported = JSON.parse(await f.downloads.at(-1).text());
  assert.equal(exported.format, "naspeed-history-v1");
  assert.equal(exported.count, 2);
  let importCall = null;
  f.api(async (m, ep, body) => {
    if (ep === "/history/import") { importCall = body; return { imported: 1, total: 3, revision: "r_imp" }; }
    return snapshot("r_imp", items);
  });
  await f.ui.importJsonFile({ text: () => Promise.resolve(JSON.stringify({ items: [{ id: "h3", ts: nowSec }] })) });
  await flush();
  assert.equal(importCall.mode, "merge");
  assert.equal(importCall.items[0].id, "h3");

  // 6. Shareable SVG card (IP/ISP omitted cleanly without "hidden" text, Bufferbloat stamp styled).
  f.ui.openShare(items[0]);
  assert.equal(f.node("dlg-share").open, true);
  let svgText = decodeURIComponent(f.node("share-dl-svg").href.split(",")[1]);
  assert.ok(!svgText.includes("198.51.100.9"));
  assert.ok(!svgText.includes("FiberCo"));
  assert.ok(!svgText.toLowerCase().includes("hidden"));
  assert.ok(svgText.includes("#34c77b"));
  assert.ok(svgText.includes("+4.0 ms"));
  assert.ok(svgText.includes("updated night check"));
  f.node("share-hide-privacy").click();
  svgText = decodeURIComponent(f.node("share-dl-svg").href.split(",")[1]);
  assert.ok(svgText.includes("198.51.100.9"));
  f.node("dlg-share").close();

  // Styled Bufferbloat score pill in Latency tile.
  f.ui.renderPing({
    ping: { latency: 8.5, jitter: 0.5, low: 8, high: 9 },
    bufferbloat: { grade: "A", delta_ms: 4.0, down_delta_ms: 2.5, up_delta_ms: 4.0 }
  }, true);
  assert.equal(f.node("ping-bloat").hidden, false);
  assert.equal(f.node("ping-bloat-grade").textContent, "A");
  assert.equal(f.node("ping-bloat-grade").dataset.grade, "A");
  assert.equal(f.node("ping-bloat-label").textContent, "Bufferbloat");
  assert.equal(f.node("ping-bloat-meta").textContent, "+4.0 ms");
  assert.match(f.node("ping-bloat").title, /\+2\.5 ms.*\+4\.0 ms/);
  f.ui.renderPing({ ping: { latency: 8.5, jitter: 0.5, low: 8, high: 9 }, bufferbloat: null }, true);
  assert.equal(f.node("ping-bloat").hidden, true);
  assert.equal(f.node("ping-bloat-grade").dataset.grade, undefined);

  // 7. LAN speed test runner (mocked 4 MB chunks + latency) & UI dialog binding.
  let clk = 0;
  const lanUpdates = [];
  const runner = f.ui.NASpeedLan.createLanRunner({
    baseUrl: "/v2/proxy/naspeed/api",
    requestOptions: m => ({ method: m, headers: {} }),
    now: () => (clk += 2000),
    fetch: async (url) => {
      if (url.includes("/lan/ping")) return { ok: true, json: async () => ({ ok: true }) };
      if (url.includes("/lan/down")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(4194304) };
      return { ok: true, json: async () => ({ ok: true, bytes: 4194304 }) };
    },
    onUpdate: snap => lanUpdates.push(snap)
  });
  const lanSnap = await runner.start();
  assert.equal(lanSnap.status, "done");
  assert.ok(lanSnap.ping.latency > 0 && lanSnap.down.mbps > 0 && lanSnap.up.mbps > 0);
  f.state.lan = lanSnap;
  f.ui.openLan();
  assert.equal(f.node("dlg-lan").open, true);
  assert.equal(f.node("lan-copy").hidden, false);
  assert.match(f.ui.formatLanSummary(), /Local network test/);
  f.node("dlg-lan").close();

  // 8. Browser language auto-detection + saved setting precedence.
  const fEs = fixture({ navigator: { languages: ["es-ES", "en"] } });
  assert.equal(fEs.ui.cachedLang(), "es");
  fEs.state.settings = { language: "de" };
  fEs.ui.adoptSavedLanguage();
  assert.equal(fEs.ui.cachedLang(), "de");

  // 9. Global keyboard shortcuts (1/2/3/4/R), Monitor tab & input/dialog suppression.
  f.state.info = { version: "1.3.4", options: {} };
  const monCalls = [];
  f.api(async (_m, ep) => {
    monCalls.push(ep);
    if (ep === "/schedule") return { enabled: false, interval_hours: 6, monthly_bytes: 0, monthly_budget_gb: 50 };
    if (ep === "/network") return { source_ip: "", interfaces: [] };
    if (ep === "/settings") return { ...f.state.settings };
    if (ep === "/history?summary=1") return snapshot("r_mon", items);
    return {};
  });
  f.docEvents.keydown({ key: "2", defaultPrevented: false });
  assert.equal(f.state.view, "history");
  monCalls.length = 0;
  f.docEvents.keydown({ key: "3", defaultPrevented: false });
  assert.equal(f.state.view, "monitor");
  await flush();
  assert.ok(monCalls.includes("/schedule") && monCalls.includes("/network"));
  f.node("mon-lan-open").click();
  assert.equal(f.node("dlg-lan").open, true);
  f.node("dlg-lan").close();
  f.node("set-sched-defer").click();
  await flush();
  assert.ok(f.node("mon-status").textContent.length > 0);
  assert.equal(f.node("mon-status").textContent, f.node("set-status").textContent);

  monCalls.length = 0;
  f.docEvents.keydown({ key: "4", defaultPrevented: false });
  assert.equal(f.state.view, "settings");
  assert.ok(!monCalls.includes("/schedule") && !monCalls.includes("/network"));
  f.docEvents.keydown({ key: "1", defaultPrevented: false });
  assert.equal(f.state.view, "test");
  // Typing inside input must NOT switch view.
  f.docEvents.keydown({ key: "2", target: { tagName: "INPUT" }, defaultPrevented: false });
  assert.equal(f.state.view, "test");
  // Open dialog must NOT trigger shortcuts.
  f.node("dlg-lan").open = true;
  f.docEvents.keydown({ key: "2", defaultPrevented: false });
  assert.equal(f.state.view, "test");
  f.node("dlg-lan").open = false;
  // R on Test view invokes startTest(false).
  let rStarted = false;
  f.state.providers = [{ id: "cloudflare", name: "Cloudflare" }];
  f.state.providerId = "cloudflare";
  f.api(async (_m, ep) => {
    if (ep === "/test/start") { rStarted = true; return { test: { id: "t_r", status: "running", phase: "ping" } }; }
    return {};
  });
  f.docEvents.keydown({ key: "r", defaultPrevented: false, preventDefault() {} });
  await flush();
  assert.equal(rStarted, true);
}

async function optimizationAndRaceFixes() {
  // 1. Custom server datalist must not double-prefix "custom:".
  const f = fixture(true);
  f.state.providers = [
    { id: "cloudflare", name: "Cloudflare" },
    { id: "librespeed", name: "LibreSpeed" }
  ];
  f.state.info = {
    version: "1.3.4",
    options: { durations: { quick: 5, standard: 8 }, connections: ["auto"], ip_versions: ["auto"], history_max: 1000 }
  };
  f.state.settings = {
    test_mode: "full", duration: "standard", connections: "auto", ip_version: "auto", history_limit: 200,
    custom_librespeed_servers: [{ id: "custom:nas1", name: "NAS Local" }, { id: "plain1", name: "Plain" }]
  };
  f.ui.buildSettings();
  assert.deepEqual(
    f.node("sched-server-list").children.map(opt => opt.value),
    ["custom:nas1", "custom:plain1"]
  );

  // 2. Rapid saveSetting() calls serialize in order; out-of-order network/schedule responses are ignored.
  const resolvers = [];
  f.api((_m, ep) => new Promise(resolve => { resolvers.push({ ep, resolve }); }));
  const s1 = f.ui.saveSetting({ duration: "quick" });
  const s2 = f.ui.saveSetting({ duration: "long" });
  await flush();
  assert.equal(resolvers.length, 1);
  resolvers[0].resolve({ ...f.state.settings, duration: "quick" });
  await flush();
  assert.equal(resolvers.length, 2);
  resolvers[1].resolve({ ...f.state.settings, duration: "long" });
  await Promise.all([s1, s2]);
  assert.equal(f.state.settings.duration, "long");

  const netResolvers = [];
  f.api((_m, ep) => new Promise(resolve => { if (ep === "/network") netResolvers.push(resolve); else resolve({}); }));
  const n1 = f.ui.loadNetwork();
  const n2 = f.ui.loadNetwork();
  netResolvers[1]({ source_ip: "", interfaces: [{ name: "eth_new", operstate: "up", ipv4: ["10.0.0.2"], ipv6: [], warnings: [] }] });
  netResolvers[0]({ source_ip: "", interfaces: [{ name: "eth_old", operstate: "up", ipv4: ["10.0.0.1"], ipv6: [], warnings: [] }] });
  await Promise.all([n1, n2]);
  assert.equal(f.state.network.interfaces[0].name, "eth_new");

  const schResolvers = [];
  f.api((_m, ep) => new Promise(resolve => { if (ep === "/schedule") schResolvers.push(resolve); else resolve({}); }));
  const sc1 = f.ui.loadSchedule();
  const sc2 = f.ui.loadSchedule();
  schResolvers[1]({ enabled: true, interval_hours: 6, monthly_bytes: 999, monthly_budget_gb: 50 });
  schResolvers[0]({ enabled: true, interval_hours: 6, monthly_bytes: 111, monthly_budget_gb: 50 });
  await Promise.all([sc1, sc2]);
  assert.equal(f.state.schedule.monthly_bytes, 999);

  // 3. Note edit updates revision, external note change invalidates detailCache, and Gbps delta unit is accurate.
  f.state.view = "history";
  const a = { id: "c1", ts: 200, provider: "cloudflare", provider_name: "Cloudflare", download: { mbps: 2500, series: [2000, 2500], elapsed: 10 }, upload: { mbps: 1500 }, ping: { latency: 10 }, note: "v1" };
  const b = { id: "c2", ts: 100, provider: "ookla", provider_name: "Ookla", download: { mbps: 1000, series: [800, 1000], elapsed: 10 }, upload: { mbps: 500 }, ping: { latency: 15 }, note: "" };
  f.state.history = snapshot("rev_initial", [a, b]);
  let idFetches = 0;
  f.api(async (_m, ep, body) => {
    if (ep.startsWith("/history?ids=")) {
      idFetches += 1;
      return { items: ep.includes("c2") ? [a, b] : [a] };
    }
    if (ep === "/history/note") {
      return { ok: true, item: { ...a, note: body.note }, revision: "rev_note_2" };
    }
    return {};
  });
  f.ui.realRenderHistory();
  const barA = f.node("h-list").children[1];
  barA.open = true;
  await barA.listeners.toggle();
  await flush();
  const noteRow = barA.children.find(c => c.tag === "dl").children.find(c => c.className === "note-row");
  noteRow.children[0].value = "v2";
  noteRow.children[1].click();
  await flush();
  assert.equal(f.state.history.revision, "rev_note_2");

  // External note edit bumps summary note -> detailCache for c1 must be evicted.
  idFetches = 0;
  f.api(async (_m, ep) => {
    if (ep === "/history?summary=1") {
      return snapshot("rev_ext", [{ ...a, note: "external" }, b]);
    }
    if (ep.startsWith("/history?ids=")) {
      idFetches += 1;
      return { items: [{ ...a, note: "external" }] };
    }
    return {};
  });
  await f.ui.loadHistory();
  const refreshed = await Promise.all(f.ui.loadDetails(["c1"]));
  assert.equal(idFetches, 1);
  assert.equal(refreshed[0].note, "external");

  // renderHistCompare in auto unit mode formats Gbps deltas instead of hardcoding Mbps
  // and handles real stored `series` arrays (not just precomputed `points`).
  f.ui.setSpeedUnit("auto");
  f.ui.openHistCompare("c1");
  await flush();
  const dlDelta = f.node("hc-table-body").children[1].children[3].textContent;
  assert.equal(dlDelta, "-" + f.ui.fmtSpeedUnit(1500));
  assert.ok(!dlDelta.includes("Mbps"));
  assert.deepEqual(f.node("hc-svg").children.map(c => c.getAttribute("class")), ["hc-line-a", "hc-line-b"]);
  f.node("dlg-hist-compare").close();

  // renderHistoryList clears pending listSwap timer and stale leaving state.
  let nextTimerId = 10;
  const clearedTimers = [];
  const origSet = f.window.setTimeout;
  const origClear = f.window.clearTimeout;
  f.window.setTimeout = () => ++nextTimerId;
  f.window.clearTimeout = id => { if (id) clearedTimers.push(id); };
  try {
    const many = Array.from({ length: 15 }, (_, idx) => ({
      id: "m_" + idx, ts: 1000 - idx, provider: "cloudflare", download: { mbps: 500 }, upload: { mbps: 200 }, ping: { latency: 10 }
    }));
    f.state.history = snapshot("rev_many", many);
    f.ui.realRenderHistory();
    f.node("h-page-next").click();
    assert.equal(f.node("h-list").dataset.leaving, "next");
    f.ui.renderHistoryList(many);
    assert.ok(clearedTimers.includes(nextTimerId));
    assert.equal(f.node("h-list").dataset.leaving, undefined);
  } finally {
    f.window.setTimeout = origSet;
    f.window.clearTimeout = origClear;
  }

  // 4. Deferred loadLast() / resync() resolving while a test is starting does not clobber active state.
  const f2 = fixture(true);
  f2.state.info = { version: "1.3.4", options: {} };
  f2.state.providers = [{ id: "cloudflare", name: "Cloudflare" }];
  f2.state.providerId = "cloudflare";
  let resolveLast, resolveStart;
  f2.api((_m, ep) => {
    if (ep === "/history?limit=1") return new Promise(resolve => { resolveLast = resolve; });
    if (ep === "/test/start") return new Promise(resolve => { resolveStart = resolve; });
    if (ep === "/state") return new Promise(() => {});
    return Promise.resolve({ running: false });
  });
  const pendingLast = f2.ui.loadLast();
  f2.ui.startTest(false);
  assert.equal(f2.state.starting, true);
  assert.equal(f2.state.lastResult, null);
  resolveLast({ items: [{ id: "stale_last" }], count: 1 });
  await pendingLast;
  assert.equal(f2.state.lastResult, null);
  resolveStart({ running: true, test: { id: "active_t1", status: "running", phase: "ping" } });
  await flush();
  assert.equal(f2.state.running, true);
  assert.equal(f2.state.test.id, "active_t1");

  const f3 = fixture(true);
  f3.state.info = { version: "1.3.4", options: {} };
  f3.state.providers = [{ id: "cloudflare", name: "Cloudflare" }];
  f3.state.providerId = "cloudflare";
  let resolveState, resolveStart3;
  f3.api((_m, ep) => {
    if (ep === "/state" && !resolveState) return new Promise(resolve => { resolveState = resolve; });
    if (ep === "/state") return new Promise(() => {});
    if (ep === "/test/start") return new Promise(resolve => { resolveStart3 = resolve; });
    return Promise.resolve({});
  });
  f3.ui.resync();
  f3.ui.startTest(false);
  assert.equal(f3.state.starting, true);
  resolveState({ running: true, test: { id: "stale_external", status: "running", phase: "download" } });
  await flush();
  assert.equal(f3.state.starting, true);
  assert.equal(f3.state.running, false);
  assert.equal(f3.state.test, null);
  resolveStart3({ running: true, test: { id: "fresh_t3", status: "running", phase: "ping" } });
  await flush();
  assert.equal(f3.state.test.id, "fresh_t3");
}

async function visualAuditFixes() {
  // 1. M-Lab privacy notice populates title, body and privacy link without calling /test/start.
  const f = fixture();
  f.state.info = { version: "1.3.4", options: {} };
  f.state.providers = [{
    id: "mlab",
    name: "M-Lab NDT7",
    notice: "mlab_privacy",
    notice_url: "https://www.measurementlab.net/privacy/",
    selectable_servers: false
  }];
  f.state.providerId = "mlab";
  f.state.settings = { language: "en", hidden_notices: {} };
  f.ui.adoptSavedLanguage();
  f.node("dlg-notice-link").parentElement = { hidden: true };
  f.ui.startTest(false);
  assert.equal(f.node("dlg-notice").open, true);
  assert.equal(f.node("dlg-notice-title").textContent, "M\u2011Lab tests are public");
  assert.match(f.node("dlg-notice-body").textContent, /public IP address/);
  assert.equal(f.node("dlg-notice-link").parentElement.hidden, false);
  assert.equal(f.node("dlg-notice-link").href, "https://www.measurementlab.net/privacy/");
  assert.equal(f.requests.length, 0);

  // 2. Share card SVG clips overflowing header/footer text cleanly.
  const longNote = "x".repeat(120);
  const cardOpen = f.ui.NASpeedFormat.buildShareCardSvg({
    ts: 1700000000,
    provider_name: "Ookla Speedtest",
    server: { sponsor: "Example Fiber", name: "Frankfurt" },
    download: { mbps: 942.6 },
    upload: { mbps: 868.4 },
    ping: { latency: 7.4, jitter: 0.5 },
    bufferbloat: { grade: "A+", delta_ms: 3.2 },
    nic: { name: "eth0", speed_mbps: 2500, duplex: "full", mtu: 1500 },
    client: { isp: "Example ISP", ip: "203.0.113.48" },
    note: longNote
  }, { hidePrivacy: false });
  assert.match(cardOpen, /<clipPath id="card-head-clip">/);
  assert.match(cardOpen, /<clipPath id="card-foot-clip">/);
  assert.match(cardOpen, /clip-path="url\(#card-foot-clip\)"/);
  assert.ok(cardOpen.includes("\u2026"));

  const cardHidden = f.ui.NASpeedFormat.buildShareCardSvg({
    ts: 1700000000,
    provider_name: "Ookla Speedtest",
    server: { sponsor: "Example Fiber", name: "Frankfurt" },
    download: { mbps: 942.6 },
    upload: { mbps: 868.4 },
    ping: { latency: 7.4, jitter: 0.5 },
    client: { isp: "Example ISP", ip: "203.0.113.48" }
  }, { hidePrivacy: true });
  assert.ok(!cardHidden.includes("Example ISP"));
  assert.ok(!cardHidden.includes("203.0.113.48"));

  // 3. Pinned status sets both data-multi="true" and exact data-count="3".
  f.node("progress").style = {};
  f.ui.renderStatus({
    kind: "saved", status: "done", phase: "done", progress: 1,
    providerName: "Ookla", server: { sponsor: "ISP", name: "Frankfurt" },
    down: { value: 942.6 }, up: { value: 868.4 }, ping: { latency: 7.4 }, ts: 1700000000, elapsed: 18
  });
  assert.equal(f.node("status-actions").dataset.multi, "true");
  assert.equal(f.node("status-actions").dataset.count, "3");

  // 4. Monitor network list translates NIC duplex values (full / half / unknown) across locales.
  const ifacesPayload = {
    source_ip: "",
    interfaces: [
      { name: "eth0", operstate: "up", speed_mbps: 2500, duplex: "full", mtu: 1500, is_default: true, ipv4: ["192.0.2.10"], ipv6: [], warnings: [] },
      { name: "eth1", operstate: "up", speed_mbps: 100, duplex: "half", mtu: 1500, is_default: false, ipv4: ["198.51.100.11"], ipv6: [], warnings: [] },
      { name: "eth2", operstate: "down", speed_mbps: null, duplex: "unknown", mtu: 1500, is_default: false, ipv4: [], ipv6: [], warnings: [] }
    ]
  };
  f.api(async (_m, ep) => (ep === "/network" ? ifacesPayload : {}));
  await f.ui.loadNetwork();
  const enMeta = f.node("net-ifaces").children.map(r => r.children[0].children[1].textContent).join(" | ");
  assert.match(enMeta, /full duplex/);
  assert.match(enMeta, /half duplex/);
  assert.match(enMeta, /unknown/);

  f.state.settings.language = "es";
  f.ui.adoptSavedLanguage();
  await f.ui.loadNetwork();
  const esMeta = f.node("net-ifaces").children.map(r => r.children[0].children[1].textContent).join(" | ");
  assert.match(esMeta, /dúplex completo/);
  assert.match(esMeta, /semidúplex/);
  assert.match(esMeta, /desconocido/);
}

async function rework134Fixes() {
  // 1. Dynamic Ping Stability bars expand for 20/40/75 samples and shrink back to 12.
  const f = fixture();
  const samples40 = Array.from({ length: 40 }, (_, i) => 10 + (i % 5));
  f.ui.drawPing({ values: samples40 });
  assert.equal(f.node("ping-bars").children.length, 40);
  f.ui.drawPing({ values: [12, 13, 14] });
  assert.equal(f.node("ping-bars").children.length, 12);

  // 2. Failed saveSetting keeps onError message after syncSettings resets controls.
  f.state.info = { version: "1.3.4", options: {} };
  f.state.providers = [{ id: "mlab", name: "M-Lab NDT7", notice: "mlab_privacy" }];
  f.state.settings = { schedule_enabled: false, schedule_provider: "mlab" };
  f.state.schedule = { enabled: false, interval_hours: 6, monthly_bytes: 0, monthly_budget_gb: 50 };
  f.ui.buildSettings();
  f.api(async () => { throw { code: "notice_required" }; });
  f.node("set-sched-enabled").click();
  await flush();
  assert.equal(f.node("sched-status").textContent, "Run one manual test with this provider and accept its notice before scheduling it.");

  // 3. Pressing R while #action is disabled does not start a test.
  f.state.view = "test";
  f.state.providers = [{ id: "cloudflare", name: "Cloudflare" }];
  f.state.providerId = "cloudflare";
  let started = false;
  f.api(async (_m, ep) => {
    if (ep === "/test/start") started = true;
    return {};
  });
  f.node("action").disabled = true;
  f.docEvents.keydown({ key: "r", defaultPrevented: false, preventDefault() {} });
  await flush();
  assert.equal(started, false);

  // 4. openShare on a ping-only History item preserves provider_name.
  f.ui.openShare({
    id: "p1", ts: 1700000000, provider: "mlab", provider_name: "M-Lab NDT7",
    server: { name: "Madrid" }, ping: { latency: 9.2, jitter: 0.4 }, mode: "ping"
  });
  const shareSvg = decodeURIComponent(f.node("share-img").src);
  assert.ok(shareSvg.includes("M-Lab NDT7"));
  f.node("dlg-share").close();

  // 5. Leaving History during an in-flight export clears the Exporting notice.
  f.state.view = "history";
  f.state.history = snapshot("rev_exp", [old]);
  let resolveExport;
  f.api((_m, ep) => (ep === "/history" ? new Promise(resolve => { resolveExport = resolve; }) : Promise.resolve({})));
  f.ui.exportCsv();
  assert.ok(f.state.historyNotice.length > 0);
  f.ui.showView("test");
  resolveExport({ items: [old] });
  await flush();
  assert.equal(f.state.historyNotice, "");

  f.state.view = "history";
  let resolveJson;
  f.api((_m, ep) => (ep === "/history" ? new Promise(resolve => { resolveJson = resolve; }) : Promise.resolve({})));
  f.ui.exportJson();
  assert.ok(f.state.historyNotice.length > 0);
  f.ui.showView("test");
  resolveJson({ items: [old] });
  await flush();
  assert.equal(f.state.historyNotice, "");
}

(async () => {
  await historyActions();
  await loadingAndDetails();
  await pickingAndOwnership();
  await serverLookupConsent();
  await chartAndWarning();
  await hiddenHistoryAndThumbnails();
  await reentrantConfirmAndProviderKeys();
  await optimizationsAndModules();
  await uiFixesPoint3();
  await uiImprovementsPoint4();
  await fase1MotorAndFeatures();
  await fase2NasFeatures();
  await punto1Y3Completos();
  await optimizationAndRaceFixes();
  await visualAuditFixes();
  await rework134Fixes();
  console.log("Web UI regression checks passed.");
})().catch(error => { console.error(error); process.exitCode = 1; });
