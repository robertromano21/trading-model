import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reconcilePaperBook, verifiedBook } from "./paper-accounting.js";
import { buildEvidenceManifest } from "./paper-evidence.js";
import { buildForwardRisk } from "./paper-risk.js";
import { observedStrategies } from "./forward-observation.js";
import { autonomousCandidates } from "./autonomous-research.js";
import { generatedCapital, paperStateLabel } from "./generated-paper.js";

const pct = (n) => `${+(100 * n).toFixed(2)}%`;
const array = (values) => Array.isArray(values) ? values : [];
const value = (label, data) => data == null ? [] : [{ label, value: data }];
const frequency = { D: "daily", "W-FRI": "weekly", M: "monthly", ME: "monthly" };
const familyNames = {
  production: "Original production strategy", tsmom_baseline: "50/100-day trend baseline",
  old_overlay_fixed: "Trend with prior mean-reversion overlay", sleeve_meanrev: "Mean reversion",
  growth_overlay: "Trend with growth-adjusted mean reversion", sleeve_growth_mr: "Growth-adjusted mean reversion",
  tsmom_stocks: "Stock trend", tsmom_exhaustion: "Trend with exhaustion filter",
  tsmom_stocks_exhaustion: "Stock trend with exhaustion filter", fade_exhaustion: "Exhaustion reversal",
  tsmom_plus_fade: "Trend with exhaustion reversal", tsmom_prob_filter: "Trend with probability filter",
  prob_sized: "Probability-weighted sizing",
};

function read(path, pythonNumbers = false) {
  try {
    const source = readFileSync(path, "utf8");
    // The legacy SBIT report was written with Python's non-finite number literals.
    return JSON.parse(pythonNumbers
      ? source.replace(/"(?:[^"\\]|\\.)*"|\bNaN\b|-?\bInfinity\b/g, (token) => token.startsWith('"') ? token : "null")
      : source);
  }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function stockRules(s = {}) {
  const family = s.family ?? s.strategy;
  const p = s.params ?? s;
  const opening = {
    production: "Combines a trend sleeve with a short-term mean-reversion sleeve. A hidden Markov model estimates market regimes and influences sleeve allocation.",
    old_overlay_fixed: "Combines a trend sleeve and a short-term mean-reversion sleeve using fixed regime rules.",
    sleeve_meanrev: "Looks for short-term deviations from a normal price range and aims to exit as prices normalize.",
    growth_overlay: "Combines time-series momentum with a dip-buying sleeve that screens for underlying growth.",
    sleeve_growth_mr: "Looks for dips after adjusting the price comparison for underlying growth.",
    tsmom_exhaustion: "Uses trend signals and an exhaustion screen to adjust entry eligibility.",
    tsmom_stocks_exhaustion: "Applies trend and exhaustion rules to the stock universe.",
    fade_exhaustion: "Looks for a reversal after a move shows signs of exhaustion.",
    tsmom_plus_fade: "Combines trend following and a separate exhaustion-reversal sleeve.",
    tsmom_prob_filter: "Screens trend entries using an estimated probability of a favorable move.",
    prob_sized: "Uses estimated probabilities to size positions.",
    combined: "Combines trend and short-term mean-reversion signals.",
  }[family];
  const horizons = p.horizons ?? (["tsmom", "tsmom_baseline"].includes(family) ? [50, 100] : []);
  const rules = opening ? [opening] : [];
  if (horizons.length) rules.push(`Time-series momentum uses each asset’s own returns over ${horizons.join(" and ")} trading sessions to assess trend.`);
  if (p.target_vol != null) rules.push(`Targets ${pct(p.target_vol)} annualized portfolio volatility and caps the number of positions at ${p.max_positions}.`);
  if (p.rebalance) rules.push(`Reviews target weights ${frequency[p.rebalance] || p.rebalance}${p.band == null ? "" : ` with a ${pct(p.band)} minimum weight-change band`}.`);
  if (p.overlay) rules.push(`The mean-reversion sleeve looks for a ${Math.abs(p.mr_entry_z)}-standard-deviation drop against a ${p.mr_lookback}-session reference and can hold for up to ${p.mr_max_hold} sessions.`);
  if (p.growth) rules.push(`The growth-adjusted sleeve uses ${p.growth.weights === "learned" ? "learned" : "configured"} growth weights, an entry z-score of ${p.growth.entry_z}, and a maximum hold of ${p.growth.max_hold} sessions.`);
  if (p.trail_atr) rules.push(`The trailing stop uses ${p.trail_atr} times average true range, a measure of typical price movement.`);
  if (p.tax_aware) rules.push("Tax-aware rules can change the timing of simulated trades.");
  if (p.regime === "hmm") rules.push("A hidden Markov model estimates the prevailing market regime.");
  if (p.regime === "fixed") rules.push("Fixed market-regime rules control which sleeves can be active.");
  return rules.length ? rules : ["The saved configuration identifies the strategy and its parameters."];
}

function orbRules(p = {}) {
  return [
    `Opening-range breakout watches the first ${p.or_minutes ?? 30} minutes of the stock session. A qualifying break of that range can produce a simulated entry on the next bar.`,
    `The strategy sizes positions from distance to the stop, applies exposure limits, and closes positions by session end. ${p.target_r == null ? "Exit rules depend on the saved stop and session close." : `The profit target is ${p.target_r} times the initial risk.`}`,
  ];
}

const intradayRules = {
  "Moving-average momentum": "The 8-bar average must be at least 0.5% above the 24-bar average for entry. The model exits when the short average falls to or below the long one.",
  "Price breakout": "A close above the preceding 12 closes can trigger entry. A close at or below the 8-bar average triggers exit.",
  "Momentum during dollar coverage": "Uses the same moving-average momentum rules and requires fresh UUP prices for entries. This serves as the comparison for the dollar filter.",
  "Momentum with a flat or falling dollar": "Uses the same momentum rules and requires fresh UUP prices with a flat or falling 15-minute move for entries.",
};

function cryptoRules(a) {
  const detail = a.detail || a.label;
  const rules = [];
  if (/x-sec|cross-sectional/i.test(detail)) rules.push("Ranks coins against each other by recent momentum and holds the strongest qualifying assets.");
  else if (/sma|moving average/i.test(detail)) rules.push("Compares the coin’s price with its moving average to decide when to hold exposure.");
  else if (/tsmom|trend/i.test(detail)) rules.push("Uses each coin’s own recent returns to determine whether it qualifies for a trend position.");
  else if (/dip|mean.rev/i.test(detail)) rules.push("Looks for an unusually sharp drop and holds qualifying positions for a limited recovery window.");
  else if (/sbit|inverse/i.test(a.label)) rules.push("Uses an inverse bitcoin ETF in the stock-market session to express a bearish bitcoin view.");
  else if (/hold/i.test(detail)) rules.push("Maintains target crypto weights and rebalances when they move outside the configured band.");
  if (a.dollarAware) rules.push("Dollar or macro conditions can scale down exposure or move the account into cash according to its rule.");
  return [...rules, detail].filter(Boolean);
}

const period = (label, row, phase) => row ? [{ label, phase, start: row.start, end: row.end, sessions: row.sessions ?? row.days ?? row.hours,
  sharpe: row.sharpe, return: row.totalReturn, maxDrawdown: row.maxDrawdown, afterTaxSharpe: row.afterTaxSharpe, fills: row.fills }] : [];

function backtestGrowth(stats) {
  if (Number.isFinite(stats?.cagr)) return stats.cagr;
  const days = (Date.parse(stats?.end) - Date.parse(stats?.start)) / 86400000;
  const net = stats?.totalReturn;
  if (!Number.isFinite(days) || days < 365 || !Number.isFinite(net) || net < -1) return undefined;
  const cagr = Math.expm1(Math.log1p(net) * 365 / days);
  return Number.isFinite(cagr) ? cagr : undefined;
}

// Stable signal matches between shadow account IDs and the pre-holdout crypto-short-1 study.
const shortStudyVariants = new Map([[220, 5], [221, 61], [222, 92], [223, 99]]);

function replayStats(rows, initial) {
  if (!rows.length || !initial) return null;
  let peak = initial, maxDrawdown = 0;
  for (const row of rows) {
    peak = Math.max(peak, row.equity);
    maxDrawdown = Math.min(maxDrawdown, row.equity / peak - 1);
  }
  return { start: rows[0].at, end: rows.at(-1).at, days: rows.length, totalReturn: rows.at(-1).equity / initial - 1, maxDrawdown };
}

function column(path, id, phase) {
  if (!existsSync(path)) return null;
  const [header, ...lines] = readFileSync(path, "utf8").trimEnd().split(/\r?\n/);
  const index = header.split(",").indexOf(String(id));
  if (index < 1) return null;
  return lines.map((line) => {
    const cells = line.split(",");
    return [cells[0], cells[index] === "" || cells[index] == null ? null : Number(cells[index]), ...(phase ? [phase(cells[0])] : [])];
  }).filter((row) => Number.isFinite(row[1]));
}

function dailyChanges(path, initial) {
  if (!existsSync(path)) return new Map();
  const [header, ...lines] = readFileSync(path, "utf8").trimEnd().split(/\r?\n/);
  const last = lines.at(-1)?.split(",") ?? [];
  const previous = lines.at(-2)?.split(",");
  return new Map(header.split(",").slice(1).map((id, i) => {
    const close = Number(last[i + 1]), prior = previous ? Number(previous[i + 1]) : initial;
    return [Number(id), close > 0 && prior > 0 ? { dailyReturn: close / prior - 1, dailyDate: last[0] } : {}];
  }));
}

