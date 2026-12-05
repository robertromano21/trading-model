import { mountBrief } from "./analyst-brief.js";
import { chartCsv } from "./chart-csv.js";

const $ = (id) => document.getElementById(id);
const target = new URLSearchParams(location.search);
const family = target.get("family") ?? "";
const id = target.get("id") ?? "";
const api = `/api/paper/models/${encodeURIComponent(family)}/${encodeURIComponent(id)}`;
const select = $("model-series");
const percent = new Intl.NumberFormat("en-US", { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const pct = (v) => Number.isFinite(v) ? percent.format(v) : "—";
const num = (v) => Number.isFinite(v) ? Number(v.toFixed(4)).toLocaleString("en-US") : "—";
const money = (v) => Number.isFinite(v) ? usd.format(v) : "—";
const el = (name, text) => { const node = document.createElement(name); if (text != null) node.textContent = text; return node; };
const csv = (key) => `${api}/csv/${encodeURIComponent(key)}`;
let chart, chartKey, chartVersion = 0, lastSnapshot, loading = false, pickedSeries = false;

const trackingMarker = {
  id: "paperTracking",
  afterDraw(chart) {
    const index = chart.data.paperTrackingIndex;
    if (index == null || index < 0) return;
    const { ctx, chartArea: { top, bottom, left, right }, scales } = chart;
    const x = scales.x.getPixelForValue(index);
    ctx.save();
    ctx.strokeStyle = "#b4c4d3";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.fillStyle = "#dae6ef";
    ctx.font = "12px system-ui";
    const label = "Live paper tracking began here";
    ctx.fillText(label, Math.max(left, Math.min(x + 5, right - ctx.measureText(label).width)), top - 5);
    ctx.restore();
  },
};

function table(root, headers, rows) {
  if (!rows.length) { root.textContent = "No records are available for this model."; return; }
  const t = el("table"), h = t.createTHead().insertRow();
  for (const name of headers) { const th = el("th", name); th.scope = "col"; h.append(th); }
  const body = t.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.append(el("td", value ?? "—"));
  }
  root.replaceChildren(t);
}

function facts(root, records, limit = 20) {
  if (!records?.length) return;
  const columns = [...new Set(records.flatMap((r) => Object.keys(r)))].slice(0, 9);
  const scalar = (v) => typeof v === "number" ? num(v) : v == null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
  table(root, columns.map((c) => c.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2")), records.slice(0, limit).map((r) => columns.map((c) =>
    c === "weight" && Number.isFinite(r[c]) ? pct(r[c]) : c === "marketValue" && Number.isFinite(r[c]) ? money(r[c]) : scalar(r[c]))));
}

async function renderChart() {
  const key = select.value;
  if (!key || !window.Chart) return;
  const version = ++chartVersion;
  const canvas = $("model-chart");
  try {
    const response = await fetch(csv(key));
    if (!response.ok) throw new Error("The selected chart series is unavailable.");
    const [header, ...body] = (await response.text()).trimEnd().split(/\r?\n/);
    if (version !== chartVersion) return;
    const columns = header.split(",");
    const isReturn = columns[1] === "return";
    const continuous = key === "generated-forward" || key === "legacy-entry-equity";
    let equity = 10000;
    const rows = body.map((line) => {
      const [date, raw, phase] = line.split(",");
      const value = Number(raw);
      if (isReturn) equity *= 1 + value;
      return [date, isReturn ? equity : value, isReturn ? value : null, phase || ""];
    });
    const label = isReturn ? "Backtest equity from $10,000" : key === "generated-equity" ? "Simulated backtest equity"
      : continuous ? "Continuous paper equity" : "Recorded equity";
    const trackingIndex = continuous ? rows.findIndex((row) => row[3] === "forward-paper") : -1;
    const data = { labels: rows.map((r) => r[3] === "opening" ? `${r[0]} opening` : r[0]), paperTrackingIndex: trackingIndex,
      datasets: [{ label,
      data: rows.map((r) => r[1]), borderColor: "#77ddbd", pointRadius: rows.length === 1 ? 4 : 0, borderWidth: 2,
      segment: { borderDash: (ctx) => ["holdout", "reconstructed"].includes(rows[ctx.p1DataIndex]?.[3]) ? [5, 4] : undefined } }] };
    if (chart && chartKey === key) {
      chart.data = data;
      chart.update("none");
    } else {
      chart?.destroy();
      chart = new window.Chart(canvas, { type: "line", data, plugins: continuous ? [trackingMarker] : [],
        options: { responsive: true, maintainAspectRatio: false, layout: { padding: { top: continuous ? 12 : 0 } },
        scales: { x: { ticks: { maxTicksLimit: 7 } }, y: { ticks: { callback: (v) => money(v) } } } } });
      chartKey = key;
    }
    const phaseNote = $("model-chart-phase");
    phaseNote.hidden = !continuous;
    const dashed = rows.some((row) => row[3] === "reconstructed") ? " Dashed equity is reconstructed." : "";
    phaseNote.textContent = trackingIndex >= 0 ? `The first prospectively tracked close was ${rows[trackingIndex][0]}.${dashed}` :
      "The historical equity is reconstructed. The chart marks the first close after live paper tracking begins.";
    chartCsv(canvas, `paper-${family}-${id}-${key}-chart`, () => isReturn
      ? [["date", "equity", "return", "evaluation"], rows]
      : continuous ? [["date", "equity", "phase"], rows.map(([date, amount, , phase]) => [date, amount, phase])]
        : [["date", "equity"], rows.map((r) => r.slice(0, 2))], { anchor: canvas.parentElement, empty: !rows.length });
    $("model-error").textContent = "";
  } catch (error) {
    if (version === chartVersion) $("model-error").textContent = error.message;
  }
}

