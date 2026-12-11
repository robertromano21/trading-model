import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { createPaperModels } from "./paper-models.js";
import { searchAssets, searchDesign, searchNeighbors, searchSize } from "./strategy-search-grid.js";
import { createStrategySearch } from "./strategy-search.js";
import { paperHoldingsMask, paperHoldingTypes } from "./paper-holdings.js";
import { createLegacyPaperReplay } from "./legacy-paper-replay.js";
import { createQuantRunner } from "./ai/quant.js";
import { setTimeout as delay } from "node:timers/promises";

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
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for worker state");
}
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

test("a generated trial commits its decision tape and report together and refuses an invalid digest", async () => {
  const dataDir=fixture();
  let corrupt=false,tape,digest;
  const worker=createStrategySearch({dataDir,now,env:{},requireConditionHistory:true,quant:{run:async(_op,args)=>{
    const r=replay(args,.05);
    const dates=Array.from({length:253},(_,i)=>new Date(Date.parse(args.end)+(i-252)*86400000).toISOString().slice(0,10));
    tape={schema:1,tickers:["QQQ"],dates,weights:dates.map(()=>[0]),equity:dates.map(()=>10000),decisions:Array(15).fill(["filled"])};
    const buffer=deflateSync(JSON.stringify(tape));
    digest=createHash("sha256").update(buffer).digest("hex");
    r.result.conditionHistory={schema:1,dates:253,decisions:15,encoding:"zlib-json",sha256:corrupt?"invalid":digest,payload:buffer.toString("base64")};
    return r;
  }}});
  await worker.step();
  assert.equal(worker.result(1).report.conditionHistory.sha256,digest);
  assert.deepEqual(worker.conditions(1).capture,{sha256:digest,...tape});
  corrupt=true;
  await worker.step();
  assert.equal(worker.result(2),null);
  const r=worker.conditions(2);
  assert.equal(r.status,"failed");
  assert.equal(r.capture,null);
});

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

test("a parallel pool claims unique trials, drains on pause, and returns interrupted work on shutdown", async () => {
  const dataDir = fixture();
  const jobs = [];
  const quant = { run: (_op, args, { signal }) => new Promise((done) => {
    signal.addEventListener("abort", () => done({ ok: false, error: { code: "CANCELLED" } }), { once: true });
    jobs.push({ args, done });
  }) };
  const options = { dataDir, quant, workers: 3, paperUpdates: false, env: {}, intervalMs: 5 };
  const pool = createStrategySearch(options);
  const other = createStrategySearch(options);
  pool.start();
  try {
    await until(() => jobs.length === 3);
    assert.equal(pool.list().pool.active, 3);
    assert.equal(new Set(jobs.map(({ args }) => JSON.stringify(args.tickers))).size, 3);
    assert.equal(await other.step(), false);
    pool.configure(false);
    for (const job of jobs) job.done(replay(job.args, .1));
    await until(() => pool.list().counts.complete === 3);
    await delay(30);
    assert.equal(jobs.length, 3);
    pool.configure(true);
    await until(() => jobs.length === 6);
  } finally { await pool.stop(); }
  assert.equal(pool.list().counts.queued, 3);
  assert.equal(pool.list().pool.active, 0);
  assert.equal(pool.list().counts.failed, undefined);
});

test("an expired lease can be reclaimed and the stale owner cannot overwrite the result", async () => {
  const dataDir = fixture();
  let clock = now(), old;
  const first = createStrategySearch({ dataDir, now: () => clock, env: {}, quant: { run: (_op, args) =>
    new Promise((done) => { old = () => done(replay(args, .01)); }) } });
  const pending = first.step();
  await until(() => !!old);
  clock += 151_000;
  const second = createStrategySearch({ dataDir, now: () => clock, env: {}, quant: { run: async (_op, args) => replay(args, .22) } });
  assert.equal(await second.step(), true);
  old();
  assert.equal(await pending, false);
  assert.equal(second.result(1).report.performance.cagr, .22);
  assert.equal(second.list().paper.accounts, 1);
});

