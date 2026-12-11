import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { actionableSignals, paperEngineVersion } from "./dynamic-paper-policy.js";
import { completedLearning, learnMarket, learningSchema, learningScore } from "./dynamic-paper-learning.js";
import { forecastHorizons,horizonSchema,matureHorizons,readMarkerBenchmark } from "./dynamic-paper-horizons.js";
import { createCryptoHandoff } from "./crypto-rotation.js";
import { easternDay, equityWindow, executionCost, marketCadence, sessionDate, signalMethods } from "./dynamic-paper-market.js";

const capital = 10_000;
const minute = 60_000;
const cadence = marketCadence;
const rules = [
  "Ranks triggered trend, breakout, pullback and acceleration signals by estimated next-session return after estimated round-trip costs.",
  "Uses completed daily data for the historical estimate and fresh execution quotes for live decisions. Current positive-CAGR published positions provide a modest confirmation.",
  "Books simulated fills at the bid or ask with slippage and fees. Equities can trade in the U.S. pre-market and after-hours windows. Spot crypto can trade around the clock.",
  "Attempts to close equities near the end of the extended session. Spot crypto can stay open across midnight if its exit rules allow.",
];
const schema = `
CREATE TABLE IF NOT EXISTS program(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL);
INSERT OR IGNORE INTO program VALUES(1,0);
CREATE TABLE IF NOT EXISTS cohorts(session TEXT PRIMARY KEY, opened_at TEXT NOT NULL, accounts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, session TEXT NOT NULL, config TEXT NOT NULL, cash REAL NOT NULL,
  equity REAL NOT NULL, peak REAL NOT NULL, drawdown REAL NOT NULL DEFAULT 0, updated_at TEXT,
  positions TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'Awaiting a signal', retired_at TEXT);
CREATE TABLE IF NOT EXISTS daily(account INTEGER NOT NULL, session TEXT NOT NULL, base REAL NOT NULL, equity REAL NOT NULL,
  at TEXT NOT NULL, final INTEGER NOT NULL DEFAULT 0, fill_count INTEGER NOT NULL DEFAULT 0, halted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account,session));
CREATE INDEX IF NOT EXISTS dynamic_closed ON daily(account, final, session DESC);
CREATE TABLE IF NOT EXISTS fills(id INTEGER PRIMARY KEY, account INTEGER NOT NULL, session TEXT NOT NULL, at TEXT NOT NULL,
  ticker TEXT NOT NULL, asset_type TEXT NOT NULL, shares REAL NOT NULL, fill_price REAL NOT NULL,
  execution_cost REAL NOT NULL, reason TEXT NOT NULL, method TEXT, estimated_edge REAL, samples INTEGER, source_model TEXT);
CREATE INDEX IF NOT EXISTS dynamic_fills ON fills(account,id);
CREATE TABLE IF NOT EXISTS snapshots(session TEXT NOT NULL, bucket INTEGER NOT NULL, PRIMARY KEY(session,bucket));
CREATE TABLE IF NOT EXISTS market_evidence(bucket INTEGER PRIMARY KEY, at INTEGER NOT NULL, payload BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS extended_orders(account INTEGER PRIMARY KEY, intents TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS paper_order_terms(fill_id INTEGER PRIMARY KEY, order_type TEXT NOT NULL, limit_price REAL, placed INTEGER, quote_at INTEGER);
`;

function configuration(id) {
  // Keep existing policies frozen. Vary parameters reproducibly without using any future data to configure cohorts.
  let seed = (id ^ 0x9e3779b9) | 0;
  const next = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
  const take = (options) => options[Math.floor(next() * options.length)];
  return { version: 1, preference: take(signalMethods), n: take([3, 5, 10, 20]),
    positions: take([1, 2, 3, 4]), cashFloor: take([.25, .32, .4]), positionCap: take([.2, .28, .36, .45]),
    minEdge: .00015 + next() * .0009, improvement: .0004 + next() * .002,
    stop: .003 + next() * .012, target: .005 + next() * .022,
    minHold: take([5, 10, 15, 20]), maxHold: take([30, 60, 120, 240]), lossLimit: take([.01, .015, .02]),
    maxFills: take([8, 12, 16, 20]) };
}

function modeledPrice(q, buy) {
  const { fee, slip } = executionCost(q.assetType);
  const price = buy ? q.ask * (1 + slip) : q.bid * (1 - slip);
  return { price, fee };
}

function prepareCandidates(candidates, config) {
  const best = new Map();
  for (const c of candidates) {
    if (c.action === "sell" || c.edge < config.minEdge) continue;
    const priority = c.edge * (1 + (c.method === config.preference ? .12 : 0) + (c.n === config.n ? .08 : 0)
      + Math.min(.1, Math.log1p(c.support) * .015));
    if (priority > (best.get(c.ticker)?.priority ?? 0)) best.set(c.ticker, { ...c, priority });
  }
  return best;
}

