const root = document.getElementById("forward-risk-content");
const percent = (n) => n == null ? "—" : (n * 100).toFixed(2) + "%";
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const labels = { stocks: "Stock shadow", active: "Stock paper", crypto: "Crypto daily", intraday: "Crypto intraday",
  dollar: "Dollar ETF", options: "Options", experiments: "Strategy lab", autonomous: "Autonomous research" };
let lastResult, drawdownChart;

function el(name, text) {
  const node = document.createElement(name);
  if (text != null) node.textContent = text;
  return node;
}

function table(headers, rows) {
  const content = el("table");
  content.className = "model-table";
  const header = content.createTHead().insertRow();
  header.append(...headers.map((label) => el("th", label)));
  const body = content.createTBody();
  for (const cells of rows) body.insertRow().append(...cells.map((cell) => el("td", cell)));
  return content;
}

function render({ since, coverage, groups, exposures, comparisons, observation }) {
  drawdownChart?.destroy();
  drawdownChart = undefined;
  let canvas;
  const summary = Object.entries(coverage).map(([family, count]) => `${labels[family]} ${count.included}/${count.available}`);
  const nodes = [el("p", `Accounts with eligible closing history since ${since}. ${summary.join(" · ") || "No paper accounts published."}`)];
  if (groups.length) {
    nodes.push(table(["Close clock", "Accounts", "First common close", "Last common close", "Marks", "Max drawdown"],
      groups.map(({ clock, accountCount, path, maxDrawdown }) => [
        clock, accountCount, path[0]?.date ?? "—", path.at(-1)?.date ?? "—", path.length, percent(maxDrawdown),
      ])));
    const download = el("a", "Download equity and drawdown CSV");
    download.href = "/api/paper/forward-risk.csv";
    nodes.push(download);
    if (groups.some(({ path }) => path.length > 1)) {
      const chart = el("div");
      chart.className = "model-chart";
      canvas = el("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", "Forward drawdown by closing clock. The table and CSV provide the underlying values.");
      chart.append(canvas);
      nodes.push(chart);
    }
    nodes.push(el("h3", "Loss overlap"));
    nodes.push(el("p", "Returns use matched date intervals up to four calendar days. Cross-market closes are asynchronous. Correlation requires ten paired returns and variation in both series. Within-clock values summarize eligible account pairs."));
    nodes.push(table(["Groups", "Pairs", "Paired intervals", "Both lost", "Both lost rate", "Return correlation"],
      comparisons.map((row) => [row.left === row.right ? row.left : `${row.left} / ${row.right}`,
        row.pairs ?? 1, row.observations, row.coLosses, percent(row.coLossRate), row.correlation?.toFixed(2) ?? "—"])));
    nodes.push(el("h3", "Position concentration"));
    nodes.push(el("p", "Signed exposures use recorded instrument values at the latest shared mark shown for each group. Underlying exposures of leveraged and inverse ETFs require their own analysis."));
    for (const group of exposures) {
      nodes.push(el("p", `${group.clock} · ${group.asOf} · ${group.accounts}/${group.eligibleAccounts} ledgers · ${money.format(group.equity)} equity · ${money.format(group.cash)} cash`));
      if (!group.positions.length) nodes.push(el("p", "No open positions at this mark."));
      else nodes.push(table(["Ticker", "Accounts", "Long", "Short", "Gross", "Net"], group.positions.map((p) => [
        p.ticker, p.accounts, ...[p.long, p.short, p.gross, p.net].map((value) => money.format(value)),
      ])));
    }
  }
  if (observation?.length) {
    nodes.push(el("h3", "Frozen forward observation"));
    nodes.push(table(["Strategy", "Version", "Registered UTC", "State", "Post-registration marks", "Return"],
      observation.map((row) => [row.name, row.version, row.registeredAt, row.state, row.observations, percent(row.return)])));
  }
  root.replaceChildren(...nodes);
  if (canvas && window.Chart) {
    const labels = [...new Set(groups.flatMap(({ path }) => path.map(({ date }) => date)))].sort();
    drawdownChart = new window.Chart(canvas, {
      type: "line",
      data: { labels, datasets: groups.filter(({ path }) => path.length).map(({ clock, path }, i) => {
        const byDate = new Map(path.map(({ date, drawdown }) => [date, drawdown]));
        return { label: clock, data: labels.map((date) => byDate.get(date) ?? null), spanGaps: true,
          borderColor: ["#86dfc8", "#ffbf76"][i], pointRadius: 2 };
      }) },
      options: { maintainAspectRatio: false, animation: false, scales: {
        x: { ticks: { maxTicksLimit: 8, color: "#a5b0bd" } },
        y: { max: 0, ticks: { color: "#a5b0bd", callback: percent } },
      }, plugins: { legend: { labels: { color: "#d9e4ec" } }, tooltip: { callbacks: {
        label: ({ dataset, parsed }) => `${dataset.label} · ${percent(parsed.y)}`,
      } } } },
    });
  }
}

async function refresh() {
  if (document.hidden) return;
  try {
    const response = await fetch("/api/paper/forward-risk", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const snapshot = await response.text();
    if (lastResult !== snapshot) {
      render(JSON.parse(snapshot));
      lastResult = snapshot;
    }
  } catch (error) {
    drawdownChart?.destroy();
    drawdownChart = undefined;
    lastResult = undefined;
    root.textContent = `Forward risk unavailable. ${error.message}`;
  }
}

if (root) {
  void refresh();
  setInterval(refresh, 60_000);
}