function dailyChange(rows, initial) {
  const last = rows.at(-1), prior = rows.at(-2)?.[1] ?? initial;
  return last?.[1] > 0 && prior > 0 ? { dailyReturn: last[1] / prior - 1, dailyDate: last[0] } : {};
}

function withTradingEvidence(model) {
  const hasActivity = array(model.trades).length || array(model.cashEvents).length;
  const moved = Math.abs(model.forwardReturn ?? 0) > 1e-8 || Math.abs(model.dailyReturn ?? 0) > 1e-8;
  if (!moved || hasActivity) return model;
  return { ...model, equity: undefined, forwardReturn: null, dailyReturn: undefined, dailyDate: undefined,
    accountingNotice: "Forward equity is unavailable until the trade or cash activity that changed it is published.",
    periods: array(model.periods).filter((period) => !period.label.startsWith("Forward")),
    downloads: array(model.downloads).filter(({ key }) => !key.includes("forward") && !["active-equity", "options-equity", "intraday-equity"].includes(key)) };
}

function renderRecordedBook({ initialEquity, equity, cash, asOf, positions, trades, cashEvents, source }) {
  if (!Array.isArray(trades) || !Array.isArray(cashEvents)) return null;
  const audit = reconcilePaperBook({ initialEquity, equity, cash, positions,
    fills: trades.map(({ ticker, shares, fill_price, executionCost }) => ({ ticker, quantity: shares, effectivePrice: fill_price, executionCost })),
    cashEvents: cashEvents.map(({ notional, reason }) => reason === "tax_payment" && Number.isFinite(notional) ? -notional : notional) });
  return audit && { positions: Object.entries(positions).map(([ticker, mark]) => ({ ticker, ...mark })),
    trades: trades.slice().reverse(), cashEvents,
    accounting: { ...audit, initialEquity, cash, equity, change: equity - initialEquity, asOf, source } };
}

function effectiveTrades(fills) {
  return array(fills).map(({ side, ticker, date, shares, price, fee, reason }) => {
    const quantity = side === "buy" ? shares : side === "sell" ? -shares : null;
    return { ticker, fill_date: date, action: side, shares: quantity, venue_price: price, fee, reason,
      fill_price: Number.isFinite(price) && Number.isFinite(fee) && quantity ? price + fee / quantity : null, executionCost: fee };
  });
}

function scheduledLedgers(file, swing, day) {
  if (!existsSync(file)) return {};
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => name));
    let swingBook, dayBook, dayHistory;
    if (swing?.lastProcessed && tables.has("fills") && tables.has("decision_log")) {
      const trades = db.prepare(`SELECT ticker, shares, fill_date, effective_price AS fill_price, price AS venue_price,
        CASE WHEN shares > 0 THEN 'buy' ELSE 'sell' END AS action, abs(notional) * cost_bps / 10000 AS executionCost
        FROM fills WHERE account=? AND fill_date<=? ORDER BY fill_id`).all(swing.account, swing.lastProcessed);
      const cashEvents = db.prepare(`SELECT ticker, fill_date AS date, reason, notional FROM decision_log
        WHERE account=? AND fill_date<=? AND status='booked' ORDER BY rowid`).all(swing.account, swing.lastProcessed);
      const positions = Object.fromEntries(array(swing.positions).map((row) => [row.ticker, {
        ...row, last: row.last_price, marketValue: row.last_price * row.shares,
      }]));
      swingBook = renderRecordedBook({ positions, trades, cashEvents, source: "Scheduled stock paper SQLite ledger",
        initialEquity: swing.initialEquity, cash: swing.cash, equity: swing.equityHistory?.at(-1)?.equity, asOf: swing.lastProcessed });
    }
    if (day?.lastSession && tables.has("dt_trades") && tables.has("dt_daily")) {
      const roundTrips = db.prepare(`SELECT * FROM dt_trades WHERE account=? AND session_date<=? ORDER BY session_date,entry_minute`)
        .all(day.account, day.lastSession);
      const trades = roundTrips.flatMap((row) => {
        const stamp = (minute) => `${row.session_date} ${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")} ET`;
        const quantity = row.direction * row.shares;
        return [
          { ticker: row.symbol, action: quantity > 0 ? "buy" : "short", shares: quantity, fill_date: stamp(row.entry_minute),
            fill_price: row.entry_price, reason: "Opening range", executionCost: 0 },
          { ticker: row.symbol, action: quantity > 0 ? "sell" : "cover", shares: -quantity, fill_date: stamp(row.exit_minute),
            fill_price: row.exit_price - row.fees / quantity, reason: row.reason, executionCost: row.cost },
        ];
      }).sort((a, b) => a.fill_date.localeCompare(b.fill_date));
      dayBook = renderRecordedBook({ positions: {}, trades, cashEvents: [], source: "Stock day-trade SQLite round trips",
        initialEquity: day.initialEquity, cash: day.equity, equity: day.equity, asOf: day.lastSession });
      if (dayBook) {
        dayBook.roundTrips = roundTrips.reverse();
        dayHistory = db.prepare("SELECT session_date, equity FROM dt_daily WHERE account=? AND session_date<=? ORDER BY session_date")
          .all(day.account, day.lastSession).map((row) => [row.session_date, row.equity]);
      }
    }
    return { swingBook, dayBook, dayHistory };
  } finally { db.close(); }
}

function intradayDays(path) {
  if (!existsSync(path)) return new Map();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`WITH bars AS (
      SELECT account, date(unixepoch(json_extract(payload, '$.at')) - 1, 'unixepoch') AS day, json_extract(payload, '$.equity') AS equity, candle
      FROM decisions WHERE unixepoch(json_extract(payload, '$.at')) <= unixepoch(date('now'))
        AND unixepoch(json_extract(payload, '$.at')) % 86400 = 0
    ), ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY account ORDER BY candle DESC) AS n FROM bars)
      SELECT account, day, equity, n FROM ranked WHERE n <= 2 ORDER BY candle`).all();
    const days = new Map();
    for (const r of rows) {
      if (!days.has(r.account)) days.set(r.account, []);
      days.get(r.account).push([r.day, r.equity]);
    }
    return days;
  } finally { db.close(); }
}

function decisionRows(path, id) {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    return db.prepare("SELECT payload FROM decisions WHERE account = ? ORDER BY candle DESC").all(id).map(({ payload }) => JSON.parse(payload));
  } finally { db.close(); }
}

function intradayFills(path) {
  const fills = new Map();
  if (!existsSync(path)) return fills;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT account, payload FROM decisions WHERE json_extract(payload, '$.fill') IS NOT NULL ORDER BY candle DESC").all();
    for (const { account, payload } of rows) {
      const { fill, at } = JSON.parse(payload);
      if (!fills.has(account)) fills.set(account, []);
      fills.get(account).push({ ...fill, decisionAt: at });
    }
    return fills;
  } finally { db.close(); }
}

function intradayBook(account, initial, fills) {
  const ticker = account.symbol;
  const shares = (account.positionSide === "short" ? -1 : 1) * account.qty;
  const mark = account.markPrice ?? account.price;
  const marketValue = shares ? shares * mark : 0;
  const financing = account.carryPaid ?? 0;
  const trades = fills.map((fill) => {
    const bought = ["BUY", "COVER"].includes(fill.side);
    const quantity = bought ? fill.qty : -fill.qty;
    return { ticker, fill_date: fill.at, action: fill.side, shares: quantity,
      fill_price: fill.price + fill.fee / quantity, venue_price: fill.price, fee: fill.fee, reason: fill.reason };
  });
  const positions = shares ? [{ ticker, side: shares < 0 ? "Short" : "Long", shares, last: mark,
    basis: account.basis, marketValue }] : [];
  const asOf = account.markAt ?? account.decision?.at;
  const audit = Number.isFinite(shares) && reconcilePaperBook({ initialEquity: initial, cash: account.cash, equity: account.equity,
    positions: shares ? { [ticker]: positions[0] } : {},
    fills: trades.slice().reverse().map((fill) => ({ ticker, quantity: fill.shares, effectivePrice: fill.fill_price, executionCost: fill.fee })),
    cashEvents: [-financing] });
  const accounting = audit ? { ...audit, initialEquity: initial, cash: account.cash, equity: account.equity, financing,
    change: account.equity - initial, asOf, source: "Recorded crypto paper ledger" } : null;
  return { trades, positions, accounting, cashEvents: financing > 0 ? [{ reason: "Estimated short financing to date", date: asOf, notional: -financing }] : [] };
}

function rotationSummary(original, live) {
  if (!live) return original;
  return { ...original, rotating: true, status: `24/7 rotation · ${live.status}`,
    asOf: live.asOf, cash: live.cash, equity: live.equity, positions: live.positions, forwardReturn: live.forwardReturn,
    dailyDate: live.dailyDate ?? original.dailyDate, dailyReturn: live.dailyReturn ?? original.dailyReturn,
    intradayDate: live.intradayDate, intradayReturn: live.intradayReturn,
    backtestLabel: original.rotating ? original.backtestLabel : original.backtestLabel + " · prior rules" };
}

