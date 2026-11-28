import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPaperModels } from "./paper-models.js";
import { searchAssets, searchDesign, searchNeighbors, searchSize } from "./strategy-search-grid.js";
import { createStrategySearch } from "./strategy-search.js";

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "strategy-search-"));
  const db = new DatabaseSync(join(dataDir, "prices.sqlite3"));
  try {
    db.exec(`CREATE TABLE daily_prices (ticker TEXT,date TEXT,open REAL,close REAL,PRIMARY KEY(ticker,date));
      CREATE TABLE market_sessions (date TEXT PRIMARY KEY,bar_count INTEGER); BEGIN;`);
    const bar = db.prepare("INSERT INTO daily_prices VALUES(?,?,100,100)");
    const session = db.prepare("INSERT INTO market_sessions VALUES(?,11)");
    for (let i = 0; i < 410; i++) {
      const date = new Date(Date.UTC(2025, 3, i + 1)).toISOString().slice(0, 10);
      session.run(date);
      for (const ticker of ["SPY", ...searchAssets]) bar.run(ticker, date);
    }
    db.exec("COMMIT");
  } finally { db.close(); }
  return dataDir;
}

const now = () => Date.parse("2026-11-28T16:00:00Z");
function replay(args, cagr) {
  assert.equal(args.research_stage, "development");
  assert.equal(args.development_cutoff, args.end);
  assert.ok(args.end < "2026-07-09");
  const performance = { start: args.evaluation_start, end: args.end, sessions: 252, totalReturn: cagr, cagr,
    maxDrawdown: -.07, sharpe: 1.2 };
  return { ok: true, result: { performance, benchmarkSPY: { ...performance, totalReturn: .1 }, lastDate: args.end,
    fillCount: 15, costModel: "fixture costs", execution: "next open",
    monthlyEquity: { [args.end]: 10000 * (1 + cagr) }, provenance: { dataVersion: "d", implementationSha256: "i" } } };
}

test("grid enumerates distinct rule and sizing variants within the long-only exposure limit", () => {
  assert.ok(searchSize > 500_000);
  const base = searchDesign(1);
  const variants = searchNeighbors(base.id).map(searchDesign);
  assert.equal(new Set(variants.map((row) => row.id)).size, variants.length);
  assert.ok(variants.every((row) => row.family === base.family && row.tickers.join() === base.tickers.join()));
  assert.ok(variants.some((row) => row.allocations?.QQQ === .50));
  for (const id of [1, 2, 3, searchSize, Math.floor(searchSize / 2)]) {
    const row = searchDesign(id);
    assert.ok(row.params.gross_cap <= .75);
    assert.ok(row.tickers.length <= 3);
  }
  assert.equal(searchDesign(searchSize + 1), null);
});

test("startup claims one trial across workers, and stopping leaves the same design ready to resume", async () => {
  const dataDir = fixture();
  let open;
  const inProgress = new Promise((resolve) => { open = resolve; });
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: (_op, args, { signal }) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "CANCELLED" } }), { once: true });
      open(args);
    }) } });
  const second = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, .19) } });
  const startup = setTimeout(() => open(null), 3000);
  worker.start();
  try {
    const args = await inProgress;
    assert.equal(args?.tickers[0], searchDesign(1).tickers[0]);
    assert.equal(worker.list().active.id, 1);
    assert.equal(await second.step(), false);
    assert.equal(second.configure(false).enabled, false);
  } finally { clearTimeout(startup); await worker.stop(); }
  assert.equal(second.list().active.status, "queued");
  assert.equal(await second.step(), false);
  second.configure(true);
  assert.equal(await second.step(), true);
  assert.equal(second.list().models[0].id, 1);
  assert.deepEqual(second.list().counts, { complete: 1 });
});