test("missing Python blocks claims, repairs only matching failures, and returns a mid-run failure to the queue", async () => {
  const dataDir = fixture();
  const python = join(dataDir, ".venv", "Scripts", "python.exe");
  const missing = { code: "PYTHON_MISSING", message: "Python executable is missing" };
  let unavailable = false, exitDuringRun = false, calls = 0;
  const quant = { python, checkRuntime: () => unavailable ? missing : null, run: async (_op, args) => {
    calls++;
    if (calls < 3) return { ok: false, error: { message: calls === 1 ? `spawn ${python} ENOENT` : "unrelated ENOENT" } };
    if (exitDuringRun) { unavailable = true; return { ok: false, error: missing }; }
    return replay(args, .15);
  } };
  const service = createStrategySearch({ dataDir, quant, env: {} });
  assert.equal(await service.step(), false);
  assert.equal(await service.step(), false);
  unavailable = true;
  assert.equal(await service.step(), false);
  assert.equal(service.list().pool.runtimeIssue.code, "PYTHON_MISSING");
  assert.equal(calls, 2);
  unavailable = false;
  assert.equal(await service.step(), true);
  assert.equal(service.list().pool.requeuedRuntime, 1);
  assert.equal(service.list().counts.failed, 1);
  assert.equal(service.result(1).report.performance.cagr, .15);
  exitDuringRun = true;
  assert.equal(await service.step(), false);
  assert.equal(service.list().counts.queued, 1);
  assert.equal(await service.step(), false);
  unavailable = false;
  exitDuringRun = false;
  assert.equal(await service.step(), true);
  assert.equal(service.list().pool.requeuedRuntime, 1);
  assert.equal(service.list().lastFailure.error, "unrelated ENOENT");
});

const missingVenvConfig = "failed to locate pyvenv.cfg: The system cannot find the file specified.";

test("startup requeues only recognized Windows virtualenv failures", async () => {
  const dataDir = fixture();
  const path = "C:\\Users\\other\\Project\\.runtime\\python-3.13.9\\tools\\python.exe";
  const errors = [
    "did not find executable at '" + path + "': The system cannot find the path specified.",
    missingVenvConfig,
    "did not find executable at 'C:\\MarketData\\other.exe': The system cannot find the path specified.",
    "no output",
  ];
  const before = createStrategySearch({ dataDir, now, env: {}, quant: { run: async () => ({ ok: false, error: { message: errors.shift() } }) } });
  for (let i = errors.length; i > 0; i--) await before.step();
  const healthy = { dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, .15) } };
  const after = createStrategySearch(healthy);
  assert.equal(await after.step(), true);
  assert.equal(after.list().pool.requeuedRuntime, 2);
  assert.deepEqual(after.list().counts, { complete: 1, queued: 1, failed: 2 });
  const restarted = createStrategySearch(healthy);
  assert.equal(await restarted.step(), true);
  assert.equal(restarted.list().pool.requeuedRuntime, 0);
});

test("parallel workers wait for the real Python probe before claiming rows", async () => {
  const dataDir = fixture();
  let clock = now(), healthy = false, probes = 0, trials = 0;
  const quant = {
    probeRuntime: async () => { probes++; return healthy ? null : { code: "PYTHON_MISSING", message: missingVenvConfig }; },
    run: async (_op, args) => { trials++; return replay(args, .15); },
  };
  const pool = createStrategySearch({ dataDir, now: () => clock, workers: 3, paperUpdates: false, env: {}, quant });
  assert.deepEqual(await Promise.all([pool.step(), pool.step(), pool.step()]), [false, false, false]);
  assert.equal(probes, 1);
  assert.equal(trials, 0);
  assert.equal(pool.list().pool.runtimeIssue.message, missingVenvConfig);
  assert.deepEqual(pool.list().counts, {});
  healthy = true;
  clock += 3001;
  assert.equal(await pool.step(), true);
  assert.equal(pool.list().pool.runtimeIssue, null);
});

