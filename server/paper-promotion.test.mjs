import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPaperPromotion } from "./paper-promotion.js";
import { pairedObservations, paperLook, researchGates } from "./promotion-gates.js";
import { strategyVersion } from "./forward-observation.js";

const hash = "frozen-design";
const holdoutStart = "2025-07-01", dataEnd = "2025-10-01";
const choices = [{ id: 1, swing: { family: "tsmom_baseline" } }, { id: 7, swing: { family: "tsmom", horizons: [20, 60] } }];
const dayMs = 86400000;

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "paper-promotion-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const swarm = join(dataDir, "Research", "swarm");
  mkdirSync(swarm, { recursive: true });
  const write = (file, doc) => writeFileSync(join(swarm, file), JSON.stringify(doc));
  const models = choices.map(({ id, swing }) => ({
    family: "stocks", id, name: `Stock ${id}`, forwardConfiguration: { design: hash, swing, execution: "next open with paper cash policy" },
    forwardEquityHistory: [[dataEnd, 10000]],
  }));
  const identities = models.map((model) => strategyVersion(model));
  const provenance = { implementationFiles: identities[0].implementation, dataVersion: "test-prices" };
  const design = { designHash: hash, holdoutStart, dataEnd, accounts: choices };
  const outcomes = { start: holdoutStart, end: dataEnd, sessions: 65, maxDrawdown: -.06 };
  const report = { designHash: hash, design, provenance, holdoutViews: 1,
    swing: { champion: 7, deflatedSharpePre: { deflatedSharpeProbability: .97 }, pboPre: { pbo: .32 },
      tests: { "tsmom_baseline:holdout": { spaP: .02 } } },
    leaderboard: [{ ...choices[0], holdout: { ...outcomes, totalReturn: .03, sharpe: .4 } },
      { ...choices[1], eligible: true, ok: true, selectionRank: 1, pre: { end: "2025-06-30" },
        holdout: { ...outcomes, totalReturn: .08, sharpe: 1.2 }, holdoutVsTsmom: { holm: .03 } }],
  };
  const holdoutEntries = [{ study: "swarm", designHash: hash, champion: 7, holdoutStart, dataEnd }];
  write("design.json", design);
  write("swarm_status.json", report);
  write("holdout_ledger.json", { entries: holdoutEntries });
  let clock = Date.parse("2026-01-05T22:00:00Z");
  let date = "2026-01-05", benchmark = 10000, candidate = 10000;
  const options = { dataDir, paperModels: { catalog: () => ({ models }) }, now: () => clock };
  const manager = createPaperPromotion(options);
  function mark(aReturn, bReturn) {
    do { clock += dayMs; } while ([0, 6].includes(new Date(clock).getUTCDay()));
    date = new Date(clock).toISOString().slice(0, 10);
    candidate *= 1 + aReturn;
    benchmark *= 1 + bReturn;
    for (const [i, model] of models.entries()) {
      const equity = model.id === 7 ? candidate : benchmark;
      model.accounting = { asOf: date, equity };
      model.forwardVersion = provenance;
      model.forwardEquityHistory.push([date, equity]);
      const dir = join(dataDir, "Research", "forward-observation", "marks", `stocks-${model.id}-${identities[i].version}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, date + ".json"), JSON.stringify({ date, equity, inputVersion: date, recordedAt: new Date(clock).toISOString() }));
    }
    return date;
  }
  return { manager, options, mark, get date() { return date; }, models, write,
    evidence: { report, design, holdoutEntries, candidateIdentity: identities[1], benchmarkIdentity: identities[0] } };
}

function earnAllocation(fx) {
  assert.equal(fx.manager.review({ background: true }).state, "disabled");
  fx.manager.configure(true);
  assert.equal(fx.manager.review().watch.candidate.id, 7);
  for (let i = 0; i < 60; i++) fx.mark(.001 + (i % 3 - 1) * .0006, .0001 + (i % 2) * .0001);
  assert.equal(fx.manager.review().pilot, null);
  fx.mark(.001, .0001);
  assert.equal(fx.manager.review().pilot.state, "entry-pending");
  assert.equal(fx.manager.review().paperAccount.cash, 10000);
  fx.mark(.001, .0001);
  const result = fx.manager.review();
  assert.equal(result.pilot.state, "champion");
  assert.equal(result.paperAccount.cash, 2500);
  assert.equal(result.journal.filter((event) => event.kind === "forward-look").length, 1);
  return result;
}

test("the actual preselected challenger must clear candidate-specific gates and an uncontaminated holdout", (t) => {
  const { evidence } = fixture(t);
  assert.equal(researchGates(evidence).eligible, true);
  const same = { ...evidence, holdoutEntries: [...evidence.holdoutEntries, evidence.holdoutEntries[0]] };
  assert.equal(researchGates(same).eligible, true);
  same.holdoutEntries.push({ ...evidence.holdoutEntries[0], designHash: "alternate", holdoutStart: "2025-07-12" });
  assert.equal(researchGates(same).checks.find(({ key }) => key === "ledger").pass, false);
  evidence.report.leaderboard[1].holdoutVsTsmom.holm = .4;
  assert.equal(researchGates(evidence).checks.find(({ key }) => key === "holm").pass, false);
  evidence.report.swing.champion = 1;
  assert.equal(researchGates(evidence).checks.find(({ key }) => key === "selection").pass, false);
});

test("matched returns stop at gaps and uncertainty uses only the fixed review prefix", () => {
  const dates = ["2026-01-06", "2026-01-07", "2026-01-08"];
  const marks = dates.map((date) => ({ date, equity: 10000, inputVersion: date }));
  assert.deepEqual(pairedObservations(marks, [marks[0], marks[2]], "2026-01-05", dates).gap, dates[1]);
  assert.equal(pairedObservations(marks, [marks[0], { ...marks[1], inputVersion: "other" }, marks[2]], "2026-01-05", dates).rows.length, 1);
  const observations = Array.from({ length: 62 }, (_, i) => ({ date: String(i),
    candidate: 10000 * 1.0015 ** i + (i % 3) * 2, benchmark: 10000 * 1.0001 ** i }));
  assert.equal(paperLook(observations.slice(0, 60), 60), null);
  const look = paperLook(observations, 60);
  assert.equal(look.pass, true);
  assert.equal(look.alpha, .0125);
  assert.deepEqual(look, paperLook(observations.slice(0, 61), 60));
});

test("a prospective review allocates once, demotes on drawdown, then redeems at a later mark", (t) => {
  const fx = fixture(t);
  const funded = earnAllocation(fx);
  const manager = createPaperPromotion(fx.options);
  assert.equal(manager.review().journal.filter(({ kind }) => kind === "allocated").length, 1);
  const signalDate = fx.mark(-.20, 0);
  const demoted = manager.review();
  assert.equal(demoted.pilot.state, "exit-pending");
  assert.equal(demoted.pilot.exitAfter, signalDate);
  assert.ok(demoted.paperAccount.units > 0);
  assert.equal(manager.review().paperAccount.cash, 2500);
  fx.mark(-.01, 0);
  const settled = manager.review();
  assert.equal(settled.paperAccount.units, 0);
  assert.ok(Math.abs(settled.paperAccount.cash - (2500 + funded.paperAccount.units * settled.journal[0].nav)) < .005);
  assert.equal(settled.journal[0].kind, "redeemed");
  assert.equal(manager.review().summary.phase, "cash");
});

test("persistent relative deterioration demotes even when managed equity stays flat", (t) => {
  const fx = fixture(t);
  earnAllocation(fx);
  for (const [i, change] of [.11, 0, 0].entries()) {
    fx.mark(0, change);
    const receipt = fx.manager.review();
    assert.equal(receipt.pilot.strikeCount, i + 1);
    assert.equal(receipt.pilot.state, i === 2 ? "exit-pending" : "champion");
    assert.equal(receipt.pilot.drawdown, 0);
  }
});

test("a version change pauses allocation and preserves the last verified exposure", (t) => {
  const fx = fixture(t);
  const funded = earnAllocation(fx);
  fx.models[1].forwardConfiguration.swing.horizons = [50, 100];
  fx.mark(-.20, 0);
  const blocked = fx.manager.review();
  assert.equal(blocked.pilot.state, "exit-pending");
  assert.equal(blocked.paperAccount.equity, funded.paperAccount.equity);
  assert.equal(blocked.paperAccount.units, funded.paperAccount.units);
  fx.mark(0, 0);
  assert.equal(fx.manager.review().pilot.state, "exit-pending");
});
