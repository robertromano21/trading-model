const board = document.getElementById("model-leaderboard");
const list = document.getElementById("model-results");
const filter = document.getElementById("model-group");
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
const groups = { stocks: "Stock shadow", active: "Stock paper", crypto: "Crypto daily", intraday: "Crypto intraday",
  dollar: "Dollar ETF paper", options: "Options paper", experiments: "Experiment", autonomous: "Legacy forward paper",
  generated: "Generated strategies" };
const metrics = [
  ["dailyReturn", "Daily return"], ["backtestCagr", "Backtest CAGR"], ["backtestReturn", "Backtest return"], ["forwardReturn", "Forward return"],
  ["walkForward", "Backtest Sharpe"], ["holdout", "Holdout Sharpe"], ["maxDrawdown", "Drawdown"], ["equity", "Equity"],
];
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2, minimumFractionDigits: 2 });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
let models = [], sort = "dailyReturn", descending = true;
let generated = null, offset = 0, loading = null, changing = false;
const generatedMetrics = new Set(["backtestCagr", "backtestReturn", "walkForward", "maxDrawdown", "dailyReturn", "forwardReturn", "equity"]);
const pagedGroup = () => !filter.value || filter.value === "generated";
const el = (name, text) => { const n = document.createElement(name); if (text != null) n.textContent = text; return n; };

function cell(row, text, sub) {
  const td = el("td", text);
  if (sub) { const small = el("small", sub); small.className = "muted model-cell-note"; td.append(small); }
  row.append(td);
  return td;
}
function show() {
  const focusedSort = list.contains(document.activeElement) ? document.activeElement.dataset.sort : null;
  const query = search.value.trim().toLowerCase();
  const generatedOnly = filter.value === "generated";
  const paged = pagedGroup();
  document.getElementById("generated-growth").hidden = !generatedOnly;
  const shown = paged ? generated?.models ?? [] : models.filter((m) => (!m.archived || archive?.checked) && m.family === filter.value &&
    `${m.id} ${m.name} ${m.label ?? ""} ${groups[m.family]}`.toLowerCase().includes(query));
  if (!paged) shown.sort((a, b) => {
    const av = a[sort], bv = b[sort];
    if (Number.isFinite(av) && Number.isFinite(bv)) return (descending ? bv - av : av - bv) || a.name.localeCompare(b.name);
    return Number(Number.isFinite(bv)) - Number(Number.isFinite(av)) || a.name.localeCompare(b.name);
  });
  const table = el("table"); table.className = "model-table";
  const heading = table.createTHead().insertRow();
  for (const title of ["Rank", "Strategy"]) heading.append(el("th", title));
  const shownMetrics = generatedOnly ? metrics.filter(([key]) => generatedMetrics.has(key)) : metrics;
  for (const [key, label] of shownMetrics) {
    const th = el("th");
    th.scope = "col";
    if (sort === key) th.setAttribute("aria-sort", descending ? "descending" : "ascending");
    const button = el("button", label + (sort === key ? descending ? " ↓" : " ↑" : ""));
    button.type = "button";
    button.addEventListener("click", () => {
      descending = sort === key ? !descending : true; sort = key;
      if (paged) { offset = 0; void loadGenerated(true); }
      else show();
      list.querySelector(`[data-sort="${key}"]`)?.focus();
    });
    button.dataset.sort = key;
    heading.append(th); th.append(button);
  }
  const body = table.createTBody();
  let rank = paged ? (generated?.offset ?? 0) : 0;
  for (const m of shown) {
    const row = body.insertRow();
    cell(row, Number.isFinite(m[sort]) ? String(++rank) : "—");
    const title = cell(row, "", `${groups[m.family]} · #${m.id}${m.status ? ` · ${m.status}` : ""}`);
    const link = el("a", m.name);
    link.href = `/paper-model.html?family=${m.family}&id=${m.id}`;
    title.prepend(link);
    for (const [key] of shownMetrics) {
      const n = m[key];
      const val = !Number.isFinite(n) ? "—" : key === "equity" ? money.format(n)
        : /sharpe|walkForward|holdout/.test(key) ? n.toFixed(2) : percent.format(n);
      cell(row, val, key === "dailyReturn" ? m.dailyDate : key === "backtestReturn" && Number.isFinite(n) ? m.backtestLabel : "");
    }
  }
  list.replaceChildren(table);
  if (focusedSort) list.querySelector(`[data-sort="${focusedSort}"]`)?.focus();
  pages.hidden = !paged || (generated?.found ?? 0) <= (generated?.limit ?? 30);
  if (paged) {
    const first = generated?.offset ?? 0;
    const count = generated?.found ?? 0;
    previous.disabled = first === 0;
    next.disabled = first + shown.length >= count;
    page.textContent = `${first + 1}–${first + shown.length} of ${count.toLocaleString()}`;
    note.textContent = `${count.toLocaleString()} matching strategies. ${generatedOnly
      ? "Backtest CAGR uses the shared historical window. Forward returns start at each account’s first paper close."
      : "Daily returns use each model’s latest recorded session."}`;
  } else {
    note.textContent = `${shown.length} models shown. Daily returns use each model’s latest recorded session.`;
  }
  if (!shown.length) list.append(el("p", "No paper models match this view."));
}

