import { chartJsCsv } from "./chart-csv.js";
import { cleanLabChanges, LAB_FIELDS } from "./strategy-lab-fields.js";

const $ = (id) => document.getElementById(id);
const form = $("strategy-design"), fields = form.elements;
const status = $("lab-status"), publish = $("lab-publish"), runButton = document.querySelector(".lab-primary");
const storeKey = "trading-model.strategy-lab";
const presets = {
  momentum: { name: "ETF momentum", tickers: "SPY, QQQ, IWM, TLT, GLD", trend: true, reversal: false, fast: 50, slow: 100 },
  reversal: { name: "Stock reversal", tickers: "NVDA, MSFT, AAPL, AMZN, AVGO, GOOGL", trend: false, reversal: true, lookback: 10, hold: 10 },
  currency: { name: "Currency rotation", tickers: "UUP, UDN, FXE, FXY", universeType: "all", trend: true, reversal: false, fast: 21, slow: 63 },
  mixed: { name: "Balanced sleeves", tickers: "SPY, QQQ, IWM, TLT, GLD, NVDA, MSFT", trend: true, reversal: true, bonds: true, regime: false },
};
const fieldKeys = [...Object.keys(LAB_FIELDS).filter((key) => key !== "weights"), "equity", "start", "end"];
const el = (tag, text) => { const item = document.createElement(tag); if (text != null) item.textContent = text; return item; };
const percent = (n) => Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "—";
const decimal = (n) => Number.isFinite(n) ? n.toFixed(2) : "—";
const base = "/api/experiments/wizard";
let runs = [], selected = null, compared = new Set(), chart = null, busy = false;
let weightValues = {}, weightSymbols = "";
const universe = () => [...new Set(fields.tickers.value.toUpperCase().split(/[\s,]+/).filter((ticker) => /^[A-Z][A-Z0-9.-]{0,11}$/.test(ticker)))];

