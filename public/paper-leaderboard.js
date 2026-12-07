const board = document.getElementById("model-leaderboard");
const list = document.getElementById("model-results");
const holdings = [...document.querySelectorAll("#model-holdings input")];
const search = document.getElementById("model-search");
const note = document.getElementById("model-result-count");
const archive = document.getElementById("model-archive");
const generatedStatus = document.getElementById("generated-status");
const paperStatus = document.getElementById("generated-paper-status");
const latest = document.getElementById("generated-latest");
const toggle = document.getElementById("generated-toggle");
const pages = document.getElementById("generated-pages");
const previous = document.getElementById("generated-previous");
const next = document.getElementById("generated-next");
const page = document.getElementById("generated-page");
const growth = document.getElementById("generated-cagr");
const dynamicFilter = document.getElementById("model-dynamic");
const dynamicToggle = document.getElementById("dynamic-toggle");
const dynamicStatus = document.getElementById("dynamic-status");
const groups = { stocks: "Stock shadow", active: "Stock paper", crypto: "Crypto daily", intraday: "Crypto intraday",
  dollar: "Dollar ETF paper", options: "Options paper", experiments: "Experiment", autonomous: "Legacy forward paper",
  generated: "Generated strategies", dynamic: "Dynamic paper" };
const metrics = [
  ["dailyReturn", "Daily return"], ["backtestCagr", "Backtest CAGR"], ["backtestReturn", "Backtest return"], ["forwardReturn", "Forward return"],
  ["walkForward", "Backtest Sharpe"], ["holdout", "Holdout Sharpe"], ["maxDrawdown", "Drawdown"], ["equity", "Equity"],
];
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2, minimumFractionDigits: 2 });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
let sort = "dailyReturn", descending = true;
let generated = null, offset = 0, loading = null, searchTimer = null;
let searchStatus = null, statusLoading = null, changing = false;
const el = (name, text) => { const n = document.createElement(name); if (text != null) n.textContent = text; return n; };

function cell(row, text, sub) {
  const td = el("td", text);
  if (sub) { const small = el("small", sub); small.className = "muted model-cell-note"; td.append(small); }
  row.append(td);
  return td;
}
function show() {
  const focusedSort = list.contains(document.activeElement) ? document.activeElement.dataset.sort : null;
  const shown = generated?.models ?? [];
  const table = el("table"); table.className = "model-table";
  const heading = table.createTHead().insertRow();
  for (const title of ["Rank", "Strategy"]) heading.append(el("th", title));
  for (const [key, label] of metrics) {
    const th = el("th");
    th.scope = "col";
    if (sort === key) th.setAttribute("aria-sort", descending ? "descending" : "ascending");
    const button = el("button", label + (sort === key ? descending ? " ↓" : " ↑" : ""));
    button.type = "button";
    button.addEventListener("click", () => {
      descending = sort === key ? !descending : true; sort = key;
      offset = 0;
      void loadGenerated(true);
      list.querySelector(`[data-sort="${key}"]`)?.focus();
    });
    button.dataset.sort = key;
    heading.append(th); th.append(button);
  }
  const body = table.createTBody();
  let rank = generated?.offset ?? 0;
  for (const m of shown) {
    const row = body.insertRow();
    cell(row, Number.isFinite(m[sort]) ? String(++rank) : "—");
    const held = m.holdingTypes?.map((type) => type === "cash" ? "cash only" : type).join(" + ");
    const title = cell(row, "", [`${groups[m.family]} · #${m.id}`, held, m.status].filter(Boolean).join(" · "));
    const link = el("a", m.name);
    link.href = `/paper-model.html?family=${m.family}&id=${m.id}`;
    title.prepend(link);
    for (const [key] of metrics) {
      const n = m[key];
      const val = !Number.isFinite(n) ? "—" : key === "equity" ? money.format(n)
        : /sharpe|walkForward|holdout/.test(key) ? n.toFixed(2) : percent.format(n);
      const date = Number.isFinite(m.intradayReturn) && !generated.dynamicOnly && m.intradayDate !== generated.returnSession
        ? `Live ${percent.format(m.intradayReturn)} · ${m.intradayDate}`
        : Number.isFinite(m.lastDailyReturn) ? `${percent.format(m.lastDailyReturn)} on ${m.dailyDate}` : m.dailyDate;
      const sub = key === "dailyReturn" ? date : key === "backtestCagr" ? m.backtestCagrNote
        : key === "backtestReturn" && Number.isFinite(n) ? m.backtestLabel : "";
      cell(row, val, sub);
    }
  }
  list.replaceChildren(table);
  if (focusedSort) list.querySelector(`[data-sort="${focusedSort}"]`)?.focus();
  const first = generated?.offset ?? 0;
  const count = generated?.found ?? 0;
  pages.hidden = count <= (generated?.limit ?? 30);
  previous.disabled = first === 0;
  next.disabled = first + shown.length >= count;
  page.textContent = `${first + 1}–${first + shown.length} of ${count.toLocaleString()}`;
  note.textContent = generated?.returnSession
    ? `${count.toLocaleString()} matching strategies · ${generated.dynamicOnly ? "Live daily returns" : "Daily return ranks"} for ${generated.returnSession}`
    : `${count.toLocaleString()} matching strategies · Waiting for a completed market session`;
  if (!shown.length) list.append(el("p", "No paper models match this view."));
}

