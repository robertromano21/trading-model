import { chartCsv, chartJsCsv } from "./chart-csv.js";
import { mountBrief } from "./analyst-brief.js";
import { mountChartSearch } from "./chart-picker.js";
import { chartSetting, comparisonLabel, DAILY_WINDOWS, dateWindow, mountComparisons, mountDateFields, saveChartSetting,
  selectInput, seriesControls, transformSeries, UNIT_OPTIONS } from "./chart-series.js";

const id = (new URLSearchParams(location.search).get("id") ?? "UNRATE").toUpperCase();
const $ = (name) => document.getElementById(name);
const range = $("indicator-range");
const canvas = $("indicator-chart");
const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const et = (at, timeOnly = false) => new Date(at).toLocaleString("en-US", {
  timeZone: "America/New_York", ...(timeOnly ? {} : { month: "short", day: "numeric" }),
  hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const marketProxies = {
  DXY: ["UUP", "U.S. dollar ETF"], DTWEXBGS: ["UUP", "U.S. dollar ETF"], DTWEXBGS_YOY: ["UUP", "U.S. dollar ETF"],
  DCOILWTICO: ["USO", "Oil futures fund"], DGS2: ["SHY", "Short-term Treasury ETF price"], DGS10: ["IEF", "Intermediate Treasury ETF price"],
  VIXCLS: ["VIXY", "Short-term volatility futures ETF"],
};
const lineOptions = { maintainAspectRatio: false, responsive: true, animation: false, interaction: { mode: "index", intersect: false },
  scales: { x: { ticks: { maxTicksLimit: 8, color: "#9fb5c5" }, grid: { color: "#26333c" } },
    y: { ticks: { color: "#9fb5c5" }, grid: { color: "#26333c" } } } };
let chart, data, requestPending = false, timer;
let analystMounted = false;
const key = "macro." + id;
const primary = chartSetting(key + ".units", { units: "level" });
const dates = chartSetting(key + ".dates", {});
const axisDate = (value) => new Date(Number(value)).toISOString().slice(0, 10);

function draw() {
  if (!data) return;
  const last = data.bars.at(-1);
  const official = data.officialRelease;
  const firstPrint = official?.comparable && /^\d{4}-\d\d-\d\d$/.test(official.observationDate) &&
    (!last || official.observationDate > last.time) ? official : null;
  const others = comparisons.series();
  const first = [data.bars[0]?.time, ...others.map((item) => item.bars[0]?.time)].filter(Boolean).sort()[0];
  const through = [firstPrint?.observationDate ?? last?.time, ...others.map((item) => item.bars.at(-1)?.time)].filter(Boolean).sort().at(-1);
  const window = through ? dateWindow(first ?? through, through, range.value, dates) : null;
  const within = (p) => window && !window.invalid && p.time >= window.start && p.time <= window.end;
  const present = transformSeries(data.bars, primary, window?.start).filter(within);
  const label = primary.units && primary.units !== "level" ? UNIT_OPTIONS.find(([unit]) => unit === primary.units)?.[1] : data.unit;
  const plots = [{ label: [data.source, label].filter(Boolean).join(" · "), points: present, color: "#6ddac1", axis: "y" }];
  const showRelease = firstPrint && (!primary.units || primary.units === "level") && (!primary.frequency || primary.frequency === "native") &&
    within({ time: firstPrint.observationDate });
  if (showRelease) plots.push({ label: firstPrint.source + " release",
    points: [...present.slice(-1), { time: firstPrint.observationDate, value: firstPrint.value }], color: "#f2c14e", axis: "y", release: true });
  for (const [i, item] of others.entries()) {
    plots.push({ label: comparisonLabel(item), points: transformSeries(item.bars, item, window?.start).filter(within),
      color: item.color, axis: "comparison" + i });
  }
  const scales = { x: { ...lineOptions.scales.x, type: "linear", min: window && !window.invalid ? Date.parse(window.start) : undefined,
    max: window && !window.invalid ? Date.parse(window.end) : undefined, ticks: {
      ...lineOptions.scales.x.ticks, callback: axisDate,
    } }, y: { ...lineOptions.scales.y, title: { display: Boolean(label), text: label } } };
  for (const plot of plots.slice(1)) {
    if (plot.axis !== "y") scales[plot.axis] = { type: "linear", position: "right", ticks: { color: plot.color, maxTicksLimit: 7 },
      grid: { drawOnChartArea: false } };
  }
  const datasets = plots.map((plot) => ({ label: plot.label, data: plot.points.map(({ time, value }) => ({ x: Date.parse(time), y: value })),
    yAxisID: plot.axis, borderColor: plot.color, borderWidth: 1.75, pointRadius: plot.release || plot.points.length === 1 ? 3 : 0,
    borderDash: plot.release ? [5, 3] : [] }));
  const options = { ...lineOptions, scales, interaction: { mode: "nearest", axis: "x", intersect: false },
    plugins: { legend: { labels: { color: "#c9d4dc" } }, tooltip: { callbacks: { title: (items) => axisDate(items[0].parsed.x) } } } };
  if (chart) {
    chart.data = { datasets };
    chart.options = options;
    chart.update("none");
  } else {
    chart = new Chart(canvas, { type: "line", data: { datasets }, options });
  }
  $("indicator-chart-note").textContent = window?.invalid ? "The start date must be on or before the end date."
    : !plots.some((plot) => plot.points.length) ? "No observations for this date range and unit selection." : "";
  chartCsv(canvas, id, () => {
    const values = plots.map((plot) => new Map(plot.points.map(({ time, value }) => [time, value])));
    const timeline = [...new Set(values.flatMap((line) => [...line.keys()]))].sort();
    return [["date", ...plots.map((plot) => plot.label)], timeline.map((day) => [day, ...values.map((line) => line.get(day))])];
  }, { anchor: canvas.parentElement, empty: !plots.some((plot) => plot.points.length) });
}

async function refresh() {
  clearTimeout(timer);
  if (document.hidden || requestPending) return;
  requestPending = true;
  try {
    const response = await fetch(`/api/macro/series/${encodeURIComponent(id)}?latest=1`, { cache: "no-store" });
    const next = await response.json();
    if (!response.ok) throw Error(next.error || "Series history is unavailable.");
    const last = next.bars.at(-1);
    const release = next.officialRelease;
    $("indicator-name").textContent = next.label;
    document.title = `${next.label} · Trading Model`;
    $("indicator-status").textContent = last ? `${next.source} through ${last.time} · ${fmt.format(last.value)}` : "Waiting for FRED history.";
    $("indicator-release").textContent = release ? `${release.source} release · ${fmt.format(release.value)} ${release.unit} · ${et(release.scheduledAt)}` : "";
    const window = next.releaseWindow;
    $("indicator-next").textContent = window
      ? `${window.estimated ? "Estimated release" : "Scheduled release"} · ${window.agency} · ${et(window.at)}` : "";
    range.disabled = false;
    const changed = !data || JSON.stringify(data.bars) !== JSON.stringify(next.bars) || JSON.stringify(data.officialRelease) !== JSON.stringify(release);
    data = next;
    if (changed) draw();
    if (!analystMounted && next.bars.length) {
      analystMounted = true;
      const brief = $("indicator-brief");
      brief.hidden = false;
      mountBrief(brief.querySelector(".brief-content"), { kind: "macro", id }, next.label);
    }
  } catch (error) {
    $("indicator-status").textContent = error.message;
    range.disabled = !chart;
  } finally {
    requestPending = false;
    if (!document.hidden) {
      const until = Date.parse(data?.releaseWindow?.at) - Date.now();
      const near = until <= 60_000 && until >= -15 * 60_000;
      timer = setTimeout(refresh, near ? 5000 : until > 60_000 ? Math.min(60_000, until - 60_000) : 60_000);
    }
  }
}

async function mountMarket([symbol, label]) {
  const section = $("indicator-market");
  const link = $("indicator-market-link");
  link.href = `/ticker.html?symbol=${symbol}`;
  link.textContent = `${symbol} · ${label}`;
  section.hidden = false;
  const marketCanvas = $("indicator-market-chart");
  let marketChart, tickTimer, fetching = false, newest = 0;
  const points = [];
  async function tick() {
    clearTimeout(tickTimer);
    if (document.hidden || fetching) return;
    let delay = 60_000;
    fetching = true;
    try {
      const raw = await fetch(`/api/market/quotes?symbols=${symbol}`, { cache: "no-store" });
      if (!raw.ok) throw Error("Schwab quotes unavailable.");
      const result = await raw.json();
      const quote = result.quotes?.[symbol];
      const stamp = quote?.tradeTime || quote?.quoteTime;
      const open = result.market?.regular || result.market?.extended;
      const usable = result.schwab?.usable;
      if (open && usable) delay = 5000;
      const state = !usable ? "Schwab unavailable" : !open ? "Market closed"
        : quote?.delayed ? "Delayed quote · checks every 5s" : "Schwab quotes · every 5s";
      $("indicator-market-status").textContent = [quote?.last != null && `$${fmt.format(quote.last)}`,
        Number.isFinite(stamp) && et(stamp, true), state].filter(Boolean).join(" · ");
      if (Number.isFinite(quote?.last) && Number.isFinite(stamp) && stamp > newest && usable) {
        newest = stamp;
        points.push([new Date(stamp).toISOString(), quote.last]);
        if (points.length > 120) points.shift();
        const patch = { labels: points.map(([at]) => at), datasets: [{ label: `${symbol} price (USD)`,
          data: points.map(([, price]) => price), borderColor: "#7aa2f7", pointRadius: points.length > 1 ? 0 : 3 }] };
        if (marketChart) {
          marketChart.data = patch;
          marketChart.update("none");
        } else {
          marketChart = new Chart(marketCanvas, { type: "line", data: patch, options: {
            ...lineOptions, scales: { ...lineOptions.scales, x: { ...lineOptions.scales.x,
              ticks: { ...lineOptions.scales.x.ticks, callback(index) { return et(this.getLabelForValue(index), true); } } } },
          } });
          chartJsCsv(marketChart, `${symbol}-market-quotes`, { anchor: marketCanvas.parentElement });
        }
      }
    } catch (error) { $("indicator-market-status").textContent = error.message; }
    finally {
      fetching = false;
      if (!document.hidden) tickTimer = setTimeout(tick, delay);
    }
  }
  document.addEventListener("visibilitychange", tick);
  void tick();
}

range.replaceChildren(...selectInput(DAILY_WINDOWS, chartSetting(key + ".range", "5y")).options);
range.value = chartSetting(key + ".range", "5y");
if (!range.value) range.value = "5y";
const dateFields = mountDateFields($("indicator-date-range"), dates, () => { saveChartSetting(key + ".dates", dates); draw(); });
dateFields.show(range.value === "custom");
range.addEventListener("change", () => {
  dateFields.show(range.value === "custom");
  saveChartSetting(key + ".range", range.value);
  draw();
});
$("indicator-units").append(seriesControls(primary, () => { saveChartSetting(key + ".units", primary); draw(); }));
const comparisons = mountComparisons($("indicator-comparisons"), { key, primary: { kind: "macro", symbol: id }, onChange: draw, mountSearch: mountChartSearch });
document.addEventListener("visibilitychange", refresh);
void refresh();
if (marketProxies[id]) void mountMarket(marketProxies[id]);