async function api(path, body) {
  const payload = JSON.stringify(body);
  const response = await fetch(`${base}/${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
    ...(body.requestId && { signal: AbortSignal.timeout(10_000), keepalive: new Blob([payload]).size < 60_000 }) } : {});
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error || `HTTP ${response.status}`), { status: response.status });
  return result;
}

function loadFields(values) {
  if (values.weightValues) { weightValues = { ...values.weightValues }; weightSymbols = ""; }
  for (const key of fieldKeys) {
    if (!Object.hasOwn(values, key)) continue;
    const field = fields.namedItem(key), value = values[key];
    if (field.type === "checkbox") field.checked = value === true || value === "true";
    else field.value = value;
  }
  updateFields();
}

function updateFields() {
  $("momentum-fields").hidden = !fields.trend.checked;
  $("reversal-fields").hidden = !fields.reversal.checked;
  fields.bonds.disabled = fields.regime.disabled = !(fields.trend.checked && fields.reversal.checked);
  const weights = $("lab-weight-fields");
  const tickers = universe();
  $("lab-allocations").hidden = fields.allocationMode.value !== "fixed";
  if (weightSymbols !== tickers.join(",")) {
    weightSymbols = tickers.join(",");
    weights.replaceChildren(...tickers.map((ticker) => {
      const label = el("label", `${ticker} (%)`), input = el("input");
      input.type = "number"; input.min = "0"; input.max = "75"; input.step = "any";
      input.value = weightValues[ticker] ?? "0";
      input.addEventListener("input", () => { weightValues[ticker] = Number(input.value); });
      label.append(input); return label;
    }));
  }
  $("lab-weight-total").textContent = `${tickers.reduce((sum, ticker) => sum + (weightValues[ticker] || 0), 0).toFixed(1)}% allocated · ${100 - Number(fields.reserve.value)}% limit. An inactive position stays in cash.`;
  try { localStorage.setItem(storeKey, JSON.stringify({ ...Object.fromEntries(fieldKeys.map((key) => {
    const item = fields.namedItem(key);
    return [key, item.type === "checkbox" ? item.checked : item.value];
  })), weightValues })); } catch { /* drafts can still be tested */ }
}

function design(validate = true) {
  const { trend, reversal, fast, slow, reserve, positions, frequency, momentumVol, lookback, entryZ, hold, atr,
    universeType, positionCap, volWindow, exitZ, regimePercentile } = fields;
  if (validate && !trend.checked && !reversal.checked) throw Error("Enable at least one strategy sleeve.");
  if (validate && trend.checked && Number(fast.value) >= Number(slow.value)) throw Error("The fast lookback must be shorter than the slow lookback.");
  if (validate && reversal.checked && exitZ.value && Number(exitZ.value) <= Number(entryZ.value)) throw Error("The exit z-score must be above the entry z-score.");
  const top = { max_positions: Number(positions.value), gross_cap: 1 - Number(reserve.value) / 100 };
  const momentum = { horizons: [Number(fast.value), Number(slow.value)], target_vol: Number(momentumVol.value) / 100, rebalance: frequency.value };
  const meanrev = { lookback: Number(lookback.value), entry_z: Number(entryZ.value), max_hold: Number(hold.value), stop_atr: Number(atr.value) };
  const strategy = trend.checked && reversal.checked ? "combined" : trend.checked ? "tsmom" : reversal.checked ? "meanrev" : null;
  if (positionCap.value) top.per_name_cap = Number(positionCap.value) / 100;
  if (volWindow.value) momentum.vol_window = Number(volWindow.value);
  if (exitZ.value) meanrev.exit_z = Number(exitZ.value);
  if (regimePercentile.value) meanrev.regime_vol_pct = Number(regimePercentile.value) / 100;
  if (universeType.value !== "default") momentum.universe = meanrev.universe = universeType.value;
  const params = { ...top };
  if (strategy === "combined") {
    for (const [key, value] of Object.entries(momentum)) params[`tsmom.${key}`] = value;
    for (const [key, value] of Object.entries(meanrev)) params[`meanrev.${key}`] = value;
    params.target_vol = momentum.target_vol;
    params.include_bond_sleeve = fields.bonds.checked;
    params.regime_model = fields.regime.checked ? "hmm" : "fixed";
  } else if (strategy) Object.assign(params, trend.checked ? momentum : meanrev);
  const probabilityThreshold = fields.probabilityThreshold.value ? Number(fields.probabilityThreshold.value) / 100 : null;
  return { probabilityThreshold, name: fields.name.value, equity: Number(fields.equity.value), tickers: fields.tickers.value, strategy, params, allocationMode: fields.allocationMode.value, start: fields.start.value, end: fields.end.value,
    allocations: Object.fromEntries(universe().map((ticker) => [ticker, (weightValues[ticker] || 0) / 100])) };
}

function restore(run) {
  const { name, equity, tickers, strategy, params } = run.design;
  const m = (key) => params[`tsmom.${key}`] ?? params[key];
  const r = (key) => params[`meanrev.${key}`] ?? params[key];
  const values = { name, equity, tickers: tickers.join(", "), trend: strategy !== "meanrev", reversal: strategy !== "tsmom",
    probabilityThreshold: run.design.probabilityThreshold == null ? "" : run.design.probabilityThreshold * 100,
    reserve: Number(((1 - params.gross_cap) * 100).toFixed(8)), positions: params.max_positions, allocationMode: run.design.allocationMode || "model", start: run.design.start || "", end: run.design.end || "",
    weightValues: Object.fromEntries(Object.entries(run.design.allocations ?? {}).map(([ticker, value]) => [ticker, value * 100])),
    bonds: params.include_bond_sleeve === true, regime: params.regime_model === "hmm",
    universeType: m("universe") ?? r("universe") ?? "default",
    positionCap: params.per_name_cap == null ? "" : params.per_name_cap * 100,
    volWindow: m("vol_window") ?? "", exitZ: r("exit_z") ?? "",
    regimePercentile: r("regime_vol_pct") == null ? "" : r("regime_vol_pct") * 100 };
  for (const [key, value] of Object.entries({ fast: m("horizons")?.[0], slow: m("horizons")?.[1], frequency: m("rebalance"),
    momentumVol: m("target_vol") == null ? null : m("target_vol") * 100, lookback: r("lookback"), entryZ: r("entry_z"), hold: r("max_hold"), atr: r("stop_atr") })) {
    if (value != null) values[key] = value;
  }
  loadFields(values);
}

function redraw() {
  publish.disabled = !selected || busy;
  const summary = selected?.baseline;
  const metric = (title, value) => { const box = el("div"); box.className = "lab-metric"; box.append(el("small", title), el("b", value)); return box; };
  $("lab-metrics").replaceChildren(...(summary ? [metric("Net return", percent(summary.totalReturn)), metric("Sharpe", decimal(summary.sharpe)),
    metric("Max drawdown", percent(summary.maxDrawdown)), metric("SPY benchmark", percent(summary.benchmarkSPY?.totalReturn))] : [el("p", "Run a backtest to see how your design performed.")]));
  const comparedProbability = summary?.probabilityComparison;
  $("lab-probability").textContent = comparedProbability?.error || (comparedProbability ?
    "Probability comparison " + comparedProbability.start + " to " + comparedProbability.end +
    ". Base return " + percent(comparedProbability.baseline.totalReturn) + " · Filtered return " + percent(comparedProbability.filtered.totalReturn) +
    " · Threshold " + percent(comparedProbability.threshold) + " · " + comparedProbability.coveredSignals + "/" + comparedProbability.totalSignals +
    " eligible position-days had a forecast. Missing forecasts stayed in cash for the filtered run." : "");
  $("lab-placement").textContent = summary ? `${summary.evaluationStart ?? ""} through ${summary.end} · Pre-holdout sample. ${selected.placement ? `Sharpe rank ${selected.placement.rank} of ${selected.placement.total} in the matched sample.` : "Ranking requires a published run with matching dates, capital, inputs and execution."}` : "";
  $("lab-evidence").hidden = !selected?.evidenceManifest;
  const checked = runs.filter((run) => compared.has(run.id));
  const plots = (checked.length ? checked : selected ? [selected] : []).filter((run) => Object.keys(run.baseline.monthlyEquity ?? {}).length);
  const plotParent = $("lab-chart-wrap");
  plotParent.hidden = !plots.length;
  if (plots.length) {
    const dates = [...new Set(plots.flatMap((run) => Object.keys(run.baseline.monthlyEquity)))].sort();
    const palette = ["#82e9ce", "#f5bb72", "#afa4fb", "#fa8aa6", "#73b3ed"];
    const data = { labels: dates, datasets: plots.map((run, i) => ({ label: run.design.name || `Run ${i + 1}`,
      data: dates.map((date) => run.baseline.monthlyEquity[date] ?? null), borderColor: palette[i], borderWidth: 2, pointRadius: 0 })) };
    if (!chart) {
      chart = new Chart($("lab-chart"), { type: "line", data, options: { responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: "index", intersect: false }, plugins: { legend: { labels: { color: "#bdcdd6" } } },
        scales: { x: { ticks: { maxTicksLimit: 7, color: "#93a6b3" } }, y: { ticks: { color: "#93a6b3" } } } } });
      chartJsCsv(chart, "strategy-lab-equity", { anchor: plotParent });
    } else { chart.data = data; chart.update(); }
  }
  document.querySelector(".lab-results .chart-csv")?.toggleAttribute("hidden", !plots.length);
  renderRuns();
}

function renderRuns() {
  const wrap = $("lab-runs");
  wrap.replaceChildren();
  if (!runs.length) return;
  const table = el("table"), head = table.createTHead().insertRow();
  for (const title of ["Compare", "Saved test", "Net return", "Sharpe", "Restore design"]) head.append(el("th", title));
  const body = table.createTBody();
  for (const run of runs) {
    const row = body.insertRow();
    const check = el("input"); check.type = "checkbox"; check.checked = compared.has(run.id);
    check.setAttribute("aria-label", `Compare ${run.design.name || run.design.strategy}`);
    check.addEventListener("change", () => {
      if (check.checked && compared.size >= 5) { check.checked = false; status.textContent = "Compare up to five runs."; return; }
      if (check.checked) compared.add(run.id); else compared.delete(run.id);
      redraw();
    });
    row.insertCell().append(check);
    const choose = el("button", run.design.name || run.design.strategy);
    choose.type = "button"; choose.setAttribute("aria-pressed", selected?.id === run.id);
    choose.onclick = () => { selected = run; redraw(); };
    row.insertCell().append(choose);
    row.insertCell().textContent = percent(run.baseline.totalReturn);
    row.insertCell().textContent = decimal(run.baseline.sharpe);
    const edit = el("button", "Edit"); edit.type = "button"; edit.onclick = () => restore(run);
    row.insertCell().append(edit);
  }
  wrap.append(table);
}

async function backtest(event) {
  event?.preventDefault();
  if (busy || !form.reportValidity()) return;
  busy = true; runButton.disabled = publish.disabled = true;
  status.textContent = "Running backtest…";
  try {
    const run = await api("backtest", design());
    runs = [run, ...runs].slice(0, 20); selected = run;
    status.textContent = "Test saved";
    return run;
  } catch (error) { status.textContent = error.message; }
  finally { busy = false; runButton.disabled = false; redraw(); }
}

publish.addEventListener("click", async () => {
  if (!selected || busy) return;
  const current = selected;
  publish.disabled = true; status.textContent = "Publishing saved test…";
  try {
    const { account, placement } = await api("publish", { runId: current.id });
    const link = el("a", account.name); link.href = `/paper-model.html?family=experiments&id=${account.id}`;
    $("lab-placement").replaceChildren(document.createTextNode(placement ? `Published at Sharpe rank ${placement.rank} of ${placement.total}. ` : "Published. "), link);
    status.textContent = "Published to the local leaderboard";
  } catch (error) { status.textContent = error.message; }
  finally { publish.disabled = false; }
});

function attachAnalyst() {
  const chat = window.TradingAnalystChat;
  chat.attachStrategyLab({
    async ask(question, history, model, requestId) {
      const currentDesign = design(false);
      const draft = JSON.stringify(currentDesign);
      const result = await api("analyst", { question, design: currentDesign, history, model, runId: selected?.id, requestId });
      if (result.status === "pending" || result.status === "complete" || result.status === "failed") return result;
      return { ...result, kind: "strategy-lab", changes: cleanLabChanges(result.changes), draft };
    },
    async apply(changes, draft) {
      if (busy) throw Error("Wait for the current Strategy lab run to finish.");
      if (JSON.stringify(design(false)) !== draft) throw Error("The draft changed since this suggestion. Ask the analyst to review the current draft.");
      const updates = Object.fromEntries(cleanLabChanges(changes).map(({ field, value }) => [field, value]));
      if (updates.weights) {
        updates.weightValues = JSON.parse(updates.weights);
        updates.allocationMode = "fixed";
        delete updates.weights;
      }
      loadFields(updates);
      if (!form.reportValidity()) throw Error("Review the highlighted settings before running the backtest.");
      const run = await backtest();
      if (!run) throw Error(status.textContent || "The backtest did not complete.");
      const test = run.baseline;
      return `Saved the backtest for ${run.design.name || "this strategy"}. Net return ${percent(test.totalReturn)}, Sharpe ${decimal(test.sharpe)}, max drawdown ${percent(test.maxDrawdown)}.`;
    },
  });
  const button = $("lab-analyst");
  button.disabled = false;
  button.onclick = () => chat.focusPrompt();
}
$("lab-preset").onchange = () => { if (presets[$("lab-preset").value]) loadFields(presets[$("lab-preset").value]); };
form.addEventListener("input", updateFields);
$("lab-evidence").addEventListener("click", () => {
  if (!selected?.evidenceManifest) return;
  const href = URL.createObjectURL(new Blob([JSON.stringify(selected.evidenceManifest, null, 2)], { type: "application/json" }));
  const link = el("a");
  link.href = href;
  link.download = `strategy-lab-${selected.id}-evidence.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
});
form.addEventListener("submit", backtest);
try { loadFields(JSON.parse(localStorage.getItem(storeKey) || "{}")); } catch { updateFields(); }
if (window.TradingAnalystChat) attachAnalyst();
else window.addEventListener("trading-analyst-ready", attachAnalyst, { once: true });
try { runs = (await api("runs")).runs; selected = runs[0] || null; }
catch (error) { status.textContent = error.message; }
redraw();
