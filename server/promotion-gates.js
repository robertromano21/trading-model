import { canonicalJson, configurationVersion } from "./paper-evidence.js";

export const promotionPolicy = Object.freeze({
  benchmarkId: 1, minHoldoutSessions: 60, deflatedSharpe: 0.95, pbo: 0.50, holdoutAlpha: 0.05,
  looks: Object.freeze([60, 90, 120, 180]), forwardAlpha: 0.05, nwLags: 5,
  forwardSharpe: 0.50, forwardDrawdown: 0.15, maxMarkAgeDays: 4,
  capital: 10000, allocation: 0.75, pilotDrawdown: 0.10,
  driftSessions: 20, driftRelativeLoss: 0.05, driftConsecutive: 3,
});

export const dateOnly = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const numeric = (value) => Number.isFinite(value) ? value : null;
const probability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const average = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const matches = (a, b) => canonicalJson(a) === canonicalJson(b);
const row = (key, label, pass, value) => ({ key, label, pass: !!pass, value: value ?? null });

export function matchingImplementation(publication, identity) {
  return !!publication?.implementationFiles && !!identity?.implementation &&
    matches(publication.implementationFiles, identity.implementation);
}

export function researchGates({ report, design, holdoutEntries, candidateIdentity, benchmarkIdentity }) {
  const policy = promotionPolicy;
  const id = report?.swing?.champion;
  const candidates = report?.leaderboard ?? [];
  const candidate = candidates.find((entry) => entry.id === id);
  const benchmark = candidates.find((entry) => entry.id === policy.benchmarkId);
  const frozen = design?.accounts?.find((entry) => entry.id === id);
  const frozenBenchmark = design?.accounts?.find((entry) => entry.id === policy.benchmarkId);
  const main = candidate?.holdout, peer = benchmark?.holdout;
  const start = design?.holdoutStart, end = design?.dataEnd;
  const dates = dateOnly(start) && dateOnly(end) && start <= end;
  const looks = dates && Array.isArray(holdoutEntries) ? holdoutEntries.filter((entry) =>
    !dateOnly(entry.holdoutStart) || (entry.holdoutStart <= end && (!dateOnly(entry.dataEnd) || entry.dataEnd >= start))) : null;
  const registered = looks?.filter((entry) => entry.designHash === design.designHash && entry.study === "swarm" &&
    entry.champion === id && entry.holdoutStart === start && entry.dataEnd === end) ?? [];
  const distinct = looks && new Set(looks.map((entry) => entry.study === "swarm" && entry.designHash ? entry.designHash : null));
  const fixed = !!design?.designHash && report?.designHash === design.designHash &&
    report?.design?.holdoutStart === start && report?.design?.dataEnd === end &&
    frozen && frozenBenchmark && candidate && benchmark && matches(frozen.swing, candidate.swing) &&
    matches(frozenBenchmark.swing, benchmark.swing);
  const dsr = report?.swing?.deflatedSharpePre?.deflatedSharpeProbability;
  const pbo = report?.swing?.pboPre?.pbo;
  const spa = report?.swing?.tests?.["tsmom_baseline:holdout"]?.spaP;
  const holm = candidate?.holdoutVsTsmom?.holm;
  const checks = [
    row("design", "Frozen design matches the published study", fixed, report?.designHash),
    row("selection", "Challenger ranked first before the holdout", Number.isInteger(id) && id !== policy.benchmarkId &&
      candidate?.selectionRank === 1 && candidate.eligible === true && candidate.ok === true, Number.isInteger(id) ? id : null),
    row("chronology", "Matched holdout after selection", dates && dateOnly(candidate?.pre?.end) && candidate.pre.end < start &&
      main?.start === start && peer?.start === start && main?.end === end && peer?.end === end &&
      Number.isInteger(main.sessions) && main.sessions === peer.sessions && main.sessions >= policy.minHoldoutSessions, main?.sessions),
    row("ledger", "Single registered holdout design and single reported research look", distinct?.size === 1 && registered.length > 0 &&
      !distinct.has(null) && report?.holdoutViews === 1, distinct && Number.isInteger(report?.holdoutViews)
        ? `${distinct.size} logged designs, ${report.holdoutViews} reported looks` : null),
    row("provenance", "Holdout engine matches both current strategy versions", !!report?.provenance?.dataVersion &&
      matchingImplementation(report.provenance, candidateIdentity) && matchingImplementation(report.provenance, benchmarkIdentity), report?.provenance?.dataVersion),
    row("dsr", "Pre-holdout deflated Sharpe probability", probability(dsr) && dsr >= policy.deflatedSharpe, numeric(dsr)),
    row("pbo", "Pre-holdout probability of backtest overfitting", probability(pbo) && pbo < policy.pbo, numeric(pbo)),
    row("spa", "Holdout Hansen SPA p-value versus trend baseline", probability(spa) && spa <= policy.holdoutAlpha, numeric(spa)),
    row("holm", "Challenger’s Holm-adjusted holdout p-value versus trend baseline", probability(holm) && holm <= policy.holdoutAlpha, numeric(holm)),
    row("holdout", "Positive holdout return and higher Sharpe than the baseline", Number.isFinite(main?.sharpe) &&
      Number.isFinite(peer?.sharpe) && main.sharpe > peer.sharpe && Number.isFinite(main.totalReturn) && main.totalReturn > 0, numeric(main?.sharpe)),
  ];
  const challengerId = Number.isInteger(id) && id !== policy.benchmarkId ? id : null;
  return { eligible: checks.every(({ pass }) => pass), checks, challengerId,
    candidate: challengerId == null ? null : main ?? null, benchmark: peer ?? null, designHash: report?.designHash ?? null,
    researchVersion: fixed ? configurationVersion({ design: design.designHash, id, holdoutEnd: end,
      inputs: report.provenance?.dataVersion, checks, candidate: main, benchmark: peer }) : null };
}

