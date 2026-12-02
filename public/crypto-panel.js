// Crypto PAPER shadow accounts for /paper2 (engine/crypto_paper.py, ids 200-219). Simulation only: no orders,
// no previews, ever. Prices are Coinbase daily closes (UTC) with Schwab Crypto fees (0.75% per side).
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (x, d = 2) => (x == null || !Number.isFinite(Number(x)) ? "–" : Number(x).toFixed(d));
const pct = (x, d = 1) => (x == null || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}%`);
const money = (x) => (x == null || !Number.isFinite(Number(x)) ? "–" : `$${Number(x).toLocaleString(undefined, { maximumFractionDigits: 0 })}`);
const cls = (x) => (x == null ? "muted" : Number(x) > 0 ? "pos" : Number(x) < 0 ? "neg" : "muted");

function research(r) {
  if (!r) return `<p class="muted">No crypto backtest yet. Run <code>python engine/crypto_research.py run</code>.</p>`;
  const c = r.champion || {}, b = r.btcHold || {}, w = r.walkForward || {};
  const fam = Object.entries(r.dollarFamilies || {}).map(([k, f]) =>
    `<tr><td>${esc(k)}</td><td>${f.n}</td><td>${f.improvedSharpe}</td><td>${f.improvedMdd}</td><td class="${cls(f.medianSharpeDelta)}">${num(f.medianSharpeDelta)}</td></tr>`).join("");
  return `<p>Backtest ${esc(r.designHash)} (${esc(r.generatedAt)} ET, pre-holdout 2017 to 2026-07-08): BTC hold Sharpe
    ${num(b.pre?.sharpe)} (max DD ${pct(b.pre?.maxDrawdown)}); best variant #${esc(c.id)} ${esc(c.label)} Sharpe ${num(c.pre?.sharpe)}
    (max DD ${pct(c.pre?.maxDrawdown)}); walk-forward picks Sharpe ${num(w.sharpe)}. PBO ${num(r.pbo, 2)}, SPA vs BTC p ${num(r.spaVsBtcP, 3)},
    deflated Sharpe ${num(r.dsr, 3)}.</p>
    <details><summary>Dollar / macro overlays vs the same strategy without them (SPA p ${num(r.dollarPairsSpaP, 3)})</summary>
    <table><tr><th>Overlay</th><th>Pairs</th><th>Sharpe better</th><th>Drawdown better</th><th>Median Sharpe change</th></tr>${fam}</table></details>
    <p class="muted">Full report: Massive/Research/crypto/crypto_backtest_report.md</p>`;
}

function render(doc) {
  const rows = (doc.accounts || []).map((a) => `<tr>
      <td>${a.id}</td><td title="${esc(a.detail)}">${esc(a.label)}${a.dollarAware ? ' <span class="muted">($)</span>' : ""}</td>
      <td>${a.schwabTradableNow ? "yes" : '<span class="muted">partly (SOL/AVAX/LINK announced)</span>'}</td>
      <td>${money(a.equity)}</td><td class="${cls(a.totalReturn)}">${pct(a.totalReturn, 2)}</td><td>${pct(a.maxDrawdown)}</td>
      <td>${esc(Object.entries(a.targetWeights || {}).map(([k, v]) => `${k} ${pct(v, 0)}`).join(", ") || "cash")}</td>
      <td>${num(a.preHoldoutBacktest?.sharpe)}</td><td>${pct(a.preHoldoutBacktest?.maxDrawdown)}</td></tr>`).join("");
  $("crypto-panel").innerHTML = `
    <p>${esc(doc.note || "")}</p>
    <p>Forward record from ${esc(doc.forwardStart)} through ${esc(doc.dataEnd)} (${doc.days ?? 0} UTC day(s)); updated ${esc(doc.updatedAt)} ET.
      BTC baseline ${pct(doc.btcBaselineReturn, 2)}. ($) = dollar / macro aware.</p>
    <table><tr><th>Acct</th><th>Strategy</th><th>Tradable at Schwab now</th><th>Equity</th><th>Return</th><th>Max DD</th>
      <th>Current target</th><th>Backtest Sharpe</th><th>Backtest max DD</th></tr>${rows}</table>
    ${research(doc.research)}`;
}

const dateTime = (value) => value ? new Date(value).toLocaleString() : "—";
const cryptoModel = (id) => `/paper-model.html?family=intraday&id=${encodeURIComponent(id)}`;
const horizons = [["24h", "24 hours"], ["7d", "7 days"], ["1m", "1 month"], ["1y", "1 year"]];
let cryptoSort = "1y", cryptoDescending = true;

function candidateLeaderboard(study) {
  if (!study?.accounts?.length) return "";
  const metric = (account, key) => account.windows?.[key]?.totalReturn;
  const sorted = study.accounts.slice().sort((a, b) => {
    const av = metric(a, cryptoSort), bv = metric(b, cryptoSort);
    if (av == null || bv == null) return Number(bv != null) - Number(av != null) || a.id - b.id;
    return (cryptoDescending ? bv - av : av - bv) || a.id - b.id;
  });
  const rows = sorted.map((a) => `<tr><td><a href="${cryptoModel(a.id)}">#${a.id} ${esc(a.symbol)} · ${esc(a.strategy)}</a>
    ${a.retrospective ? '<small class="model-cell-note muted">Retrospective pick</small>' : ""}</td>
    ${horizons.map(([key]) => `<td class="${cls(metric(a, key))}" title="Before modeled costs, same fills: ${pct(a.windows?.[key]?.grossReturn, 2)}">${pct(metric(a, key), 2)}</td>`).join("")}
    <td>${pct(a.evaluation?.maxDrawdown, 2)}</td><td>${a.evaluation?.fills ?? "—"}</td></tr>`).join("");
  const baselines = Object.entries(study.baselines || {}).map(([symbol, row]) =>
    `<tr><td>${esc(symbol)} buy and hold with cash reserve</td>${horizons.map(([key]) =>
      `<td class="${cls(row[key])}">${pct(row[key], 2)}</td>`).join("")}<td colspan="2">—</td></tr>`).join("");
  return `<h4>Hourly crypto strategy backtests</h4>
    <p>${study.candidateCount} BTC and ETH configurations tested. Most rules were selected before
      ${esc(dateTime(study.trainingEnd))}. Retrospective picks used the replay results for selection. Net returns through ${esc(dateTime(study.asOf))}.
      Synthetic shorts include ${pct(study.fees.annualShortCarry, 0)} modeled annual financing.</p>
    <div class="crypto-window-table"><table><thead><tr><th scope="col">Paper model</th>${horizons.map(([key, label]) =>
      `<th scope="col"${cryptoSort === key ? ` aria-sort="${cryptoDescending ? "descending" : "ascending"}"` : ""}>
      <button type="button" data-crypto-window="${key}">${label}${cryptoSort === key ? cryptoDescending ? " ↓" : " ↑" : ""}</button></th>`).join("")}
      <th scope="col">Year drawdown</th><th scope="col">Year fills</th></tr></thead><tbody>${rows}</tbody>
      <tfoot>${baselines}</tfoot></table></div>`;
}

function ranked(board) {
  if (!board || board.bars < 2) return "<p>Waiting for shared trading data to rank the strategies.</p>";
  const rows = board.rows.map((row) => `<tr><td>${esc(row.label)}</td>
      <td class="${cls(row.return)}">${pct(row.return, 2)}</td><td>${pct(row.maxDrawdown, 2)}</td><td>${row.fills}</td></tr>`).join("");
  const delta = board.dollarDelta == null ? "Waiting for overlapping dollar prices." :
    `Dollar filter vs. matched momentum ${(100 * board.dollarDelta).toFixed(2)} percentage points across ${board.dollarBars} bars with dollar coverage.`;
  return `<p>${board.bars} shared bars, ${esc(dateTime(board.start))} through ${esc(dateTime(board.end))}. ${delta}</p>
    <table><tr><th>Strategy</th><th>Net return</th><th>Max drawdown</th><th>Fills</th></tr>${rows}</table>`;
}

async function renderIntraday() {
  const box = $("crypto-intraday");
  if (!box) return;
  try {
    const r = await fetch("/api/crypto/intraday", { cache: "no-store" });
    if (r.status === 404) {
      box.textContent = "Waiting for the first crypto intraday check.";
      return;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const doc = await r.json();
    const opened = new Set([...box.querySelectorAll("details[open]")].map((el) => el.id));
    const rotation = doc.rotation;
    const live = new Map((rotation?.accounts ?? []).map((account) => [account.id, account]));
    const rows = doc.accounts.map((a) => {
      const account = live.get(a.id);
      const total = account?.forwardReturn ?? a.totalReturn;
      const position = account ? account.positions.map((p) => `${num(p.shares, 5)} ${p.ticker}`).join(", ") || "Cash"
        : num(a.positionSide === "short" ? -a.qty : a.qty, 5);
      return `<tr><td><a href="${cryptoModel(a.id)}">${a.id}</a></td><td>${esc(a.symbol)}</td><td>${esc(a.strategy)}</td><td>${money(account?.equity ?? a.equity)}</td>
        <td class="${cls(total)}">${pct(total, 2)}</td><td>${esc(position)}</td>
        <td>${esc(account ? "24/7 spot rotation" : a.message || a.decision?.signal || "Waiting")}</td>
        <td>${esc(account?.status ?? a.decision?.reason)}</td><td>${esc(dateTime(account?.asOf ?? a.decision?.at))}</td></tr>`;
    }).join("");
    const fills = [...(rotation?.recentFills ?? []), ...doc.recentFills].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20)
      .map((f) => `<tr><td>${esc(dateTime(f.at))}</td><td>${f.account}</td>
      <td>${esc(f.symbol)}</td><td>${esc(f.side)}</td><td>${num(f.qty, 5)}</td><td>${num(f.price)}</td>
      <td>${num(f.fee)}</td></tr>`).join("");
    box.innerHTML = `${rotation ? `<p>${live.size} of ${rotation.total ?? doc.accounts.length} accounts on 24/7 spot rotation.
      ${rotation.error ? esc(rotation.error) : !rotation.enabled ? "New entries paused." : rotation.at ?
        `Last scan ${esc(dateTime(rotation.at))} · ${Number(rotation.quotes)} fresh quotes · ${Number(rotation.candidates)} setups after estimated costs.`
        : "Waiting for the first rotation scan."}</p>` : ""}
      <p>Original rules checked ${esc(dateTime(doc.updatedAt))} using completed Coinbase candles.
      Paper fills include ${pct(doc.fees.perSide, 2)} fees per side and ${pct(doc.fees.slippage, 2)} slippage.</p>
      <div data-crypto-backtests>${candidateLeaderboard(doc.candidateStudy)}</div>
      <h4>Original ${doc.intervalMinutes}-minute strategy results</h4>
      <p>Equal BTC and ETH weighting over shared bars, ranked after costs. The dollar comparison uses one-minute UUP prices when available.${doc.dollar?.lastBar ?
        ` Last UUP bar ${esc(dateTime(doc.dollar.lastBar))}.` : ""}</p>
      ${ranked(doc.leaderboard)}
      <details id="crypto-replay" ${opened.has("crypto-replay") ? "open" : ""}><summary>Recent historical replay</summary>
        <p>A short replay of recent prices. Results are preliminary.</p>${ranked(doc.replayLeaderboard)}</details>
      <details id="crypto-accounts" ${opened.has("crypto-accounts") ? "open" : ""}><summary>Accounts and latest decisions</summary>
        <table><tr><th>Acct</th><th>Coin</th><th>Strategy</th><th>Equity</th><th>Forward return</th><th>Position</th><th>Decision</th>
        <th>Reason</th><th>Last update</th></tr>${rows}</table></details>
      ${fills ? `<details id="crypto-fills" ${opened.has("crypto-fills") ? "open" : ""}><summary>Recent paper fills</summary><table><tr><th>Time</th><th>Acct</th><th>Coin</th>
        <th>Side</th><th>Quantity</th><th>Price</th><th>Fee</th></tr>${fills}</table></details>` : "<p>No intraday fills yet.</p>"}`;
    const backtests = box.querySelector("[data-crypto-backtests]");
    backtests.addEventListener("click", (event) => {
      const button = event.target.closest("[data-crypto-window]");
      if (!button) return;
      const key = button.dataset.cryptoWindow;
      cryptoDescending = cryptoSort === key ? !cryptoDescending : true;
      cryptoSort = key;
      backtests.innerHTML = candidateLeaderboard(doc.candidateStudy);
      backtests.querySelector(`[data-crypto-window="${key}"]`)?.focus();
    });
  } catch (error) {
    box.textContent = `Crypto intraday status unavailable (${error.message}).`;
  }
}

async function renderCrypto() {
  const box = $("crypto-panel");
  if (!box) return;
  try {
    const r = await fetch("/api/crypto/status", { cache: "no-store" });
    if (r.status === 404) {
      box.innerHTML = `<p class="muted">No crypto paper accounts yet. Run <code>python engine/crypto_paper.py run --fetch</code>.</p>`;
      return;
    }
    render(await r.json());
  } catch (error) {
    box.innerHTML = `<p class="neg">Crypto panel failed: ${esc(error.message)}</p>`;
    console.error("crypto panel", error);
  }
}

renderCrypto();
setInterval(renderCrypto, 5 * 60 * 1000);
renderIntraday();
setInterval(() => { if (!document.hidden) void renderIntraday(); }, 30_000);
