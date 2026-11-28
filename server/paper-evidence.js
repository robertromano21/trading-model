import { createHash } from "node:crypto";

const digest = (text) => createHash("sha256").update(text).digest("hex");

export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export const configurationVersion = (settings) => digest(canonicalJson(settings ?? {}));

const phaseFor = (label) => {
  if (/^forward/i.test(label)) return "forward-paper";
  if (/selection|development|pre-holdout/i.test(label)) return "development";
  if (/holdout|^evaluation/i.test(label)) return "holdout";
  if (/walk-forward|validation/i.test(label)) return "validation";
  return "retrospective";
};

const sources = {
  stocks: "Stock swarm study and recorded forward simulation",
  active: "Scheduled stock paper status",
  crypto: "Daily crypto research and paper status",
  intraday: "Intraday crypto research and SQLite paper ledger",
  dollar: "Dollar ETF research and paper status",
  options: "Options paper status",
  experiments: "Strategy lab account and published run",
  autonomous: "Autonomous development screens and frozen forward ledger",
  generated: "Generated growth-search development backtest",
};

export function buildEvidenceManifest(model, metadata = {}) {
  const {
    execution, selection, trials, input, output, capital, metrics, benchmark, provenance, source, research,
    hasForward = Number.isFinite(model.forwardReturn),
  } = metadata;
  const samples = model.periods.map(({ phase, label, start, end, sessions, return: totalReturn, sharpe, maxDrawdown, fills }) => ({
    phase: phase ?? phaseFor(label), label, start: start ?? null, end: end ?? null, observations: sessions ?? null,
    totalReturn: totalReturn ?? null, sharpe: sharpe ?? null, maxDrawdown: maxDrawdown ?? null, fills: fills ?? null,
  }));
  if (hasForward && !samples.some(({ phase }) => phase === "forward-paper")) {
    samples.push({ phase: "forward-paper", label: "Paper account", start: metadata.forwardStart ?? null,
      end: model.asOf ?? null, observations: null, totalReturn: model.forwardReturn ?? null,
      sharpe: null, maxDrawdown: null, fills: model.accounting?.fillCount ?? null });
  }
  return {
    schemaVersion: 1,
    ...(research && { research }),
    strategy: { family: model.family, id: model.id, parameters: model.settings ?? {}, configurationSha256: configurationVersion(model.settings) },
    report: { source: source ?? sources[model.family] ?? null, outputVersion: output ?? null, recordedAt: provenance?.recordedAt ?? null,
      codeRevision: provenance?.codeRevision ?? null, implementationSha256: provenance?.implementationSha256 ?? null,
      dataVersion: provenance?.dataVersion ?? null, dataVersionMethod: provenance?.dataVersionMethod ?? null },
    selection: { cutoff: selection?.cutoff ?? null, method: selection?.method ?? null,
      configurationsTested: trials?.count ?? null, recordedHoldoutLooks: trials?.holdoutLooks ?? null,
      holdoutLookScope: trials?.scope ?? null },
    samples,
    execution: { costs: execution?.costs ?? null, slippage: execution?.slippage ?? null,
      financing: execution?.financing ?? null, fillTiming: execution?.fillTiming ?? null },
    data: { source: input?.source ?? null, through: input?.through ?? model.asOf ?? null,
      forwardThrough: hasForward ? model.asOf ?? null : null, availability: input?.availability ?? null,
      warnings: Array.isArray(input?.warnings) ? input.warnings : input?.warnings == null ? [] : [input.warnings] },
    benchmark: benchmark ?? null,
    metrics: { annualTurnover: metrics?.annualTurnover ?? null, fillCount: metrics?.fillCount ?? null },
    capital: { startingEquity: capital?.initial ?? model.accounting?.initialEquity ?? null,
      forwardEquity: hasForward ? model.equity ?? null : null, cash: hasForward ? model.cash ?? null : null,
      grossMarkedExposure: model.accounting ? model.positions.reduce((sum, p) => sum + Math.abs(p.marketValue), 0) : null,
      accounting: model.accounting ? "reconciled" : hasForward ? "reported with partial ledger coverage" : "unavailable" },
  };
}
