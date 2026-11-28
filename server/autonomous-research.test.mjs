import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autonomousCandidates, createAutonomousResearch, limits, RESEARCH_ORIGIN } from "./autonomous-research.js";
import { createPaperModels } from "./paper-models.js";

const implementationSha256 = "a".repeat(64);
const provenance = { implementationSha256, dataVersion: "b".repeat(64) };
const idea = (profile, universe = "equity") => ({ profile, universe, name: profile, hypothesis: "Measure net performance in both windows." });

function fixture(t, propose, execute) {
  const dataDir = mkdtempSync(join(tmpdir(), "autonomous-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const swarm = join(dataDir, "Research", "swarm");
  mkdirSync(swarm, { recursive: true });
  writeFileSync(join(swarm, "design.json"), JSON.stringify({ holdoutStart: "2026-07-09" }));
  let now = Date.parse("2026-11-30T13:00:00Z");
  const calls = [];
  const quant = { async run(op, args) {
    calls.push({ op, ...args });
    return execute ? execute(args) : development(args);
  } };
  const deps = { dataDir, quant, propose, now: () => now };
  return { dataDir, deps, calls, clock(date) { now = Date.parse(date + "T13:00:00Z"); }, research: createAutonomousResearch(deps) };
}

function development(args, overrides = {}) {
  const performance = { start: args.evaluation_start, end: args.end, totalReturn: .10, sharpe: 1,
    maxDrawdown: -.08, sessions: 250, ...overrides };
  return { ok: true, result: { performance, lastDate: performance.end, fillCount: 10, provenance,
    benchmarkSPY: { ...performance, sharpe: .40 }, execution: "next open", costModel: "Modeled costs" } };
}

function forward(asOf, dates, { revise = false, changed = false } = {}) {
  const history = ["2026-11-30", ...dates].map((date, i) => ({ date, equity: revise && i === 1 ? 9999 : 10000 }));
  return { ok: true, result: { book: { asOf, initialEquity: 10000, equity: 10000, cash: 10000,
    history, fills: [], cashEvents: [], positions: {} },
    provenance: changed ? { ...provenance, implementationSha256: "c".repeat(64) } : provenance } };
}

test("research is off by default, deduplicates attempts and keeps both screens before the holdout", async (t) => {
  let proposals = 0;
  const fx = fixture(t, async () => {
    proposals++;
    return { source: "fixture", proposals: [idea("trend20_60"), idea("trend20_60"), idea("reversal10")] };
  }, (args) => development(args, args.family === "tsmom" ? { sharpe: .1 } : {}));
  const { research } = fx;
  assert.equal(research.start().state, "disabled");
  assert.equal(proposals, 0);
  assert.deepEqual(autonomousCandidates(fx.dataDir), []);
  research.configure(true);
  const job = research.start();
  assert.equal(createAutonomousResearch(fx.deps).start().state, "running");
  assert.equal((await job.completion).admitted, 1);
  assert.equal(research.start().state, "daily-limit");
  assert.equal(fx.calls.length, 4);
  assert.ok(fx.calls.every((a) => a.op === "backtest" && a.research_stage === "development" &&
    a.end <= "2026-07-08" && a.start < a.evaluation_start && !a.forward_start));
  assert.ok(fx.calls[0].end < fx.calls[1].evaluation_start);
  const status = research.status();
  assert.equal(status.trials, 2);
  assert.equal(status.events.filter((row) => row.kind === "proposal").length, 3);
  assert.ok(status.events.every((row) => row.detail.origin === RESEARCH_ORIGIN));
  assert.ok(status.events.some((row) => row.kind === "duplicate"));
  const [candidate] = status.candidates;
  assert.equal(candidate.inception, "2026-12-01");
  assert.equal(candidate.results.length, 2);
  const model = createPaperModels(fx.dataDir).model("autonomous", candidate.id);
  assert.equal(model.forwardReturn, null);
  assert.equal(model.evidenceManifest.research.version, candidate.version);
  assert.deepEqual(model.evidenceManifest.samples.map((p) => p.phase), ["development", "development"]);
});

test("opting out during a screen prevents admission, including after re-enabling", async (t) => {
  let release, started;
  const pending = new Promise((resolve) => { started = resolve; });
  const fx = fixture(t, async () => ({ proposals: [idea("trend20_60")] }), (args) =>
    new Promise((resolve) => { release = () => resolve(development(args)); started(); }));
  fx.research.configure(true);
  const job = fx.research.start();
  await pending;
  fx.research.configure(false);
  fx.research.configure(true);
  release();
  assert.deepEqual(await job.completion, { outcome: "stopped", admitted: 0 });
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.research.status().trials, 1);
  assert.equal(fx.research.status().candidates.length, 0);
});

test("foreign results past the cutoff are journaled and never published", async (t) => {
  const fx = fixture(t, async () => ({ proposals: [idea("trend20_60")] }),
    (args) => development(args, { end: "2026-07-09" }));
  fx.research.configure(true);
  assert.equal((await fx.research.start().completion).admitted, 0);
  assert.equal(fx.calls.length, 1);
  assert.ok(fx.research.status().events.some((row) => row.kind === "screen-error"));
});

test("only one candidate is admitted per cycle and the frozen cohort stays capped", async (t) => {
  let day = 0;
  const fx = fixture(t, async () => ({ proposals: [idea(["trend20_60", "trend50_100", "trend63_126"][day++]), idea("reversal20")] }));
  fx.research.configure(true);
  for (const date of ["2026-11-30", "2026-12-01", "2026-12-02"]) {
    fx.clock(date);
    assert.equal((await fx.research.start().completion).admitted, 1);
  }
  fx.clock("2026-12-03");
  assert.equal(fx.research.start().state, "cohort-full");
  assert.equal(fx.calls.length, 6);
  assert.equal(fx.research.status().candidates.length, 3);
});

test("cycles stop at the total budget when the proposer keeps returning no ideas", async (t) => {
  let proposals = 0;
  const fx = fixture(t, async () => { proposals++; return { proposals: [] }; });
  fx.research.configure(true);
  for (let i = 0; i <= limits.cycles; i++) {
    fx.clock(new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10));
    const run = fx.research.start();
    if (i < limits.cycles) await run.completion;
    else assert.equal(run.state, "budget-used");
  }
  assert.equal(proposals, limits.cycles);
  assert.equal(fx.calls.length, 0);
});

