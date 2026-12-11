import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { gridVersion, searchAssets } from "./strategy-search-grid.js";

const runFile = promisify(execFile);
export const exchangeSymbols = [...new Set([...searchAssets, "SPY", "DIA", "XLK", "XLF", "XLE", "NVDA", "AMZN", "META",
  "GOOGL", "TSLA", "JPM", "SHY", "HYG", "LQD", "TIP", "SLV", "DBC", "FXE", "FXY", "IBIT", "BITI", "ETHA", "VIXY"])];
export const spotCoins = ["BTC", "ETH", "SOL", "AVAX", "LINK"];
const assetNames = new Set([...exchangeSymbols, ...spotCoins]);
const frames = [3, 5, 10, 20];
const inverseFunds = new Map([["listed:SPY","listed:SH"],["listed:QQQ","listed:PSQ"]]);
export const signalMethods = ["Trend", "Breakout", "Pullback", "Acceleration"];
const calendar = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
export const sessionDate = (clock) => calendar.format(clock);
const minute = 60_000;
export const marketCadence = 30_000;
const twoMinutes = 2 * minute;
const utcDate = (clock) => new Date(clock).toISOString().slice(0, 10);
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
if cal.is_session(day):
    previous = cal.previous_session(day)
    print(json.dumps([int(cal.session_open(day).timestamp()*1000), int(cal.session_close(day).timestamp()*1000),
                      str(previous.date()), int(cal.session_close(previous).timestamp()*1000), str(cal.previous_session(previous).date())]))
