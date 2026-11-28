import { chartJsCsv } from "./chart-csv.js";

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

function draw() {
  const last = data.bars.at(-1);
  const official = data.officialRelease;
  const firstPrint = official?.comparable && /^\d{4}-\d\d-\d\d$/.test(official.observationDate) &&
    (!last || official.observationDate > last.time) ? official : null;
  const through = firstPrint?.observationDate ?? last?.time;
  const start = new Date(`${through}T12:00:00Z`);
  start.setUTCFullYear(start.getUTCFullYear() - Number(range.value));
  const cutoff = Number.isFinite(start.getTime()) ? start.toISOString().slice(0, 10) : "";
  const bars = range.value === "0" ? data.bars : data.bars.filter((bar) => bar.time >= cutoff);
  const labels = bars.map((bar) => bar.time);
  const values = bars.map((bar) => bar.value);
  const datasets = [{ label: data.source, data: values, borderColor: "#6ddac1", borderWidth: 1.75, pointRadius: 0 }];
  if (firstPrint) {
    labels.push(firstPrint.observationDate);
    const point = new Array(labels.length).fill(null);
    if (bars.length) point[point.length - 2] = bars.at(-1).value;
    point[point.length - 1] = firstPrint.value;
    datasets.push({ label: `${firstPrint.source} release`, data: point, borderColor: "#f2c14e", borderDash: [5, 3], pointRadius: 4 });
  }
  if (chart) {
    chart.data = { labels, datasets };
    chart.update("none");
  } else {
    chart = new Chart(canvas, { type: "line", data: { labels, datasets }, options: lineOptions });
    chartJsCsv(chart, id, { anchor: canvas.parentElement });
  }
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

range.addEventListener("change", () => { if (data) draw(); });
document.addEventListener("visibilitychange", refresh);
void refresh();
if (marketProxies[id]) void mountMarket(marketProxies[id]);