function updateAccount(account, config, mark, snapshot, day, equity, allowEntries, insertFill, previousOrders) {
  const held = JSON.parse(account.positions);
  const best = prepareCandidates(snapshot.candidates, config);
  const reductions = new Map();
  for (const c of snapshot.candidates) {
    if (c.action==="sell" && c.edge>=config.minEdge && c.edge>(reductions.get(c.ticker)?.edge ?? 0)) reductions.set(c.ticker,c);
  }
  let { cash } = account;
  let fills = mark?.fill_count ?? 0;
  const base = mark?.base ?? account.equity;
  const stamp = new Date(snapshot.at).toISOString();
  const current = Object.entries(held);
  const flatten = equity && snapshot.at >= equity.end - 5 * minute;
  const tradeable = (assetType) => assetType === "CRYPTO" || Boolean(equity);
  const fresh = (ticker) => {
    const q = snapshot.quotes.get(ticker);
    const sessions=held[ticker]?.policySessions;
    if (sessions && !sessions.includes(q?.assetType==="CRYPTO" ? "spot" : equity?.kind)) return undefined;
    return q && tradeable(q.assetType) ? q : undefined;
  };
  const heldValue = () => Object.values(held).reduce((sum, p) => sum + p.shares * p.last, 0);
  const entered = new Set();
  const exited = new Set();
  const orders={};
  function terms(ticker,q,buy,units,edge=0) {
    const side=buy ? "ask":"bid", depth=q[side+"Size"];
    const fillPrice=modeledPrice(q,buy).price;
    const extended=q.assetType!=="CRYPTO" && equity && equity.kind!=="regular";
    const size=Number.isFinite(depth) ? Math.min(units,depth) : extended ? 0 : units;
    if (!(size>0)) return null;
    if (!extended) return {type:"market",qty:q.assetType==="CRYPTO"?size:Math.floor(size),limit:null,placed:null,quoteAt:q.at};
    const key=(buy?"buy/":"sell/")+ticker, prior=previousOrders[key];
    if (prior && prior.phase===equity.kind && prior.day===day.date && prior.at<q.at &&
        snapshot.at-prior.at<=120000 && (buy ? fillPrice<=prior.limit : fillPrice>=prior.limit)) {
      return {type:"limit",limit:prior.limit,qty:Math.floor(Math.min(size,prior.qty)),placed:prior.at,quoteAt:q.at};
    }
    // A short-lived paper limit is priced from this observation and can only
    // match a later quote in the same window. A missed limit can be repriced.
    const tick=q[side]>=1 ? .01 : .0001;
    const cushion=buy ? Math.min(.0005,Math.max(0,edge)/4) : .0005;
    const raw=q[side]*(1+(buy?1:-1)*cushion);
    const limit=Number(((buy ? Math.floor(raw/tick+1e-9) : Math.ceil(raw/tick-1e-9))*tick).toFixed(4));
    if (limit>0) orders[key]={at:snapshot.at,day:day.date,phase:equity.kind,limit,qty:Math.floor(units)};
    return null;
  }
  for (const [ticker, p] of current) {
    const q = fresh(ticker);
    if (!q) continue;
    p.last = q.mid;
    p.markAt = q.at;
  }
  const markedEquity = cash + heldValue();
  const riskHalt = !!mark?.halted || markedEquity <= base * (1 - config.lossLimit);

  function sell(ticker, reason, signal = null, requireFull = false) {
    const p = held[ticker], q = fresh(signal?.ticker ?? ticker);
    const strict = Boolean(config.policy || p.policyRevision || signal?.policyRevision);
    if (!q || q.at <= (p.lastExitQuoteAt ?? -Infinity) || (strict && !(q.bidSize>0))) return false;
    let shares = p.shares;
    if (strict && q.bidSize < shares) {
      shares = q.assetType === "CRYPTO" ? Math.floor(q.bidSize * 1e8) / 1e8 : Math.floor(q.bidSize);
      if (shares <= 0) return false;
    }
    const { price, fee } = modeledPrice(q, false);
    const execution=terms(ticker,q,false,shares);
    if (!execution?.qty || (requireFull && execution.qty<p.shares)) return false;
    shares=execution.qty;
    const cost = shares * price * fee;
    cash += shares * price - cost;
    insertFill(account.id, day.date, stamp, ticker, p.assetType, -shares, price, cost, reason,
      signal?.method ?? p.method, signal?.edge ?? p.edge, signal?.samples ?? p.samples, signal ? signal.sourceModel : p.sourceModel,execution);
    if (shares === p.shares) delete held[ticker];
    else {
      p.shares -= shares;
      p.lastExitQuoteAt = q.at;
    }
    exited.add(ticker);
    fills++;
    return true;
  }

  for (const [ticker, p] of current) {
    const q = fresh(ticker);
    if (!q) continue;
    const { price, fee } = modeledPrice(q, false);
    const move = price * (1 - fee) / p.average - 1;
    const priceMove = q.mid * (1 + fee) / p.average - 1;
    const age = (snapshot.at - p.enteredAt) / minute;
    if (best.has(ticker)) p.signalLostAt = null;
    else p.signalLostAt ??= snapshot.at;
    const signalExit = p.signalLostAt != null && snapshot.at - p.signalLostAt >= 2 * minute && age >= config.minHold;
    const equityExit = p.assetType !== "CRYPTO" && (flatten ? "Extended session close" : p.session !== day.date ? "Prior-session exit" : null);
    const reason = equityExit || (riskHalt ? "Daily loss limit"
      : priceMove <= -config.stop ? "Protective stop" : move >= config.target ? "Profit target"
      : age >= config.maxHold ? "Time limit" : signalExit ? "Setup faded" : null);
    if (reason) sell(ticker, reason);
    else {
      const key=ticker.includes(":") ? ticker : (p.assetType==="CRYPTO" ? "spot:" : "listed:")+ticker;
      const reduce=reductions.get(key);
      if (reduce && age>=config.minHold && reduce.edge>Math.max(best.get(ticker)?.priority??0,best.get(key)?.priority??0)+config.improvement)
        sell(ticker,"Bearish signal · reduce to cash",reduce);
    }
  }

  const marksFresh = () => Object.entries(held).every(([ticker, position]) =>
    (!config.policy && !tradeable(position.assetType)) || fresh(ticker));
  if (allowEntries && !riskHalt && marksFresh()) {
    const ranked = [...best.values()].sort((a, b) => b.priority - a.priority || a.ticker.localeCompare(b.ticker));
    for (const item of ranked) {
      if (fills >= config.maxFills) break;
      const { ticker, method, edge, samples, sourceModel } = item;
      if (held[ticker] || exited.has(ticker)) continue;
      if ((reductions.get(ticker)?.edge ?? 0) >= item.priority) continue;
      const q = fresh(ticker);
      if (!q || (q.assetType !== "CRYPTO" && snapshot.at >= equity.end - 20 * minute)) continue;
      if (q.assetType!=="CRYPTO" && equity.kind==="regular" && (q.ask-q.bid)/q.mid>.0025) continue;
      const strict = Boolean(config.policy || item.policyRevision);
      const alias=ticker.includes(":") ? ticker.slice(ticker.indexOf(":")+1) : (q.assetType==="CRYPTO"?"spot:":"listed:")+ticker;
      if (held[alias]?.assetType===q.assetType || exited.has(alias)) continue;
      if (strict && Object.keys(held).some(key=>!fresh(key))) continue;
      const { price, fee } = modeledPrice(q, true);
      const size = (free, nav, sold) => {
        const reserve = Math.max(nav * config.cashFloor, config.legacyReserve ?? 0);
        let budget = Math.min(free - reserve, nav * config.positionCap);
        if (strict) {
          const related = Object.entries(held).reduce((sum,[key,p]) =>
            sum + (key !== sold && p.assetType === q.assetType ? p.shares * p.last : 0),0);
          budget = Math.min(budget, nav*.25, nav*.50-related);
        }
        if (budget < 25) return 0;
        const units = Math.min(budget / (price * (1 + fee)), strict ? q.askSize : Infinity);
        return q.assetType === "CRYPTO" ? Math.floor(units * 1e8) / 1e8 : Math.floor(units);
      };
      let shares = size(cash, cash + heldValue());
      let execution;
      if (Object.keys(held).length >= config.positions) {
        const weakest = Object.entries(held).filter(([symbol, p]) => !entered.has(symbol) && !exited.has(symbol) && fresh(symbol) &&
          (!(config.policy || p.policyRevision || strict) || fresh(symbol).bidSize >= p.shares) &&
          snapshot.at - p.enteredAt >= config.minHold * minute).sort(([a], [b]) =>
          (best.get(a)?.priority ?? 0) - (best.get(b)?.priority ?? 0))[0];
        if (!weakest || fills + 2 > config.maxFills ||
            item.priority < (best.get(weakest[0])?.priority ?? 0) + config.improvement) continue;
        const [symbol, position] = weakest, offer = fresh(symbol);
        if (!offer) continue;
        const sale = modeledPrice(offer, false);
        const proceeds = position.shares * sale.price * (1 - sale.fee);
        shares = size(cash + proceeds, cash + heldValue() + proceeds - position.shares * position.last, symbol);
        if (!shares) continue;
        execution=terms(ticker,q,true,shares,edge);
        // Submit both sides' limits before committing a funded rotation.
        if (!execution?.qty) {
          if (offer.assetType!=="CRYPTO" && equity?.kind!=="regular") terms(symbol,offer,false,position.shares);
          continue;
        }
        if ((Number.isFinite(offer.bidSize) && offer.bidSize<position.shares) ||
            !sell(symbol,`Rotated into ${ticker} · ${method}`,null,true)) continue;
      }
      if (!shares) continue;
      execution??=terms(ticker,q,true,shares,edge);
      if (!execution?.qty) continue;
      shares=execution.qty;
      const cost = shares * price * fee;
      cash -= shares * price + cost;
      held[ticker] = { shares, average: price * (1 + fee), last: q.mid, markAt: q.at, assetType: q.assetType,
        enteredAt: snapshot.at, session: day.date, method, edge, samples, sourceModel };
      if (item.policyRevision) Object.assign(held[ticker],{policyRevision:item.policyRevision,policySessions:item.policySessions});
      insertFill(account.id, day.date, stamp, ticker, q.assetType, shares, price, cost, "Qualified entry",
        method, edge, samples, sourceModel,execution);
      entered.add(ticker);
      fills++;
    }
  }

  const value = cash + heldValue();
  const peak = Math.max(account.peak, value);
  const status = !marksFresh() ? "Waiting for fresh position marks" : riskHalt ? "Daily loss limit"
    : Object.keys(held).length ? "Managing positions" : allowEntries ? "Awaiting a qualifying entry" : "Entries paused";
  return { cash, equity: value, peak, drawdown: Math.min(account.drawdown, value / peak - 1), held, orders, base, stamp, fills,
    halted: riskHalt || value <= base * (1 - config.lossLimit), status };
}