function showSearchStatus() {
  if (!searchStatus) return;
  const { enabled, forcedOff, pool, campaign, counts, total, waiting, lastComplete, lastFailure, paper } = searchStatus;
  toggle.disabled = !!forcedOff || changing;
  toggle.textContent = enabled ? "Pause search" : "Resume search";
  const done = (counts.complete ?? 0) + (counts.failed ?? 0);
  const phase = pool?.runtimeIssue?.message ?? (forcedOff ? "Disabled by server setting" : pool?.active
    ? enabled ? "Backtesting" : "Pausing after current trials"
    : !enabled ? "Paused" : done >= total ? "Grid complete" : paper?.activeCount ? "Updating paper ledgers"
    : pool?.reason || waiting || "Ready for the next backtest");
  const eta = pool?.etaMinutes >= 1440 ? `${(pool.etaMinutes / 1440).toFixed(1)} days` :
    pool?.etaMinutes >= 60 ? `${(pool.etaMinutes / 60).toFixed(1)} hours` : `${Math.ceil(pool?.etaMinutes)} min`;
  generatedStatus.textContent = [
    phase, pool && `${pool.active}/${pool.workers} workers active`,
    enabled && !forcedOff && pool?.limit > 0 && pool.limit < pool.workers && pool.reason &&
      `${pool.reason} · up to ${pool.limit} backtest workers`,
    enabled && pool?.active > 0 && pool.limit === 0 && pool.reason,
    `${(counts.complete ?? 0).toLocaleString()} / ${total.toLocaleString()} successful`,
    `${(counts.failed ?? 0).toLocaleString()} errors`,
    pool?.perMinute != null && `${pool.perMinute.toFixed(1)} successes/min`,
    pool?.etaMinutes != null && `ETA ${eta} at current pace`,
    pool?.requeuedRuntime > 0 && `${pool.requeuedRuntime.toLocaleString()} runtime failures requeued`,
  ].filter(Boolean).join(" · ");
  paperStatus.textContent = paper ? [
    `${paper.accounts.toLocaleString()} paper accounts started at $10,000`,
    paper.availableClose ? `${paper.current?.toLocaleString() ?? 0} marked through ${paper.availableClose}` : "",
    paper.establishedDue ? `${paper.establishedDue.toLocaleString()} existing ledgers catching up` : "",
    paper.pendingEntries ? `${paper.pendingEntries.toLocaleString()} queued for last-entry replay` : "",
    paper.counts.paused ? `${paper.counts.paused.toLocaleString()} on ledger review` : "",
    paper.activeCount ? `${paper.activeCount} paper updates running` : "",
  ].filter(Boolean).join(" · ") : "Paper accounts open as backtests complete.";
  if (campaign) generatedStatus.title = `Development prices from ${campaign.start} through ${campaign.end}`;
  latest.replaceChildren();
  if (lastComplete) {
    const link = el("a", `Latest completed #${lastComplete.id} · ${percent.format(lastComplete.cagr)} CAGR`);
    link.href = `/paper-model.html?family=generated&id=${lastComplete.id}`;
    latest.append(link);
  }
  if (lastFailure) latest.append(el("span", `${lastComplete ? " · " : ""}Latest error #${lastFailure.id} · ${lastFailure.error}`));
}