export function performance(equities) {
  if (equities.length < 2) return null;
  const returns = equities.slice(1).map((value, i) => value / equities[i] - 1);
  const mean = average(returns);
  const variance = returns.length > 1 ? returns.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (returns.length - 1) : 0;
  let peak = equities[0], maxDrawdown = 0;
  for (const equity of equities) {
    peak = Math.max(peak, equity);
    maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
  }
  return { returns, sessions: returns.length, totalReturn: equities.at(-1) / equities[0] - 1,
    sharpe: variance > 1e-18 ? mean / Math.sqrt(variance) * Math.sqrt(252) : null,
    volatility: variance > 1e-18 ? Math.sqrt(variance * 252) : 0, maxDrawdown };
}

// One-sided 98.75% normal critical value, with a Bonferroni split across the four fixed looks.
const criticalZ = 2.2414027276;

export function paperLook(pairs, n) {
  const scope = pairs.slice(0, n + 1);
  if (scope.length <= n || !promotionPolicy.looks.includes(n)) return null;
  const strategy = performance(scope.map((mark) => mark.candidate));
  const benchmark = performance(scope.map((mark) => mark.benchmark));
  const difference = strategy.returns.map((value, i) => value - benchmark.returns[i]);
  const mean = average(difference);
  const residual = difference.map((value) => value - mean);
  const lags = promotionPolicy.nwLags;
  let variance = 0;
  for (let lag = 0; lag <= lags; lag++) {
    const covariance = residual.slice(lag).reduce((sum, value, i) => sum + value * residual[i], 0) / n;
    variance += lag === 0 ? covariance : 2 * (1 - lag / (lags + 1)) * covariance;
  }
  const bound = variance > 1e-18 ? mean - criticalZ * Math.sqrt(variance / n) : null;
  const pass = bound != null && bound > 0 && strategy.totalReturn > benchmark.totalReturn &&
    strategy.sharpe != null && strategy.sharpe >= promotionPolicy.forwardSharpe &&
    strategy.maxDrawdown >= -promotionPolicy.forwardDrawdown;
  return { n, start: scope[0].date, end: scope.at(-1).date, pass, dailyExcess: mean, lowerDailyExcess: bound,
    alpha: promotionPolicy.forwardAlpha / promotionPolicy.looks.length,
    sharpe: strategy.sharpe, totalReturn: strategy.totalReturn, benchmarkReturn: benchmark.totalReturn, maxDrawdown: strategy.maxDrawdown };
}

export function pairedObservations(candidate, benchmark, since, calendar) {
  const candidates = new Map(candidate.map((mark) => [mark.date, mark]));
  const benchmarks = new Map(benchmark.map((mark) => [mark.date, mark]));
  const rows = [];
  let gap = null;
  for (const date of calendar) {
    if (date <= since) continue;
    const a = candidates.get(date), b = benchmarks.get(date);
    const previous = rows.at(-1)?.date;
    if (!a || !b || !a.inputVersion || a.inputVersion !== b.inputVersion ||
        (previous && Date.parse(date) - Date.parse(previous) > 4 * 86400000)) { gap = date; break; }
    rows.push({ date, candidate: a.equity, benchmark: b.equity });
  }
  return { rows, gap };
}
