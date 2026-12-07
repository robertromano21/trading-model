import { listBacktestRuns, readBacktestRun, saveBacktestRun, setBacktestPin } from "./db.js";
import { describeAdxFilters } from "./adx-summary.js";
import { chartJsCsv } from "./chart-csv.js";

const node = (id) => document.getElementById(id);
const number = new Intl.NumberFormat();
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const fillPrice = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const shares = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const ratio = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const PAGE_SIZE = 25;
const ADX_STRATEGY = "adx_summary";
const PERIODS = [["training", "Training"], ["test", "Test"]];
const COLORS = ["#80e7bd", "#e8b675", "#95b9ff", "#e8a1cd", "#aacd75", "#bdadfc", "#f99780"];
const METRICS = [
  ["finalEquity", "Final equity", currency], ["totalReturnPct", "Total return", percent],
  ["benchmarkReturnPct", "Buy & hold return", percent], ["cagrPct", "Annualized return", percent],
  ["maxDrawdownPct", "Max drawdown", percent], ["sharpeRatio", "Sharpe", ratio],
  ["winRatePct", "Win rate", percent], ["totalTrades", "Closed trades", number],
  ["openPositions", "Open positions at end", number],
  ["totalFeesPaid", "Fees paid", currency], ["dividendIncome", "Dividend income", currency],
];
const ADX_METRICS = [
  ["totalReturnPct", "Return on entry value", percent], ["meanClosedReturnPct", "Average closed return", percent],
  ["totalPnl", "Total P&L", currency], ["totalInvested", "Total entry value", currency],
  ["benchmarkReturnPct", "SPY buy & hold", percent], ["winRatePct", "Win rate", percent],
  ["totalTrades", "Closed positions", number], ["openPositions", "Open positions at end", number],
];
let chartPromise;

function chartLibrary() {
  if (!chartPromise) {
    chartPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/assets/chart.umd.js";
      script.onload = () => window.Chart ? resolve(window.Chart) : reject(new Error("Chart.js is unavailable."));
      script.onerror = () => reject(new Error("The chart library could not be loaded."));
      document.head.append(script);
    }).catch((error) => {
      chartPromise = undefined;
      throw error;
    });
  }
  return chartPromise;
}

function tableCell(text, tag = "td") {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function display(value, formatter) {
  if (!Number.isFinite(value)) return "—";
  return formatter.format(formatter === percent ? value / 100 : value);
}

function inputFields(container, definitions, prefix) {
  container.replaceChildren(...Object.entries(definitions).map(([key, field]) => {
    const group = document.createElement("div");
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.id = `bt-${prefix}-${key}`;
    input.name = key;
    input.type = "number";
    input.value = field.default;
    input.min = field.min;
    input.max = field.max;
    input.step = field.type === "integer" ? "1" : "any";
    input.inputMode = field.type === "integer" ? "numeric" : "decimal";
    input.required = true;
    label.htmlFor = input.id;
    label.textContent = field.label;
    group.append(label, input);
    return group;
  }));
}

function fieldValues(container) {
  return Object.fromEntries([...container.querySelectorAll("input:not(:disabled)")]
    .map((input) => [input.name, input.valueAsNumber]));
}

function runName(run) {
  return run.label || run.strategyName;
}

function returnBasis(run) {
  if (run.scanner) return `${currency.format(run.positionAmount)} per entry · Dashboard Model fills`;
  if (run.positionAmount) return `${currency.format(run.positionAmount)} per entry · Next-open exits`;
  if (run.costModel && run.includeDividends) return "Cached cash dividends included where available";
  return run.includeDividends ? "Cash dividends included" : "Split-adjusted price return";
}

function holdingPeriodLabel(run) {
  const hold = run.params?.holdSessions ?? 7;
  return `${number.format(hold)} ${hold === 1 ? "session" : "sessions"}`;
}

function universeName(run) {
  if (run.mode === "sp500") return "S&P 500";
  if (run.costModel && !run.tickers.length) return "Strategy universe";
  if (!run.tickers.length) return Number.isFinite(run.symbolCount)
    ? `All saved tickers (${number.format(run.symbolCount)})` : "All saved tickers";
  return run.tickers.length <= 4 ? run.tickers.join(", ") :
    `${run.tickers.slice(0, 3).join(", ")} +${run.tickers.length - 3}`;
}

function renderMetricTable(table, reports, headings, fields) {
  table.replaceChildren();
  const head = table.createTHead().insertRow();
  for (const title of ["Metric", ...headings]) {
    const header = tableCell(title, "th");
    header.scope = "col";
    head.append(header);
  }
  const body = table.createTBody();
  for (const [label, valueFor] of fields) {
    const row = body.insertRow();
    const heading = tableCell(label, "th");
    heading.scope = "row";
    row.append(heading, ...reports.map(report => tableCell(valueFor(report))));
  }
}

function dataset(label, values, color, dashed = false) {
  return { label, data: values, borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 0,
    pointHoverRadius: 3, spanGaps: true, borderDash: dashed ? [5, 4] : [] };
}

function chartOptions(formatValue) {
  const axes = { ticks: { color: "#a9bac6", maxTicksLimit: 7 }, grid: { color: "#2b3b47" } };
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: "index", intersect: false },
    scales: { x: { ...axes, ticks: { ...axes.ticks, maxRotation: 0 } },
      y: { ...axes, ticks: { ...axes.ticks, callback: formatValue } } },
    plugins: { legend: { labels: { color: "#edf4f7", boxWidth: 14 } },
      tooltip: { callbacks: { label: (item) => `${item.dataset.label} · ${formatValue(item.parsed.y)}` } } },
  };
}

