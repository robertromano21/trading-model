import { downloadChartCsv } from "./chart-csv.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const n = (v) => Number.isFinite(v) ? v.toFixed(3) : "—";
const pct = (v) => Number.isFinite(v) ? `${(100 * v).toFixed(2)}%` : "—";
const table = (heads, rows) => `<div class="table-scroll"><table><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${
  rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const get = async (path) => {
  const r = await fetch(path, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

const volume = document.getElementById("rotation-study");
get("/api/research/volume-rotation").then((data) => {
  volume.innerHTML = `<h3>Volume bursts and cross-market weakness</h3>
    <p>The source ETF rose, closed in the top 35% of its range, and traded at least ${data.volumeMultiple} times its prior 20-session median volume.
    Each event is compared with similar up days in the same year and with the same target trend. Forward returns begin at the next open.</p>
    <details><summary>Study results through ${esc(data.end)}</summary>${table(["Source → target", "Sample", "Sessions ahead", "Bursts",
      "Target return", "Matched return", "20% drawdown rate", "Matched drawdown rate", "Adjusted p-value"],
      data.results.map((r) => [`${r.from} → ${r.to}`, r.sample, r.horizon, r.events, pct(r.meanReturn), pct(r.matchedReturn),
        pct(r.bearRate), pct(r.matchedBearRate), n(r.holmP)]))}</details>
    <p><a href="/api/research/calculus.csv?study=volume">Download summary CSV</a> ·
      <a href="/api/research/calculus.csv?study=events">Download events and matched dates CSV</a></p>`;
}).catch((error) => { volume.textContent = `Volume study unavailable. ${error.message}`; });

const currency = document.getElementById("currency-study");
get("/api/research/dollar-lead-lag").then((data) => {
  currency.innerHTML = `<h3>Which market moves first?</h3>
    <p>Five-session forecasts compare each target’s own momentum with the added driver. The DXY proxy uses lagged FX observations.
      <a href="/paper2.html#model-leaderboard">Open the currency paper strategies</a>.</p>
    ${table(["Driver → target", "Forecasts", "Flat RMSE", "Own momentum RMSE", "With driver RMSE", "With driver direction"],
      data.comparisons.map((r) => [`${r.driver} → ${r.target}`, r.n, pct(r.scores.flat.rmse), pct(r.scores.own.rmse),
        pct(r.scores.withDriver.rmse), pct(r.scores.withDriver.direction)]))}
    <button type="button">Download lead-lag CSV</button>`;
  currency.querySelector("button").addEventListener("click", () => downloadChartCsv("dollar-lead-lag",
    ["driver", "target", "forecasts", "flat_rmse", "own_rmse", "with_driver_rmse", "direction_accuracy", "p_value"],
    data.comparisons.map((r) => [r.driver, r.target, r.n, r.scores.flat.rmse, r.scores.own.rmse,
      r.scores.withDriver.rmse, r.scores.withDriver.direction, r.p])));
}).catch((error) => { currency.textContent = `Dollar lead-lag study unavailable. ${error.message}`; });