test("growth leaders branch into neighbors while sequential coverage continues, and every result has evidence", async () => {
  const dataDir = fixture();
  let calls = 0;
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) =>
    replay(args, ++calls === 1 ? .26 : calls % 3 === 0 ? .13 : -.15) } });
  for (let i = 0; i < 16; i++) assert.equal(await worker.step(), true);
  const ranked = worker.list();
  assert.equal(ranked.models[0].id, 1);
  assert.equal(ranked.models[0].backtestCagr, .26);
  assert.equal(ranked.counts.complete, 16);
  assert.equal(worker.result(14).selection, "Grid coverage");
  assert.equal(worker.result(searchNeighbors(1)[0]).selection, "Higher-growth variant of #1");
  assert.ok(ranked.models.some((row) => row.backtestCagr < 0));
  assert.deepEqual(worker.list({ minCagr: .24 }).models.map((row) => row.id), [1]);
  assert.equal(worker.list({ direction: "asc", query: "aapl", limit: 1 }).models[0].backtestCagr, -.15);
  assert.equal(worker.list({ offset: 1, limit: 1 }).models[0].backtestCagr, .13);

  const models = createPaperModels(dataDir, { generated: worker.result });
  const model = models.model("generated", 1);
  assert.equal(ranked.paper.accounts, 16);
  assert.ok(ranked.models.every((row) => row.equity === 10000 && row.forwardReturn == null));
  assert.equal(model.equity, 10000);
  assert.equal(model.cash, 10000);
  assert.deepEqual(model.trades, []);
  assert.deepEqual(model.positions, []);
  assert.equal(model.evidenceManifest.samples[0].phase, "development");
  assert.equal(model.evidenceManifest.research.cagr, .26);
  assert.deepEqual(models.series(model, "generated-equity").rows, [[model.evidenceManifest.samples[0].end, 12600]]);
  assert.equal(models.catalog().models.some((row) => row.family === "generated"), false);
});

test("a failed backtest stays in the attempt counts, and an earlier seal blocks future claims", async () => {
  const dataDir = fixture();
  let calls = 0;
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async () => {
    calls++;
    return { ok: false, error: { code: "INVALID_ARGS", message: "Fixture replay error" } };
  } } });
  assert.equal(await worker.step(), false);
  assert.equal(worker.list().counts.failed, 1);
  assert.equal(worker.list().lastFailure.error, "Fixture replay error");
  const design = join(dataDir, "Research", "swarm");
  mkdirSync(design, { recursive: true });
  writeFileSync(join(design, "design.json"), JSON.stringify({ holdoutStart: "2026-01-01" }));
  assert.equal(await worker.step(), false);
  assert.match(worker.list().waiting, /holdout now begins/);
  assert.equal(calls, 1);
  assert.equal(worker.list().paper.accounts, 0);
});

test("All models ranks by daily return across families and pages through every completed generated strategy", async () => {
  const dataDir = fixture();
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, -.15) } });
  const others = [
    { family: "stocks", id: 1, name: "Stock trend", dailyReturn: .02 },
    { family: "crypto", id: 2, name: "Crypto trend", dailyReturn: -.01 },
    { family: "active", id: 3, name: "Archived", dailyReturn: .08, archived: true },
  ];
  assert.deepEqual(worker.list({}, others).models.map((m) => m.family), ["stocks", "crypto"]);
  for (let i = 0; i < 26; i++) assert.equal(await worker.step(), true);
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.exec("UPDATE generated_accounts SET daily_return=.03 WHERE trial=26");
  db.close();
  const page = (offset, extra = {}) => worker.list({ offset, limit: 10, ...extra }, others);
  assert.equal(page(0).found, 28);
  assert.deepEqual(page(0).models.slice(0, 3).map((m) => [m.family, m.id]), [["generated", 26], ["stocks", 1], ["crypto", 2]]);
  assert.equal(page(0, { archived: "1" }).models[0].id, 3);
  const all = [0, 10, 20].flatMap((offset) => page(offset).models);
  assert.equal(new Set(all.map((m) => `${m.family}/${m.id}`)).size, 28);
  assert.equal(all.filter((m) => m.family === "generated").length, 26);
  assert.deepEqual(page(0, { direction: "asc" }).models.slice(0, 3).map((m) => m.dailyReturn), [-.01, .02, .03]);
});

function addClose(dataDir, day) {
  const db = new DatabaseSync(join(dataDir, "prices.sqlite3"));
  try {
    db.prepare("INSERT INTO market_sessions VALUES(?,11)").run(day);
    db.prepare("INSERT INTO daily_prices VALUES('SPY',?,100,100)").run(day);
  } finally { db.close(); }
}

