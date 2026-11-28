const panel = document.getElementById("calculus-panel");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (n) => Number.isFinite(n) ? n.toFixed(3) : "—";
const pct = (n) => Number.isFinite(n) ? `${(100 * n).toFixed(1)}%` : "—";
const frequencies = { D: "business days", W: "weeks", M: "months", Q: "quarters" };

try {
  const response = await fetch("/api/research/macro-calculus", { cache: "no-store" });
  if (!response.ok) throw new Error("Run the macro calculus study from Research & data.");
  const data = await response.json();
  const row = data.results.find((r) => r.symbol === "DTWEXBGS");
  const passes = data.results.filter((r) => r.passes);
  panel.innerHTML = `
    <p>The test advances through release dates and compares past momentum with acceleration, cumulative trend strength,
      and signals from related indicators. Lower forecast error and Brier scores are better.</p>
    ${row ? `<p>Broad dollar, ${row.horizon} business days ahead. RMSE was ${num(row.score.momentum.rmse)} for momentum,
      ${num(row.score.calculus.rmse)} with calculus features, and ${num(row.score.withPeers.rmse)} with related indicators.
      The flat forecast scored ${num(row.score.flat.rmse)} across ${row.observations} forecast dates.</p>` : ""}
    <p>${passes.length} of ${data.tested} indicators passed the research screen after correcting for multiple comparisons.
      <a href="/api/research/calculus.csv">Download macro results CSV</a> ·
      <a href="/api/research/calculus.csv?study=price">Download price-strategy comparison CSV</a></p>
    <details><summary>Results by indicator</summary>
    <div class="table-scroll"><table><thead><tr><th>Indicator</th><th>Horizon</th><th>Forecasts</th><th>Flat RMSE</th>
      <th>Momentum RMSE</th><th>Calculus RMSE</th><th>With peers RMSE</th><th>With peers direction</th>
      <th>With peers Brier</th><th>Adjusted p-value</th></tr></thead><tbody>
      ${data.results.map((r) => `<tr><td>${esc(r.title)} (${esc(r.symbol)})</td><td>${r.horizon} ${frequencies[r.frequency]}</td><td>${r.observations}</td>
        <td>${num(r.score.flat.rmse)}</td><td>${num(r.score.momentum.rmse)}</td><td>${num(r.score.calculus.rmse)}</td>
        <td>${num(r.score.withPeers.rmse)}</td><td>${pct(r.score.withPeers.direction)}</td><td>${num(r.score.withPeers.brier)}</td>
        <td>${num(r.holmP)}</td></tr>`).join("")}
    </tbody></table></div>${data.insufficient.length ? `<p>Limited history or variation: ${esc(data.insufficient.join(", "))}.</p>` : ""}
    </details>`;
} catch (error) {
  panel.textContent = error.message;
}