test("startup only reopens paper accounts paused for verified frozen engines", async () => {
  const dataDir = fixture();
  const worker = createStrategySearch({ dataDir, now, env: {}, lastEntryReplay: true,
    quant: { run: async (_op, args) => replay(args, .15) } });
  for (let i = 0; i < 3; i++) await worker.step();
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  const pause = db.prepare("UPDATE generated_accounts SET implementation=?, state='paused', reason=? WHERE trial=?");
  const missing = "The frozen engine version is unavailable. Recorded paper history is preserved.";
  pause.run("verified", missing, 1);
  pause.run("unavailable", missing, 2);
  pause.run("verified", "An existing fill could not be reconciled.", 3);
  db.exec("UPDATE generated_entry_replays SET state='blocked'");
  assert.deepEqual(worker.recoverFrozenPaper(["verified"]), { accounts: 1, runtimeRetries: 0 });
  assert.equal(worker.result(1).paper.state, "awaiting-close");
  assert.equal(worker.result(1).paper.equity, 10000);
  assert.deepEqual(db.prepare("SELECT state FROM generated_entry_replays ORDER BY trial").all().map((row) => row.state),
    ["pending", "blocked", "blocked"]);
  assert.equal(worker.result(2).paper.state, "paused");
  assert.equal(worker.result(3).paper.state, "paused");
  assert.deepEqual(worker.recoverFrozenPaper(["verified"]), { accounts: 0, runtimeRetries: 0 });
  db.close();
});

test("startup fills gaps in the entry queue without resetting existing replay records", async () => {
  const dataDir = fixture();
  const options = { dataDir, now, env: {}, lastEntryReplay: true, quant: { run: async (_op, args) => replay(args, .15) } };
  const worker = createStrategySearch(options);
  for (let i = 0; i < 3; i++) await worker.step();
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  try {
    db.exec(`UPDATE generated_entry_replays SET state='resolved',entry_date='2026-11-24' WHERE trial=1;
      UPDATE generated_entry_replays SET state='blocked' WHERE trial=2;
      DELETE FROM generated_entry_replays WHERE trial=3`);
    createStrategySearch(options);
    assert.deepEqual(db.prepare("SELECT trial,state,entry_date,priority FROM generated_entry_replays ORDER BY trial").all()
      .map(({ trial, state, entry_date, priority }) => [trial, state, entry_date, priority]),
    [[1, "resolved", "2026-11-24", .15], [2, "blocked", null, .15], [3, "pending", null, .15]]);
  } finally { db.close(); }
});

test("the search saves an exhausted cursor and still accepts requeued trials", async () => {
  const dataDir = fixture();
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, .15) } });
  await worker.step();
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  try {
    db.prepare("UPDATE campaign SET cursor=? WHERE id=1").run(searchSize - 2);
    const insert = db.prepare("INSERT INTO trials(id,name,design,selected,status) VALUES(?,?,?,?, 'failed')");
    for (const id of [searchSize - 2, searchSize - 1, searchSize]) {
      const design = searchDesign(id);
      insert.run(id, design.name, JSON.stringify(design), "Grid coverage");
    }
    assert.equal(await worker.step(), false);
    assert.equal(worker.status().campaign.cursor, searchSize + 1);
    db.prepare("UPDATE trials SET status='queued' WHERE id=?").run(searchSize);
    assert.equal(await worker.step(), true);
    assert.equal(worker.result(searchSize).id, searchSize);
    assert.equal(await worker.step(), false);
  } finally { db.close(); }
});