function showSearchStatus() {
  if (!generated) return;
  const { enabled, forcedOff, active, campaign, counts, total, waiting, lastComplete, lastFailure, paper } = generated;
  toggle.disabled = !!forcedOff || changing;
  toggle.textContent = enabled ? "Pause search" : "Resume search";
  const done = (counts.complete ?? 0) + (counts.failed ?? 0);
  const phase = forcedOff ? "Disabled by server setting" : active?.status === "running"
    ? enabled ? `Testing #${active.id} ${active.name}` : `Pausing after #${active.id}`
    : !enabled ? "Paused" : done >= total ? "Grid complete" : waiting || "Ready for the next backtest";
  generatedStatus.textContent = `${phase} · ${done.toLocaleString()} / ${total.toLocaleString()} evaluated · ${(counts.failed ?? 0).toLocaleString()} errors`;
  paperStatus.textContent = paper ? [
    `${paper.accounts.toLocaleString()} paper accounts started at $10,000`,
    `${(paper.counts["awaiting-close"] ?? 0).toLocaleString()} awaiting first close`,
    `${paper.due.toLocaleString()} queued for available closes`,
    paper.counts.paused ? `${paper.counts.paused.toLocaleString()} on ledger review` : "",
    paper.active ? `Updating #${paper.active}` : "",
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
  if (loading && !force) return;
  loading?.abort();
  const ctrl = loading = new AbortController();
  const only = filter.value === "generated";
  const params = new URLSearchParams(pagedGroup() ? {
    scope: only ? "generated" : "all", sort, direction: descending ? "desc" : "asc", offset, query: search.value,
    minCagr: only ? growth.value : "", archived: archive?.checked ? "1" : "0", limit: 30,
  } : { limit: 1 });
  try {
    const response = await fetch(`/api/paper/generated?${params}`, { signal: ctrl.signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (ctrl.signal.aborted) return;
    const tableChanged = JSON.stringify(generated?.models) !== JSON.stringify(data.models) ||
      generated?.offset !== data.offset || generated?.found !== data.found;
    generated = data;
    showSearchStatus();
    if (force || tableChanged) show();
  } catch (error) {
    if (!ctrl.signal.aborted) generatedStatus.textContent = `Strategy search status unavailable. ${error.message}`;
  } finally { if (loading === ctrl) loading = null; }
}

async function load() {
  try {
    const response = await fetch("/api/paper/models", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    models = await response.json();
    show();
  } catch (error) {
    note.textContent = `Paper leaderboard unavailable. ${error.message}`;
  }
}

if (board) {
  for (const [key, label] of Object.entries(groups)) filter.add(new Option(label, key));
  if (new URLSearchParams(location.search).get("models") === "generated") {
    filter.value = "generated";
    sort = "backtestCagr";
  }
  const changeGroup = () => {
    offset = 0;
    sort = filter.value === "generated" ? "backtestCagr" : "dailyReturn";
    descending = true;
    generated = null;
    toggle.disabled = true;
    show();
    void loadGenerated(true);
    if (!pagedGroup()) void load();
  };
  filter.addEventListener("change", changeGroup);
  const applyFilters = () => {
    offset = 0;
    if (pagedGroup()) void loadGenerated(true);
    else show();
  };
  search.addEventListener("input", applyFilters);
  archive?.addEventListener("change", applyFilters);
  growth.addEventListener("change", () => { offset = 0; void loadGenerated(true); });
  document.getElementById("generated-view").addEventListener("click", () => { filter.value = "generated"; changeGroup(); });
  previous.addEventListener("click", () => { offset = Math.max(0, offset - generated.limit); void loadGenerated(true); });
  next.addEventListener("click", () => { offset += generated.limit; void loadGenerated(true); });
  toggle.addEventListener("click", async () => {
    changing = true;
    toggle.disabled = true;
    try {
      const result = await fetch("/api/paper/generated/settings", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !generated.enabled }) });
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      await loadGenerated(true);
    } catch (error) { generatedStatus.textContent = `Could not change the strategy search. ${error.message}`; }
    finally { changing = false; toggle.disabled = !generated || generated.forcedOff; }
  });
  setInterval(() => { if (!pagedGroup()) void load(); }, 60_000);
  void loadGenerated();
  setInterval(() => { if (!document.hidden) void loadGenerated(); }, 5000);
}
