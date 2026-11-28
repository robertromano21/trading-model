import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcilePaperBook } from "./paper-accounting.js";
import { buildEvidenceManifest } from "./paper-evidence.js";
import { observedStrategies, registerObservation } from "./forward-observation.js";
import { buildForwardRisk } from "./paper-risk.js";

test("a shared replay reconciles stock fills, crypto shorts, partial exits and financing", () => {
  const fills = [
    { ticker: "SPY", quantity: 10, effectivePrice: 100.2, executionCost: 2 },
    { ticker: "BTC", quantity: -2, effectivePrice: 199, executionCost: 2 },
    { ticker: "SPY", quantity: -4, effectivePrice: 109.5, executionCost: 2 },
    { ticker: "BTC", quantity: 1, effectivePrice: 181, executionCost: 1 },
  ];
  const journal = { initialEquity: 10000, cash: 9655, equity: 10140, fills, cashEvents: [5, -3],
    positions: { SPY: { shares: 6, last: 110, marketValue: 660 }, BTC: { shares: -1, last: 175, marketValue: -175 } } };
  const book = reconcilePaperBook(journal);
  assert.equal(book.markedValue, 485);
  assert.ok(Math.abs(book.realized - 55.2) < 1e-9);
  assert.ok(Math.abs(book.unrealized - 82.8) < 1e-9);
  assert.equal(book.recordedExecutionCosts, 7);
  assert.deepEqual(reconcilePaperBook(JSON.parse(JSON.stringify(journal))), book);
  assert.equal(reconcilePaperBook({ ...journal, cashEvents: [5] }), null);
  assert.equal(reconcilePaperBook({ ...journal, fills: [...fills, fills.at(-1)] }), null);
  assert.equal(reconcilePaperBook({ ...journal, positions: { ...journal.positions, BTC: { shares: 1, last: 175, marketValue: 175 } } }), null);
});

test("evidence records sample phases and unavailable provenance without inventing a result", () => {
  const manifest = buildEvidenceManifest({ family: "intraday", id: 240, settings: { b: 2, a: 1 }, periods: [
    { label: "Recent replay", phase: "retrospective", start: "2026-10-01", return: .05 },
    { label: "Earlier selection sample", end: "2026-09-30" },
  ] }, { selection: { cutoff: "2026-09-30" } });
  assert.deepEqual(manifest.samples.map((sample) => sample.phase), ["retrospective", "development"]);
  assert.equal(manifest.report.codeRevision, null);
  assert.equal(manifest.execution.costs, null);
  assert.equal(manifest.capital.accounting, "unavailable");
  assert.equal(manifest.strategy.configurationSha256, buildEvidenceManifest({ settings: { a: 1, b: 2 }, periods: [] }).strategy.configurationSha256);
});

test("a reversal closes the first position and values the remainder at the new basis", () => {
  const journal = { initialEquity: 1000, cash: 1290, equity: 1090,
    fills: [
      { ticker: "SPY", quantity: 2, effectivePrice: 100, executionCost: 0 },
      { ticker: "SPY", quantity: -4, effectivePrice: 120, executionCost: 0 },
    ],
    cashEvents: [10], positions: { SPY: { shares: -2, last: 100, marketValue: -200 } },
  };
  const replay = reconcilePaperBook(journal);
  assert.equal(replay.realized, 40);
  assert.equal(replay.unrealized, 40);
  assert.equal(replay.cashAdjustments, 10);
  assert.equal(reconcilePaperBook({ ...journal, positions: { SPY: null } }), null);
  assert.equal(reconcilePaperBook({ ...journal, fills: [...journal.fills, null] }), null);
});

test("risk adds books only at common closes and measures losses over paired intervals", () => {
  const stocks = "US stock session close", crypto = "Crypto UTC daily close";
  const dates = ["2026-11-23", "2026-11-24", "2026-11-25"];
  const account = (family, id, equity, positions = []) => ({ family, id, asOf: dates[2],
    accounting: { equity, cash: equity - positions.reduce((sum, p) => sum + p.marketValue, 0) }, positions });
  const models = [account("stocks", 1, 90, [{ ticker: "SPY", marketValue: 60 }]), account("stocks", 2, 100),
    account("intraday", 3, 91, [{ ticker: "BTC", marketValue: -25 }]), { family: "options", id: 4 }];
  const histories = new Map([
    ["stocks/1", { clock: stocks, rows: dates.map((date, i) => [date, [100, 95, 90][i]]) }],
    ["stocks/2", { clock: stocks, rows: [[dates[0], 105], [dates[2], 100]] }],
    ["intraday/3", { clock: crypto, rows: dates.map((date, i) => [date, [100, 95, 91][i]]) }],
  ]);
  const risk = buildForwardRisk(models, histories, dates[0]);
  assert.deepEqual(risk.groups[0].path.map(({ equity }) => equity), [205, 190]);
  assert.deepEqual(risk.groups[1].path.map(({ equity }) => equity), [100, 95, 91]);
  assert.equal(risk.comparisons[0].observations, 1);
  assert.equal(risk.comparisons[0].coLosses, 1);
  assert.equal(risk.comparisons[0].correlation, null);
  assert.equal(risk.exposures[1].positions[0].net, -25);
  assert.deepEqual(risk.coverage.options, { available: 1, included: 0 });
});

test("registration is idempotent and saved marks remain attached to their original version", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "observation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const model = { family: "stocks", id: 1, name: "Baseline", forwardConfiguration: { lookback: 50 } };
  const when = new Date("2026-11-28T12:00:00Z");
  const entry = registerObservation(directory, model, when);
  assert.equal(registerObservation(directory, model, new Date("2026-11-30")).registeredAt, when.toISOString());
  const marks = join(directory, "marks", `stocks-1-${entry.version}`);
  mkdirSync(marks, { recursive: true });
  for (const [date, equity] of [["2026-11-30", 10000], ["2026-12-01", 10100]]) {
    writeFileSync(join(marks, date + ".json"), JSON.stringify({ date, equity }));
  }
  const change = { ...model, forwardConfiguration: { lookback: 100 } };
  assert.notEqual(registerObservation(directory, change, new Date("2026-12-02")).version, entry.version);
  const previous = observedStrategies(directory, [change]).find((row) => row.version === entry.version.slice(0, 12));
  assert.equal(previous.state, "Version changed");
  assert.ok(Math.abs(previous.return - .01) < 1e-10);
});
