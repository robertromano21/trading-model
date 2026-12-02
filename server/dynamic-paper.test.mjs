import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDynamicPaper } from "./dynamic-paper.js";
import { equityWindow, exchangeSymbols, liveQuote } from "./dynamic-paper-market.js";
import { createPaperModels } from "./paper-models.js";

const epoch = Date.parse("2026-11-30T14:30:00Z");
const minute = 60_000;
const session = (date = "2026-11-30", open = epoch) => ({ date, open, close: open + 390 * minute });
const opportunity = (ticker, edge) => ({ ticker, edge, n: 5, method: "Trend", samples: 16, support: 0, sourceModel: null });
const price = (at, mid = 100) => ({ at, mid, bid: mid - .01, ask: mid + .01, assetType: "EQUITY" });
const fixture = () => mkdtempSync(join(tmpdir(), "dynamic-paper-"));

test("crypto rotation hands off reconciled cash, retains old fills, and leaves open shorts with their original rules", async () => {
  const dataDir = fixture();
  const dir = join(dataDir, "Research", "crypto", "paper");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "crypto_intraday.sqlite3"));
  db.exec("CREATE TABLE accounts(id INTEGER PRIMARY KEY,state TEXT); CREATE TABLE decisions(account INTEGER,candle INTEGER,payload TEXT)");
  const stamp = "2026-11-30T21:00:00Z";
  const flat = { id: 224, symbol: "BTC", strategy: "Original momentum", qty: 0, cash: 10018, equity: 10018,
    profitCash: 18, totalReturn: .0018, decision: { at: stamp } };
  const short = { ...flat, id: 259, qty: 1, symbol: "ETH", positionSide: "short" };
  const mismatched = { ...flat, id: 225 };
  for (const account of [flat, short, mismatched]) db.prepare("INSERT INTO accounts VALUES(?,?)").run(account.id, JSON.stringify(account));
  const decision = db.prepare("INSERT INTO decisions VALUES(?,?,?)");
  decision.run(224, 1, JSON.stringify({ at: "2026-11-30T20:45:00Z", equity: 9999,
    fill: { at: "2026-11-30T20:45:00Z", qty: 1, fee: 1, price: 100, side: "BUY" } }));
  decision.run(224, 2, JSON.stringify({ at: stamp, equity: 10018, fill: { at: stamp, qty: 1, fee: 1, price: 120, side: "SELL" } }));
  writeFileSync(join(dir, "crypto_intraday_status.json"), JSON.stringify({ accounts: [flat, short, mismatched], initialEquity: 10000 }));
  let clock = Date.parse("2026-12-01T04:00:00Z"), candidates = [];
  const options = { dataDir, now: () => clock, cryptoEnabled: () => true, loadSession: async () => null,
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([
      ["ETH", { ...price(clock), assetType: "CRYPTO" }], ["SPY", price(clock)]]) }) };
  const paper = createDynamicPaper(options);
  await paper.tick();
  assert.equal(paper.status().accounts, 0);
  assert.equal(paper.cryptoStatus().total, 3);
  assert.equal(paper.cryptoModel(224).equity, 10018);
  assert.equal(paper.cryptoModel(259), null);
  assert.equal(paper.cryptoModel(225), null);
  assert.deepEqual(db.prepare("SELECT id FROM rotation_handoffs").all().map(({ id }) => id), [224]);
  db.close();

  clock += 30_000;
  candidates = [opportunity("SPY", .05), opportunity("ETH", .03)];
  const restarted = createDynamicPaper(options);
  await restarted.tick();
  const models = createPaperModels(dataDir, { cryptoSummaries: restarted.cryptoSummaries, cryptoModel: restarted.cryptoModel });
  const model = models.model("intraday", 224);
  assert.equal(model.rotating, true);
  assert.match(model.backtestLabel, /prior rules$/);
  assert.equal(model.accounting.fillCount, 3);
  assert.deepEqual(model.trades.map(({ ticker }) => ticker), ["ETH", "BTC", "BTC"]);
  assert.equal(model.positions[0].ticker, "ETH");
  assert.equal(models.series(model, "trades").rows.length, 3);
  assert.ok(Math.abs(model.accounting.recordedExecutionCosts - (2 + model.trades[0].fee)) < 1e-9);
  assert.equal(restarted.cryptoStatus().fills, 1);
});