else:
    print('null')`;

export function createSessionClock(python) {
  let cached;
  return async (clock) => {
    const date = sessionDate(clock);
    if (cached?.date === date) return cached.session;
    const { stdout } = await runFile(python, ["-c", sessionCommand, date], { windowsHide: true, timeout: 15_000 });
    const times = JSON.parse(stdout.trim());
    const session = times ? { date, open: times[0], close: times[1], previous: times[2],
      previousClose: times[3], previousPrior: times[4] } : null;
    cached = { date, session };
    return session;
  };
}

const spotPath = (dataDir, coin) => join(dataDir, "Research", "crypto", "spot", `${coin}.csv`);

function closeRevision(dataDir, day, listed, coins) {
  const dbPath = join(dataDir, "prices.sqlite3");
  let stock = [];
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const latest = db.prepare("SELECT date,close FROM daily_prices WHERE ticker=? AND date<? AND close>0 ORDER BY date DESC LIMIT 1");
      stock = listed.map((symbol) => latest.get(symbol, day));
    } finally { db.close(); }
  }
  const spot = coins.map((symbol) => {
    const file = statSync(spotPath(dataDir, symbol), { throwIfNoEntry: false });
    return file && [file.mtimeMs, file.size];
  });
  return JSON.stringify([stock, spot]);
}

function history(dataDir, day, utcDay, stocks, coins) {
  const bySymbol = new Map();
  const file = join(dataDir, "prices.sqlite3");
  let latest = null;
  if (existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare("SELECT date, close FROM daily_prices WHERE ticker=? AND date<? AND close>0 ORDER BY date DESC LIMIT 220");
      for (const symbol of stocks) {
        const bars = rows.all(symbol, day);
        bySymbol.set("listed:"+symbol, bars.reverse());
      }
      latest = bySymbol.get("listed:SPY")?.at(-1)?.date ?? null;
    } finally { db.close(); }
  }
  for (const coin of coins) {
    const path = spotPath(dataDir, coin);
    if (!existsSync(path)) continue;
    const bars = readFileSync(path, "utf8").trim().split(/\r?\n/).slice(1).map((line) => {
      const [date, , , , close] = line.split(",");
      return { date, close: Number(close) };
    }).filter(({ close }) => close > 0);
    bySymbol.set("spot:"+coin, bars.filter(b => b.date < utcDay).slice(-230));
  }
  return { bySymbol, latest };
}

function recordedClosingQuotes(dataDir, cutoffs) {
  const result = new Map();
  const path = join(dataDir, "Research", "dynamic-paper.sqlite3");
  if (!cutoffs.length || !existsSync(path)) return result;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='market_evidence'").get()) return result;
    const rows = db.prepare(`SELECT payload FROM market_evidence WHERE bucket BETWEEN ? AND ? AND at BETWEEN ? AND ? ORDER BY bucket DESC`);
    for (const { prefix, close, keys } of cutoffs) {
      const start = close - twoMinutes;
      for (const { payload } of rows.all(Math.floor(start / marketCadence), Math.floor(close / marketCadence), start, close)) {
        let tape;
        try { tape = JSON.parse(inflateRawSync(payload)); } catch { continue; }
        for (const [symbol, q] of [...(tape.quotes ?? []), ...(tape.policy?.quotes ?? [])]) {
          const type = q.assetType === "CRYPTO" ? "spot" : q.assetType === "EQUITY" ? "listed" : null;
          const key = symbol.includes(":") ? symbol : `${type}:${symbol}`;
          if (type !== prefix || !keys.has(key) || !Number.isFinite(q.at) || q.at < start || q.at > tape.at ||
              !Number.isFinite(q.mid) || q.mid <= 0 || q.at <= (result.get(key)?.at ?? -Infinity)) continue;
          result.set(key, { price: q.mid, at: q.at });
        }
      }
    }
  } finally { db.close(); }
  return result;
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

function rankSignals(ticker, q, source, vote) {
  if (!source) return [];
  const { fee, slip } = executionCost(q.assetType);
  const spread = (q.ask - q.bid) / q.mid;
  const friction = 2 * (fee + slip) + spread;
  const found = [];
  for (const n of frames) {
    const signal = qualified(source.prices, q.mid, n);
    for (const method of signalMethods) {
      const stats = source.fit.get(n)[method];
      if (!signal[method] || stats.n < 8) continue;
      const edge = stats.sum / (stats.n + 12) - friction;
      if (edge > 0) found.push({ ticker, method, n, edge, samples:stats.n, spread,
        sourceModel:vote?.example ?? null, support:vote?.count ?? 0, historyThrough:source.lastDate,
        ...(source.closeQuoteAt != null && { closeSource: "recorded quote", closeQuoteAt: source.closeQuoteAt }) });
    }
  }
  return found;
}

function weakening(prices, price, n) {
  return price < prices.at(-1) && price < prices.at(-n) * .997;
}

function fitDownside(bars, product, selling) {
  const nextPrices = new Map(product.map(b => [b.date,b.close]));
  const closes = bars.map(b=>b.close);
  return frames.map(n => {
    let sum=0, samples=0;
    for (let i=n; i<bars.length-1; i++) {
      if (!weakening(closes.slice(i-n,i),closes[i],n)) continue;
      const start=nextPrices.get(bars[i].date), end=nextPrices.get(bars[i+1].date);
      if (!(start>0 && end>0)) continue;
      const change = Math.max(-.2,Math.min(.2,end/start-1));
      sum += selling ? -change : change;
      samples++;
    }
    return { n, samples, expected:sum/(samples+12) };
  });
}

export function liveQuote(quote, assetType, clock, session) {
  const { bid, ask, delayed } = quote ?? {};
  const window = assetType === "CRYPTO" ? null : equityWindow(session, clock);
  const sideTimes = [quote?.bidTime, quote?.askTime].filter(Number.isFinite);
  const at = assetType === "CRYPTO" ? quote?.tradeTime : sideTimes.length === 2 ? Math.min(...sideTimes)
    : quote?.quoteTime ?? (window?.kind === "regular" ? quote?.tradeTime : null);
  if (delayed || ![bid, ask, at].every(Number.isFinite) || !(bid > 0 && ask >= bid) ||
      at < clock - 120_000 || at > clock || (assetType !== "CRYPTO" && sideTimes.some(t => t < clock-120_000 || t>clock || t<window?.start))) return null;
  if (assetType !== "CRYPTO" && (!window || at < window.start || at >= window.end)) return null;
  const mid = (ask + bid) / 2;
  if ((ask - bid) / mid > .025) return null;
  const quoteBook = Number.isFinite(quote.bidSize) && quote.bidSize>0 && Number.isFinite(quote.askSize) && quote.askSize>0;
  return { at, mid, ask, bid, assetType, ...(quoteBook ? {bidSize:quote.bidSize,askSize:quote.askSize} : {}) };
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

function verifiedHoldings(dataDir, refs, date, at) {
  const found = new Map();
  const file = join(dataDir,"Research","experiments",`strategy-search-v${gridVersion}.sqlite3`);
  if (!refs.length || !date || !existsSync(file)) return found;
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    const select = db.prepare(`SELECT a.book FROM generated_accounts a JOIN trials t ON t.id=a.trial
      WHERE a.trial=? AND a.implementation=? AND a.as_of=? AND a.state='observing' AND a.enrolled_at<=?
      AND t.status='complete' AND t.completed_at<=? AND a.book IS NOT NULL`);
    const known = new Date(at).toISOString();
    for (const {id,implementation} of refs) {
      const row = select.get(id,implementation,date,known,known);
      if (!row) continue;
      for (const [symbol,p] of Object.entries(JSON.parse(row.book).positions ?? {})) {
        if (!(p.shares>0)) continue;
        const ids=found.get("listed:"+symbol) ?? new Set();
        ids.add(id);
        found.set("listed:"+symbol,ids);
      }
    }
  } finally { db.close(); }
  return found;
}

export function createDynamicFeed({ dataDir, stockQuotes, cryptoQuote, cryptoBook, published = () => [], bottomMarket, now = Date.now,
  confirmation = true, historyTtl = 300_000 }) {
  let training, support, trainedAt, supportAt;
  return async (session, requested = [], references = [], held = []) => {
    const start = now(), day = sessionDate(start);
    const utcDay = utcDate(start);
    const validKey = /^(listed|spot):[A-Z][A-Z0-9.-]{0,9}$/;
    const heldKeys = [...new Set(held.filter(k => validKey.test(k)))].sort();
    const keys = new Set(requested.filter(k => validKey.test(k)));
    const requestedSet = JSON.stringify([heldKeys, [...keys].sort()]);
    const symbolsWithPrefix = (items, prefix) => [...items].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    const symbolsFor = (base, prefix) => [...new Set([...symbolsWithPrefix(heldKeys, prefix), ...base, ...symbolsWithPrefix(keys, prefix)])];
    const listed = symbolsFor([...exchangeSymbols,"SH","PSQ"],"listed:"), spot = symbolsFor(spotCoins,"spot:");
    const listedPriority = [...new Set(["SPY", ...symbolsWithPrefix(heldKeys, "listed:")])];
    const revision = closeRevision(dataDir, day, listedPriority, spot);
    if (trainedAt === undefined || training.day !== day || training.utcDay !== utcDay || training.requestedSet !== requestedSet ||
        training.revision !== revision || start - trainedAt >= historyTtl) {
      const { bySymbol, latest } = history(dataDir, day, utcDay, listed, spot);
      training = { day, utcDay, latest, requestedSet, revision, inputs: new Map([...bySymbol].filter(([, bars]) => bars.length >= 50).map(([ticker, bars]) => {
        const prices = bars.map((r) => r.close);
        return [ticker, { prices, lastDate: bars.at(-1).date, fit: fitHistory(prices) }];
      })) };
      training.downside = [];
      for (const [id, bars] of bySymbol) {
        if (!training.inputs.has(id)) continue;
        training.downside.push({ id, key:id, product:id, action:"sell", stats:fitDownside(bars,bars,true) });
        const hedge = inverseFunds.get(id);
        if (hedge && training.inputs.has(hedge)) {
          training.downside.push({ id, key:id, product:hedge, action:"hedge", stats:fitDownside(bars,bySymbol.get(hedge),false) });
        }
      }
      trainedAt = start;
    }
    const refKey = references.map(r=>r.id+"/"+r.implementation).sort().join(",");
    const confirmationDate = session?.previous ?? training.latest;
    if (!support || support.date !== confirmationDate || support.refKey !== refKey || start - supportAt >= 300_000) {
      support = { ...(confirmation ? publishedVotes(dataDir, confirmationDate, published) : {votes:new Map(),scanned:0}),
        verified:verifiedHoldings(dataDir,references,confirmationDate,start),refKey,date:confirmationDate };
      supportAt = start;
    }
    const symbols = equityWindow(session, start) ? listed : [];
    const bookCoins = cryptoBook ? spot.filter(t => keys.has("spot:" + t)) : [];
    const [stocks, ticks, books] = await Promise.all([
      Promise.resolve().then(() => symbols.length ? stockQuotes(symbols) : { quotes: {} }).catch(() => ({ quotes: {} })),
      Promise.allSettled(spotCoins.map(coin => cryptoQuote(coin))),
      Promise.allSettled(bookCoins.map(coin => cryptoBook(coin))),
    ]);
    const clock = now();
    const map = new Map(), research = new Map();
    for (const ticker of symbols) {
      const raw = stocks.quotes?.[ticker];
      const quote = liveQuote(raw, "EQUITY", clock, session);
      if (!quote) continue;
      const key = "listed:"+ticker;
      if (exchangeSymbols.includes(ticker)) map.set(ticker,quote);
      if (["EQUITY","ETF"].includes(raw.assetType) && raw.realtime === true &&
          raw.bidSize>0 && raw.askSize>0 && Number.isFinite(raw.bidTime) && Number.isFinite(raw.askTime))
        research.set(key, { ...quote, bidSize:raw.bidSize, askSize:raw.askSize });
    }
    for (const [i, ticker] of spotCoins.entries()) {
      const quote = liveQuote(ticks[i].value, "CRYPTO", clock, session);
      if (!quote) continue;
      map.set(ticker,quote);
    }
    for (const [i, coin] of bookCoins.entries()) {
      const raw = books[i].value;
      const q = liveQuote(raw, "CRYPTO", clock, session);
      if (q && raw.bidSize > 0 && raw.askSize > 0) {
        research.set("spot:"+coin, { ...q, bidSize:raw.bidSize, askSize:raw.askSize });
      }
    }
    const expectedSpot = utcDate(Date.parse(utcDay) - 86400000);
    const closingWindows = [
      { prefix: "listed", close: session?.previousClose, date: session?.previous, prior: session?.previousPrior },
      { prefix: "spot", close: Date.parse(utcDay), date: expectedSpot, prior: utcDate(Date.parse(utcDay) - 2 * 86400000) },
    ];
    const needed = closingWindows.filter(({ close, prior }) => Number.isFinite(close) && close <= start && prior)
      .map(({ prefix, close, prior }) => ({ prefix, close, keys: new Set([...training.inputs]
        .filter(([key, source]) => key.startsWith(prefix + ":") && source.lastDate === prior).map(([key]) => key)) }))
      .filter(({ keys }) => keys.size);
    const closingQuotes = recordedClosingQuotes(dataDir, needed);
    const effective = (key) => {
      const source = training.inputs.get(key);
      const quote = closingQuotes.get(key);
      if (!quote) return source;
      const expected = key.startsWith("listed:") ? session.previous : expectedSpot;
      return { ...source, prices: [...source.prices, quote.price], lastDate: expected, closeQuoteAt: quote.at };
    };
    const candidates = [], proposals = [];
    for (const [ticker, q] of map) {
      const key = (q.assetType === "EQUITY" ? "listed:" : "spot:") + ticker;
      candidates.push(...rankSignals(ticker, q, effective(key), support.votes.get(ticker)));
    }
    for (const [key, q] of research) {
      const source = training.inputs.get(key);
      const expectedClose = q.assetType === "EQUITY" ? session?.previous : expectedSpot;
      if (!source || source.lastDate !== expectedClose) continue;
      const symbol = key.slice(7);
      const vote = q.assetType === "EQUITY" && exchangeSymbols.includes(symbol) ? support.votes.get(symbol) : null;
      proposals.push(...rankSignals(key, q, source, vote));
    }
    for (const {id,key,product,action,stats} of training.downside) {
      const trigger=research.get(key), q=research.get(product);
      if (!trigger || !q) continue;
      const source=training.inputs.get(id);
      const through=q.assetType==="EQUITY" ? session?.previous : expectedSpot;
      if (source.lastDate!==through || (action==="hedge" && training.inputs.get(product)?.lastDate!==through)) continue;
      const spread=(q.ask-q.bid)/q.mid;
      const {fee,slip}=executionCost(q.assetType);
      for (const {n,samples,expected} of stats) {
        const edge=expected-spread-2*(fee+slip);
        if (samples>=8 && edge>0 && weakening(source.prices,trigger.mid,n))
          proposals.push({ticker:product,trigger:key,action,method:action==="sell"?"Sell on weakness":"Funded inverse",
            n,samples,edge,spread,historyThrough:through,support:0,sourceModel:null});
      }
    }
    for (const c of proposals) c.confirmingTrials = [...(support.verified.get(c.ticker) ?? [])];
    const bottoming = bottomMarket?.scan(map, clock);
    const spyClose=training.inputs.get("listed:SPY")?.prices.at(-1), spyQuote=research.get("listed:SPY");
    const move=spyQuote && spyClose>0 ? spyQuote.mid/spyClose-1 : null;
    const regime=move==null ? "unknown" : move<-.005 ? "falling" : move>.005 ? "rising" : "sideways";
    const spy=training.inputs.get("listed:SPY");
    const priorTrend=spy?.lastDate===session?.previous && spy?.prices.length>=22
      ? (spy.prices.at(-1)>spy.prices.at(-22)?"up":"down") : "unknown";
    const heldCloses = heldKeys.map((key) => {
      const expected = key.startsWith("listed:") ? session?.previous : expectedSpot;
      const source = effective(key);
      return { key, expected, through: source?.lastDate ?? null, quoteAt: source?.closeQuoteAt ?? null };
    });
    return { at: clock, quotes: map, candidates, bottoming, scanned: support.scanned, inputs: training.inputs.size,
      heldCloses,
      policyMarket: { at:clock, quotes:research, candidates:proposals,regime,priorTrend },
      quoteStatus: stocks.schwab?.reason ?? null };
  };
}
