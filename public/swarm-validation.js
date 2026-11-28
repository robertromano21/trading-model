const available = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
const number = (value, digits = 2) => value == null ? "—" : value.toFixed(digits);
const percent = (value) => value == null ? "—" : `${(100 * value).toFixed(1)}%`;

export function validationSummary(report) {
  const design = report.design ?? {};
  const orbWindow = report.orbWindow ?? {};
  const legs = [
    ["Swing stocks", report.swing, "holdout", design.holdoutStart, design.dataEnd,
      [["Trend baseline", "tsmom_baseline"], ["SPY", "spy"]]],
    ["Opening-range breakout", report.daytrade, "orbHoldout", orbWindow.orbHoldoutStart, orbWindow.orbDataEnd,
      [["Default breakout", "orb_default"], ["Cash", "cash"]]],
  ];
  return legs.filter(([, leg]) => leg).map(([name, leg, key, start, end, benchmarks]) => {
    const account = (report.leaderboard ?? []).find((row) => row.id === leg.champion);
    const holdout = account?.[key];
    return {
      name, champion: available(leg.champion), hasModelPage: !!account, start: holdout?.start ?? start, end: holdout?.end ?? end,
      sharpe: available(holdout?.sharpe) ?? available(leg.holdoutChampion?.sharpe),
      totalReturn: available(holdout?.totalReturn), drawdown: available(holdout?.maxDrawdown),
      deflatedSharpe: available(leg.deflatedSharpePre?.deflatedSharpeProbability),
      pbo: available(leg.pboPre?.pbo), splits: available(leg.pboPre?.splits),
      comparisons: benchmarks.map(([label, benchmark]) => ({ label, value: available(leg.tests?.[`${benchmark}:holdout`]?.spaP) })),
    };
  });
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

function render(root, report) {
  const results = validationSummary(report);
  if (!results.length) {
    root.textContent = "No validation results are available for this study.";
    return;
  }
  const info = element("p", [report.generatedAt && `Published ${report.generatedAt}`,
    available(report.holdoutViews) != null && `${report.holdoutViews} distinct holdout looks`].filter(Boolean).join(" · "));
  info.className = "muted";
  const table = element("table");
  const headers = table.createTHead().insertRow();
  for (const label of ["Strategy family", "Holdout period", "Holdout Sharpe", "Holdout return", "Holdout max drawdown",
    "Deflated Sharpe probability", "Probability of backtest overfitting", "Hansen SPA p-value on holdout"]) {
    const th = element("th", label);
    th.scope = "col";
    headers.append(th);
  }
  const body = table.createTBody();
  for (const result of results) {
    const row = body.insertRow();
    const heading = element("th", result.name);
    heading.scope = "row";
    if (result.champion != null) {
      const label = `Account #${result.champion}`;
      const account = element(result.hasModelPage ? "a" : "span", label);
      if (result.hasModelPage) account.href = `/paper-model.html?family=stocks&id=${result.champion}`;
      heading.append(element("br"), account);
    }
    row.append(heading);
    const dates = [result.start, result.end].filter(Boolean).join(" to ");
    for (const value of [dates || "—", number(result.sharpe), percent(result.totalReturn), percent(result.drawdown),
      percent(result.deflatedSharpe), percent(result.pbo) + (result.splits ? ` (${result.splits} splits)` : "")]) {
      row.insertCell().textContent = value;
    }
    const comparison = row.insertCell();
    for (const { label, value } of result.comparisons) comparison.append(element("div", `${label} · ${number(value, 3)}`));
  }
  const scroll = element("div");
  scroll.className = "validation-table";
  scroll.append(table);
  root.replaceChildren(info, scroll);
}

async function load(root) {
  try {
    const response = await fetch("/api/swarm/status", { cache: "no-store" });
    if (response.status === 404) {
      root.textContent = "No published swarm study yet. Run the swarm job under Run jobs.";
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    render(root, await response.json());
  } catch (error) {
    root.textContent = `Strategy validation unavailable. ${error.message}`;
  }
}

const root = globalThis.document?.getElementById("swarm-validation-results");
if (root) {
  void load(root);
  setInterval(() => { if (!document.hidden) void load(root); }, 60_000);
}