test("cohorts fund once per live session, with 100 initially and 50 on the next session", async () => {
  const dataDir = fixture();
  let clock = epoch - minute, current = session(), markets = 0;
  const loadMarket = async () => {
    markets++;
    return { at: clock, quotes: new Map(), candidates: [] };
  };
  const options = { dataDir, now: () => clock, loadSession: async () => current, loadMarket, activeLimit: 150 };
  const paper = createDynamicPaper(options);
  await paper.tick();
  assert.equal(markets, 0);
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.status().accounts, 0);
  clock += 2 * minute;
  await Promise.all([paper.tick(), paper.tick()]);
  assert.equal(markets, 1);
  assert.equal(paper.status().accounts, 100);
  assert.equal(paper.status().lastCohort.accounts, 100);
  const restarted = createDynamicPaper(options);
  await restarted.tick();
  assert.equal(restarted.status().accounts, 100);
  assert.equal(restarted.model(100).equity, 10000);
  current = null;
  clock += 24 * 60 * minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 100);
  current = session("2026-12-02", epoch + 2 * 24 * 60 * minute);
  clock += 24 * 60 * minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 150);
  assert.equal(restarted.status().lastCohort.accounts, 50);
  assert.equal(restarted.model(101).trades.length, 0);
  const tomorrow = epoch + 3 * 24 * 60 * minute;
  current = session("2026-12-03", tomorrow);
  clock = tomorrow + minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 200);
  assert.equal(restarted.status().activeAccounts, 150);
  assert.equal(restarted.model(1).archived, true);
  assert.equal(restarted.model(51).archived, false);
});

test("fresh opportunities rotate after the hold threshold and fills reconcile equity", async () => {
  const dataDir = fixture();
  let clock = epoch + minute, candidates = [];
  const paper = createDynamicPaper({ dataDir, now: () => clock, loadSession: async () => session(),
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([["SPY", price(clock)], ["GLD", price(clock, 180)]]) }) });
  paper.configure(true);
  await paper.tick();
  const chosen = paper.summaries().find((row) => paper.model(row.id).settings.positions === 1).id;
  clock += 30_000;
  candidates = [opportunity("SPY", .005)];
  await paper.tick();
  assert.equal(paper.model(chosen).positions[0].ticker, "SPY");
  clock += 22 * minute;
  candidates = [opportunity("SPY", .003), opportunity("GLD", .018)];
  await paper.tick();
  const switched = paper.model(chosen);
  assert.deepEqual(switched.positions.map((p) => p.ticker), ["GLD"]);
  assert.match(switched.trades[1].reason, /Rotated into GLD/);
  assert.equal(switched.trades[0].samples, 16);
  const bookCash = 10000 - switched.trades.reduce((sum, row) => sum + row.shares * row.fill_price + row.execution_cost, 0);
  assert.ok(Math.abs(bookCash - switched.cash) < 1e-8);
  assert.ok(Math.abs(bookCash + switched.positions[0].marketValue - switched.equity) < 1e-8);
  await paper.tick();
  assert.equal(paper.model(chosen).trades.length, 3);

  paper.configure(false);
  clock = session().close + 236 * minute;
  await paper.tick();
  assert.deepEqual(paper.model(chosen).positions, []);
  assert.equal(paper.model(chosen).trades[0].reason, "Extended session close");
  clock = Date.parse("2026-12-01T05:00:30Z");
  await paper.tick();
  assert.equal(paper.model(chosen).dailyDate, "2026-11-30");
});