test("the pool reports blocking work and honors the temporary swing limit before returning to full capacity", async () => {
  const dataDir = fixture();
  const runs = [];
  const quant = { run: (_op, args, { signal }) => new Promise((resolve) => {
    assert.equal(args.research_stage, "development");
    runs.push(() => resolve(replay(args, .1)));
    signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "CANCELLED" } }), { once: true });
  }) };
  let room = { limit: 0, reason: "Waiting for the manual backtest" };
  const worker = createStrategySearch({ dataDir, quant, env: {}, now, workers: 4, intervalMs: 5, workload: () => room });
  worker.start();
  try {
    await delay(40);
    assert.equal(runs.length, 0);
    assert.equal(worker.list().pool.reason, room.reason);
    room = { limit: 2, paper: false, reason: "Swing paper is running" };
    await until(() => runs.length === 2);
    await delay(40);
    assert.equal(runs.length, 2);
    assert.equal(worker.list().pool.limit, 2);
    room = {};
    for (const complete of runs.slice()) complete();
    await until(() => runs.length === 6);
    assert.equal(worker.list().pool.active, 4);
  } finally {
    await worker.stop();
  }
});

test("the Python runner distinguishes a missing executable from another spawn failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "strategy-runtime-"));
  const python = join(root, "missing-python.exe");
  mkdirSync(join(root, "engine"));
  const runner = createQuantRunner({ root, python });
  assert.equal(runner.checkRuntime().code, "PYTHON_MISSING");
  assert.equal((await runner.run("backtest")).error.code, "PYTHON_MISSING");
  writeFileSync(python, "");
  const failedSpawn = createQuantRunner({ root, python, spawnImpl: () => {
    throw Object.assign(new Error("The working directory was deleted"), { code: "ENOENT" });
  } });
  assert.equal(failedSpawn.checkRuntime(), null);
  assert.equal((await failedSpawn.run("backtest")).error.code, "SPAWN_FAILED");
  const brokenLauncher = createQuantRunner({ root, python, spawnImpl: () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => { child.stderr.end(missingVenvConfig + "\r\n"); child.emit("close", 1); });
    return child;
  } });
  assert.deepEqual((await brokenLauncher.run("backtest")).error, { code: "PYTHON_MISSING", message: missingVenvConfig });
  assert.deepEqual(await brokenLauncher.probeRuntime(), { code: "PYTHON_MISSING", message: missingVenvConfig });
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
  addClose(dataDir, "2026-11-27");
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, -.15) } });
  const others = [
    { family: "stocks", id: 1, name: "Stock trend", dailyReturn: .02, dailyDate: "2026-11-27",
      holdingsMask: paperHoldingsMask([{ ticker: "TLT", shares: 5 }]) },
    { family: "crypto", id: 2, name: "Mixed book", dailyReturn: -.01, dailyDate: "2026-11-27",
      holdingsMask: paperHoldingsMask([{ ticker: "BTC", shares: .1 }, { ticker: "SPY", shares: 2 }], "crypto") },
    { family: "active", id: 3, name: "Archived", dailyReturn: .08, dailyDate: "2026-11-27", archived: true },
  ];
  assert.deepEqual(worker.list({}, others).models.map((m) => m.family), ["stocks", "crypto"]);
  for (let i = 0; i < 26; i++) assert.equal(await worker.step(), true);
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.exec(`UPDATE generated_accounts SET daily_return=.03, as_of='2026-11-27' WHERE trial=26;
    UPDATE generated_accounts SET daily_return=.99, as_of='2026-11-25' WHERE trial=25`);
  db.close();
  const page = (offset, extra = {}) => worker.list({ offset, limit: 10, ...extra }, others);
  assert.equal(page(0).found, 28);
  assert.equal(page(0).returnSession, "2026-11-27");
  assert.deepEqual(page(0).models.slice(0, 3).map((m) => [m.family, m.id]), [["generated", 26], ["stocks", 1], ["crypto", 2]]);
  assert.equal(page(0, { archived: "1" }).models[0].id, 3);
  const all = [0, 10, 20].flatMap((offset) => page(offset).models);
  assert.equal(new Set(all.map((m) => `${m.family}/${m.id}`)).size, 28);
  assert.equal(all.filter((m) => m.family === "generated").length, 26);
  const stale = all.find((m) => m.id === 25);
  assert.equal(stale.dailyReturn, null);
  assert.equal(stale.lastDailyReturn, .99);
  assert.equal(stale.dailyDate, "2026-11-25");
  assert.deepEqual(page(0, { direction: "asc" }).models.slice(0, 3).map((m) => m.dailyReturn), [-.01, .02, .03]);
  assert.deepEqual(page(0, { holdings: "bonds" }).models.map((m) => m.family), ["stocks"]);
  assert.deepEqual(page(0, { holdings: "stocks,crypto" }).models.map((m) => m.family), ["crypto"]);
  assert.equal(page(0, { holdings: "stocks" }).found, 0);
  assert.equal(page(0, { holdings: "cash" }).found, 26);
});

