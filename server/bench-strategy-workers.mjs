// Reuse the production scheduler and Python runner with separate trial databases.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { cpus, freemem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createQuantRunner } from "./ai/quant.js";
import { createStrategySearch } from "./strategy-search.js";
import { searchSize } from "./strategy-search-grid.js";
import { canonicalJson } from "./paper-evidence.js";

const root = resolve(process.argv[2] ?? ".");
const dataDir = resolve(process.argv[3] ?? join(root, "Massive"));
const source = new DatabaseSync(join(dataDir, "Research", "experiments", "strategy-search-v1.sqlite3"), { readOnly: true });
const campaign = source.prepare("SELECT warmup,start,end FROM campaign WHERE id=1").get();
const groups = Map.groupBy(source.prepare("SELECT id,name,design FROM trials WHERE status='complete' ORDER BY id").all(),
  (row) => JSON.parse(row.design).family);
source.close();
const trials = Object.entries({ combined: 28, tsmom: 4, meanrev: 4 }).flatMap(([family, n]) => {
  const rows = groups.get(family);
  assert.ok(rows?.length >= n, "Need a saved representative set of successful trials.");
  return Array.from({ length: n }, (_, index) => rows[Math.floor(index * rows.length / n)]);
}).sort((a, b) => a.id - b.id);
const run = createQuantRunner({ root, dataDir });
assert.equal(run.checkRuntime(), null);
const scratch = mkdtempSync(join(tmpdir(), "trading-matrix-"));
const pct = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null;
function cpu() {
  return cpus().reduce(([idle, total], { times }) => [idle + times.idle, total + Object.values(times).reduce((s, x) => s + x)], [0, 0]);
}

async function bench(workers, sustainedSeconds = 0) {
  const stateDir = join(scratch, String(workers) + (sustainedSeconds ? "-sustained" : ""));
  mkdirSync(stateDir);
  const attempts = [], latency = [], load = [], memory = [];
  let forwardCalls = 0;
  const quant = { ...run, run: async (...args) => {
    const result = await run.run(...args);
    if (args[1].research_stage === "development") attempts.push({ ms: result.ms, ok: result.ok, code: result.error?.code });
    else forwardCalls++;
    return result;
  } };
  const service = createStrategySearch({ dataDir, stateDir, quant, workers, paperUpdates: Boolean(sustainedSeconds),
    lastEntryReplay: Boolean(sustainedSeconds), env: {} });
  service.configure(false);
  const db = new DatabaseSync(join(stateDir, "Research", "experiments", "strategy-search-v1.sqlite3"));
  db.prepare("INSERT INTO campaign(id,warmup,start,end,cursor) VALUES(1,?,?,?,?)")
    .run(campaign.warmup, campaign.start, campaign.end, searchSize + 1);
  const put = db.prepare("INSERT INTO trials(id,name,design,selected,status) VALUES(?,?,?,'benchmark','queued')");
  const size = sustainedSeconds ? 2000 : trials.length;
  db.exec("BEGIN");
  for (let i = 0; i < size; i++) {
    const row = trials[i % trials.length];
    put.run(sustainedSeconds ? i + 1 : row.id, row.name, row.design);
  }
  db.exec("COMMIT");
  const health = createServer((_request, response) => response.end(JSON.stringify(service.list({ limit: 30 }, []))));
  health.listen(0, "127.0.0.1");
  await once(health, "listening");
  const address = `http://127.0.0.1:${health.address().port}/api/paper/generated`;
  let previousCpu = cpu(), state, seconds;
  const started = performance.now();
  service.configure(true);
  service.start();
  try {
    do {
      await delay(500);
      const now = performance.now(), nextCpu = cpu();
      if (nextCpu[1] > previousCpu[1]) load.push(100 * (1 - (nextCpu[0] - previousCpu[0]) / (nextCpu[1] - previousCpu[1])));
      previousCpu = nextCpu;
      memory.push(freemem() / 2 ** 30);
      const response = await fetch(address);
      state = await response.json();
      latency.push(performance.now() - now);
      seconds = (performance.now() - started) / 1000;
    } while (seconds < (sustainedSeconds || 600) && (state.counts.complete ?? 0) + (state.counts.failed ?? 0) < size);
  } finally {
    await service.stop();
    await new Promise((done) => health.close(done));
  }
  const successful = state.counts.complete ?? 0;
  const reports = sustainedSeconds ? [] : db.prepare("SELECT id,report FROM trials WHERE status='complete' ORDER BY id").all()
    .map(({ id, report }) => {
      const { provenance, ...metrics } = JSON.parse(report);
      return canonicalJson({ id, ...metrics, dataVersion: provenance.dataVersion, implementation: provenance.implementationSha256 });
    });
  const failed = db.prepare("SELECT id,error FROM trials WHERE status='failed'").all();
  const retries = db.prepare("SELECT SUM(max(tries-1,0)) AS n FROM trials").get().n;
  db.close();
  console.log(JSON.stringify({
    workers, sustained: Boolean(sustainedSeconds), seconds, successful, failed, perMinute: successful * 60 / seconds, retries,
    queueContention: state.pool.contention, forwardCalls, paperStates: state.paper.counts,
    medianTrialMs: pct(attempts.filter((a) => a.ok).map((a) => a.ms), .5),
    p95TrialMs: pct(attempts.filter((a) => a.ok).map((a) => a.ms), .95), cpuMedian: pct(load, .5), cpuP95: pct(load, .95),
    minAvailableGiB: Math.min(...memory), p95StatusMs: pct(latency, .95),
  }));
  if (!sustainedSeconds) assert.equal(successful, size, "Every representative trial must complete.");
  return reports;
}

console.log(JSON.stringify({ scratch, candidates: trials.map((row) => row.id), campaign, logicalProcessors: cpus().length }));
if (process.argv[4]) await bench(Number(process.argv[4]), Number(process.argv[5] ?? 150));
else {
  const serial = await bench(1);
  for (const workers of [4, 8, 12]) assert.deepEqual(await bench(workers), serial, `Results differ at ${workers} workers.`);
}