test("stale or delayed execution quotes are rejected and Schwab symbols fit in one quote batch", () => {
  const now = epoch + 300_000;
  const quote = { bid: 99.95, ask: 100.05, last: 100, tradeTime: now - 10_000 };
  assert.equal(liveQuote(quote, "EQUITY", now, session()).mid, 100);
  assert.equal(liveQuote({ ...quote, delayed: true }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, quoteTime: "invalid" }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, tradeTime: now - 180_000 }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, tradeTime: now + 10_000 }, "EQUITY", now, session()), null);
  assert.ok(exchangeSymbols.length <= 40);
});

test("a session close cannot finalize an unpriced holding", async () => {
  const dataDir = fixture();
  const today = session();
  let clock = epoch + minute, quotes = true;
  const paper = createDynamicPaper({ dataDir, loadSession: async () => today, now: () => clock,
    loadMarket: async () => ({ at: clock, quotes: new Map(quotes ? [["SPY", price(clock)]] : []), candidates: [opportunity("SPY", .01)] }) });
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.model(1).positions.length, 1);
  quotes = false;
  clock = Date.parse("2026-12-01T05:00:30Z");
  await paper.tick();
  assert.equal(paper.model(1).dailyDate, undefined);
  assert.equal(paper.model(1).positions.length, 1);
  const db = new DatabaseSync(join(dataDir, "Research", "dynamic-paper.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT final FROM daily WHERE account=1").get().final, 0); }
  finally { db.close(); }
});

test("premarket equities, after-hours equities, and overnight crypto share the same ledger", async () => {
  const dataDir = fixture();
  const today = session();
  let clock = today.open - 140 * minute, candidates = [opportunity("SPY", .01)];
  const paper = createDynamicPaper({ dataDir, loadSession: async () => today, now: () => clock,
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([
      ["SPY", price(clock)], ["GLD", price(clock, 180)], ["BTC", { ...price(clock, 70000), assetType: "CRYPTO" }],
    ]) }) });
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.status().activeAccounts, 100);
  assert.match(paper.status().market, /pre-market/);
  assert.equal(paper.model(1).trades[0].ticker, "SPY");
  clock = today.close + 10 * minute;
  candidates = [opportunity("GLD", .015)];
  await paper.tick();
  assert.match(paper.status().market, /after-hours/);
  assert.equal(paper.model(1).positions[0].ticker, "GLD");
  clock = today.close + 237 * minute;
  await paper.tick();
  assert.deepEqual(paper.model(1).positions, []);
  clock = Date.parse("2026-12-01T04:59:30Z");
  candidates = [opportunity("BTC", .03), opportunity("SPY", .08)];
  await paper.tick();
  const beforeMidnight = paper.model(1);
  assert.deepEqual(beforeMidnight.positions.map((p) => p.ticker), ["BTC"]);
  assert.equal(paper.status().market, "Spot crypto only");
  clock += minute;
  await paper.tick();
  const next = paper.model(1);
  assert.equal(next.dailyDate, "2026-11-30");
  assert.equal(next.intradayDate, "2026-12-01");
  assert.equal(next.positions[0].ticker, "BTC");
  assert.equal(next.trades.length, beforeMidnight.trades.length);
  assert.equal(paper.status().activeAccounts, 100);
});

test("extended quote time, five-minute transitions, and early closes constrain equity eligibility", () => {
  const early = { ...session(), close: epoch + 210 * minute };
  const after = early.close + 10 * minute;
  const q = { bid: 99.98, ask: 100.02, quoteTime: after, tradeTime: after };
  assert.equal(equityWindow(early, early.close + minute), null);
  assert.equal(equityWindow(early, early.open - minute), null);
  assert.equal(equityWindow(early, early.close + 240 * minute), null);
  assert.ok(liveQuote(q, "EQUITY", after, early));
  assert.equal(liveQuote({ ...q, quoteTime: early.close }, "EQUITY", after, early), null);
  assert.equal(liveQuote({ ...q, bidTime: early.close, askTime: after }, "EQUITY", after, early), null);
  assert.equal(liveQuote({ ...q, quoteTime: null }, "EQUITY", after, early), null);
  assert.ok(liveQuote(q, "CRYPTO", after, null));
});