test("indexed daily returns preserve ties, stale returns, filters, and offsets across the unranked boundary", async () => {
  const dataDir = fixture();
  addClose(dataDir, "2026-11-27");
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, .15) } });
  for (let i = 0; i < 12; i++) assert.equal(await worker.step(), true);
  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  try {
    const bonds = paperHoldingsMask([{ ticker: "TLT", shares: 3 }]);
    db.prepare(`UPDATE generated_accounts SET as_of='2026-11-27', holdings_mask=?,
      daily_return=CASE trial WHEN 3 THEN -.03 WHEN 4 THEN 0 WHEN 5 THEN .02 WHEN 7 THEN .02 END
      WHERE trial BETWEEN 3 AND 8`).run(bonds);
    db.exec(`UPDATE generated_accounts SET as_of='2026-11-26',daily_return=.5 WHERE trial=1;
      UPDATE trials SET cagr=.05 WHERE id=4;
      UPDATE trials SET name='Daily filter marker' WHERE id=7`);

    for (const direction of ["asc", "desc"]) {
      const expected = direction === "asc" ? [3, 4, 5, 7] : [5, 7, 4, 3];
      const rank = (offset, limit, filters = {}) =>
        worker.list({ sort: "dailyReturn", direction, offset, limit, ...filters }, null, { includeStatus: false });
      const full = [...expected, 1, 2, 6, 8, 9, 10, 11, 12];
      for (const offset of [0, 2, 3, 4, 5, 8, 12, 15]) {
        assert.deepEqual(rank(offset, 3).models.map((row) => row.id), full.slice(offset, offset + 3));
      }
      const filtered = rank(2, 4, { holdings: "bonds", minCagr: ".10" });
      assert.equal(filtered.found, 5);
      assert.deepEqual(filtered.models.map((row) => row.id), direction === "asc" ? [7, 6, 8] : [3, 6, 8]);
      assert.deepEqual(rank(0, 4, { query: "marker" }).models.map((row) => row.id), [7]);
      const unranked = rank(4, 1);
      assert.equal(unranked.models[0].lastDailyReturn, .5);
      assert.equal(unranked.models[0].dailyReturn, null);
      assert.equal(Object.hasOwn(unranked, "counts"), false);
    }
    assert.deepEqual(worker.status().counts, { complete: 12 });
    assert.equal(worker.status().returnSession, undefined);
    assert.equal(worker.configure(false, { statusOnly: true }).enabled, false);
    assert.equal(worker.status().models, undefined);
  } finally { db.close(); }
});