export function createBacktester(api, readAdxFilters) {
  const form = node("bt-form");
  const mode = node("bt-mode");
  const all = node("bt-all");
  const search = node("bt-search");
  const picker = node("bt-ticker");
  const starting = node("bt-start");
  const ending = node("bt-end");
  const testStart = node("bt-test-start");
  const strategySelect = node("bt-strategy");
  const periodSelect = node("bt-period");
  const takeProfit = node("bt-adx-take-profit");
  const stopLoss = node("bt-adx-stop-loss");
  const parameterFields = node("bt-parameters");
  const costFields = node("bt-costs");
  const dividends = node("bt-dividends");
  const status = node("bt-status");
  const selected = new Set();
  const chartVersions = new Map();
  const charts = new Map();
  let registry;
  let universe;
  let coverage = new Map();
  let pick = "NVDA";
  let busy = false;
  let syncing = false;
  let currentRun;
  let currentPeriod;
  let tradePage = 0;
  let saved = [];
  let comparisonVersion = 0;
  let opening;
  let savedLoaded = false;
  let coverageError = "";
  let strategyError = "";
  let selectAdxOnLoad = false;

  function notify(message) {
    status.textContent = message;
  }

  function errorMessage(error) {
    notify(error.message);
    console.error("Backtester", error.message);
  }

  function chosenTickers() {
    const design = strategyChoice()?.savedDesign;
    if (design) return design.tickers;
    if (mode.value === "single") return picker.value ? [picker.value] : [];
    return mode.value === "portfolio" && !all.checked ? [...selected] : [];
  }

  function strategyChoice() {
    return registry?.strategies.find(({ id }) => id === strategySelect.value);
  }

  function renderPicker() {
    const query = search.value.trim().toUpperCase();
    const rows = universe?.tickers ?? [];
    const matches = rows.filter(({ ticker }) => ticker.includes(query));
    const options = matches.slice(0, 50);
    if (query) {
      const exact = coverage.get(query);
      if (exact && !options.includes(exact)) options.unshift(exact);
    } else if (coverage.has(pick) && !options.includes(coverage.get(pick))) {
      options.unshift(coverage.get(pick));
    }
    picker.replaceChildren(...(options.length ? options.map(({ ticker }) => new Option(ticker, ticker)) :
      [new Option(universe ? "No matching tickers" : coverageError ? "Tickers unavailable" : "Loading tickers…", "")]));
    picker.value = options.some(({ ticker }) => ticker === pick) ? pick : options[0]?.ticker ?? "";
    pick = picker.value;
    refreshForm();
  }

  function refreshForm() {
    const adx = strategySelect.value === ADX_STRATEGY;
    const { native, scanner, savedDesign } = strategyChoice() ?? {};
    const fixedEntry = adx || scanner;
    if (adx) mode.value = "sp500";
    if (savedDesign) mode.value = "portfolio";
    mode.disabled = adx || Boolean(savedDesign);
    const sp500 = mode.value === "sp500";
    const portfolio = mode.value === "portfolio";
    const wholeMarket = portfolio && all.checked;
    node("bt-all-field").hidden = !portfolio || Boolean(savedDesign);
    node("bt-all-label").textContent = native ? "Use the strategy universe" : "Use every saved ticker";
    node("bt-picker").hidden = wholeMarket || sp500 || Boolean(savedDesign);
    picker.disabled = !universe;
    node("bt-add").hidden = !portfolio;
    node("bt-add").disabled = !picker.value || selected.has(picker.value);
    node("bt-selected").hidden = !portfolio || wholeMarket || !selected.size || Boolean(savedDesign);
    for (const input of costFields.querySelectorAll("input")) {
      input.parentElement.hidden = native ? input.name !== "initialCapital"
        : input.name === "maxPositions" && !portfolio && !sp500;
      input.disabled = fixedEntry || Boolean(savedDesign) || input.parentElement.hidden;
    }
    node("bt-portfolio-costs").hidden = fixedEntry || Boolean(savedDesign);
    node("bt-costs-title").textContent = native ? "Starting capital and execution" : "Capital, costs, and stop loss";
    node("bt-costs-help").textContent = native ? "Uses the strategy’s position rules and the Schwab stock cost model."
      : "A stop loss of 0% leaves the stop off.";
    node("bt-portfolio-dividends").hidden = fixedEntry || Boolean(savedDesign);
    node("bt-adx-limits").hidden = !adx;
    takeProfit.disabled = stopLoss.disabled = !adx;
    const chips = [...selected].map((ticker) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.textContent = `${ticker} ×`;
      chip.setAttribute("aria-label", `Remove ${ticker}`);
      chip.addEventListener("click", () => { selected.delete(ticker); refreshForm(); });
      return chip;
    });
    node("bt-selected").replaceChildren(...chips);
    const chosen = chosenTickers().map((ticker) => coverage.get(ticker)).filter(Boolean);
    const savedPrices = universe?.prices;
    let description = coverageError || (universe ? "Select a saved ticker." : "Reading SQLite coverage…");
    if (savedDesign) {
      description = `Saved design · ${savedDesign.tickers.join(", ") || "Strategy universe"} · ${currency.format(savedDesign.equity)} starting capital`;
    } else if (sp500 && universe) {
      description = "S&P 500 constituents from the saved membership snapshot.";
    } else if (wholeMarket) {
      description = native ? "Uses the strategy’s configured universe." :
        `${number.format(universe?.tickers.length ?? 0)} saved tickers · ${number.format(savedPrices?.sessions ?? 0)} market sessions`;
    } else if (chosen.length === 1) {
      const item = chosen[0];
      description = `${item.ticker} · ${number.format(item.bars)} sessions · ${item.firstDate} to ${item.lastDate}`;
      if (item.missingMarketSessions) description += ` · ${number.format(item.missingMarketSessions)} gaps`;
    } else if (chosen.length) {
      const fewest = Math.min(...chosen.map((item) => item.bars));
      const most = Math.max(...chosen.map((item) => item.bars));
      const gaps = chosen.filter((item) => item.missingMarketSessions > 0).length;
      description = `${number.format(chosen.length)} tickers · ${number.format(fewest)}–${number.format(most)} sessions per ticker`;
      if (gaps) description += ` · ${number.format(gaps)} with saved-session gaps`;
    }
    node("bt-coverage").textContent = description;

    testStart.required = adx;
    ending.max = savedDesign?.maxEnd ?? "";
    const validRange = starting.value && ending.value && starting.value < ending.value && ending.validity.valid;
    const validSplit = !testStart.value || (starting.value < testStart.value && testStart.value < ending.value);
    node("bt-split-help").textContent = !validSplit ? "Choose a test start date between the start and end dates."
      : adx ? "Training ends before the test starts. Both periods use the same entry and exit rules."
      : "Training ends before the test starts. Leave blank for a single period.";
    node("bt-adx-filters").hidden = !adx;
    if (adx) {
      const rules = describeAdxFilters(readAdxFilters());
      node("bt-adx-rules").replaceChildren(...(rules.length ? rules : ["No active filters. Every S&P 500 constituent can qualify."])
        .map(rule => tableCell(rule, "li")));
    }

    const cached = universe?.dividends;
    const marketWide = portfolio || sp500;
    const priceFirst = marketWide ? savedPrices?.firstDate : chosen[0]?.firstDate;
    // The engine uses saved pre-start history for the strategy warm-up.
    const priceLast = [ending.value, marketWide ? savedPrices?.lastDate : chosen[0]?.lastDate].filter(Boolean).sort()[0];
    const dividendsReady = cached && priceFirst && priceLast && cached.firstDate <= priceFirst && cached.lastDate >= priceLast;
    dividends.disabled = fixedEntry || Boolean(savedDesign) || !dividendsReady;
    const selectedDistributions = (wholeMarket ? universe?.tickers ?? [] : chosen)
      .reduce((total, entry) => total + entry.unsupportedDividends, 0);
    node("bt-dividend-status").textContent = !universe ? "" : !cached ? "Price returns · dividend history unavailable."
      : dividendsReady ? `Dividend coverage · ${cached.firstDate} to ${cached.lastDate}`
          + (selectedDistributions ? ` · ${number.format(selectedDistributions)} records lack a usable USD amount` : "")
      : `Dividend cache ${cached.firstDate} to ${cached.lastDate} · selected prices or warm-up extend beyond coverage.`;
    node("bt-sync").hidden = !universe?.dividendSyncAvailable;
    node("bt-sync").disabled = syncing || busy;
    node("bt-sync").textContent = syncing ? "Syncing dividends…" : "Sync dividends";
    node("bt-submit").disabled = !registry || !universe || busy || syncing ||
      (!chosen.length && !wholeMarket && (!sp500 || !savedPrices?.sessions) && !savedDesign) ||
      !validRange || !validSplit || (adx && !testStart.value);
    node("bt-submit").textContent = busy ? "Running…" : "Run backtest";
    strategySelect.disabled = !registry;
    node("bt-strategy-status").textContent = strategyError;
    node("bt-retry").hidden = !strategyError && !coverageError;
  }

  async function refreshUniverse() {
    universe = await api("/api/universe");
    coverage = new Map(universe.tickers.map((entry) => [entry.ticker, entry]));
    if (!starting.value) starting.value = universe.prices.firstDate ?? "";
    if (!ending.value) ending.value = universe.prices.lastDate ?? "";
    suggestSplit();
    renderPicker();
  }

  function suggestSplit() {
    if (strategySelect.value !== ADX_STRATEGY || testStart.value) return;
    const days = (universe?.marketDates ?? []).filter(day => starting.value <= day && day <= ending.value);
    if (days.length >= 4) testStart.value = days[Math.min(days.length - 2, Math.floor(days.length * 0.8))];
  }

  function renderParameters() {
    const choice = strategyChoice();
    if (choice) inputFields(parameterFields, choice.parameters, "param");
    if (choice?.savedDesign) {
      const { start, end, maxEnd } = choice.savedDesign;
      if (start) starting.value = start;
      ending.value = [end || maxEnd, maxEnd].sort()[0];
      testStart.value = "";
    }
    suggestSplit();
    refreshForm();
  }

  function selectAdxStrategy() {
    if (!registry) {
      selectAdxOnLoad = true;
      return;
    }
    if (strategySelect.value !== ADX_STRATEGY) {
      strategySelect.value = ADX_STRATEGY;
      renderParameters();
    }
  }

  async function renderChart(id, labels, datasets, formatter) {
    const version = (chartVersions.get(id) || 0) + 1;
    chartVersions.set(id, version);
    try {
      const Chart = await chartLibrary();
      if (version !== chartVersions.get(id)) return;
      charts.get(id)?.destroy();
      const chart = new Chart(node(id), { type: "line", data: { labels, datasets }, options: chartOptions(formatter) });
      charts.set(id, chart);
      chartJsCsv(chart, id === "bt-equity" ? "backtest-equity" : "backtest-comparison", { anchor: node(id).parentElement });
    } catch (error) {
      if (version !== chartVersions.get(id)) return;
      node("bt-chart-status").hidden = false;
      node("bt-chart-status").textContent = error.message;
      console.error("Backtest chart", error.message);
    }
  }

  function renderTrades() {
    const trades = currentPeriod.trades;
    const open = currentPeriod.openPositions ?? [];
    const positionCount = open.length + trades.length;
    const start = tradePage * PAGE_SIZE;
    const end = start + PAGE_SIZE;
    const page = [...open.slice(start, end), ...trades.slice(Math.max(0, start - open.length), Math.max(0, end - open.length))];
    node("bt-trades").replaceChildren(...page.map((trade) => {
      const row = document.createElement("tr");
      const ticker = trade.side ? `${trade.ticker} · ${trade.side}` : trade.ticker;
      row.append(...[ticker, trade.entryDate, fillPrice.format(trade.entryPrice), display(trade.units, shares),
        trade.scheduledExitDate ?? "—", trade.exitSignalDate ?? "—", trade.exitDate ?? trade.priceDate,
        fillPrice.format(trade.exitPrice ?? trade.markPrice),
        currency.format(trade.pnl), display(trade.pnlPct, percent),
        trade.reason ? `Closed · ${trade.reason}` : trade.pendingExitDate ? `Awaiting ${trade.pendingExitDate} open` : "Open at period end"]
        .map(value => tableCell(value)));
      return row;
    }));
    const openCount = currentPeriod.metrics.openPositions;
    const openDetails = !currentPeriod.openPositions && openCount ? " (count from saved run)" : "";
    node("bt-trade-summary").textContent = `${number.format(trades.length)} closed · ${number.format(openCount)} open at the end${openDetails}`;
    node("bt-trade-prev").disabled = tradePage <= 0;
    node("bt-trade-next").disabled = end >= positionCount;
    node("bt-trade-page").textContent = positionCount ? `${start + 1}–${start + page.length} of ${number.format(positionCount)}` : "";
  }

  function renderRun(run) {
    currentRun = run;
    node("bt-result-summary").textContent = `${runName(run)} · ${universeName(run)} · ${run.firstDate} to ${run.lastDate} · ${returnBasis(run)}`;
    const filters = node("bt-result-filters");
    filters.hidden = !run.adxFilters;
    if (run.adxFilters) {
      const rules = describeAdxFilters(run.adxFilters);
      rules.push(`Holding period ${holdingPeriodLabel(run)}`);
      const { takeProfitPct = 0, stopLossPct = 0 } = run.exitLimits ?? {};
      if (takeProfitPct) rules.push(`Take profit +${takeProfitPct}%`);
      if (stopLossPct) rules.push(`Stop loss −${stopLossPct}%`);
      filters.textContent = rules.join(" · ") || "All S&P 500 constituents can qualify.";
    }
    node("bt-result").hidden = false;
    node("bt-split-result").hidden = !run.training;
    node("bt-split-method").hidden = !run.training;
    node("bt-adx-method").hidden = !run.adxFilters;
    node("bt-portfolio-method").hidden = Boolean(run.positionAmount || run.costModel);
    node("bt-native-method").hidden = !run.costModel;
    node("bt-scanner-method").hidden = !run.scanner;
    if (run.training) {
      periodSelect.value = "training";
      renderMetricTable(node("bt-split-table"), PERIODS.map(([key]) => run[key]), PERIODS.map(([, title]) => title), [
        ["Trading dates", period => `${period.firstDate} to ${period.lastDate}`],
        ["Sessions", period => number.format((period.returnCurve ?? period.equityCurve).length)],
        ["Symbols with usable prices", period => number.format(period.symbolCount)],
        ...(run.positionAmount ? ADX_METRICS : METRICS)
          .map(([key, label, formatter]) => [label, period => display(period.metrics[key], formatter)]),
      ]);
    }
    renderPeriod();
  }

  function renderPeriod() {
    const run = currentRun;
    const period = currentPeriod = run.training ? run[periodSelect.value] : run;
    tradePage = 0;
    node("bt-chart-status").hidden = true;
    node("bt-metrics").replaceChildren(...(period.returnCurve ? ADX_METRICS : METRICS).map(([key, label, formatter]) => {
      const group = document.createElement("div");
      const term = document.createElement("dt");
      const value = document.createElement("dd");
      term.textContent = label;
      value.textContent = display(period.metrics[key], formatter);
      group.append(term, value);
      return group;
    }));
    const notices = [...period.warnings];
    if (run.membershipAsOf) notices.push(`S&P 500 membership uses the ${run.membershipAsOf} snapshot throughout.`);
    if (run.notes) notices.push(run.notes);
    node("bt-warnings").replaceChildren(...notices.map((notice) => tableCell(notice, "li")));
    node("bt-warnings").hidden = !notices.length;
    renderTrades();
    if (period.returnCurve) {
      const curve = period.returnCurve;
      node("bt-equity").setAttribute("aria-label", "Cumulative marked profit or loss");
      void renderChart("bt-equity", curve.map(({ date }) => date), [dataset("Cumulative P&L", curve.map(({ pnl }) => pnl), COLORS[0])],
        value => currency.format(value));
      return;
    }
    node("bt-equity").setAttribute("aria-label", "Strategy equity and buy-and-hold benchmark");
    const curves = [dataset("Strategy equity", period.equityCurve.map(({ equity }) => equity), COLORS[0])];
    if (period.equityCurve.some(({ benchmark }) => benchmark !== null)) {
      curves.push(dataset(`${run.benchmark} buy & hold`, period.equityCurve.map(({ benchmark }) => benchmark), COLORS[1], true));
    }
    void renderChart("bt-equity", period.equityCurve.map(({ date }) => date), curves, (value) => currency.format(value));
  }

  async function renderComparison() {
    const version = ++comparisonVersion;
    const pins = saved.filter(({ pinned }) => pinned);
    node("bt-comparison").hidden = !pins.length;
    if (!pins.length) return;
    const reports = (await Promise.all(pins.map(({ runId }) => readBacktestRun(runId)))).filter(Boolean);
    if (version !== comparisonVersion) return;
    const runs = reports.flatMap(run => run.training ? PERIODS.map(([key, title]) => ({
      ...run, ...run[key], label: `${runName(run)} · ${title}`,
    })) : [run]);
    const labels = [...new Set(runs.flatMap(run => (run.returnCurve ?? run.equityCurve).map(({ date }) => date)))].sort();
    const lines = runs.map((run, i) => {
      const byDate = new Map(run.returnCurve ? run.returnCurve.map(({ date, returnPct }) => [date, returnPct === null ? null : returnPct / 100])
        : run.equityCurve.map(({ date, equity }) => [date, equity / run.metrics.initialCapital - 1]));
      return dataset(runName(run), labels.map((date) => byDate.get(date) ?? null), COLORS[i % COLORS.length]);
    });
    void renderChart("bt-overlay", labels, lines, (value) => percent.format(value));

    const metricFields = new Map(runs.flatMap(run => (run.positionAmount ? ADX_METRICS : METRICS)
      .map(([key, label, formatter]) => [key, [key, label, formatter]])));
    renderMetricTable(node("bt-compare-table"), runs, runs.map(runName), [
      ["Strategy", (run) => run.strategyName],
      ["Universe", universeName],
      ["Return basis", (run) => run.positionAmount ? "Return on entry value" : returnBasis(run)],
      ...(runs.some(run => run.adxFilters) ? [["Holding period", run => run.adxFilters ? holdingPeriodLabel(run) : "—"]] : []),
      ["Execution costs", (run) => run.costModel ?? (run.costs ? `${run.costs.commissionPct}% + ${currency.format(run.costs.fixedFee)} + ${run.costs.slippageBps} bps` : "Price only")],
      ...[...metricFields.values()].map(([key, label, formatter]) => [key === "totalReturnPct" ? "Return" : label,
        run => display(run.metrics[key], formatter)]),
    ]);
  }

  async function renderSaved() {
    saved = await listBacktestRuns();
    node("bt-saved-empty").hidden = Boolean(saved.length);
    node("bt-saved").replaceChildren(...saved.map((run) => {
      const row = document.createElement("tr");
      const compare = document.createElement("input");
      compare.type = "checkbox";
      compare.checked = Boolean(run.pinned);
      compare.setAttribute("aria-label", `Compare ${runName(run)}`);
      compare.addEventListener("change", async () => {
        try {
          run.pinned = compare.checked;
          await setBacktestPin(run.runId, run.pinned);
          console.log("Backtest comparison selection", run.runId, run.pinned);
          await renderComparison();
        } catch (error) {
          errorMessage(error);
        }
      });
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "Open";
      open.setAttribute("aria-label", `Open ${runName(run)}`);
      open.addEventListener("click", async () => {
        try {
          const report = await readBacktestRun(run.runId);
          if (!report) throw new Error("That saved backtest is unavailable.");
          renderRun(report);
          node("bt-result-title").scrollIntoView();
          console.log("Opened saved backtest", report.runId);
        } catch (error) {
          errorMessage(error);
        }
      });
      const pinCell = tableCell("");
      pinCell.append(compare);
      const openCell = tableCell("");
      openCell.append(open);
      const name = tableCell(runName(run));
      name.title = run.notes || run.strategyName;
      const returns = run.training ? PERIODS.map(([key, title]) => `${title} ${display(run[key].metrics.totalReturnPct, percent)}`).join(" · ")
        : display(run.metrics.totalReturnPct, percent);
      row.append(pinCell, name, tableCell(universeName(run)), tableCell(`${run.firstDate} – ${run.lastDate}`),
        tableCell(returns), openCell);
      return row;
    }));
    await renderComparison();
  }

  search.addEventListener("input", renderPicker);
  picker.addEventListener("change", () => { pick = picker.value; refreshForm(); });
  mode.addEventListener("change", refreshForm);
  all.addEventListener("change", refreshForm);
  starting.addEventListener("change", refreshForm);
  ending.addEventListener("change", refreshForm);
  testStart.addEventListener("change", refreshForm);
  strategySelect.addEventListener("change", renderParameters);
  periodSelect.addEventListener("change", renderPeriod);
  node("bt-add").addEventListener("click", () => { if (picker.value) selected.add(picker.value); refreshForm(); });
  node("bt-trade-prev").addEventListener("click", () => { tradePage--; renderTrades(); });
  node("bt-trade-next").addEventListener("click", () => { tradePage++; renderTrades(); });
  node("bt-sync").addEventListener("click", async () => {
    syncing = true;
    refreshForm();
    notify("Syncing dividend history…");
    try {
      const result = await api("/api/backtest/dividends", {});
      await refreshUniverse();
      dividends.checked = !dividends.disabled;
      notify(`Saved ${number.format(result.events)} distribution records.`);
      console.log("Synced backtest dividends", result.firstDate, result.lastDate);
    } catch (error) {
      errorMessage(error);
    } finally {
      syncing = false;
      refreshForm();
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    const options = {
      mode: mode.value, tickers: chosenTickers(), strategy: strategySelect.value,
      startDate: starting.value, endDate: ending.value, testStartDate: testStart.value || null,
      includeDividends: !dividends.disabled && dividends.checked,
      params: fieldValues(parameterFields), costs: fieldValues(costFields),
    };
    if (options.strategy === ADX_STRATEGY) {
      options.adxFilters = readAdxFilters();
      options.exitLimits = { takeProfitPct: takeProfit.valueAsNumber, stopLossPct: stopLoss.valueAsNumber };
    }
    const label = node("bt-label").value.trim();
    const notes = node("bt-notes").value.trim();
    busy = true;
    refreshForm();
    notify("Running backtest. Full-market runs may take a few minutes.");
    console.log("Backtest started", options.strategy, options.mode, options.tickers.length);
    try {
      const run = { ...await api("/api/backtest", options), label, notes };
      renderRun(run);
      try {
        await saveBacktestRun(run);
        await renderSaved();
        notify("Backtest complete and saved in this browser.");
        const trades = run.training ? run.training.metrics.totalTrades + run.test.metrics.totalTrades : run.metrics.totalTrades;
        console.log("Backtest saved", run.runId, trades);
      } catch (error) {
        notify(`Backtest complete. Browser storage error · ${error.message}`);
        console.error("Could not save backtest", error.message);
      }
    } catch (error) {
      errorMessage(error);
    } finally {
      busy = false;
      refreshForm();
    }
  });

  function setupMessage(error, subject) {
    return error.status === 404
      ? "The running dashboard needs a restart to load Backtester. Restart it in PowerShell, then retry here."
      : `Could not load ${subject}. ${error.message}`;
  }

  async function loadRegistry() {
    const data = await api("/api/strategies");
    const prior = strategySelect.value;
    const groups = [["Backtester", item => !item.native && !item.scanner], ["Dashboard Model", item => item.scanner],
      ["Trading Model portfolio strategies", item => item.native && !item.savedDesign],
      ["Saved Strategy Lab designs", item => item.savedDesign]];
    strategySelect.replaceChildren(...groups.flatMap(([label, matches]) => {
      const options = data.strategies.filter(matches).map(item => new Option(item.name, item.id));
      if (!options.length) return [];
      const group = document.createElement("optgroup");
      group.label = label;
      group.append(...options);
      return [group];
    }));
    if (selectAdxOnLoad && data.strategies.some(({ id }) => id === ADX_STRATEGY)) strategySelect.value = ADX_STRATEGY;
    else if (data.strategies.some(({ id }) => id === prior)) strategySelect.value = prior;
    selectAdxOnLoad = false;
    if (!registry) inputFields(costFields, data.settings, "cost");
    const changed = !registry || strategySelect.value !== prior;
    registry = data;
    if (changed) renderParameters();
    else refreshForm();
  }

  async function open() {
    if (opening) return opening;
    opening = (async () => {
      const firstCoverage = !universe;
      strategyError = coverageError = "";
      refreshForm();
      const [catalog, prices, storage] = await Promise.allSettled([
        loadRegistry(), refreshUniverse(), savedLoaded ? undefined : renderSaved(),
      ]);
      if (catalog.status === "rejected") {
        strategyError = setupMessage(catalog.reason, "strategies");
        if (!registry) strategySelect.replaceChildren(new Option("Strategies unavailable", ""));
        console.error("Backtester strategy setup", catalog.reason.message);
      }
      if (prices.status === "rejected") {
        coverageError = setupMessage(prices.reason, "ticker coverage");
        console.error("Backtester ticker setup", prices.reason.message);
      }
      if (storage.status === "fulfilled") savedLoaded = true;
      else console.error("Backtester saved runs", storage.reason.message);
      renderPicker();
      if (prices.status === "fulfilled" && firstCoverage) dividends.checked = !dividends.disabled;
      if (!busy && !syncing) {
        notify(strategyError || coverageError || (storage.status === "rejected"
          ? "Ready. Saved runs could not be loaded from this browser." : "Ready"));
      }
    })();
    try {
      await opening;
    } finally {
      opening = undefined;
    }
  }

  node("bt-retry").addEventListener("click", open);
  return { open, selectAdxStrategy };
}