function paperBook(ticker, day, equity = 10100) {
  return { initialEquity: 10000, cash: 9000, equity, asOf: day,
    positions: { [ticker]: { shares: 10, last: (equity - 9000) / 10, marketValue: equity - 9000 } },
    fills: [{ ticker, shares: 10, fill_price: 100, fill_date: "2026-11-30", action: "buy", notional: 1000, cost_bps: 0 }],
    cashEvents: [], history: [{ date: "2026-11-27", equity: 10000 }, { date: "2026-11-30", equity }] };
}

test("paper starts after opening, follows completed market sessions while search is paused, and retains the verified ledger", async () => {
  const dataDir = fixture();
  let clock = now(), forwardRuns = 0;
  const quant = { run: async (_op, args) => {
    if (args.research_stage === "development") return replay(args, -.01);
    forwardRuns++;
    assert.equal(args.expected_implementation, "i");
    assert.equal(args.forward_start, "2026-11-29");
    assert.equal(args.initial_equity, 10000);
    assert.deepEqual(args.allocations, searchDesign(forwardRuns === 2 ? 2 : 1).allocations);
    const book = paperBook(args.tickers[0], args.end, forwardRuns === 3 ? 10150 : 10100);
    if (forwardRuns === 3) book.history.push({ date: args.end, equity: 10150 });
    return { ok: true, result: { book, provenance: { implementationSha256: "i" } } };
  } };
  const worker = createStrategySearch({ dataDir, quant, env: {}, now: () => clock });
  assert.equal(await worker.step(), true);
  assert.equal(await worker.step(), true);
  worker.configure(false);
  addClose(dataDir, "2026-11-27");
  addClose(dataDir, "2026-11-30");
  clock = Date.parse("2026-11-30T20:00:00Z");
  assert.equal(await worker.cycle(), false);
  assert.equal(forwardRuns, 0);
  assert.equal(worker.result(1).paper.equity, 10000);
  clock = Date.parse("2026-12-01T02:30:00Z");
  const secondProcess = createStrategySearch({ dataDir, quant, now: () => clock, env: { TRADING_STRATEGY_SEARCH: "off" } });
  assert.equal(await secondProcess.cycle(), true);
  assert.equal(await secondProcess.cycle(), true);
  assert.equal(await secondProcess.cycle(), false);
  assert.equal(secondProcess.list().paper.due, 0);
  const models = createPaperModels(dataDir, { generated: secondProcess.result });
  const model = models.model("generated", 1);
  assert.equal(model.cash, 9000);
  assert.equal(model.equity, 10100);
  assert.ok(Math.abs(model.forwardReturn - .01) < 1e-12);
  assert.equal(model.trades.length, 1);
  assert.equal(model.positions[0].ticker, searchDesign(1).tickers[0]);
  assert.equal(model.evidenceManifest.samples[1].phase, "forward-paper");
  assert.deepEqual(models.series(model, "generated-forward").rows,
    [["2026-11-29", 10000, "opening"], ["2026-11-30", 10100, "forward-paper"]]);
  assert.equal(secondProcess.list({ sort: "forwardReturn" }).models[0].equity, 10100);
  assert.equal(secondProcess.result(2).paper.book.fills.length, 1);
  addClose(dataDir, "2026-12-01");
  clock = Date.parse("2026-12-02T02:30:00Z");
  assert.equal(await secondProcess.cycle(), true);
  assert.equal(secondProcess.result(1).paper.state, "paused");
  assert.equal(secondProcess.result(1).paper.book.asOf, "2026-11-30");
  assert.equal(secondProcess.result(1).paper.equity, 10100);
});

test("upgrading saved backtests opens each account once at migration time with no historical fills", async () => {
  const dataDir = fixture();
  const quant = { run: async (_op, args) => replay(args, -.09) };
  const first = createStrategySearch({ dataDir, quant, now, env: {} });
  assert.equal(await first.step(), true);
  assert.equal(await first.step(), true);
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.exec("DROP TABLE generated_accounts; DROP TABLE generated_cohort; PRAGMA user_version=0");
  db.close();
  const later = () => Date.parse("2026-12-01T14:00:00Z");
  const upgraded = createStrategySearch({ dataDir, quant, now: later, env: {} });
  assert.equal(upgraded.list().paper.accounts, 2);
  const paper = upgraded.result(1).paper;
  assert.equal(paper.inception, "2026-12-02");
  assert.equal(paper.equity, 10000);
  assert.equal(paper.book, null);
  const reloaded = createStrategySearch({ dataDir, quant, now: () => later() + 86400000, env: {} });
  assert.deepEqual(reloaded.result(1).paper, paper);
});