test("a new imported close wakes paper catch-up, then a slow paper batch yields with accounts still due", async () => {
  const dataDir = fixture();
  const designDir = join(dataDir, "Research", "swarm");
  mkdirSync(designDir, { recursive: true });
  writeFileSync(join(designDir, "design.json"), JSON.stringify({ holdoutStart: "2026-07-09", dataEnd: "2026-11-24" }));
  addClose(dataDir, "2026-11-27");
  let clock = now(), development = 0, live = false, permitted = true;
  const finishes = [];
  const quant = { run: async (_op, args) => {
    if (args.research_stage === "development") {
      if (live) development++;
      return replay(args, -.01);
    }
    const history = ["2026-11-24", "2026-11-25", "2026-11-27", "2026-11-30"]
      .filter((date) => date <= args.end).map((date) => ({ date, equity: 10000 }));
    const result = { ok: true, result: { provenance: { implementationSha256: "i" }, book: {
      asOf: args.end, initialEquity: 10000, cash: 10000, equity: 10000, positions: {}, fills: [], cashEvents: [], history,
    } } };
    if (live && finishes.length < 2) await new Promise((done) => finishes.push(done));
    return result;
  } };
  const worker = createStrategySearch({ dataDir, quant, now: () => clock, canRun: () => permitted, env: {}, workers: 2, intervalMs: 5 });
  await worker.step();
  await worker.step();
  await worker.cycle();
  await worker.cycle();
  await worker.step();
  await worker.cycle();
  assert.equal(worker.list().paper.current, 3);
  addClose(dataDir, "2026-11-30");
  clock = Date.parse("2026-12-01T02:30:00Z");
  live = true;
  permitted = false;
  worker.start();
  worker.wakePaper();
  try {
    assert.equal(worker.list().returnSession, "2026-11-30");
    assert.equal(worker.list().paper.activeCount, 0);
    permitted = true;
    await until(() => finishes.length === 2);
    assert.equal(worker.list().paper.activeCount, 2);
    assert.equal(worker.list().paper.establishedDue, 3);
    assert.equal(worker.list().returnSession, "2026-11-30");
    assert.equal(development, 0);
    finishes[0]();
    await until(() => worker.list().paper.current === 1);
    assert.equal(development, 0);
    clock += 16_000;
    finishes[1]();
    await until(() => development > 0);
    assert.equal(worker.list().paper.establishedDue, 1);
    assert.equal(worker.result(1).paper.asOf, "2026-11-30");
    assert.equal(worker.result(2).paper.asOf, "2026-11-30");
  } finally {
    for (const finish of finishes) finish();
    await worker.stop();
  }
});

test("the dynamic-only filter ranks today's live marks while the combined board uses completed dates", async () => {
  const dataDir = fixture();
  addClose(dataDir, "2026-11-27");
  const worker = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) => replay(args, .15) } });
  await worker.step();
  const models = [
    { family: "dynamic", id: 1, name: "Dynamic #1", dailyDate: "2026-11-27", dailyReturn: .05, intradayDate: "2026-11-28", intradayReturn: -.01 },
    { family: "dynamic", id: 2, name: "Dynamic #2", dailyDate: "2026-11-27", dailyReturn: .02, intradayDate: "2026-11-28", intradayReturn: .04 },
    { family: "crypto", id: 3, name: "Crypto #3", dailyDate: "2026-11-27", dailyReturn: .06 },
  ];
  const all = worker.list({}, models);
  assert.equal(all.returnSession, "2026-11-27");
  assert.deepEqual(all.models.slice(0, 3).map((row) => row.id), [3, 1, 2]);
  const live = worker.list({ family: "dynamic" }, models);
  assert.equal(live.returnSession, "2026-11-28");
  assert.deepEqual(live.models.map((row) => row.id), [2, 1]);
  assert.equal(live.models[0].dailyReturn, .04);
  assert.equal(live.found, 2);
});

