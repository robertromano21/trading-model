import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gridVersion, searchAssets } from "./strategy-search-grid.js";

const runFile = promisify(execFile);
export const exchangeSymbols = [...new Set([...searchAssets, "SPY", "DIA", "XLK", "XLF", "XLE", "NVDA", "AMZN", "META",
  "GOOGL", "TSLA", "JPM", "SHY", "HYG", "LQD", "TIP", "SLV", "DBC", "FXE", "FXY", "IBIT", "BITI", "ETHA", "VIXY"])];
export const spotCoins = ["BTC", "ETH", "SOL", "AVAX", "LINK"];
const assetNames = new Set([...exchangeSymbols, ...spotCoins]);
const frames = [3, 5, 10, 20];
export const signalMethods = ["Trend", "Breakout", "Pullback", "Acceleration"];
const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
export const sessionDate = (clock) => calendar.format(clock);
const minute = 60_000;
export const executionCost = (assetType) => assetType === "CRYPTO"
  ? { fee: .0075, slip: .0005 } : { fee: 0, slip: .0001 };

export function easternDay(clock) {
  const date = sessionDate(clock);
  // Eastern midnight falls at 04:00 or 05:00 UTC. This also handles the dates on which the offset changes later in the day.
  const guess = Date.parse(`${date}T04:00:00Z`);
  return { date, start: sessionDate(guess) === date ? guess : guess + 60 * minute };
}

export function equityWindow(session, clock) {
  if (!session) return null;
  const { open, close } = session;
  const end = close + 240 * minute;
  if (clock >= open && clock < close) return { kind: "regular", start: open, end };
  if (clock >= open - 150 * minute && clock < open - 5 * minute) return { kind: "pre-market", start: open - 150 * minute, end };
  if (clock >= close + 5 * minute && clock < end) return { kind: "after-hours", start: close + 5 * minute, end };
  return null;
}

const sessionCommand = `import json, sys, exchange_calendars as ec
cal = ec.get_calendar("XNYS")
day = sys.argv[1]
print(json.dumps([int(cal.session_open(day).timestamp()*1000), int(cal.session_close(day).timestamp()*1000)] if cal.is_session(day) else None))`;

export function createSessionClock(python) {
  let cached;
  return async (clock) => {
    const date = sessionDate(clock);
    if (cached?.date === date) return cached.session;
    const { stdout } = await runFile(python, ["-c", sessionCommand, date], { windowsHide: true, timeout: 15_000 });
    const times = JSON.parse(stdout.trim());
    const session = times ? { date, open: times[0], close: times[1] } : null;
    cached = { date, session };
    return session;
  };
}

function history(dataDir, day) {
  const bySymbol = new Map();
  const file = join(dataDir, "prices.sqlite3");
  let latest = null;
  if (existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare("SELECT date, close FROM daily_prices WHERE ticker=? AND date<? AND close>0 ORDER BY date DESC LIMIT 220");
      for (const symbol of exchangeSymbols) {
        const bars = rows.all(symbol, day);
        bySymbol.set(symbol, bars.reverse());
      }
      latest = bySymbol.get("SPY")?.at(-1)?.date ?? null;
    } finally { db.close(); }
  }
  for (const coin of spotCoins) {
    const path = join(dataDir, "Research", "crypto", "spot", `${coin}.csv`);
    if (!existsSync(path)) continue;
    const bars = readFileSync(path, "utf8").trim().split(/\r?\n/).slice(1).slice(-230).map((line) => {
      const [date, , , , close] = line.split(",");
      return { date, close: Number(close) };
    }).filter(({ date, close }) => date < day && close > 0);
    bySymbol.set(coin, bars);
  }
  return { bySymbol, latest };
}

function qualified(prices, price, n) {
  const previous = prices.at(-1), earlier = prices.at(-n), older = prices.at(-2 * n);
  const t = price / earlier - 1, previousTrend = earlier / older - 1, change = price / previous - 1;
  return {
    Trend: t > .003 && change >= 0,
    Breakout: price > Math.max(...prices.slice(-n)) && change > .001,
    Pullback: previous / earlier - 1 < -.005 && change > .002,
    Acceleration: t > .002 && t - previousTrend > .002 && change >= 0,
  };
}

function fitHistory(prices) {
  return new Map(frames.map((n) => {
    const totals = Object.fromEntries(signalMethods.map((method) => [method, { sum: 0, n: 0 }]));
    for (let i = 2 * n; i < prices.length - 1; i++) {
      const found = qualified(prices.slice(i - 2 * n, i), prices[i], n);
      const next = Math.max(-.2, Math.min(.2, prices[i + 1] / prices[i] - 1));
      for (const method of signalMethods) {
        if (found[method]) { totals[method].sum += next; totals[method].n++; }
      }
    }
    return [n, totals];
  }));
}