export function createDynamicPaper({ dataDir, loadSession, loadMarket, now = Date.now, log = () => {},
  intervalMs = cadence, activeLimit = 1000, cryptoEnabled = () => false, policies = [], watch = () => [], captureEvidence = true,
  calibrationEnabled = true }) {
  const file = join(dataDir, "Research", "dynamic-paper.sqlite3");
  const handoff = createCryptoHandoff(dataDir);
  let timer, pending, visible = {}, active = false;
  let cryptoScan = {}, bottomReadings = {};
  let learnedDay,learned=new Map(),benchmark=null;
  function read(fn, fallback) {
    if (!existsSync(file)) return fallback;
    const db = new DatabaseSync(file, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  }
  function write(fn) {
    mkdirSync(dirname(file), { recursive: true });
    const first = !existsSync(file);
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=3000");
      if (first) db.exec("PRAGMA journal_mode=WAL");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(schema+learningSchema+horizonSchema);
        const result = fn(db);
        db.exec("COMMIT");
        return result;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    } finally { db.close(); }
  }
  const enabled = () => read((db) => !!db.prepare("SELECT enabled FROM program WHERE id=1").get().enabled, false);
  function status() {
    const summary = read((db) => ({
      enabled: !!db.prepare("SELECT enabled FROM program WHERE id=1").get().enabled,
      accounts: db.prepare("SELECT count(*) AS n FROM accounts WHERE id>0").get().n,
      activeAccounts: db.prepare("SELECT count(*) AS n FROM accounts WHERE id>0 AND retired_at IS NULL").get().n,
      lastCohort: db.prepare("SELECT * FROM cohorts ORDER BY session DESC LIMIT 1").get() ?? null,
    }), { enabled: false, accounts: 0, activeAccounts: 0, lastCohort: null });
    return { ...summary, activeLimit, engineVersion:paperEngineVersion,sharedPolicyScope:"all active and future dynamic accounts within instrument mandate",
      optInPolicies: policies.map(p => ({ horizon:p.horizon, revision:p.revision })), ...visible };
  }
  function startCohort(db, session, stamp) {
    const { n } = db.prepare("SELECT coalesce(max(id),0) AS n FROM accounts WHERE id>0").get();
    if (db.prepare("SELECT 1 FROM cohorts WHERE session=?").get(session.date)) return 0;
    const target = n ? 50 : 100;
    const { active } = db.prepare("SELECT count(*) AS active FROM accounts WHERE id>0 AND retired_at IS NULL").get();
    const roomNeeded = Math.max(0, active + target - activeLimit);
    const retired = roomNeeded ? db.prepare(`UPDATE accounts SET retired_at=?,status='Retired in cash' WHERE id IN
      (SELECT id FROM accounts WHERE id>0 AND retired_at IS NULL AND positions='{}' ORDER BY session,id LIMIT ?)`).run(stamp, roomNeeded).changes : 0;
    const count = Math.min(target, activeLimit - active + retired);
    if (count <= 0) return 0;
    db.prepare("INSERT INTO cohorts VALUES(?,?,?)").run(session.date, stamp, count);
    const insert = db.prepare("INSERT INTO accounts(id,session,config,cash,equity,peak) VALUES(?,?,?,?,?,?)");
    const available = policies.filter(p => p.validation.holdoutEnd < session.date);
    for (let i = 0; i < count; i++) {
      const id = n + i + 1;
      const policy = available[i];
      const config = policy ? { ...configuration(policy.seed), version:2, policy } : configuration(id);
      insert.run(id, session.date, JSON.stringify(config), capital, capital, capital);
    }
    return count;
  }

  async function runTick() {
    const clock = now();
    const today = easternDay(clock);
    const yesterday = sessionDate(today.start - 1);
    const generalEntries = enabled();
    const cryptoEntries = cryptoEnabled() && handoff.available();
    if (!generalEntries && !cryptoEntries && !read((db) => Boolean(db.prepare(`SELECT 1 FROM accounts WHERE retired_at IS NULL AND positions!='{}'
      UNION ALL SELECT 1 FROM daily WHERE session>=? AND final=0 LIMIT 1`).get(yesterday)), false)) return;
    let session, calendarIssue;
    try { session = await loadSession(clock); }
    catch { calendarIssue = "Equity calendar unavailable"; }
    if (!cryptoEntries && !equityWindow(session, clock) && !read((db) => Boolean(db.prepare("SELECT 1 FROM accounts WHERE retired_at IS NULL LIMIT 1").get()), false)) {
      visible = { state: "Waiting for the first U.S. trading session", quoteStatus: calendarIssue };
      return;
    }
    const equityExposure = generalEntries || read((db) => Boolean(db.prepare(
      "SELECT 1 FROM accounts WHERE id>0 AND retired_at IS NULL AND positions!='{}' LIMIT 1").get()), false);
    // Include holdings from rolled-back revisions until the original risk rules can exit.
    const held = read(db => db.prepare(`SELECT DISTINCT p.key,json_extract(p.value,'$.assetType') AS asset_type
      FROM accounts a,json_each(a.positions) p WHERE a.retired_at IS NULL AND a.positions!='{}'`).all(), []);
    const heldKeys = held.map(({ key }) => key).filter(key => key.includes(":"));
    const heldPriority = held.map(({ key, asset_type }) => key.includes(":") ? key
      : `${asset_type === "CRYPTO" ? "spot" : "listed"}:${key}`);
    const requested = [...new Set([...watch(clock), ...heldKeys, ...policies.flatMap(p=>p.universe.map(v=>v.key))])];
    const references = policies.flatMap(p=>p.confirmation ? p.strategies : []);
    const snapshot = await loadMarket(equityExposure ? session : null, requested, references, heldPriority);
    bottomReadings = snapshot.bottoming?.readings ?? {};
    const bottoming = snapshot.bottoming && { asof: snapshot.bottoming.asof, counts: snapshot.bottoming.counts, mode: "evidence" };
    const day = easternDay(snapshot.at);
    const equity = equityWindow(session, snapshot.at);
    const stamp = new Date(snapshot.at).toISOString();
    const claimed = cryptoEntries ? handoff.claim(stamp) : null;
    const spotQuotes = new Map([...snapshot.quotes].filter(([, quote]) => quote.assetType === "CRYPTO"));
    const spot = { ...snapshot, quotes: spotQuotes, candidates: snapshot.candidates.filter(({ ticker }) => spotQuotes.has(ticker)) };
    const result = write((db) => {
      const entries = !!db.prepare("SELECT enabled FROM program WHERE id=1").get().enabled;
      if (!db.prepare("INSERT OR IGNORE INTO snapshots VALUES(?,?)").run(day.date, Math.floor(snapshot.at / cadence)).changes) return null;
      const scoped = snapshot.policyMarket ?? { at:snapshot.at, quotes:new Map(), candidates:[] };
      if (learnedDay!==day.date) {
        learned=completedLearning(db,paperEngineVersion,day.date);
        try {
          matureHorizons(db,dataDir,day.date,snapshot.at);
          benchmark=readMarkerBenchmark(dataDir,snapshot.at);
          learnedDay=day.date;
        } catch (error) {
          if (!/locked|busy/i.test(error.message)) throw error;
          log("warn","Historical paper evidence is busy; retrying next scan");
        }
      }
      const regime=scoped.regime??"unknown";
      learnMarket(db,paperEngineVersion,day.date,snapshot.at,equity?.kind,regime,scoped,learned);
      forecastHorizons(db,paperEngineVersion,day.date,snapshot.at,equity?.kind,scoped,benchmark);
      const calibrate=c=>calibrationEnabled ? learningScore(c,(c.ticker.startsWith("spot:") || snapshot.quotes.get(c.ticker)?.assetType==="CRYPTO")?"spot":equity?.kind,regime,learned) : c;
      const previous = (policies.length || heldKeys.length) && db.prepare("SELECT payload FROM market_evidence WHERE at<? ORDER BY bucket DESC LIMIT 1").get(snapshot.at);
      const recorded = previous ? JSON.parse(inflateRawSync(previous.payload)) : null;
      const prior = recorded?.version === 1 && recorded.engine === paperEngineVersion ? recorded.policy : null;
      if (captureEvidence || policies.length || heldKeys.length) {
        const tape = { version:1, engine:paperEngineVersion, at:snapshot.at, session, entries, cryptoEntries, quotes:[...snapshot.quotes],
          candidates:snapshot.candidates, regime,calibrationEnabled, policy:{ at:snapshot.at, phase:equity?.kind ?? null, candidates:scoped.candidates, quotes:[...scoped.quotes] } };
        db.prepare("INSERT INTO market_evidence VALUES(?,?,?)").run(Math.floor(snapshot.at/cadence),snapshot.at,
          deflateRawSync(JSON.stringify(tape), { level:1 }));
      }
      const added = entries && equity && session.date === day.date ? startCohort(db, session, stamp) : 0;
      if (claimed?.accounts.length) {
        const transfer = db.prepare("INSERT OR IGNORE INTO accounts(id,session,config,cash,equity,peak) VALUES(?,?,?,?,?,?)");
        for (const { id, at, cash, reserve } of claimed.accounts) {
          const config = { ...configuration(id + 1_000_000), handoffAt: at, legacyReserve: reserve };
          transfer.run(-id, sessionDate(Date.parse(at)), JSON.stringify(config), cash, cash, Math.max(capital, cash));
        }
      }
      const fill = db.prepare(`INSERT INTO fills(account,session,at,ticker,asset_type,shares,fill_price,execution_cost,reason,
        method,estimated_edge,samples,source_model) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const mark = db.prepare("SELECT * FROM daily WHERE account=? AND session=?");
      const saveTerms=db.prepare("INSERT INTO paper_order_terms VALUES(?,?,?,?,?)");
      const readOrders=db.prepare("SELECT intents FROM extended_orders WHERE account=?");
      const saveOrders=db.prepare("INSERT OR REPLACE INTO extended_orders VALUES(?,?)");
      const clearOrders=db.prepare("DELETE FROM extended_orders WHERE account=?");
      const priorDay = sessionDate(day.start - 1);
      const finalize = db.prepare("UPDATE daily SET final=1 WHERE account=? AND session=? AND final=0");
      const update = db.prepare("UPDATE accounts SET cash=?,equity=?,peak=?,drawdown=?,positions=?,updated_at=?,status=? WHERE id=?");
      const close = db.prepare(`INSERT INTO daily VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,session)
        DO UPDATE SET equity=CASE WHEN daily.final=0 THEN excluded.equity ELSE daily.equity END,
          at=CASE WHEN daily.final=0 THEN excluded.at ELSE daily.at END,fill_count=excluded.fill_count,halted=excluded.halted`);
      let trades = 0, cryptoFills = 0;
      const policyMarkets = new Map();
      const eligiblePolicies=policies.filter(p=>p.validation.holdoutEnd<day.date);
      function sharedMarket(base,cryptoOnly) {
        const quotes=new Map(base.quotes), candidates=base.candidates.map(calibrate);
        for (const [key,q] of scoped.quotes) {
          if ((!cryptoOnly || q.assetType==="CRYPTO") && q.at<=snapshot.at && snapshot.at-q.at<=120000 &&
              q.askSize>0 && q.bidSize>0) quotes.set(key,q);
        }
        for (const p of eligiblePolicies) {
          const market=marketForPolicy(p);
          for (const candidate of market.candidates)
            if (!cryptoOnly || candidate.ticker.startsWith("spot:")) candidates.push(candidate);
        }
        return {at:snapshot.at,quotes,candidates};
      }
      const universal=sharedMarket(snapshot,false), universalSpot=sharedMarket(spot,true);
      for (const account of db.prepare("SELECT * FROM accounts WHERE retired_at IS NULL ORDER BY id").all()) {
        const prior = mark.get(account.id, day.date);
        if (!prior) {
          const previous = mark.get(account.id, priorDay);
          if (previous && !previous.final) {
            const positions = Object.values(JSON.parse(account.positions));
            if (!positions.length || positions.every((p) => p.assetType === "CRYPTO" &&
                p.markAt >= day.start - 2 * minute && p.markAt < day.start)) finalize.run(account.id, priorDay);
          }
        }
        const rotating = account.id < 0;
        const config = JSON.parse(account.config), policy = config.policy;
        const activePolicy=policy && eligiblePolicies.find(p=>p.revision===policy.revision);
        const allowEntries = rotating ? cryptoEntries : entries && (!policy || Boolean(activePolicy));
        if (!allowEntries && !prior && account.positions === "{}") continue;
        let market=rotating ? universalSpot : universal;
        if (policy) {
          const scopedMarket=marketForPolicy(policy);
          market=activePolicy ? scopedMarket : {...scopedMarket,candidates:[]};
        }
        const pendingOrders=readOrders.get(account.id);
        const row = updateAccount(account, config, prior, market, day, rotating ? null : equity,
          allowEntries, (...args) => {
            const term=args.pop();
            const saved=fill.run(...args);
            saveTerms.run(saved.lastInsertRowid,term.type,term.limit,term.placed,term.quoteAt);
            if (rotating) cryptoFills++; else trades++;
          }, pendingOrders ? JSON.parse(pendingOrders.intents) : {});
        if (Object.keys(row.orders).length) saveOrders.run(account.id,JSON.stringify(row.orders));
        else if (pendingOrders) clearOrders.run(account.id);
        update.run(row.cash, row.equity, row.peak, row.drawdown, JSON.stringify(row.held), row.stamp, row.status, account.id);
        close.run(account.id, day.date, row.base, row.equity, row.stamp, 0, row.fills, Number(row.halted));
      }
      function marketForPolicy(policy) {
        if (policyMarkets.has(policy.revision)) return policyMarkets.get(policy.revision);
        const quotes = new Map();
        for (const {key,sessions} of policy.universe) {
          const q = scoped.quotes.get(key);
          if (q && q.at <= snapshot.at && snapshot.at-q.at <= 120000 && q.bidSize>0 && q.askSize>0 &&
              sessions.includes(q.assetType==="CRYPTO" ? "spot" : equity?.kind)) quotes.set(key,q);
        }
        const market = { at:snapshot.at, quotes };
        market.candidates = actionableSignals(policy, prior, market, equity?.kind).map(calibrate).map(c=>({...c,
          policyRevision:policy.revision,policySessions:policy.universe.find(v=>v.key===c.ticker).sessions,
          sourceModel:c.sourceModel ?? "paper-policy/"+policy.revision}));
        policyMarkets.set(policy.revision,market);
        return market;
      }
      return { added, trades, cryptoFills };
    });
    if (result?.added) log("info", "Dynamic paper cohort funded", { session: session.date, accounts: result.added });
    if (cryptoEntries) cryptoScan = { at: stamp, total: claimed.total, quotes: spotQuotes.size,
      candidates: spot.candidates.length, fills: result?.cryptoFills ?? cryptoScan.fills };
    const leaders = {};
    for (const candidate of snapshot.policyMarket?.candidates ?? []) {
      const side = candidate.action ?? "buy";
      if (candidate.edge > (leaders[side]?.edge ?? 0)) leaders[side] = candidate;
    }
    visible = { state: snapshot.quotes.size ? "Scanning live opportunities" : "Waiting for fresh quotes", opportunities:leaders,
      learning:{asOf:learnedDay,completedContexts:learned.size,contextsWith20Days:[...learned.values()].filter(r=>r.days>=20).length,
        validatedContexts:[...learned.values()].filter(r=>r.validated).length,historicalBenchmark:benchmark?.batch??null,
        forecastHorizons:[1,5,21,63,252],calibrationEnabled},
      market: equity ? `Equities ${equity.kind} and spot crypto` : "Spot crypto only",
      at: stamp, session: day.date, quotes: snapshot.quotes.size, candidates: snapshot.candidates.length,
      bottoming, modelsScanned: snapshot.scanned, pricedUniverse: snapshot.inputs, heldCloses: snapshot.heldCloses,
      quoteStatus: calendarIssue ?? snapshot.quoteStatus, fills: result?.trades };
  }

  function tick() {
    if (!pending) pending = runTick().catch((error) => {
      visible = { state: "Paper update delayed", error: error.message };
      log("warn", "Dynamic paper update delayed", { error: error.message });
    }).finally(() => { pending = null; });
    return pending;
  }

  function schedule() {
    if (!active) return;
    clearTimeout(timer);
    timer = setTimeout(async () => { await tick(); schedule(); }, intervalMs);
    timer.unref?.();
  }

  function configure(setting) {
    write((db) => db.prepare("UPDATE program SET enabled=? WHERE id=1").run(Number(setting)));
    if (active) void tick();
    return status();
  }

  function summary(row, closed, live) {
    const positions = Object.entries(JSON.parse(row.positions)).map(([ticker, p]) => ({ ticker, shares: p.shares,
      last: p.last, marketValue: p.last * p.shares, average: p.average, assetType: p.assetType, method: p.method }));
    const rotating = row.id < 0;
    return { family: rotating ? "intraday" : "dynamic", id: Math.abs(row.id),
      name: `Dynamic day trader #${Math.abs(row.id)}`, label: `Dynamic paper · ${row.session}`,
      status: row.status, archived: !!row.retired_at, equity: row.equity, asOf: row.updated_at ?? row.session, cash: row.cash, positions,
      dailyReturn: closed?.base > 0 ? closed.equity / closed.base - 1 : null, dailyDate: closed?.session,
      intradayReturn: live?.base > 0 && row.status !== "Waiting for fresh position marks" ? row.equity / live.base - 1 : null,
      intradayDate: live?.session,
      forwardReturn: row.equity / capital - 1, maxDrawdown: row.drawdown };
  }

  function summaries(rotating = false) {
    return read((db) => db.prepare(`SELECT a.*,d.session AS closed_date,d.equity AS close_equity,d.base AS close_base,
      l.session AS live_date,l.base AS live_base FROM accounts a
      LEFT JOIN daily l ON l.account=a.id AND l.session=?
      LEFT JOIN daily d ON d.account=a.id AND d.session=(SELECT session FROM daily WHERE account=a.id AND final=1 ORDER BY session DESC LIMIT 1)
      WHERE a.id${rotating ? "<" : ">"}0`)
      .all(sessionDate(now())).map((row) => summary(row, { session: row.closed_date, base: row.close_base, equity: row.close_equity },
        { session: row.live_date, base: row.live_base })), []);
  }

  function model(id, rotating = false) {
    if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id))) return null;
    return read((db) => {
      const row = db.prepare("SELECT * FROM accounts WHERE id=?").get(Number(id) * (rotating ? -1 : 1));
      if (!row) return null;
      const history = db.prepare("SELECT session,base,equity,final,at FROM daily WHERE account=? ORDER BY session").all(row.id);
      const hasTerms=db.prepare("SELECT 1 FROM sqlite_master WHERE name='paper_order_terms'").get();
      const terms=hasTerms ? ",t.order_type,t.limit_price,t.placed,t.quote_at" : "";
      const orderJoin=hasTerms ? "LEFT JOIN paper_order_terms t ON t.fill_id=f.id" : "";
      const trades = db.prepare(`SELECT f.ticker,f.shares,f.fill_price,f.execution_cost,f.at AS fill_date,f.reason,f.method,f.estimated_edge,f.samples,
        f.source_model,f.asset_type${terms} FROM fills f ${orderJoin} WHERE f.account=? ORDER BY f.id DESC`).all(row.id);
      for (const fill of trades) fill.action = fill.shares > 0 ? "Buy" : "Sell";
      const view = summary(row, history.findLast((m) => m.final), history.findLast((m) => m.session === sessionDate(now())));
      const settings = JSON.parse(row.config);
      const bottomEvidence = view.positions.flatMap(({ ticker, assetType }) => {
        const key = ticker.includes(":") ? ticker : (assetType === "CRYPTO" ? "spot:" : "listed:") + ticker;
        return Object.entries(bottomReadings[key]?.scales ?? {}).filter(([, reading]) => reading.available).map(([scale, reading]) => ({
          label: ticker + " " + scale + " bottoming",
          value: reading.state.replaceAll("_", " ") + " · " + reading.asof + " · " + reading.sessionUnit + (reading.stale ? " · stale" : ""),
        }));
      });
      return { ...view, trades, cashEvents: [], settings, rules, downloads: [{ key: "dynamic-equity", label: "Paper session equity" }],
        periods: [], facts: view.positions.map(({ ticker, method }) => ({ ticker, signal: method })),
        evidence: [{ label: "Funding session", value: row.session }, { label: "Historical estimate", value: "Same signal, next completed close; shrunk toward zero" }, ...bottomEvidence],
        dynamicHistory: history,
        accounting: { initialEquity: capital, cash: row.cash, markedValue: row.equity - row.cash,
          equity: row.equity, change: row.equity - capital, fillCount: trades.length, asOf: view.asOf, source: "Dynamic paper fill ledger" },
        evidenceMetadata: { capital: { initial: capital }, forwardStart: row.session, hasForward: history.length > 0,
          execution: { fillTiming: "Fresh executable bid or ask; modeled slippage and venue fees" },
          input: { source: "Completed historical prices, Schwab and Coinbase quotes, and published paper signals" } } };
    }, null);
  }

  function cryptoStatus() {
    const accounts = summaries(true);
    const recentFills = read((db) => db.prepare(`SELECT -account AS account, ticker AS symbol, abs(shares) AS qty,
      CASE WHEN shares>0 THEN 'BUY' ELSE 'SELL' END AS side, fill_price AS price, execution_cost AS fee,
      at,reason FROM fills WHERE account<0 ORDER BY id DESC LIMIT 20`).all(), []);
    return { ...cryptoScan, enabled: cryptoEnabled(), error: visible.error, accounts, recentFills };
  }
  return { status, configure, summaries, model, cryptoStatus, cryptoSummaries: () => summaries(true), cryptoModel: (id) => model(id, true), tick,
    start() { if (!active) { active = true; void tick(); schedule(); } },
    async stop() { active = false; clearTimeout(timer); await pending; } };
}