function rotationDetail(original, live) {
  const row = rotationSummary(original, live);
  if (!live) return row;
  const trades = [...live.trades.map((fill) => ({ ...fill, venue_price: fill.fill_price, fee: fill.execution_cost,
    fill_price: fill.fill_price + fill.execution_cost / fill.shares })), ...original.trades];
  const audit = reconcilePaperBook({
    initialEquity: live.accounting.initialEquity, cash: live.cash, equity: live.equity,
    positions: Object.fromEntries(live.positions.map((position) => [position.ticker, position])),
    fills: trades.slice().reverse().map((fill) => ({ ticker: fill.ticker, quantity: fill.shares,
      effectivePrice: fill.fill_price, executionCost: fill.fee })),
    cashEvents: original.cashEvents.map(({ notional }) => notional),
  });
  return { ...row, trades, dynamicHistory: live.dynamicHistory, facts: live.facts,
    settings: live.settings, rules: ["Scans spot crypto approximately every 30 seconds. The original balance and fills carry over at the switch.",
      ...live.rules.slice(0, 2), "Uses simulated spot buys and sells at the bid or ask with fees and slippage. Positions can stay open overnight."],
    evidence: [...row.evidence, ...value("24/7 rotation began", live.settings.handoffAt), ...value("Original strategy", row.name)],
    downloads: row.downloads.map((dataset) => dataset.key === "crypto-decisions" ? { ...dataset, label: "Original candle decisions" } : dataset),
    accountingNotice: audit ? null : "The combined paper ledger is awaiting reconciliation.",
    accounting: audit ? { ...live.accounting, ...audit, financing: original.accounting?.financing ?? 0,
      source: "Recorded crypto paper fills before and after rotation" } : null,
    evidenceMetadata: { ...row.evidenceMetadata, research: { historicalExecution: row.evidenceMetadata.execution,
      rotationStartedAt: live.settings.handoffAt }, execution: live.evidenceMetadata.execution },
  };
}

function intradayMarks(path, id, asOf) {
  if (!asOf || !existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='equity_marks'").get()) return [];
    return db.prepare("SELECT close_time, equity FROM equity_marks WHERE account=? AND close_time <= ? ORDER BY close_time")
      .all(id, Date.parse(asOf) / 1000).map(({ close_time, equity }) => [new Date(close_time * 1000).toISOString(), equity]);
  } finally { db.close(); }
}