test("holding classes use exposure, include shorts, and distinguish missing snapshots from flat accounts", () => {
  assert.deepEqual(paperHoldingTypes(paperHoldingsMask([
    { ticker: "TLT", shares: 8 }, { ticker: "SBIT", shares: -1 }, { ticker: "GLD", shares: 1 },
    { ticker: "SPY", shares: 0 }, { ticker: "UUP", shares: 1 }, { ticker: "SPY   261218C00550000", contracts: 1 },
  ])), ["bonds", "crypto", "commodities", "currencies", "options"]);
  assert.deepEqual(paperHoldingTypes(paperHoldingsMask({ BTC: { shares: 0 }, USD: { shares: 10000, assetType: "cash" } })), ["cash"]);
  assert.equal(paperHoldingsMask(undefined), null);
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
  assert.deepEqual(secondProcess.list({ holdings: "stocks" }).models.map((m) => m.id), [1, 2]);
  assert.equal(secondProcess.list({ holdings: "cash" }).found, 0);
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
  db.exec(`DROP INDEX generated_backfill_priority; DROP INDEX generated_marked_due; DROP INDEX generated_holdings;
    ALTER TABLE generated_accounts DROP COLUMN holdings_mask; ALTER TABLE generated_accounts DROP COLUMN backtest_cagr;
    ALTER TABLE generated_accounts DROP COLUMN funding_date;
    DROP TABLE generated_cohort; PRAGMA user_version=1`);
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

test("initial historical replay starts with the highest eligible backtest CAGR and keeps existing accounts current", async () => {
  const dataDir = fixture();
  const designDir = join(dataDir, "Research", "swarm");
  mkdirSync(designDir, { recursive: true });
  writeFileSync(join(designDir, "design.json"), JSON.stringify({ holdoutStart: "2026-07-09", dataEnd: "2026-11-24" }));
  let clock = now(), completed = 0;
  const order = [];
  const quant = { run: async (_op, args) => {
    if (args.research_stage === "development") return replay(args, [.08, .25, -.03, .25, .17, .40][completed++]);
    order.push(args.tickers[0]);
    const history = ["2026-11-24", "2026-11-25", "2026-11-27"]
      .filter((date) => date <= args.end).map((date) => ({ date, equity: 10000 }));
    return { ok: true, result: { provenance: { implementationSha256: "i" }, book: {
      asOf: args.end, initialEquity: 10000, cash: 10000, equity: 10000, positions: {}, fills: [], cashEvents: [], history,
    } } };
  } };
  const old = createStrategySearch({ dataDir, quant, now: () => clock, env: {} });
  addClose(dataDir, "2026-11-25");
  assert.equal(await old.step(), true);
  assert.equal(await old.cycle(), true);
  order.length = 0;
  for (let id = 2; id <= 5; id++) assert.equal(await old.step(), true);

  const db = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.exec(`DROP INDEX generated_backfill_priority; DROP INDEX generated_marked_due; DROP INDEX generated_holdings;
    ALTER TABLE generated_accounts DROP COLUMN holdings_mask; ALTER TABLE generated_accounts DROP COLUMN backtest_cagr; PRAGMA user_version=2`);
  db.close();
  const worker = createStrategySearch({ dataDir, quant, now: () => clock, env: {} });
  assert.equal(await worker.step(), true);
  worker.configure(false);
  addClose(dataDir, "2026-11-27");
  const queue = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  queue.prepare("UPDATE generated_accounts SET retry_at=? WHERE trial=6").run(clock + 60000);
  queue.close();

  for (let i = 0; i < 5; i++) assert.equal(await worker.cycle(), true);
  const tickerOrder = (ids) => ids.map((id) => searchDesign(id).tickers[0]);
  assert.deepEqual(order, tickerOrder([1, 2, 4, 5, 3]));
  assert.equal(await worker.cycle(), false);
  clock += 60000;
  assert.equal(await worker.cycle(), true);
  assert.deepEqual(order, tickerOrder([1, 2, 4, 5, 3, 6]));
  assert.equal(worker.list().paper.due, 0);
});

test("last-entry replay archives the previous ledger and carries an executed exit into cash", async () => {
  const dataDir = fixture();
  const designDir = join(dataDir, "Research", "swarm");
  mkdirSync(designDir, { recursive: true });
  writeFileSync(join(designDir, "design.json"), JSON.stringify({ holdoutStart: "2026-07-09", dataEnd: "2026-11-24" }));
  addClose(dataDir, "2026-11-25");
  addClose(dataDir, "2026-11-27");
  const cashMarks = ["2026-11-24", "2026-11-25", "2026-11-27"].map((date) => ({ date, equity: 10000 }));
  const result = (asOf, history, cash = 10000, fills = []) => ({ ok: true, result: { provenance: { implementationSha256: "i" },
    book: { asOf, cash, equity: cash, initialEquity: 10000, positions: {}, fills, cashEvents: [], history } } });
  const original = createStrategySearch({ dataDir, now, env: {}, quant: { run: async (_op, args) =>
    args.research_stage === "development" ? replay(args, .2) : result(args.end, cashMarks) } });
  assert.equal(await original.step(), true);
  original.configure(false);
  assert.equal(await original.cycle(), true);
  const old = original.result(1).paper;
  assert.equal(old.funding, "2026-11-25");

  const fill = (date, shares, price) => ({ ticker: "QQQ", fill_date: date, shares, fill_price: price,
    action: shares > 0 ? "buy" : "sell", cost_bps: 0, notional: Math.abs(shares) * price });
  const fills = [fill("2026-11-20", 2, 100), fill("2026-11-23", 1, 105), fill("2026-11-24", -3, 110)];
  const cycle = [{ date: "2026-11-20", equity: 10000 }, { date: "2026-11-23", equity: 10010 },
    { date: "2026-11-24", equity: 10025 }, { date: "2026-11-25", equity: 10025 }, { date: "2026-11-27", equity: 10025 }];
  const calls = [];
  const worker = createStrategySearch({ dataDir, now, env: {}, lastEntryReplay: true, quant: { run: async (_op, args) => {
    calls.push(args.forward_start);
    const seed = new Date(Date.parse(args.forward_start) - 86400000).toISOString().slice(0, 10);
    return result("2026-11-27", [{ date: seed, equity: 10000 }, ...cycle], 10025, fills);
  } } });
  assert.equal(worker.list().paper.pendingEntries, 1);
  assert.equal(await worker.cycle(), true);
  const current = worker.result(1).paper;
  assert.equal(calls[1], "2026-11-20");
  assert.equal(current.entryDate, "2026-11-20");
  assert.equal(current.funding, "2026-11-20");
  assert.equal(current.book.cash, 10025);
  assert.deepEqual(current.book.positions, {});
  assert.notEqual(current.version, old.version);
  assert.deepEqual(worker.priorLedgers(1)[0].book, old.book);
  assert.equal(worker.list().paper.pendingEntries, 0);
  assert.equal(worker.list({ holdings: "cash" }).models[0].id, 1);
});

test("legacy native replay keeps the original snapshot and appends only compatible closes", async () => {
  const dataDir = fixture();
  const model = { family: "crypto", id: 200, name: "Daily spot", asOf: "2026-11-27", equity: 10050, cash: 10050,
    positions: [], trades: [], evidenceMetadata: { capital: { initial: 10000 } } };
  const catalog = () => ({ models: [model] });
  const closures = ["2026-11-19", "2026-11-20", "2026-11-27", "2026-11-28"];
  const quant = { run: async (op, args) => {
    assert.equal(op, "crypto");
    const history = closures.filter((date) => date <= args.end).map((date) => ({ date, equity: 10000 }));
    return { ok: true, result: { funding: "2026-11-20", trackingAfter: "2026-11-24", configuration: { hold: true },
      provenance: { implementationSha256: "i" }, book: { asOf: args.end, initialEquity: 10000, equity: 10000, cash: 10000,
        positions: {}, cashEvents: [], fills: [], history } } };
  } };
  const worker = createLegacyPaperReplay({ dataDir, quant, catalog, now, canRun: () => true });
  await worker.step();
  const reloaded = createLegacyPaperReplay({ dataDir, quant, catalog, now, canRun: () => true });
  model.asOf = "2026-11-28";
  model.equity = 9990;
  await reloaded.step();
  const replayed = worker.read("crypto", 200);
  assert.equal(replayed.book.asOf, "2026-11-28");
  assert.equal(replayed.original.equity, 10050);
  const models = createPaperModels(dataDir, { legacy: worker.read });
  const displayed = models.displayModel({ ...model, periods: [], downloads: [], evidence: [] });
  assert.equal(displayed.equity, 10000);
  assert.equal(displayed.paperFundedOn, "2026-11-20");
  assert.equal(displayed.firstForward, "2026-11-27");
  assert.equal(displayed.hasPriorPaperLedger, true);
});
