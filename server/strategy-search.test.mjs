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
    db.exec(`CREATE TABLE daily_prices (ticker TEXT,date TEXT,close REAL,PRIMARY KEY(ticker,date));
      CREATE TABLE market_sessions (date TEXT PRIMARY KEY,bar_count INTEGER); BEGIN;`);
    const bar = db.prepare("INSERT INTO daily_prices VALUES(?,?,100)");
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
  assert.equal(model.equity, undefined);
  assert.equal(model.evidenceManifest.samples[0].phase, "development");
  assert.equal(model.evidenceManifest.research.cagr, .26);
  assert.deepEqual(models.series(model, "generated-equity").rows, [[model.asOf, 12600]]);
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
});
