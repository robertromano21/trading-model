const board = document.getElementById("model-leaderboard");
const list = document.getElementById("model-results");
const filter = document.getElementById("model-group");
const search = document.getElementById("model-search");
const note = document.getElementById("model-result-count");
const archive = document.getElementById("model-archive");
const groups = { stocks: "Stock shadow", active: "Stock paper", crypto: "Crypto daily", intraday: "Crypto intraday",
  dollar: "Dollar ETF paper", options: "Options paper", experiments: "Experiment", autonomous: "Autonomous research" };
const metrics = [
  ["dailyReturn", "Daily return"], ["backtestReturn", "Backtest return"], ["forwardReturn", "Forward return"],
  ["walkForward", "Backtest Sharpe"], ["holdout", "Holdout Sharpe"], ["maxDrawdown", "Drawdown"], ["equity", "Equity"],
];
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2, minimumFractionDigits: 2 });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
let models = [], sort = "dailyReturn", descending = true;
const el = (name, text) => { const n = document.createElement(name); if (text != null) n.textContent = text; return n; };

function cell(row, text, sub) {
  const td = el("td", text);
  if (sub) { const small = el("small", sub); small.className = "muted model-cell-note"; td.append(small); }
  row.append(td);
  return td;
}
function show() {
  const query = search.value.trim().toLowerCase();
  const shown = models.filter((m) => (!m.archived || archive?.checked) && (!filter.value || m.family === filter.value) &&
    `${m.id} ${m.name} ${m.label ?? ""} ${groups[m.family]}`.toLowerCase().includes(query));
  shown.sort((a, b) => {
    const av = a[sort], bv = b[sort];
    if (Number.isFinite(av) && Number.isFinite(bv)) return (descending ? bv - av : av - bv) || a.name.localeCompare(b.name);
    return Number(Number.isFinite(bv)) - Number(Number.isFinite(av)) || a.name.localeCompare(b.name);
  });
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
      descending = sort === key ? !descending : true; sort = key; show();
      list.querySelector(`[data-sort="${key}"]`)?.focus();
    });
    button.dataset.sort = key;
    heading.append(th); th.append(button);
  }
  const body = table.createTBody();
  let rank = 0;
  for (const m of shown) {
    const row = body.insertRow();
    cell(row, Number.isFinite(m[sort]) ? String(++rank) : "—");
    const title = cell(row, "", `${groups[m.family]} · #${m.id}${m.status ? ` · ${m.status}` : ""}`);
    const link = el("a", m.name);
    link.href = `/paper-model.html?family=${m.family}&id=${m.id}`;
    title.prepend(link);
    for (const [key] of metrics) {
      const n = m[key];
      const val = !Number.isFinite(n) ? "—" : key === "equity" ? money.format(n)
        : /sharpe|walkForward|holdout/.test(key) ? n.toFixed(2) : percent.format(n);
      cell(row, val, key === "dailyReturn" ? m.dailyDate : key === "backtestReturn" && Number.isFinite(n) ? m.backtestLabel : "");
    }
  }
  list.replaceChildren(table);
  note.textContent = `${shown.length} of ${models.length} models. Daily returns use each account's last close. Backtest periods and costs vary. Open a strategy for its evidence.`;
  if (!shown.length) list.append(el("p", "No paper models match this view."));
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
  filter.addEventListener("change", show);
  search.addEventListener("input", show);
  archive?.addEventListener("change", show);
  void load();
  setInterval(load, 60_000);
}