async function loadGenerated(force = false) {
  if ((loading || searchTimer) && !force) return;
  clearTimeout(searchTimer);
  searchTimer = null;
  loading?.abort();
  const ctrl = loading = new AbortController();
  const params = new URLSearchParams({
    view: "rankings", scope: "all", sort, direction: descending ? "desc" : "asc", offset, query: search.value,
    family: dynamicFilter?.checked ? "dynamic" : "", minCagr: dynamicFilter?.checked ? "" : growth.value,
    holdings: holdings.filter((box) => box.checked).map((box) => box.value).join(","), archived: archive?.checked ? "1" : "0", limit: 30,
  });
  try {
    const response = await fetch(`/api/paper/generated?${params}`, { signal: ctrl.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (ctrl.signal.aborted) return;
    const tableChanged = JSON.stringify(generated?.models) !== JSON.stringify(data.models) ||
      generated?.offset !== data.offset || generated?.found !== data.found || generated?.returnSession !== data.returnSession ||
      generated?.dynamicOnly !== data.dynamicOnly || note.dataset.unavailable === "true";
    generated = data;
    delete note.dataset.unavailable;
    if (force || tableChanged) show();
  } catch (error) {
    if (!ctrl.signal.aborted) {
      note.dataset.unavailable = "true";
      note.textContent = `Rankings unavailable. ${error.message}`;
    }
  } finally { if (loading === ctrl) loading = null; }
}

async function loadSearchStatus() {
  if (statusLoading || changing) return;
  const ctrl = statusLoading = new AbortController();
  try {
    const response = await fetch("/api/paper/generated?view=status", { signal: ctrl.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();
    if (ctrl.signal.aborted) return;
    searchStatus = status;
    showSearchStatus();
  } catch (error) {
    if (!ctrl.signal.aborted) generatedStatus.textContent = `Strategy search status unavailable. ${error.message}`;
  } finally { if (statusLoading === ctrl) statusLoading = null; }
}

if (dynamicToggle && dynamicStatus) {
  let dynamic;
  const refresh = async () => {
    try {
      const response = await fetch("/api/paper/dynamic", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      dynamic = await response.json();
      dynamicStatus.textContent = [
        `${dynamic.activeAccounts.toLocaleString()} / ${dynamic.activeLimit.toLocaleString()} active accounts`,
        dynamic.accounts > dynamic.activeAccounts ? `${(dynamic.accounts - dynamic.activeAccounts).toLocaleString()} retired` : "",
        dynamic.enabled ? dynamic.state || "Starting" : "Entries paused",
        dynamic.enabled && dynamic.market,
        dynamic.enabled && dynamic.quotes != null ? `${dynamic.quotes} live quotes · ${dynamic.candidates} qualifying signals` : "",
        dynamic.enabled && dynamic.modelsScanned != null ? `${dynamic.modelsScanned.toLocaleString()} published models checked` : "",
        dynamic.bottoming ? ["short", "medium", "long"].map((scale) => {
          const signal = dynamic.bottoming.counts[scale];
          return scale + " " + signal.reversing + "/" + signal.covered;
        }).join(" · ") + " stabilizing or reclaimed (bottoming evidence)" : "",
        dynamic.quoteStatus || dynamic.error,
      ].filter(Boolean).join(" · ");
      dynamicToggle.textContent = dynamic.enabled ? "Pause new entries" : dynamic.accounts ? "Resume dynamic paper trading" : "Start dynamic paper trading";
      dynamicToggle.disabled = false;
    } catch (error) { dynamicStatus.textContent = `Dynamic paper status unavailable. ${error.message}`; }
  };
  dynamicToggle.addEventListener("click", async () => {
    dynamicToggle.disabled = true;
    try {
      const response = await fetch("/api/paper/dynamic/settings", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !dynamic.enabled }) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await refresh();
    } catch (error) {
      dynamicStatus.textContent = `Could not change dynamic paper trading. ${error.message}`;
      dynamicToggle.disabled = false;
    }
  });
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
}

if (board) {
  const applyFilters = () => {
    offset = 0;
    void loadGenerated(true);
  };
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    loading?.abort();
    searchTimer = setTimeout(applyFilters, 300);
  });
  archive?.addEventListener("change", applyFilters);
  dynamicFilter?.addEventListener("change", () => {
    growth.disabled = dynamicFilter.checked;
    applyFilters();
  });
  growth.addEventListener("change", applyFilters);
  for (const box of holdings) box.addEventListener("change", () => {
    if (box.checked) for (const other of holdings) {
      if (other !== box && (box.value === "cash" || other.value === "cash")) other.checked = false;
    }
    applyFilters();
  });
  previous.addEventListener("click", () => {
    if (searchTimer) return applyFilters();
    offset = Math.max(0, offset - generated.limit);
    void loadGenerated(true);
  });
  next.addEventListener("click", () => {
    if (searchTimer) return applyFilters();
    offset += generated.limit;
    void loadGenerated(true);
  });
  toggle.addEventListener("click", async () => {
    if (!searchStatus || changing) return;
    changing = true;
    toggle.disabled = true;
    statusLoading?.abort();
    try {
      const result = await fetch("/api/paper/generated/settings?view=status", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !searchStatus.enabled }) });
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      searchStatus = await result.json();
      showSearchStatus();
    } catch (error) { generatedStatus.textContent = `Could not change the strategy search. ${error.message}`; }
    finally { changing = false; toggle.disabled = !searchStatus || searchStatus.forcedOff; }
  });
  void loadGenerated().then(loadSearchStatus);
  setInterval(() => { if (!document.hidden) void loadGenerated(); }, 5000);
  setInterval(() => { if (!document.hidden) void loadSearchStatus(); }, 30000);
}
