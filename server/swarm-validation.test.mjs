import assert from "node:assert/strict";
import test from "node:test";
import { validationSummary } from "../public/swarm-validation.js";

test("research headline metrics use the selected champion and its own holdout and benchmarks", () => {
  const [swing, daytrade] = validationSummary({
    design: { holdoutStart: "2026-07-09", dataEnd: "2026-11-24" },
    orbWindow: { orbHoldoutStart: "2026-09-23", orbDataEnd: "2026-11-25" },
    swing: { champion: 0, pboPre: { pbo: 0, splits: 12 }, pboAllEval: { pbo: 0.8 },
      deflatedSharpePre: { deflatedSharpeProbability: 0.71 },
      tests: { "spy:holdout": { spaP: 0.14 }, "spy:preHoldout": { spaP: 0.01 } } },
    daytrade: { champion: 2, holdoutChampion: { sharpe: 0 }, tests: { "cash:holdout": { spaP: 0.8 } } },
    leaderboard: [
      { id: 0, holdout: { totalReturn: 0, sharpe: -0.4, maxDrawdown: -0.12 } },
      { id: 2, holdout: { totalReturn: 0.9, sharpe: 2, maxDrawdown: 0 }, orbHoldout: { totalReturn: -0.03, maxDrawdown: -0.1 } },
    ],
  });
  assert.equal(swing.champion, 0);
  assert.equal(swing.totalReturn, 0);
  assert.equal(swing.deflatedSharpe, 0.71);
  assert.equal(swing.pbo, 0);
  assert.deepEqual(swing.comparisons, [{ label: "Trend baseline", value: null }, { label: "SPY", value: 0.14 }]);
  assert.equal(daytrade.start, "2026-09-23");
  assert.equal(daytrade.end, "2026-11-25");
  assert.equal(daytrade.totalReturn, -0.03);
  assert.equal(daytrade.drawdown, -0.1);
  assert.equal(daytrade.sharpe, 0);
  assert.equal(daytrade.comparisons[1].value, 0.8);
});

test("older reports can omit the intraday leg and optional validation statistics", () => {
  const rows = validationSummary({ swing: { champion: 7, holdoutChampion: { sharpe: 1.2 } } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hasModelPage, false);
  assert.equal(rows[0].sharpe, 1.2);
  assert.equal(rows[0].deflatedSharpe, null);
  assert.equal(rows[0].pbo, null);
  assert.deepEqual(validationSummary({}), []);
});
