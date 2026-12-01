import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createDynamicPaper } from "./dynamic-paper.js";
import { exchangeSymbols, liveQuote } from "./dynamic-paper-market.js";

const epoch = Date.parse("2026-11-30T14:30:00Z");
const minute = 60_000;
const session = (date = "2026-11-30", open = epoch) => ({ date, open, close: open + 390 * minute });
const opportunity = (ticker, edge) => ({ ticker, edge, n: 5, method: "Trend", samples: 16, support: 0, sourceModel: null });
const price = (at, mid = 100) => ({ at, mid, bid: mid - .01, ask: mid + .01, assetType: "EQUITY" });
const fixture = () => mkdtempSync(join(tmpdir(), "dynamic-paper-"));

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
  clock = session().close - 4 * minute;
  await paper.tick();
  assert.deepEqual(paper.model(chosen).positions, []);
  assert.equal(paper.model(chosen).trades[0].reason, "Session close");
  clock = session().close + 30_000;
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
  clock = today.close + minute;
  await paper.tick();
  assert.equal(paper.model(1).dailyDate, undefined);
  assert.equal(paper.model(1).positions.length, 1);
  const db = new DatabaseSync(join(dataDir, "Research", "dynamic-paper.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT final FROM daily WHERE account=1").get().final, 0); }
  finally { db.close(); }
});