test("forward publishing appends new closes and preserves history when a replay or version changes", async (t) => {
  const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
  const fx = fixture(t, async () => ({ proposals: [idea("trend20_60")] }), (args) => {
    if (args.research_stage === "development") return development(args);
    assert.equal(args.expected_implementation, implementationSha256);
    assert.equal(args.forward_start, dates[0]);
    const at = dates.indexOf(args.end);
    return forward(args.end, dates.slice(0, at + 1), { revise: at === 2 });
  });
  fx.research.configure(true);
  await fx.research.start().completion;
  fx.research.configure(false);
  for (const date of dates.slice(0, 2)) {
    fx.clock(date);
    assert.equal((await fx.research.advanceForward()).checked, 1);
    assert.equal((await fx.research.advanceForward()).checked, 0);
  }
  const before = autonomousCandidates(fx.dataDir)[0];
  assert.equal(before.coverage.publications, 2);
  fx.clock(dates[2]);
  await fx.research.advanceForward();
  const after = autonomousCandidates(fx.dataDir)[0];
  assert.equal(after.state, "history-paused");
  assert.deepEqual(after.book, before.book);
  assert.equal((await fx.research.advanceForward()).checked, 0);
  const model = createPaperModels(fx.dataDir).model("autonomous", after.id);
  assert.deepEqual(createPaperModels(fx.dataDir).series(model, "wizard-forward").rows, dates.slice(0, 2).map((d) => [d, 10000]));
  assert.equal(model.status, "Forward observation paused");
});

test("changed engine versions pause before the first observation", async (t) => {
  const fx = fixture(t, async () => ({ proposals: [idea("trend20_60")] }), (args) =>
    args.research_stage === "development" ? development(args) : forward(args.end, [args.end], { changed: true }));
  fx.research.configure(true);
  await fx.research.start().completion;
  fx.clock("2026-12-01");
  await fx.research.advanceForward();
  const [candidate] = autonomousCandidates(fx.dataDir);
  assert.equal(candidate.state, "version-paused");
  assert.equal(candidate.coverage.publications, 0);
});