export function createPaperModels(dataDir, { generated = () => null, legacy = () => null,
  dynamic = () => null, dynamicSummaries = () => [], cryptoModel = () => null, cryptoSummaries = () => [] } = {}) {
  const root = join(dataDir, "Research");
  const swarm = join(root, "swarm"), crypto = join(root, "crypto"), paper = join(crypto, "paper");
  const catalog = () => {
    const status = read(join(swarm, "swarm_status.json")) ?? {};
    const holdoutEntries = read(join(swarm, "holdout_ledger.json"))?.entries;
    const design = read(join(swarm, "design.json"));
    const forward = read(join(swarm, "forward", "forward_status.json"));
    const fw = !forward?.designHash || forward.designHash === status.designHash ? forward : null;
    const fwById = new Map(array(fw?.accounts).map((a) => [a.id, a]));
    const recovery = read(join(swarm, "forward", "verified_books.json"));
    const recovered = recovery?.designHash && recovery.designHash === (design?.designHash ?? status.designHash) ? recovery.accounts ?? {} : {};
    const rowById = new Map(array(status.leaderboard).map((a) => [a.id, a]));
    if (design && (!status.designHash || design.designHash === status.designHash)) {
      for (const a of [...array(design.accounts), ...array(design.forwardExtras)]) if (!rowById.has(a.id)) rowById.set(a.id, a);
    }
    const research = [...rowById.values()].map((a) => {
      const forwardRow = fwById.get(a.id);
      const scheduledBook = verifiedBook(forwardRow?.book);
      const recoveredBook = verifiedBook(recovered[a.id]);
      const book = scheduledBook && (!recoveredBook || scheduledBook.asOf >= recoveredBook.asOf) ? scheduledBook : recoveredBook;
      const history = book?.history.map(({ date, equity }) => [date, equity]);
      const forwardReturn = book ? book.equity / book.initialEquity - 1 : null;
      const trades = book?.fills.slice().reverse();
      const positions = book && Object.entries(book.positions).map(([ticker, { shares, last, marketValue, priceDate }]) =>
        ({ ticker, shares, last, marketValue, weight: book.equity > 0 ? marketValue / book.equity : null, priceDate }));
      const settings = { swing: a.swing, ...(a.orb == null ? {} : { dayTrade: a.orb }) };
      const rules = [...stockRules(a.swing), ...(a.orb == null ? [] : orbRules(a.orb))];
      const variantTitle = a.swing?.horizons?.length
        ? `${a.swing.horizons.join("/")}-day momentum${a.swing.overlay ? " + mean reversion" : ""}${a.swing.rebalance ? ` · ${frequency[a.swing.rebalance] ?? a.swing.rebalance}` : ""}`
        : `Momentum variant #${a.id}`;
      return {
        family: "stocks", id: a.id, name: familyNames[a.swing?.family] ?? variantTitle,
        label: a.label, settings, rules, rank: a.selectionRank, walkForward: a.wfOos?.sharpe,
        holdout: a.holdout?.sharpe, backtestReturn: a.wfOos?.totalReturn, backtestCagr: backtestGrowth(a.wfOos), backtestLabel: "Stock walk-forward",
        maxDrawdown: a.holdout?.maxDrawdown, forwardReturn, equity: book?.equity, ...(history ? dailyChange(history, book.initialEquity) : {}),
        status: book ? "Forward paper simulation" : a.ok === false ? "Backtest failed" : a.holdout ? "Backtested" : "Forward variant",
        asOf: book?.asOf ?? a.holdout?.end ?? status.design?.dataEnd,
        cash: book?.cash, positions, trades, cashEvents: book?.cashEvents, forwardEquityHistory: history,
        accounting: book ? { initialEquity: book.initialEquity, cash: book.cash, markedValue: book.markedValue, equity: book.equity,
          change: book.equity - book.initialEquity, fillCount: book.fillCount, asOf: book.asOf, realized: book.realized,
          unrealized: book.unrealized, cashAdjustments: book.cashAdjustments, recordedExecutionCosts: book.recordedExecutionCosts, basisMethod: book.basisMethod,
          source: book.source ?? "Recorded forward simulation" } : null,
        accountingNotice: !book && forwardRow ? "Forward equity is unavailable until it can be tied to the positions and the fill record." : null,
        periods: [...period("Stock selection sample", a.pre), ...period("Stock walk-forward", a.wfOos), ...period("Stock holdout", a.holdout),
          ...period("Day-trade selection sample", a.orbPre), ...period("Day-trade holdout", a.orbHoldout),
          ...period("Forward paper simulation", book && { start: history[1][0], end: book.asOf, sessions: history.length - 1, totalReturn: forwardReturn })],
        evidence: [...value("Study design", status.designHash ?? design?.designHash), ...value("Selection rank", a.selectionRank),
          ...value("Holdout Holm-adjusted p-value vs trend baseline", a.holdoutVsTsmom?.holm),
          ...value("Holdout Holm-adjusted p-value vs SPY", a.holdoutVsSpy?.holm),
          ...value("Recorded backtest trades", a.trades), ...value("Annual turnover", a.turnoverAnnual),
          ...value("Study error", a.error)],
        downloads: a.ok === false ? [] : [
          ...(a.holdout ? [{ key: "stock-backtest", label: "Stock backtest daily returns" }] : []),
          ...(a.orbHoldout ? [{ key: "orb-backtest", label: "Day-trade backtest daily returns" }] : []),
          ...(book ? [{ key: "stock-forward", label: "Reconciled forward equity history" }] : []),
        ],
        holdoutDates: { stock: status.design?.holdoutStart, orb: status.orbWindow?.orbHoldoutStart },
        evidenceMetadata: {
          output: status.designHash ?? design?.designHash,
          provenance: status.provenance,
          selection: { method: status.design?.method, cutoff: a.pre?.end },
          trials: { count: status.accounts, holdoutLooks: Array.isArray(holdoutEntries) && status.design?.holdoutStart
            ? holdoutEntries.filter((entry) => entry.holdoutStart === status.design.holdoutStart).length : null,
          scope: "Stock swarm ledger entries sharing this holdout start" },
          execution: { costs: status.realism?.costs, slippage: status.realism?.costs ? "Modeled spread and market impact" : null,
            fillTiming: status.realism?.execution },
          input: { source: "Local stock price panel", through: status.design?.dataEnd, warnings: status.dataWarnings },
          capital: { initial: status.initialEquity }, metrics: { annualTurnover: a.turnoverAnnual, fillCount: a.trades },
          benchmark: status.benchmarks,
        },
        forwardVersion: book && book === scheduledBook ? fw?.provenance ?? null : recovery?.provenance ?? null,
        forwardConfiguration: { design: design?.designHash ?? status.designHash, swing: a.swing, execution: "next open with paper cash policy" },
      };
    });
    const daily = read(join(paper, "crypto_paper_status.json"));
    const coinDays = dailyChanges(join(paper, "forward_equity.csv"), daily?.initialEquity ?? 10000);
    const shortReport = array(daily?.accounts).some((account) => account.shadow && !account.preHoldoutBacktest)
      ? read(join(crypto, "short", "crypto_short_report.json"), true) : null;
    const shortVariants = new Map(array(shortReport?.codeVersion === "crypto-short-1" ? shortReport.all : null)
      .map((variant) => [variant.id, variant]));
    const coinModels = array(daily?.accounts).map((a) => {
      const shortResult = !a.preHoldoutBacktest && a.shadow && shortVariants.get(shortStudyVariants.get(a.id));
      const shortSample = shortResult && { ...shortReport.window, ...shortResult };
      if (shortSample && Number.isFinite(shortSample.cagr) && shortSample.days > 0) {
        // Reverse the published 365-day compounding formula for the same sample.
        shortSample.totalReturn = Math.expm1(Math.log1p(shortSample.cagr) * shortSample.days / 365);
      }
      const preHoldout = a.preHoldoutBacktest ?? shortSample;
      const backtestLabel = shortSample ? "SBIT signal study · pre-holdout" : "Pre-holdout";
      const positions = Object.fromEntries(array(a.positions).map(({ ticker, quantity, last }) => [ticker,
        { shares: quantity, last, marketValue: quantity * last }]));
      const book = Array.isArray(a.fills) && renderRecordedBook({ initialEquity: daily.initialEquity, cash: a.cashBalance, equity: a.equity,
        positions, cashEvents: [], asOf: daily.dataEnd, source: "Daily crypto paper ledger",
        trades: effectiveTrades(a.fills.map((row) => ({ ...row, shares: row.quantity }))) });
      return ({
      family: "crypto", id: a.id, name: a.label, rules: cryptoRules(a), asOf: daily.dataEnd,
      forwardReturn: a.totalReturn, equity: a.equity, maxDrawdown: a.maxDrawdown, status: daily.status,
      backtestReturn: preHoldout?.totalReturn, backtestCagr: backtestGrowth(preHoldout),
      backtestCagrNote: shortSample ? "Research execution" : !preHoldout ? "No saved backtest" : undefined,
      walkForward: preHoldout?.sharpe, backtestLabel, ...coinDays.get(a.id),
      settings: { strategy: a.detail ?? a.label, coins: a.coins, fees: daily.fees, ...(a.parameters && { parameters: a.parameters }) },
      periods: [...period(shortSample ? backtestLabel : "Pre-holdout backtest", preHoldout),
        ...period("Forward paper", { ...a, start: daily.forwardStart, end: daily.dataEnd, days: daily.days })],
      facts: Object.entries(a.targetWeights ?? {}).map(([ticker, weight]) => ({ ticker, targetWeight: weight })),
      cash: a.cashBalance, positions: a.positions, trades: a.recent,
      ...book,
      evidence: [...value("Research variant", shortResult?.id ?? a.researchVariant),
        ...value("Execution comparison", shortSample ? "The SBIT study used the same signals with the study's execution rules. Paper uses its own cash and exit policy." : null),
        ...value("Research benchmark", "BTC buy and hold"), ...value("Forward BTC benchmark return", daily.btcBaselineReturn)],
      downloads: [
        ...(a.researchVariant == null ? [] : [{ key: "crypto-backtest", label: "Research variant daily returns" }]),
        ...(shortSample ? [{ key: "crypto-short-backtest", label: "SBIT study daily returns" }] : []),
        ...(coinDays.has(a.id) ? [{ key: "crypto-forward", label: "Forward equity history" }] : []),
      ],
      variant: shortResult?.id ?? a.researchVariant,
      evidenceMetadata: { provenance: daily.provenance, forwardStart: daily.forwardStart,
        execution: { costs: a.id >= 220 ? null : daily.fees?.perSide, slippage: a.id >= 220 ? null : daily.fees?.slippage,
          fillTiming: a.id >= 220 ? null : "Coinbase UTC daily close" },
        input: { source: shortSample ? "SBIT market-hours signal study and forward paper publication"
          : a.id >= 220 ? "See linked research variant" : "Coinbase daily prices", through: daily.dataEnd },
        capital: { initial: daily.initialEquity }, metrics: { annualTurnover: a.turnoverPerYear },
        benchmark: { label: "BTC buy and hold", forwardReturn: daily.btcBaselineReturn } },
      });
    });
    const fast = read(join(paper, "crypto_intraday_status.json"));
    const fastReplay = fast ? read(join(paper, "crypto_intraday_replay.json")) : null;
    const fastDb = join(paper, "crypto_intraday.sqlite3");
    const fastDays = fast ? intradayDays(fastDb) : new Map();
    const fillsByAccount = fast ? intradayFills(fastDb) : new Map();
    const candidateStudy = fast?.candidateStudy;
    const candidateStats = new Map(array(candidateStudy?.accounts).map((a) => [a.id, a]));
    const rotation = new Map(cryptoSummaries().map((a) => [a.id, a]));
    const fastModels = array(fast?.accounts).map((a) => {
      const replay = array(fast.replayLeaderboard?.rows).find((r) => r.label === a.strategy);
      const ownReplay = fastReplay?.updatedAt === fast.updatedAt ? replayStats(array(fastReplay?.accounts?.[a.id]), fast.initialEquity) : null;
      const study = candidateStats.get(a.id);
      const forwardFills = (fillsByAccount.get(a.id) ?? []).filter((fill) => fill.decisionAt <= a.decision?.at);
      const book = intradayBook(a, fast.initialEquity, forwardFills);
      const hasLedger = existsSync(fastDb);
      const visible = !hasLedger || book.accounting;
      const cagr = backtestGrowth(study?.evaluation ?? ownReplay);
      const windows = [["24h", "Trailing 24 hours"], ["7d", "Trailing 7 days"], ["1m", "Trailing month"], ["1y", "Trailing year"]];
      return rotationSummary({
        family: "intraday", id: a.id, name: `${a.symbol} · ${a.strategy}`, asOf: a.markAt ?? a.decision?.at,
        status: a.message || (a.candidate ? "Hourly paper" : fast.status), equity: visible ? a.equity : undefined,
        forwardReturn: visible ? a.totalReturn : null,
        backtestReturn: study?.evaluation.totalReturn ?? ownReplay?.totalReturn ?? replay?.return,
        backtestCagr: cagr, backtestCagrNote: cagr == null && !study && (ownReplay || replay) ? "Short replay" : undefined,
        walkForward: study?.evaluation.sharpe, maxDrawdown: study?.evaluation.maxDrawdown,
        backtestLabel: study ? study.retrospective ? "Retrospective hourly replay" : "Out-of-sample hourly replay"
          : ownReplay ? "Recent account replay" : "Recent strategy replay (BTC and ETH)",
        ...(visible ? dailyChange(fastDays.get(a.id) ?? [], fast.initialEquity) : {}),
        settings: { coin: a.symbol, strategy: a.strategy, barMinutes: a.intervalMinutes ?? fast.intervalMinutes, ...fast.fees, ...a.parameters },
        rules: [a.rule ?? intradayRules[a.strategy] ?? a.strategy, "Signals use completed Coinbase candles. Simulated fills use the following open and include fees and slippage.",
          ...(a.positionSide === "short" ? ["This synthetic short models financing costs. Short proceeds stay in the account as collateral."] : [])],
        periods: study ? [...windows.flatMap(([key, label]) => period(label + " replay", study.windows[key], study.retrospective ? "retrospective" : "validation")),
          ...period("Earlier selection sample", study.discovery)]
          : ownReplay ? period("Recent account replay", ownReplay) : period("Recent BTC/ETH strategy replay", replay && { ...replay, totalReturn: replay.return,
          start: fast.replayLeaderboard.start, end: fast.replayLeaderboard.end, days: fast.replayLeaderboard.bars }),
        evidence: study ? [...value("Candidate configurations tested", candidateStudy.candidateCount),
          ...value("Selection cutoff", study.retrospective ? candidateStudy.retrospectiveSelectionEnd : candidateStudy.trainingEnd),
          ...value("Replay data through", candidateStudy.asOf), ...value("Same-coin buy and hold, year", pct(candidateStudy.baselines[a.symbol]["1y"])),
          ...value("Year return before modeled costs, same fills", study.evaluation.grossReturn == null ? null : pct(study.evaluation.grossReturn)),
          ...value("Year fees (USD)", study.evaluation.costs?.fees),
          ...value("Year slippage (USD)", study.evaluation.costs?.slippage),
          ...value("Year financing (USD)", study.evaluation.costs?.shortCarry),
          ...value("Replay fills, year", study.evaluation.fills)] : value("Paired replay bars with dollar data", fast.replayLeaderboard?.dollarBars),
        facts: a.decision ? [{ ticker: a.symbol, signal: a.decision.signal, reason: a.decision.reason, at: a.decision.at, quantity: a.qty }] : [],
        cash: visible ? a.cash : undefined, accounting: book.accounting, positions: book.positions, cashEvents: book.cashEvents,
        accountingNotice: visible ? null : "The account's forward balance is awaiting a matching fill ledger.",
        trades: hasLedger ? book.trades : array(fast.recentFills).filter((fill) => Number(fill.account) === Number(a.id)),
        evidenceMetadata: { provenance: study ? candidateStudy.provenance : fast.provenance,
          selection: study && { cutoff: study.retrospective ? candidateStudy.retrospectiveSelectionEnd : candidateStudy.trainingEnd,
            method: study.retrospective ? "Retrospective candidate selection" : "Earlier sample selection" },
          trials: { count: candidateStudy?.candidateCount }, metrics: { fillCount: study?.evaluation?.fills },
          execution: { costs: fast.fees?.perSide, slippage: fast.fees?.slippage,
            financing: a.parameters?.direction < 0 || a.positionSide === "short" ? a.parameters?.annualShortCarry ?? fast.fees?.annualShortCarry : null,
            fillTiming: "Next completed candle's opening print after the signal" },
          input: { source: "Coinbase candles, plus Schwab UUP where required", through: study ? candidateStudy.asOf : a.decision?.at,
            availability: a.message ?? fast.status }, capital: { initial: fast.initialEquity },
          benchmark: study ? { label: `${a.symbol} buy and hold`, trailingYearReturn: candidateStudy.baselines?.[a.symbol]?.["1y"] } : null },
        forwardVersion: fast.provenance ?? null,
        forwardConfiguration: { coin: a.symbol, strategy: a.strategy, barMinutes: a.intervalMinutes ?? fast.intervalMinutes,
          costs: { fee: fast.fees?.perSide, slippage: fast.fees?.slippage }, parameters: a.parameters ?? {} },
        downloads: [{ key: "crypto-decisions", label: "Forward decisions, fills and equity" },
          ...(visible ? [{ key: "intraday-equity", label: "Forward equity history" }] : []),
          ...(study ? [{ key: "crypto-candidate-replay", label: "Hourly backtest prices, equity, and fills" }] : []),
          ...(ownReplay ? [{ key: "intraday-replay", label: "Account replay equity and signal inputs" }] : [])],
      }, rotation.get(a.id));
    });
    const swing = read(join(root, "paper_status.json")), day = read(join(root, "daytrade_status.json"));
    const { swingBook, dayBook, dayHistory } = scheduledLedgers(join(dataDir, "paper_trading.sqlite3"), swing, day);
    const active = [];
    if (swing?.exists) {
      const history = array(swing.equityHistory);
      const latest = history.at(-1);
      active.push({ family: "active", id: 0, name: "Swing paper account", status: "Scheduled paper", asOf: swing.lastProcessed,
        equity: latest?.equity, forwardReturn: latest && swing.initialEquity ? latest.equity / swing.initialEquity - 1 : null,
        ...dailyChange(history.map((r) => [r.date, r.equity]), swing.initialEquity),
        settings: { ...swing.config, execution: swing.settings?.execution, maxPositions: swing.settings?.max_positions },
        rules: stockRules(swing.config), facts: array(swing.targets), recent: array(swing.recentDecisions).slice(0, 20),
        cash: swing.cash, positions: array(swing.positions), trades: array(swing.recentDecisions).filter((row) => row.status === "filled"),
        evidenceMetadata: { provenance: swing.provenance, capital: { initial: swing.initialEquity }, forwardStart: swing.startDate,
          execution: { fillTiming: swing.settings?.execution }, input: { source: "Local stock price panel" } },
        ...swingBook, riskHistory: swingBook ? history.map((r) => [r.date, r.equity]) : null,
        periods: [], evidence: value("Account start", swing.startDate), downloads: [{ key: "active-equity", label: "Equity history" }],
      });
    }
    if (day?.exists) active.push({ family: "active", id: 1, name: "Stock day-trade account", asOf: day.lastSession,
      status: "Scheduled paper", equity: day.equity, forwardReturn: day.initialEquity && day.equity / day.initialEquity - 1,
      ...dailyChange(array(day.daily).map((r) => [r.session_date, r.equity]).reverse(), day.initialEquity),
      settings: day.params, rules: orbRules(day.params), positions: [], trades: array(day.trades), periods: [], evidence: value("Account start", day.startSession),
      evidenceMetadata: { provenance: day.provenance, capital: { initial: day.initialEquity }, forwardStart: day.startSession,
        execution: { fillTiming: "Opening-range signal, next intraday bar" }, input: { source: "Stock intraday bars" } },
      cash: dayBook?.accounting.cash, ...dayBook, riskHistory: dayHistory,
      downloads: [{ key: "day-trades", label: "Booked trades" }, { key: "active-equity", label: "Recent daily equity" }],
    });
    const optionsDir = join(dataDir, "PaperOptions");
    const optionConfig = read(join(optionsDir, "config.json")) ?? {};
    const optionModels = ["vol_sleeve_paper.json", "overlay_paper.json"].flatMap((file, id) => {
      const o = read(join(optionsDir, file));
      if (!o) return [];
      const name = id === 0 ? "Options volatility sleeve" : "Options overlay";
      const history = array(o.equityHistory).map((r) => [r.date, r.equity]);
      const book = o.ledger && renderRecordedBook({ ...o.ledger, trades: effectiveTrades(o.ledger.fills), cash: o.cash, equity: o.equity,
        asOf: o.asof, source: "Volatility sleeve fill simulation" });
      return [{ family: "options", id, name, asOf: o.asof, status: "Scheduled paper", equity: o.equity,
        ...dailyChange(history, id === 0 ? optionConfig.volSleeve?.equity : o.initialEquity),
        forwardReturn: id === 0 && optionConfig.volSleeve?.equity > 0 ? o.equity / optionConfig.volSleeve.equity - 1 : o.totalReturn,
        rules: [id === 0 ? "Uses the VIX term structure and volatility-spike signals to choose between volatility exposures." :
          "Tests protective options around qualifying stock signals. Position details and modeled costs are reported in the recorded trades."],
        settings: o.params ?? {}, periods: [], cash: o.cash, positions: o.positions && Object.entries(o.positions).map(([ticker, value]) =>
          typeof value === "object" && value ? { ticker, ...value } : { ticker, quantity: value }), trades: array(o.trades).slice(-25),
        evidence: value("Overlay P&L", o.overlayPnl), downloads: history.length ? [{ key: "options-equity", label: "Daily equity history" }] : [],
        ...book, riskHistory: book ? history : null,
        evidenceMetadata: { provenance: o.provenance, capital: { initial: id === 0 ? optionConfig.volSleeve?.equity : o.initialEquity },
          forwardStart: history[0]?.[0], input: { source: "Local options paper publication" } } }];
    });
    const experiments = array(read(join(root, "experiments", "accounts.json"))?.accounts).map((a) => {
      const positions = Object.entries(a.positions ?? {}).map(([ticker, p]) => ({ ticker, quantity: p.qty, last: p.last, average: p.avgPrice }));
      const equity = a.cash + positions.reduce((sum, p) => sum + p.quantity * (p.last ?? p.average), 0);
      const baseline = a.baseline?.ok ? { ...a.baseline, start: a.baseline.evaluationStart } : null;
      const book = verifiedBook(a.forward?.book);
      const recorded = book && renderRecordedBook({ ...book, trades: book.fills.map((fill) => ({ ...fill,
        executionCost: Math.abs(fill.notional) * fill.cost_bps / 10000 })), source: "Strategy lab forward fill simulation" });
      return { family: "experiments", id: a.id, name: a.name, asOf: a.forward?.asOf || a.createdAt, status: a.status, archived: a.status === "retired",
        equity: a.forward?.equity ?? equity, forwardReturn: a.forward?.totalReturn ?? (a.equity0 > 0 ? equity / a.equity0 - 1 : null),
        backtestReturn: baseline?.totalReturn, backtestCagr: backtestGrowth(baseline), walkForward: baseline?.sharpe,
        backtestLabel: a.publishedRun ? "Published · pre-holdout" : "Experiment baseline", rules: a.strategy === "manual" ? ["Positions are entered by the user in the paper account."] :
          stockRules({ strategy: a.strategy, params: a.params }), settings: { strategy: a.strategy, params: a.params, tickers: a.tickers, allocations: a.allocations },
        periods: period("Experiment baseline", baseline, a.publishedRun ? "development" : "retrospective"), cash: a.forward?.cash ?? a.cash, positions: a.forward?.positions ?? positions,
        trades: a.forward?.recent ?? array(a.orders).slice(-20),
        evidence: value("Benchmark SPY total return", baseline?.benchmarkSPY?.totalReturn),
        ...recorded, riskHistory: recorded ? book.history.map(({ date, equity }) => [date, equity]) : null,
        evidenceMetadata: { output: typeof a.publishedRun === "string" ? a.publishedRun : null,
          provenance: baseline?.provenance, capital: { initial: a.equity0 }, forwardStart: a.forward?.start, trials: a.trialCounts,
          execution: { costs: baseline?.costModel, fillTiming: baseline?.execution },
          metrics: { annualTurnover: baseline?.annualTurnover, fillCount: baseline?.trades },
          input: { source: baseline ? "Local stock price panel" : null, through: baseline?.end },
          benchmark: baseline?.benchmarkSPY && { label: "SPY", ...baseline.benchmarkSPY } },
        forwardVersion: a.forward?.provenance,
        downloads: [...(recorded ? [{ key: "wizard-forward", label: "Forward paper equity" }] : []),
          ...(baseline?.monthlyEquity ? [{ key: "wizard-equity", label: "Backtest monthly equity" }] : [])],
      };
    });
    const autonomous = autonomousCandidates(dataDir).map((a) => {
      const book = verifiedBook(a.book);
      const paper = book && renderRecordedBook({ ...book, trades: book.fills.map((fill) => ({ ...fill,
        executionCost: Math.abs(fill.notional) * fill.cost_bps / 10000 })), source: "Frozen autonomous research ledger" });
      const history = paper && book.history.slice(1).map(({ date, equity }) => [date, equity]);
      const forward = history && replayStats(history.map(([at, equity]) => ({ at, equity })), a.design.initialEquity);
      const last = a.results.at(-1);
      const paused = ["version-paused", "history-paused"].includes(a.state);
      return { family: "autonomous", id: a.id, name: a.name, asOf: book?.asOf ?? a.createdAt,
        status: paused ? "Forward observation paused" : paper ? "Frozen forward paper" : "Awaiting first forward close",
        equity: book?.equity, cash: book?.cash, forwardReturn: forward?.totalReturn ?? null,
        ...(history && dailyChange(history, a.design.initialEquity)),
        backtestReturn: last.totalReturn, backtestCagr: backtestGrowth(last), backtestLabel: "Second development window", maxDrawdown: last.maxDrawdown,
        settings: { ...a.design, frozenVersion: a.version }, rules: [a.hypothesis, ...stockRules({ strategy: a.design.family, params: a.design.params })],
        periods: [...a.results.flatMap((screen, i) => period(`Development screen ${i + 1}`, screen, "development")),
          ...period("Frozen forward paper", forward, "forward-paper")],
        evidence: [{ label: "Origin", value: a.origin }, { label: "Proposal source", value: a.source },
          { label: "Frozen version", value: a.version },
          ...a.results.flatMap((screen, i) => value(`SPY return in development screen ${i + 1}`, pct(screen.benchmark.totalReturn)))],
        accountingNotice: a.stateMessage, ...paper, riskHistory: history,
        evidenceMetadata: { output: a.version, provenance: last.provenance, capital: { initial: a.design.initialEquity },
          selection: { method: "Bounded hypothesis search across two development windows", cutoff: a.cutoff },
          execution: { costs: last.costModel, fillTiming: last.fillTiming }, forwardStart: a.inception,
          benchmark: a.results.map((screen) => ({ ...screen.benchmark, start: screen.start, end: screen.end })),
          research: { origin: a.origin, version: a.version, proposedBy: a.source, hypothesis: a.hypothesis, development: a.results } },
        forwardVersion: a.provenance,
        downloads: history?.length ? [{ key: "wizard-forward", label: "Frozen forward equity" }] : [] };
    });
    const dollars = read(join(root, "dollar_paper", "status.json"));
    const intradayDollars = read(join(root, "dollar_paper", "intraday_status.json"));
    const dollarReplay = read(join(root, "dollar_paper", "intraday_replay.json"));
    const observation = read(join(root, "dollar_paper", "currency_watch_status.json"));
    const liveDollars = new Map(array(observation?.accounts).filter((row) => Number.isFinite(row.checkedMinute)).map((row) => [row.id, row]));
    const dollarModels = array(dollars?.accounts).map((row) => {
      const live = row.description && observation?.session > row.last && liveDollars.get(row.id);
      const a = live ? { ...row, ...live } : row;
      const session = array(intradayDollars?.accounts).find((r) => r.id === a.id);
      const replay = session?.replay ?? dollarReplay?.[a.id];
      const aAsOf = live ? observation.session : a.last;
      const equityHistory = array(row.history).map(({ date, equity }) => [date, equity]);
      const positions = a.ticker && a.shares > 0 ? { [a.ticker]: { shares: a.shares, basisPerShare: a.basis,
        last: a.markPrice ?? (a.equity - a.cash) / a.shares, marketValue: a.equity - a.cash, weight: (a.equity - a.cash) / a.equity } } : {};
      const book = (!a.ticker || Number.isFinite(a.markPrice)) && Array.isArray(a.fills) && renderRecordedBook({ initialEquity: 10000, cash: a.cash, equity: a.equity,
        asOf: aAsOf, trades: effectiveTrades(a.fills), positions, cashEvents: a.cashEvents ?? [], source: "Dollar ETF paper ledger" });
      if (a.description) return {
        family: "dollar", id: a.id, name: a.label, asOf: live ? observation.session : a.last, equity: a.equity, forwardReturn: a.equity / 10000 - 1,
        status: a.active ? (a.ticker ? `Paper shadow · holds ${a.ticker}` : live ? "Paper shadow · cash" : a.pending ? `Paper shadow · ${a.pending} next open` : "Paper shadow · waiting") : "Research only",
        ...(a.history?.length > 1 ? dailyChange(a.history.map((r) => [r.date, r.equity]), 10000) : {}),
        backtestReturn: a.backtest?.totalReturn, backtestCagr: backtestGrowth(a.backtest), backtestLabel: "2025+ evaluation", walkForward: a.backtest?.sharpe,
        holdout: a.backtest?.sharpe, maxDrawdown: a.backtest?.maxDrawdown,
        settings: { family: a.driver, maxSessions: a.hold, profitTrigger: a.profitTrigger, profitFraction: a.profitFraction,
          openingStop: a.stop, cashReserve: a.cashReserve, costPerSide: 0.0005 },
        rules: [a.description, "Close-based signals execute at the next available open. Five-minute Schwab candles check the positions, stops and profit trims during the session. The paper account has a 25% cash reserve at entry and keeps half of realized trading gains in cash."],
        periods: [...period("Development · 2016–2022", a.earlier), ...period("Validation · 2023–2024", a.validation),
          ...period("Evaluation · 2025 onward", a.backtest), ...period("Evaluation · double transaction cost", a.stressed)],
        cash: a.cash, positions: Object.entries(positions).map(([ticker, value]) => ({ ticker, ...value })),
        facts: [{ nextTarget: a.pending || "Cash" }], trades: array(a.fills).slice(-60).reverse(),
        evidence: [...value("Evaluation entries", a.backtest?.entries), ...value("Passed double-cost and trade-count screen", a.eligible ? "Yes" : "No")],
        evidenceMetadata: { provenance: dollars.provenance, capital: { initial: 10000 }, forwardStart: a.history?.[0]?.date,
          hasForward: Boolean(a.active), execution: { costs: { perSide: 0.0005 }, fillTiming: "Next open for daily signals, completed five-minute candles for intraday checks" },
          input: { source: "Dollar ETF price panel and configured predictors", through: dollars.asOf } },
        ...book, riskHistory: book && a.active ? equityHistory : null, riskMarkAt: live ? null : aAsOf,
        downloads: [{ key: "dollar-backtest", label: "Daily returns with sample labels" }, { key: "dollar-forward", label: "Forward equity" }],
      };
      return ({
      family: "dollar", id: a.id, name: a.label, asOf: a.last,
      archived: a.archived, status: a.archived ? "Archived forecast variant" : a.ticker ? `Holds ${a.ticker}` : a.pending ? `${a.pending} queued for the next open` : "Waiting for a signal",
      equity: a.equity, forwardReturn: a.equity / 10000 - 1,
      ...(a.history?.length > 1 ? dailyChange(a.history.map((r) => [r.date, r.equity]), 10000) : {}),
      backtestReturn: a.backtest?.totalReturn, backtestCagr: backtestGrowth(a.backtest), walkForward: a.backtest?.sharpe, backtestLabel: "2023 onward",
      settings: { signal: a.driver, lookbackSessions: a.lookback, forecastHorizonSessions: 5, positive: "UUP", negative: "UDN",
        costPerSide: 0.0005, openingEquity: 10000, cashReserve: a.cashReserve, profitTrigger: a.profitTrigger,
        profitFraction: a.profitFraction, dailyMaximumHoldingSessions: 30, intradayMaximumHoldingMinutes: 30 },
      rules: [`Uses ${a.lookback}-session movements in ${a.driver} and the dollar ETF’s own recent momentum to estimate the next five sessions.`,
        "Forecasts must clear a 0.15% cost buffer. UUP and UDN express opposite directions. Each account keeps at least 25% in cash at entry and reserves half of realized gains.",
        `The daily strategy can hold for 30 sessions. Its profit rule sells ${pct(a.profitFraction ?? 0)} of the position at a ${pct(a.profitTrigger ?? 0)} gain. The five-minute session model has a 30-minute holding cap and a lower gain trigger.`,
        "UUP provides bullish dollar exposure and UDN provides bearish dollar exposure through dollar-index futures."],
      periods: [...period("Earlier walk-forward", a.earlier), ...period("Later walk-forward", a.backtest)],
      evidenceMetadata: { provenance: dollars.provenance, capital: { initial: 10000 }, forwardStart: a.history?.[0]?.date,
        execution: { costs: { perSide: 0.0005 }, fillTiming: "Next open for daily signals" },
        input: { source: "Dollar ETF price panel and configured predictors", through: dollars.asOf } },
      facts: [{ held: a.ticker || "Cash", shares: a.shares, nextTarget: a.pending || "Cash", forecast: a.forecast }],
      recent: [...array(a.fills), ...array(session?.fills)].slice(-20), evidence: [
        ...value("Forecast horizon in sessions", 5), ...value("Reserved realized gains", a.profitCash),
        ...value("Five-minute replay sessions", replay?.sessions),
        ...value("Five-minute replay mean return per session", replay ? pct(replay.meanReturn) : null),
        ...value("Five-minute replay fills", replay?.fills),
        ...value("Matched sessions with both holding windows", replay?.matchedSessions),
        ...value("30-minute strategy, matched average daily return", replay?.matchedIntradayMean == null ? null : pct(replay.matchedIntradayMean)),
        ...value("30-session cap strategy, matched average daily return", replay?.matchedDailyMean == null ? null : pct(replay.matchedDailyMean)),
      ],
      downloads: [{ key: "dollar-backtest", label: "Dollar ETF backtest daily returns" },
        { key: "dollar-forward", label: "Forward equity and daily account record" }],
    });
    });
    const recorded = [...research, ...coinModels, ...fastModels, ...active, ...optionModels, ...experiments, ...autonomous, ...dollarModels];
    return { models: [...recorded.map((row) => row.rotating ? row : withTradingEvidence(row)), ...dynamicSummaries()],
      benchmarks: status.benchmarks ?? {} };
  };

  function series(model, key) {
    if (key === "dynamic-equity") return { columns: ["date", "equity", "phase"],
      rows: array(model.dynamicHistory).map(({ session, equity, final }) => [session, equity, final ? "closed" : "intraday"]) };
    const full = model.seriesInputs ?? model;
    const band = (d) => (day) => !d ? "" : day < d ? "selection" : "holdout";
    if (key === "stock-backtest") return { columns: ["date", "return", "evaluation"], rows: column(join(swarm, "returns_swing.csv"), model.id, band(model.holdoutDates.stock)) };
    if (key === "orb-backtest") return { columns: ["date", "return", "evaluation"], rows: column(join(swarm, "returns_daytrade.csv"), model.id, band(model.holdoutDates.orb)) };
    if (key === "stock-forward") return { columns: ["date", "equity"], rows: model.forwardEquityHistory };
    if (key === "crypto-backtest") return { columns: ["date", "return"], rows: column(join(crypto, "crypto_variant_returns.csv"), model.variant) };
    if (key === "crypto-short-backtest") return { columns: ["date", "return"],
      rows: column(join(crypto, "short", "crypto_short_returns.csv"), model.variant) };
    if (key === "crypto-forward") return { columns: ["date", "equity"], rows: column(join(paper, "forward_equity.csv"), model.id) };
    if (key === "dollar-backtest") {
      const file = join(root, "dollar_paper", "backtests.csv");
      if (!existsSync(file)) return null;
      return { columns: ["date", "return", "evaluation"], rows: readFileSync(file, "utf8").trimEnd().split(/\r?\n/)
        .slice(1).map((line) => line.split(",")).filter(([id]) => Number(id) === model.id)
        .map(([, date, r, phase]) => [date, Number(r), phase]) };
    }
    if (key === "dollar-forward") return { columns: ["date", "equity"], rows:
      array(read(join(root, "dollar_paper", "status.json"))?.accounts).find((r) => r.id === model.id)?.history?.map((r) => [r.date, r.equity]) };
    if (key === "intraday-equity") {
      const database = join(paper, "crypto_intraday.sqlite3");
      const decisions = decisionRows(database, model.id).filter((d) => Number.isFinite(d.equity) && d.at <= model.asOf);
      const rows = [...decisions.map((d) => [d.at, d.equity]), ...intradayMarks(database, model.id, model.asOf),
        ...array(model.dynamicHistory).map(({ at, equity }) => [at, equity])];
      return { columns: ["time_utc", "equity"], rows: rows.sort((a, b) => Date.parse(a[0]) - Date.parse(b[0])) };
    }
    if (key === "intraday-replay") return { columns: ["time_utc", "equity", "signal", "dollar_return"],
      rows: array(read(join(paper, "crypto_intraday_replay.json"))?.accounts?.[model.id]).map((r) => [r.at, r.equity, r.signal, r.dollarReturn]) };
    if (key === "crypto-candidate-replay" && model.family === "intraday") {
      const path = join(paper, `crypto_candidate_${model.id}.csv`);
      if (!existsSync(path)) return null;
      const [header, ...lines] = readFileSync(path, "utf8").trimEnd().split(/\r?\n/);
      const columns = header.split(",");
      return { columns, rows: lines.map((line) => line.split(",").map((cell, index) =>
        cell === "" ? null : ["time_utc", "signal", "fill_side"].includes(columns[index]) ? cell : Number(cell))) };
    }
    if (key === "crypto-decisions") return { columns: ["time", "signal", "reason", "spread", "dollar_return", "equity", "fill_side", "fill_price", "fill_quantity", "fill_fee", "short_carry"],
      rows: decisionRows(join(paper, "crypto_intraday.sqlite3"), model.id).reverse().map((d) => [d.at, d.signal, d.reason, d.spread,
        d.dollarReturn, d.equity, d.fill?.side, d.fill?.price, d.fill?.qty, d.fill?.fee, d.financing]) };
    if (key === "day-trades") return records(full.roundTrips ?? model.trades);
    if (key === "wizard-forward") return { columns: ["date", "equity"], rows: full.riskHistory };
    if (key === "generated-forward" || key === "legacy-entry-equity") return { columns: ["date", "equity", "phase"], rows: full.riskHistory };
    if (key === "wizard-equity") {
      const a = array(read(join(root, "experiments", "accounts.json"))?.accounts).find((row) => row.id === model.id);
      return { columns: ["date", "equity"], rows: Object.entries(a?.baseline?.monthlyEquity ?? {}) };
    }
    if (key === "generated-equity") {
      return { columns: ["date", "equity"], rows: Object.entries(generated(model.id)?.report.monthlyEquity ?? {}) };
    }
    if (key === "options-equity") return { columns: ["date", "equity"], rows: array(read(join(dataDir, "PaperOptions",
      model.id === 0 ? "vol_sleeve_paper.json" : "overlay_paper.json"))?.equityHistory).map((r) => [r.date, r.equity]) };
    if (key === "active-equity") {
      const file = read(join(root, model.id === 0 ? "paper_status.json" : "daytrade_status.json"));
      return { columns: ["date", "equity"], rows: full.riskHistory ?? (model.id === 0
        ? array(file?.equityHistory).map((r) => [r.date, r.equity])
        : array(file?.daily).map((r) => [r.session_date, r.equity]).reverse()) };
    }
    if (key === "backtest-metrics") return records(model.periods);
    if (key === "strategy-inputs") return { columns: ["parameter", "value"],
      rows: Object.entries(model.settings ?? {}).map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : v]) };
    if (key === "target-data") return records(model.facts);
    if (key === "positions") return records(model.positions);
    if (key === "trades") return records(model.trades);
    if (key === "cash-events") return records(model.cashEvents);
    if (key === "recent-decisions") return records(model.recent);
    if (key === "research-evidence") return records(model.evidence);
    return null;
  }

  const records = (rows) => {
    const data = array(rows);
    const columns = [...new Set(data.flatMap((r) => Object.keys(r)))];
    return { columns, rows: data.map((r) => columns.map((c) => typeof r[c] === "object" && r[c] != null ? JSON.stringify(r[c]) : r[c])) };
  };
  function model(family, id) {
    const data = ["generated", "dynamic"].includes(family) ? null : catalog();
    const original = data?.models.find((a) => a.family === family && String(a.id) === String(id));
    const row = family === "dynamic" ? dynamic(id) : original?.rotating ? rotationDetail(original, cryptoModel(id))
      : data ? original && displayModel(original) : generatedModel(generated(id));
    if (!row) return null;
    const downloads = [...row.downloads.filter(({ key }) => key === "crypto-decisions" ? existsSync(join(paper, "crypto_intraday.sqlite3"))
      : key === "crypto-candidate-replay" ? existsSync(join(paper, `crypto_candidate_${row.id}.csv`)) : series(row, key)?.rows?.length),
      ...array(row.periods).length ? [{ key: "backtest-metrics", label: "Recorded performance metrics" }] : [],
      { key: "strategy-inputs", label: "Strategy configuration and inputs" },
      ...array(row.facts).length ? [{ key: "target-data", label: "Current targets and signals" }] : [],
      ...array(row.positions).length ? [{ key: "positions", label: "Current positions CSV" }] : [],
      ...array(row.trades).length ? [{ key: "trades", label: "Trading history CSV" }] : [],
      ...array(row.cashEvents).length ? [{ key: "cash-events", label: "Cash adjustments CSV" }] : [],
      ...array(row.recent).length ? [{ key: "recent-decisions", label: "Recent recorded decisions" }] : [],
      ...array(row.evidence).length ? [{ key: "research-evidence", label: "Research evidence and diagnostics" }] : []];
    const { evidenceMetadata, forwardVersion, forwardConfiguration, riskHistory, riskMarkAt, roundTrips, ...details } = row;
    const evidenceManifest = buildEvidenceManifest(row, evidenceMetadata);
    if (forwardVersion) evidenceManifest.forwardReport = forwardVersion;
    const result = { ...details, evidenceManifest, downloads, ...(family === "stocks" ? { benchmarks: data.benchmarks } : {}) };
    Object.defineProperty(result, "seriesInputs", { value: { riskHistory, roundTrips } });
    return result;
  }

  function displayModel(model) {
    if (model.rotating) return model;
    const replay = legacy(model.family, model.id);
    const book = verifiedBook(replay?.book);
    if (!book) return model;
    const { funding, inception, provenance } = replay;
    const phase = (date) => date < inception ? "reconstructed" : "forward-paper";
    const ledger = renderRecordedBook({ ...book, trades: book.fills.map((fill) => ({ ...fill, phase: phase(fill.fill_date.slice(0, 10)),
      executionCost: Math.abs(fill.notional) * fill.cost_bps / 10000 })), source: "Native last-entry replay" });
    if (!ledger) return model;
    const marks = book.history.slice(1);
    const firstForward = marks.find(({ date }) => date >= inception)?.date;
    const history = [[funding, book.initialEquity, "opening"], ...marks.map(({ date, equity }) => [date, equity, phase(date)])];
    const forwardBase = book.history.findLast(({ date }) => date < inception)?.equity;
    const forwardReturn = firstForward && forwardBase > 0 ? book.equity / forwardBase - 1 : null;
    const periods = model.periods.filter(({ label, phase }) => phase !== "forward-paper" && !label.startsWith("Forward"));
    for (const [kind, label] of [["reconstructed", "Reconstructed paper"], ["forward-paper", "Prospective paper"]]) {
      const base = kind === "reconstructed" ? book.initialEquity : forwardBase;
      const stats = replayStats(marks.filter(({ date }) => phase(date) === kind).map(({ date: at, equity }) => ({ at, equity })), base);
      if (stats) periods.push(...period(label, stats, kind === "reconstructed" ? "retrospective" : kind));
    }
    return { ...model, ...ledger, ...dailyChange(history, book.initialEquity), equity: book.equity, cash: book.cash, asOf: book.asOf,
      status: firstForward ? "Forward paper" : "Paper · reconstructed", accountingNotice: replay.reason ?? null,
      paperInception: inception, paperFundedOn: funding, firstForward, forwardReturn,
      cumulativePaperReturn: book.equity / book.initialEquity - 1, periods, riskHistory: history,
      hasPriorPaperLedger: true, forwardVersion: provenance,
      evidence: [...model.evidence, { label: "Last qualifying historical fill", value: funding }],
      evidenceMetadata: { ...model.evidenceMetadata, forwardStart: inception },
      downloads: [{ key: "legacy-entry-equity", label: "Continuous paper equity" }, ...model.downloads] };
  }

  function generatedModel(run) {
    if (!run) return null;
    const { id, design, report, campaign, paper } = run;
    const p = report.performance;
    const book = verifiedBook(paper?.book);
    const opened = paper?.enrolledAt;
    const phase = (date) => date < paper.inception ? "reconstructed" : "forward-paper";
    const ledger = book ? renderRecordedBook({ ...book, trades: book.fills.map((fill) => ({ ...fill,
      phase: phase(fill.fill_date.slice(0, 10)), executionCost: Math.abs(fill.notional) * fill.cost_bps / 10000 })),
      cashEvents: book.cashEvents.map((event) => ({ ...event, phase: phase(event.fill_date.slice(0, 10)) })),
      source: "Generated strategy continuous paper ledger" }) :
      paper && !paper.book ? renderRecordedBook({ initialEquity: generatedCapital, cash: generatedCapital, equity: generatedCapital,
        asOf: paper.funding < paper.inception ? paper.funding : paper.openedOn,
        trades: [], positions: {}, cashEvents: [], source: "Generated paper opening balance" }) : null;
    const closes = book && ledger ? book.history.slice(1) : [];
    const history = closes.length ? [[paper.funding, generatedCapital, "opening"],
      ...closes.map(({ date, equity }) => [date, equity, phase(date)])] : null;
    const firstForward = closes.find(({ date }) => date >= paper.inception)?.date;
    const reconstructed = replayStats(closes.filter(({ date }) => date < paper.inception)
      .map(({ date: at, equity }) => ({ at, equity })), generatedCapital);
    const forwardBase = firstForward && book.history.findLast(({ date }) => date < firstForward)?.equity;
    const forward = firstForward && replayStats(closes.filter(({ date }) => date >= firstForward)
      .map(({ date: at, equity }) => ({ at, equity })), forwardBase);
    const pace = closes.length && Number.isFinite(p.cagr) && p.cagr >= -1
      ? generatedCapital * (1 + p.cagr) ** (closes.length / 252) : null;
    const comparison = Number.isFinite(pace) ? { sessions: closes.length, expectedEquity: pace, gap: book.equity - pace } : null;
    const raw = design.params;
    const revert = raw.lookback ? raw : {
      lookback: raw["meanrev.lookback"], entry_z: raw["meanrev.entry_z"],
      max_hold: raw["meanrev.max_hold"], stop_atr: raw["meanrev.stop_atr"],
    };
    const ruleParams = { ...raw, horizons: raw.horizons ?? raw["tsmom.horizons"], rebalance: raw.rebalance ?? raw["tsmom.rebalance"],
      overlay: Boolean(revert.lookback), mr_entry_z: revert.entry_z, mr_lookback: revert.lookback, mr_max_hold: revert.max_hold,
      regime: raw.regime_model ?? (revert.lookback ? "fixed" : null) };
    return { family: "generated", id, name: design.name, asOf: ledger?.accounting.asOf ?? p.end,
      status: paperStateLabel(paper?.state, book?.asOf, paper?.inception),
      createdAt: run.completedAt, paperInception: paper?.inception, paperFundedOn: paper?.funding, firstForward, comparison,
      hasPriorPaperLedger: paper?.hasPriorLedger,
      cumulativePaperReturn: ledger ? ledger.accounting.equity / generatedCapital - 1 : null,
      equity: ledger?.accounting.equity, cash: ledger?.accounting.cash,
      forwardReturn: forward?.totalReturn, ...(history && dailyChange(history, generatedCapital)),
      accountingNotice: paper?.reason ?? (paper?.entryState === "pending" ? "Waiting for the last-entry reconstruction." :
        !book && paper ? "The simulation opens in cash and waits for a qualifying signal." : null),
      ...ledger, riskHistory: history, forwardVersion: paper?.provenance,
      backtestReturn: p.totalReturn, backtestCagr: p.cagr, walkForward: p.sharpe, maxDrawdown: p.maxDrawdown,
      backtestLabel: "Generated development backtest", settings: { ...design, ...(paper && { paperVersion: paper.version }) },
      rules: [...stockRules({ strategy: design.family, params: ruleParams }),
        ...(revert.stop_atr ? [`The mean-reversion entry uses a protective stop at ${revert.stop_atr} times average true range.`] : []),
        `Eligible positions in this backtest: ${design.tickers.join(", ")}.`,
        design.allocations ? `Target weights on an entry signal: ${Object.entries(design.allocations).map(([ticker, weight]) => `${ticker} ${pct(weight)}`).join(", ")}.`
          : `The strategy uses model sizing with a ${pct(raw.gross_cap)} exposure cap and a ${pct(raw.per_name_cap)} per-position cap.`,
        "Automatically tested on the shared development window."],
      periods: [...period("Generated development backtest", { ...p, fills: report.fillCount }, "development"),
        ...period("Reconstructed paper", reconstructed && { ...reconstructed, fills: ledger.trades.filter((trade) => trade.phase === "reconstructed").length },
          "retrospective"),
        ...period("Prospective paper", forward && { ...forward, fills: ledger.trades.filter((trade) => trade.phase === "forward-paper").length }, "forward-paper")],
      evidence: [{ label: "Search selection", value: run.selection },
        { label: "After-cost annualized growth", value: pct(p.cagr) },
        { label: "Simulated fills", value: report.fillCount },
        { label: "SPY matched-period return", value: pct(report.benchmark.totalReturn) },
        ...value("Paper account enrolled", opened), ...value("Simulated funding date", paper?.funding),
        ...value("Historical entry search through", paper?.entrySearchThrough), ...value("Last qualifying historical fill", paper?.entryDate),
        ...value("Prospective eligibility begins", paper?.inception), ...value("First prospective close", firstForward),
        ...value("Frozen paper version", paper?.version), ...value("Forward paper status", paper?.reason)],
      evidenceMetadata: { provenance: report.provenance, output: `Generated strategy ${id}`, capital: { initial: design.initialEquity },
        input: { source: "Local daily stock and ETF prices", through: p.end, availability: "Development window before the sealed holdout" },
        selection: { method: run.selection, cutoff: campaign.end }, forwardStart: paper?.inception,
        benchmark: { label: "SPY", ...report.benchmark },
        execution: { costs: report.costModel, fillTiming: report.execution },
        metrics: { annualTurnover: report.annualTurnover, fillCount: report.fillCount },
        research: { origin: "automated_growth_search", stage: "development", completedAt: run.completedAt, cagr: p.cagr,
          paperFundedOn: paper?.funding, firstProspectiveClose: firstForward, backtestPaceComparison: comparison } },
      downloads: [...(Object.keys(report.monthlyEquity ?? {}).length ? [{ key: "generated-equity", label: "Backtest monthly equity" }] : []),
        ...(history?.length ? [{ key: "generated-forward", label: "Continuous paper equity" }] : [])] };
  }

  function forwardRisk() {
    const { models } = catalog();
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const histories = new Map(models.filter((model) => model.forwardEquityHistory || model.riskHistory)
      .map((model) => [`${model.family}/${model.id}`, { clock: "US stock session close", rows: model.forwardEquityHistory ?? model.riskHistory }]));
    for (const model of models.filter((model) => model.family === "crypto" && model.accounting)) {
      const rows = series(model, "crypto-forward")?.rows;
      if (rows?.length) histories.set(`crypto/${model.id}`, { clock: "Crypto UTC daily close", rows });
    }
    const cryptoCutoffs = new Map(models.filter((model) => model.family === "intraday" && model.accounting)
      .map((model) => [model.id, Date.parse(model.asOf) / 1000]));
    const file = join(paper, "crypto_intraday.sqlite3");
    if (cryptoCutoffs.size && existsSync(file)) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 1500");
        const rows = db.prepare(`SELECT account, unixepoch(json_extract(payload, '$.at')) AS closeTime,
          json_extract(payload, '$.equity') AS equity FROM decisions WHERE (candle % 86400) IN (85500, 82800)
          AND unixepoch(json_extract(payload, '$.at')) % 86400 = 0 ORDER BY candle`).iterate();
        for (const { account, closeTime, equity } of rows) {
          if (!(closeTime <= cryptoCutoffs.get(account))) continue;
          const key = `intraday/${account}`;
          if (!histories.has(key)) histories.set(key, { clock: "Crypto UTC daily close", rows: [] });
          histories.get(key).rows.push([new Date((closeTime - 1) * 1000).toISOString().slice(0, 10), equity]);
        }
      } finally { db.close(); }
    }
    const observation = observedStrategies(join(root, "forward-observation"), models);
    return { ...buildForwardRisk(models, histories, since), observation };
  }
  return { catalog, displayModel, model, series, forwardRisk };
}

export function encodeCsv({ columns, rows }) {
  const cell = (value) => {
    if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
    const text = String(value);
    const safe = typeof value !== "number" && /^[\s]*[=+@-]/.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  return [columns, ...rows].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