let probabilityView, probabilityFetchedAt = 0;
async function renderProbabilities(model) {
  if (!probabilityView || Date.now() - probabilityFetchedAt > 60_000) {
    probabilityFetchedAt = Date.now();
    probabilityView = Promise.all(["", "?asset=spot"].map((query) =>
      fetch("/api/research/probabilities" + query).then((r) => r.ok ? r.json() : null).catch(() => null)));
  }
  const [listed, spot] = await probabilityView;
  const caption = $("model-probability-date"), list = $("model-probabilities");
  const holdings = model.positions || [];
  const spotFamily = ["crypto", "intraday"].includes(model.family);
  const spotSymbols = new Set([model.settings?.coins, model.settings?.coin,
    ...holdings.filter((position) => spotFamily || position.assetType === "CRYPTO").map((position) => position.ticker)]
    .flat().filter((value) => typeof value === "string").map((value) => value.toUpperCase()));
  const symbols = new Set([model.settings?.tickers, model.settings?.symbols, [...spotSymbols],
    ...holdings.map((position) => position.ticker)].flat().filter((value) => typeof value === "string")
    .map((value) => value.toUpperCase()).slice(0, 60));
  caption.textContent = "Estimated chance of a positive 20-session return. Spot crypto uses UTC calendar days.";
  list.replaceChildren(...[...symbols].flatMap((symbol) => {
    const isSpot = spotFamily || spotSymbols.has(symbol), snapshot = isSpot ? spot : listed;
    const entry = snapshot?.tickers?.[symbol], value = entry?.ret_20_0p0;
    return [el("dt", symbol + (isSpot ? " · Spot" : "")), el("dd", Number.isFinite(value) ?
      pct(value) + " · " + entry.date + (entry.coverage === "expanded_universe" ? " · expanded coverage" : "") : "No forecast")];
  }));
  if (!symbols.size) list.append(el("dd", "No current positions or configured symbols to show."));
}