test("the same reconstructed paper account adds prospective closes and measures its gap to backtest pace", async () => {
  const dataDir = fixture();
  const path = join(dataDir, "Research", "swarm", "design.json");
  let clock = now(), runs = 0;
  const bars = [{ date: "2026-11-24", equity: 10000 }, { date: "2026-11-25", equity: 10100 },
    { date: "2026-11-27", equity: 10200 }, { date: "2026-11-30", equity: 10150 }];
  const quant = { run: async (_op, args) => {
    if (args.research_stage === "development") return replay(args, .20);
    runs++;
    assert.equal(args.forward_start, "2026-11-25");
    assert.equal(args.expected_implementation, "i");
    const history = bars.filter((bar) => bar.date <= args.end);
    const { date, equity } = history.at(-1);
    const book = paperBook(args.tickers[0], date, equity);
    book.fills[0].fill_date = "2026-11-25";
    book.history = history;
    return { ok: true, result: { book, provenance: { implementationSha256: "i" } } };
  } };
  // Recreate the prior store schema to exercise the migration of one waiting account.
  const old = createStrategySearch({ dataDir, quant, now: () => clock, env: {} });
  assert.equal(await old.step(), true);
  old.configure(false);
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.exec("ALTER TABLE generated_accounts DROP COLUMN funding_date; DROP TABLE generated_cohort; PRAGMA user_version=1");
  db.close();
  mkdirSync(join(dataDir, "Research", "swarm"), { recursive: true });
  writeFileSync(path, JSON.stringify({ holdoutStart: "2026-07-09", dataEnd: "2026-11-24" }));
  addClose(dataDir, "2026-11-25");
  addClose(dataDir, "2026-11-27");
  const worker = createStrategySearch({ dataDir, quant, now: () => clock, env: {} });
  assert.equal(worker.result(1).paper.funding, "2026-11-25");
  assert.equal(await worker.cycle(), true);
  const models = createPaperModels(dataDir, { generated: worker.result });
  const reconstructed = models.model("generated", 1);
  const version = reconstructed.settings.paperVersion;
  assert.equal(reconstructed.firstForward, undefined);
  assert.equal(reconstructed.forwardReturn, undefined);
  assert.equal(reconstructed.trades[0].phase, "reconstructed");
  assert.equal(reconstructed.equity, 10200);
  assert.equal(reconstructed.comparison.sessions, 2);
  assert.equal(reconstructed.comparison.expectedEquity, 10000 * 1.20 ** (2 / 252));
  assert.match(worker.list().models[0].status, /reconstructed/);
  addClose(dataDir, "2026-11-30");
  clock = Date.parse("2026-12-01T02:30:00Z");
  assert.equal(await worker.cycle(), true);
  const current = models.model("generated", 1);
  assert.equal(current.settings.paperVersion, version);
  assert.deepEqual(current.trades, reconstructed.trades);
  assert.deepEqual(current.positions.map((position) => position.shares), [10]);
  assert.equal(current.equity, 10150);
  assert.ok(Math.abs(current.cumulativePaperReturn - .015) < 1e-10);
  assert.ok(Math.abs(current.forwardReturn - (10150 / 10200 - 1)) < 1e-10);
  assert.equal(current.firstForward, "2026-11-30");
  assert.equal(current.comparison.gap, 10150 - 10000 * 1.20 ** (3 / 252));
  assert.deepEqual(models.series(current, "generated-forward").rows, [
    ["2026-11-25", 10000, "opening"], ["2026-11-25", 10100, "reconstructed"],
    ["2026-11-27", 10200, "reconstructed"], ["2026-11-30", 10150, "forward-paper"],
  ]);
  addClose(dataDir, "2026-12-01");
  writeFileSync(path, JSON.stringify({ holdoutStart: "2026-07-09", dataEnd: "2026-11-25" }));
  clock = Date.parse("2026-12-02T02:30:00Z");
  assert.equal(await worker.cycle(), true);
  assert.equal(runs, 2);
  assert.equal(worker.result(1).paper.state, "paused");
  assert.equal(worker.result(1).paper.equity, 10150);
});