export function liveQuote(quote, assetType, clock, session) {
  const { bid, ask, delayed } = quote ?? {};
  const window = assetType === "CRYPTO" ? null : equityWindow(session, clock);
  const sideTimes = [quote?.bidTime, quote?.askTime].filter(Number.isFinite);
  const at = assetType === "CRYPTO" ? quote?.tradeTime : sideTimes.length === 2 ? Math.min(...sideTimes)
    : quote?.quoteTime ?? (window?.kind === "regular" ? quote?.tradeTime : null);
  if (delayed || ![bid, ask, at].every(Number.isFinite) || !(bid > 0 && ask >= bid) ||
      at < clock - 120_000 || at > clock + 5_000) return null;
  if (assetType !== "CRYPTO" && (!window || at < window.start || at >= window.end)) return null;
  const mid = (ask + bid) / 2;
  if ((ask - bid) / mid > .025) return null;
  return { at, mid, ask, bid, assetType };
}

function addVotes(models, votes, latest) {
  for (const model of models) {
    if (!Number.isFinite(model.backtestCagr) || model.backtestCagr <= 0 || model.dailyDate !== latest) continue;
    for (const p of Array.isArray(model.positions) ? model.positions : []) {
      const symbol = p.ticker ?? p.symbol;
      if (!assetNames.has(symbol) || !(Number(p.shares ?? p.quantity ?? p.qty) > 0)) continue;
      const vote = votes.get(symbol) ?? { count: 0, example: null };
      vote.count++;
      vote.example ??= `${model.family}/${model.id}`;
      votes.set(symbol, vote);
    }
  }
}

function publishedVotes(dataDir, latest, published) {
  const votes = new Map();
  const file = join(dataDir, "Research", "experiments", `strategy-search-v${gridVersion}.sqlite3`);
  let scanned = 0;
  if (!latest) return { votes, scanned };
  if (existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='generated_accounts'").get()) {
        const rows = db.prepare(`SELECT a.trial, a.backtest_cagr, json_extract(a.book,'$.positions') AS positions
          FROM generated_accounts a WHERE a.as_of=? AND a.state='observing' AND a.book IS NOT NULL`);
        for (const row of rows.iterate(latest)) {
          scanned++;
          addVotes([{ family: "generated", id: row.trial, backtestCagr: row.backtest_cagr, dailyDate: latest,
            positions: Object.entries(JSON.parse(row.positions ?? "{}")).map(([ticker, position]) => ({ ticker, ...position })) }], votes, latest);
        }
      }
    } finally { db.close(); }
  }
  const existing = published();
  addVotes(existing, votes, latest);
  return { votes, scanned: scanned + existing.length };
}

export function createDynamicFeed({ dataDir, stockQuotes, cryptoQuote, published = () => [], bottomMarket, now = Date.now }) {
  let training, support, trainedAt, supportAt;
  return async (session) => {
    const start = now(), day = sessionDate(start);
    if (trainedAt === undefined || training.day !== day || start - trainedAt >= 300_000) {
      const { bySymbol, latest } = history(dataDir, day);
      training = { day, latest, inputs: new Map([...bySymbol].filter(([, bars]) => bars.length >= 50).map(([ticker, bars]) => {
        const prices = bars.map((r) => r.close);
        return [ticker, { prices, fit: fitHistory(prices) }];
      })) };
      trainedAt = start;
    }
    if (!support || support.date !== training.latest || start - supportAt >= 300_000) {
      support = { ...publishedVotes(dataDir, training.latest, published), date: training.latest };
      supportAt = start;
    }
    const symbols = equityWindow(session, start) ? exchangeSymbols : [];
    const [stocks, ...coins] = await Promise.allSettled([
      symbols.length ? stockQuotes(symbols) : { quotes: {} },
      ...spotCoins.map((coin) => cryptoQuote(coin)),
    ]);
    const clock = now();
    const map = new Map();
    for (const ticker of symbols) {
      const quote = liveQuote(stocks.value?.quotes?.[ticker], "EQUITY", clock, session);
      if (quote) map.set(ticker, quote);
    }
    for (const [i, ticker] of spotCoins.entries()) {
      const quote = liveQuote(coins[i].value, "CRYPTO", clock, session);
      if (quote) map.set(ticker, quote);
    }
    const candidates = [];
    for (const [ticker, q] of map) {
      const source = training.inputs.get(ticker);
      if (!source) continue;
      const { prices, fit } = source;
      const { fee, slip } = executionCost(q.assetType);
      const friction = 2 * (fee + slip) + (q.ask - q.bid) / q.mid;
      const vote = support.votes.get(ticker);
      for (const n of frames) {
        const signals = qualified(prices, q.mid, n);
        for (const method of signalMethods) {
          const stats = fit.get(n)[method];
          if (!signals[method] || stats.n < 8) continue;
          const edge = stats.sum / (stats.n + 12) - friction;
          if (edge > 0) candidates.push({ ticker, method, n, edge, samples: stats.n,
            support: vote?.count ?? 0, sourceModel: vote?.example ?? null });
        }
      }
    }
    const bottoming = bottomMarket?.scan(map, clock);
    return { at: clock, quotes: map, candidates, bottoming, scanned: support.scanned, inputs: training.inputs.size,
      quoteStatus: stocks.value?.schwab?.reason ?? null };
  };
}