function render(model, firstLoad) {
  $("model-name").textContent = model.name;
  document.title = `${model.name} · Trading Model`;
  const asOf = model.asOf?.includes("T") ? new Date(model.asOf).toLocaleString() : model.asOf;
  const generated = model.family === "generated";
  const continuousPaper = generated || model.paperFundedOn != null;
  const created = model.createdAt && new Date(model.createdAt).toLocaleDateString();
  $("model-meta").textContent = [`${generated ? "Generated strategy" : "Paper account"} #${model.id}`, model.status,
    created && `Created ${created}`, asOf && `Through ${asOf}`].filter(Boolean).join(" · ");
  const metrics = continuousPaper ? [
    ["Paper equity", money(model.equity)], ["Cumulative paper return", pct(model.cumulativePaperReturn)],
    ["Simulated funding date", model.paperFundedOn ?? "—"], ["Prospective tracking", model.firstForward ?? "Awaiting first close",
      !model.firstForward && model.paperInception ? `Eligible from ${model.paperInception}` : null],
  ] : [
    ["Daily return", pct(model.dailyReturn), model.dailyDate], ["Forward return", pct(model.forwardReturn)],
    ["Backtest return", pct(model.backtestReturn), model.backtestLabel], ["Equity", money(model.equity)],
  ];
  if (Number.isFinite(model.backtestCagr) || model.backtestCagrNote) {
    metrics.push(["Backtest CAGR", pct(model.backtestCagr), model.backtestCagrNote ?? model.backtestLabel]);
  }
  if (model.family === "dynamic" || model.rotating) metrics.unshift(["Today's return", pct(model.intradayReturn), asOf]);
  $("model-metrics").replaceChildren(...metrics.map(([label, text, date]) => {
    const card = el("div"); card.className = "card";
    const title = el("div", label); title.className = "label";
    const n = el("div", text); n.className = "value";
    card.append(title, n);
    if (date) { const small = el("small", date); small.className = "muted"; card.append(small); }
    return card;
  }));
  const comparison = model.comparison;
  const paceNote = $("model-paper-pace");
  paceNote.hidden = !comparison;
  if (comparison) {
    const { sessions, expectedEquity, gap } = comparison;
    const difference = Math.abs(gap) < .005 ? "level with" : `${money(Math.abs(gap))} ${gap > 0 ? "above" : "below"}`;
    paceNote.textContent = `After ${sessions} paper ${sessions === 1 ? "session" : "sessions"}, equity is ${difference} the ${money(expectedEquity)} implied by the historical backtest’s growth rate.`;
  }
  $("model-rules").replaceChildren(...model.rules.map((r) => el("li", r)));
  const evidence = model.evidenceManifest;
  const phases = { development: "Development", validation: "Validation", holdout: "Holdout", retrospective: "Retrospective", "forward-paper": "Forward paper" };
  const periods = evidence.samples.map((p) => [p.label, phases[p.phase], p.start, p.end, p.observations, pct(p.totalReturn), num(p.sharpe), pct(p.maxDrawdown)]);
  for (const [key, label] of [["tsmom_baseline", "Trend baseline holdout"], ["spy", "SPY holdout"]]) {
    const b = model.benchmarks?.[key]?.holdout;
    if (b) periods.push([label, "Holdout benchmark", b.start, b.end, b.sessions, pct(b.totalReturn), num(b.sharpe), pct(b.maxDrawdown)]);
  }
  table($("model-periods"), ["Sample", "Phase", "Start", "End", "Observations", "Return", "Sharpe", "Drawdown"], periods);
  $("model-manifest-download").href = `${api}/evidence.json`;
  const assumption = (value) => typeof value === "number" ? pct(value) : value?.perSide != null ? `${pct(value.perSide)} per side` : value;
  $("model-manifest").replaceChildren(...[
    ["Evidence source", evidence.report.source], ["Source data", evidence.data.source], ["Source data through", evidence.data.through],
    ["Data availability", evidence.data.availability], ["Selection cutoff", evidence.selection.cutoff],
    ["Configurations tested", evidence.selection.configurationsTested], ["Recorded holdout looks", evidence.selection.recordedHoldoutLooks],
    ["Costs", assumption(evidence.execution.costs)], ["Slippage", assumption(evidence.execution.slippage)],
    ["Financing", assumption(evidence.execution.financing)], ["Fill timing", evidence.execution.fillTiming],
    ["Starting capital", evidence.capital.startingEquity == null ? null : money(evidence.capital.startingEquity)],
    ["Annual turnover", evidence.metrics.annualTurnover == null ? null : pct(evidence.metrics.annualTurnover)],
    ["Ledger coverage", evidence.capital.accounting], ["Code revision", evidence.report.codeRevision],
    ["Input version", evidence.report.dataVersion],
  ].flatMap(([label, value]) => [el("dt", label), el("dd", value ?? "Unrecorded")]));
  $("model-downloads").replaceChildren(...model.downloads.map((d) => {
    const li = el("li"); const a = el("a", d.label); a.href = csv(d.key); a.download = ""; li.append(a); return li;
  }));
  if (model.hasPriorPaperLedger) {
    const item = el("li"), link = el("a", "Download prior paper ledgers");
    link.href = generated ? `/api/paper/generated/${encodeURIComponent(id)}/prior-ledgers.json` : `${api}/prior-ledger.json`;
    link.download = "";
    item.append(link);
    $("model-downloads").append(item);
  }
  $("model-evidence").replaceChildren(...model.evidence.flatMap(({ label, value }) => [el("dt", label),
    el("dd", typeof value === "number" ? num(value) : String(value))]));
  void renderProbabilities(model);
  $("model-config").textContent = JSON.stringify(model.settings ?? {}, null, 2);
  if (model.accounting) {
    const a = model.accounting;
    $("model-cash").textContent = `${money(a.cash)} cash + ${money(a.markedValue)} marked positions = ${money(a.equity)} simulated equity. Started with ${money(a.initialEquity)}.`;
    $("model-trade-summary").textContent = `${a.fillCount} simulated ${a.fillCount === 1 ? "fill" : "fills"} through ${a.asOf}. Fill prices include modeled execution costs.`;
    if (Number.isFinite(a.realized)) $("model-trade-summary").append(` Realized P&L ${money(a.realized)}. Unrealized P&L ${money(a.unrealized)}. Net cash adjustments ${money(a.cashAdjustments)}.`);
    if (model.accountingNotice) $("model-trade-summary").append(` ${model.accountingNotice}`);
  } else {
    $("model-cash").textContent = Number.isFinite(model.cash) ? `Reported cash ${money(model.cash)}` : "";
    $("model-trade-summary").textContent = model.accountingNotice || "";
  }
  if (model.positions?.length) facts($("model-positions"), model.positions);
  else $("model-positions").textContent = Array.isArray(model.positions) ? "No open positions." : model.accountingNotice || "A position snapshot is unavailable.";
  if (model.accounting && model.trades?.length) {
    const crypto = model.family === "intraday";
    const fills = model.trades.slice(0, 60).map((t) => [crypto ? new Date(t.fill_date).toLocaleString() :
      t.fill_date?.includes(" ") ? t.fill_date : t.fill_date?.slice(0, 10),
      t.ticker, t.action, num(Math.abs(t.shares)), money(t.fill_price), t.reason?.replaceAll("_", " "),
      ...(continuousPaper ? [t.phase === "reconstructed" ? "Reconstructed" : "Prospective"] : [])]);
    table($("model-trades"), [crypto ? "Fill time" : "Fill date", "Ticker", "Side", crypto ? "Quantity" : "Shares", "Effective price", "Reason",
      ...(continuousPaper ? ["Source"] : [])], fills);
    if (model.trades.length > fills.length) $("model-trade-summary").append(" Showing the latest 60. The trading history CSV includes all fills.");
  } else if (model.trades?.length) facts($("model-trades"), model.trades, 60);
  else $("model-trades").textContent = Array.isArray(model.trades) ? "No recorded fills yet." : "The fill record is unavailable.";
  const hasFacts = model.facts?.length || (model.recent?.length && !model.trades?.length);
  $("model-facts-section").hidden = !hasFacts;
  facts($("model-facts"), model.facts);
  if (!model.trades?.length) facts($("model-activity"), model.recent);
  document.querySelector(".model-grid").hidden = false;
  if (firstLoad) mountBrief($("model-brief"), { kind: "model", family, id: model.id }, model.name);
  const series = model.downloads.filter((s) => ["stock-forward", "active-equity", "options-equity", "crypto-forward", "intraday-equity", "intraday-replay", "crypto-candidate-replay",
    "stock-backtest", "orb-backtest", "crypto-backtest", "dollar-forward", "dollar-backtest", "wizard-equity", "wizard-forward",
    "generated-equity", "generated-forward", "legacy-entry-equity", "dynamic-equity"].includes(s.key));
  const selected = select.value;
  if (series.length !== select.options.length || series.some(({ key }, i) => select.options[i].value !== key)) {
    select.replaceChildren(...series.map(({ key, label }) => new Option(label, key)));
    if (series.some(({ key }) => key === selected)) select.value = selected;
  }
  const primary = generated ? "generated-forward" : "legacy-entry-equity";
  if (continuousPaper && !pickedSeries && series.some(({ key }) => key === primary)) select.value = primary;
  $("model-chart-controls").hidden = !series.length;
  if (series.length && (select.value !== chartKey || /forward|legacy-entry-equity|intraday-equity|active-equity|options-equity|dynamic-equity/.test(select.value))) void renderChart();
}

select.addEventListener("change", () => { pickedSeries = true; void renderChart(); });
async function refreshModel() {
  if (loading || document.hidden) return;
  loading = true;
  try {
    const response = await fetch(api, { cache: "no-store" });
    const snapshot = await response.text();
    if (!response.ok) throw new Error(JSON.parse(snapshot).error || "The model could not be loaded.");
    if (snapshot !== lastSnapshot) {
      render(JSON.parse(snapshot), lastSnapshot == null);
      lastSnapshot = snapshot;
    }
    $("model-refresh-error").textContent = "";
  } catch (error) {
    if (lastSnapshot == null) $("model-name").textContent = "Paper model unavailable";
    $("model-refresh-error").textContent = error.message;
  } finally {
    loading = false;
  }
}
if (!family || !/^\d+$/.test(id)) {
  $("model-name").textContent = "Paper model unavailable";
  $("model-refresh-error").textContent = "Choose a model from the leaderboard.";
} else {
  void refreshModel();
  setInterval(refreshModel, 5000);
  document.addEventListener("visibilitychange", refreshModel);
}
