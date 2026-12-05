// Strategy settings the analyst may propose and the lab can apply.
export const LAB_FIELDS = Object.freeze({
  name: "Strategy name",
  tickers: "Up to 60 comma-separated stock or ETF symbols",
  trend: "Enable trend following (true/false)",
  reversal: "Enable mean reversion (true/false)",
  bonds: "Enable the bond sleeve when both sleeves are enabled (true/false)",
  regime: "Enable the HMM regime model when both sleeves are enabled (true/false)",
  fast: "Fast trend lookback in sessions (5–300)",
  slow: "Slow trend lookback in sessions (10–400, above fast)",
  momentumVol: "Annual target volatility in percent (1–50)",
  frequency: "Trend rebalance frequency (D, W-FRI, ME)",
  lookback: "Mean-reversion z-score lookback in sessions (5–125)",
  entryZ: "Mean-reversion entry z-score (-5 to -0.5)",
  exitZ: "Mean-reversion exit z-score (-1 to 2, above entryZ)",
  hold: "Mean-reversion maximum holding sessions (1–60)",
  atr: "Mean-reversion stop in ATR multiples (0.5–8)",
  probabilityThreshold: "Test a 20-session positive-return probability filter in a paired backtest, percent from 50 to 95",
  reserve: "Cash reserve in percent (25–95)",
  positions: "Maximum number of positions (1–20)",
  positionCap: "Maximum percent of equity per position (1–75)",
  volWindow: "Trend volatility lookback in sessions (20–200)",
  regimePercentile: "Maximum volatility percentile for the fixed mean-reversion regime (5–95)",
  universeType: "Eligible assets (etf for core ETFs, stocks, all for stocks and ETFs, default for the engine defaults)",
  allocationMode: "Allocation (model or fixed). Supply weights when proposing fixed",
  weights: "Fixed weights as a JSON object of ticker to percent of equity, within the cash and position caps",
});

const text = (value) => String(value ?? "").trim();
const ranges = {
  fast: [5, 300, true], slow: [10, 400, true], momentumVol: [1, 50], lookback: [5, 125, true],
  entryZ: [-5, -0.5], exitZ: [-1, 2], hold: [1, 60, true], atr: [0.5, 8], reserve: [25, 95],
  probabilityThreshold: [50, 95], positions: [1, 20, true], positionCap: [1, 75], volWindow: [20, 200, true], regimePercentile: [5, 95],
};
const choices = {
  trend: ["true", "false"], reversal: ["true", "false"], bonds: ["true", "false"], regime: ["true", "false"],
  frequency: ["D", "W-FRI", "ME"], universeType: ["default", "etf", "stocks", "all"], allocationMode: ["model", "fixed"],
};
const ticker = /^[A-Z][A-Z0-9.-]{0,11}$/;

export function cleanLabChanges(changes) {
  if (!Array.isArray(changes)) return [];
  const valid = new Map();
  for (const item of changes.slice(0, Object.keys(LAB_FIELDS).length)) {
    const field = item?.field;
    if (!Object.hasOwn(LAB_FIELDS, field)) continue;
    let value = text(item.value);
    if (!value) continue;
    if (Object.hasOwn(choices, field) && !choices[field].includes(value)) continue;
    if (Object.hasOwn(ranges, field)) {
      const [lo, hi, integer] = ranges[field];
      const n = Number(value);
      if (!Number.isFinite(n) || n < lo || n > hi || (integer && !Number.isInteger(n))) continue;
      value = String(n);
    } else if (field === "tickers") {
      const symbols = [...new Set(value.toUpperCase().split(/[\s,]+/).filter(Boolean))];
      if (!symbols.length || symbols.length > 60 || !symbols.every((id) => ticker.test(id))) continue;
      value = symbols.join(", ");
    } else if (field === "weights") {
      try {
        const weights = JSON.parse(value);
        const entries = Object.entries(weights);
        if (Array.isArray(weights) || !entries.length || entries.length > 60 ||
            entries.some(([id, n]) => !ticker.test(id) || !Number.isFinite(n) || n <= 0 || n > 75) ||
            entries.reduce((sum, [, n]) => sum + n, 0) > 75) continue;
        value = JSON.stringify(weights);
      } catch { continue; }
    } else if (field === "name") value = value.slice(0, 60);
    valid.set(field, { field, value, label: LAB_FIELDS[field].split(" (")[0] });
  }
  return [...valid.values()];
}
