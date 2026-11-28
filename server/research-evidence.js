import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildEvidenceManifest } from "./paper-evidence.js";

const sample = (label, phase, row, dates = {}) => ({ label, phase, start: dates.start ?? row?.start ?? row?.first,
  end: dates.end ?? row?.end ?? row?.last, sessions: dates.sessions ?? row?.sessions ?? row?.n,
  return: row?.totalReturn, sharpe: row?.sharpe, maxDrawdown: row?.maxDrawdown, fills: dates.fills ?? row?.fills });

const reports = {
  stocks: ["Stock strategy research", "research_summary.json", (r) => ({
    input: { source: "Local stock price panel", through: r.data?.end, warnings: r.caveats },
    execution: { costs: r.costModel, fillTiming: "Next open" },
    rows: [
      ...Object.entries(r.backtests?.results ?? {}).map(([name, row]) => sample(name, "retrospective", row.performance,
        { start: r.backtests.evaluationStart, end: r.data?.end })),
      ...Object.entries(r.walkForward ?? {}).map(([name, row]) => sample(`${name} walk-forward`, "validation",
        row.outOfSample?.performance ?? row.outOfSample, { start: row.oosStart })),
    ],
  })],
  daytrade: ["Opening-range breakout research", "daytrade_summary.json", (r) => ({
    input: { source: r.data?.source, through: r.data?.last, warnings: r.caveats },
    settings: r.walkForward?.chosen,
    capital: { initial: r.initialEquity }, execution: { costs: r.costModel, fillTiming: "Intraday bar simulation" },
    trials: { count: typeof r.walkForward?.trials === "number" ? r.walkForward.trials : null },
    rows: [["Full-period defaults", "retrospective", r.fullPeriodDefaults], ["Walk-forward evaluation", "validation", r.walkForward?.outOfSample]]
      .filter(([, , row]) => row).map(([label, phase, row]) => sample(label, phase, row.performance, {
        start: row.first, end: row.last, sessions: row.sessions, fills: row.trades,
      })),
  })],
  regime: ["Regime allocation research", "regime_allocation/summary.json", (r) => ({
    input: { source: "Return histories of the tested sleeves", through: r.data?.end, warnings: r.data?.notes },
    selection: { cutoff: r.preDates?.[1], method: "Selection on the pre-holdout sample" },
    trials: { count: r.overfitting?.trialCount, holdoutLooks: r.holdoutLedger?.views, scope: "Regime allocation study" },
    benchmark: r.recommendation?.baseline,
    rows: (r.results ?? []).flatMap((row) => [
      sample(`${row.scheme} selection`, "development", row.pre, { start: r.preDates?.[0], end: r.preDates?.[1], sessions: r.preDates?.[2] }),
      sample(`${row.scheme} holdout`, "holdout", row.holdout, { start: r.holdoutDates?.[0] ?? r.holdoutStart,
        end: r.holdoutDates?.[1], sessions: r.holdoutDates?.[2] }),
    ]),
  })],
  options: ["Protective options overlay research", "options_overlays.json", (r) => ({
    input: { source: r.volSource, warnings: [r.honesty].filter(Boolean) },
    rows: (r.results ?? []).flatMap((row) => [
      sample(`${row.mode} overlay`, "validation", row.overlayOOS, { start: row.oosStart }),
      sample(`${row.mode} baseline`, "validation", row.baseOOS, { start: row.oosStart }),
    ]),
  })],
  dollar: ["Dollar forecast strategy research", "dxy_forecast_report.json", (r, read) => {
    const rule = r.tradingRule;
    const ledger = read("dxy_forecast_holdout_ledger.json");
    return { settings: { horizon: r.selected?.horizon, rule: r.selected?.rule, threshold: rule?.threshold },
      input: { source: "Dollar-index and macro series", through: r.sample?.dxyEnd, warnings: r.dataNotes },
      selection: { cutoff: rule?.preHoldout?.end, method: "Pre-holdout selection and dated holdout evaluation" },
      trials: { count: r.nTrials, holdoutLooks: Array.isArray(ledger) ? ledger.length : null, scope: "Dollar forecast study ledger" },
      execution: { costs: rule?.costBpsOneWay == null ? null : { perSide: rule.costBpsOneWay / 10000 } },
      rows: [["Selection", "development", rule?.preHoldout], ["Holdout", "holdout", rule?.holdout]]
        .filter(([, , row]) => row).map(([label, phase, row]) => sample(label, phase, row)) };
  }],
  calculus: ["Macro indicator feature comparison", "macro_calculus.json", (r) => ({
    input: { source: "Local macro and market indicator history" },
    trials: { count: r.tested }, benchmark: { label: "Level and momentum feature comparison" },
    rows: (r.results ?? []).map((row) => sample(row.symbol, "validation", null, { start: r.start, end: row.asOf, sessions: row.observations })),
  })],
  rotation: ["Stock and bond volume events", "volume_rotation.json", (r) => ({
    input: { source: "Local price and volume bars", through: r.end }, settings: { volumeMultiple: r.volumeMultiple },
    rows: [sample("Historical event study", "retrospective", null, { end: r.end })],
  })],
  nowcast: ["Macro release nowcast", "macro/nowcast_latest.json", (r) => ({
    input: { source: "Local FRED and ALFRED observations", through: r.asof, availability: r.status, warnings: r.notes },
    rows: [sample("Published forecast as of", "forecast", null, { end: r.asof })],
  })],
};

export function researchEvidence(dataDir, id) {
  if (!Object.hasOwn(reports, id)) return null;
  const [source, file, extract] = reports[id];
  const load = (name) => {
    try { return readFileSync(join(dataDir, "Research", name), "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  const text = load(file);
  if (!text) return null;
  const r = JSON.parse(text);
  const { rows = [], settings = {}, ...metadata } = extract(r, (name) => JSON.parse(load(name) ?? "null"));
  return buildEvidenceManifest({ family: "research", id, settings, periods: rows, asOf: r.asOf ?? r.asof }, {
    source, output: createHash("sha256").update(text).digest("hex"),
    provenance: r.provenance ?? { recordedAt: r.generatedAt ?? r.generated, codeRevision: r.codeVersion },
    ...metadata,
  });
}
