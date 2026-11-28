// A version identifies the exact enumeration order. Add a new version when changing the grid.
export const gridVersion = 1;
export const searchAssets = Object.freeze(["QQQ", "AAPL", "IEF", "GLD", "UUP", "IWM", "MSFT", "TLT", "USO", "UDN"]);

const baskets = [];
function addBaskets(start, held) {
  if (held.length) baskets.push(held);
  if (held.length === 3) return;
  for (let i = start; i < searchAssets.length; i++) addBaskets(i + 1, [...held, searchAssets[i]]);
}
addBaskets(0, []);
baskets.sort((a, b) => a.length - b.length);

const allocations = (tickers) => {
  const choices = [{ gross: .75, cap: .25 }, { gross: .75, cap: .50 }];
  function fixed(weights, total) {
    if (weights.length === tickers.length) {
      choices.push({ gross: total, cap: Math.max(...weights),
        weights: Object.fromEntries(tickers.map((ticker, i) => [ticker, weights[i]])) });
      return;
    }
    for (const weight of [.25, .50]) {
      if (total + weight <= .75) fixed([...weights, weight], total + weight);
    }
  }
  fixed([], 0);
  return choices;
};
const sizing = baskets.map(allocations);
const recipes = [];
// Test every basket's model sizing before revisiting baskets for alternate sizing.
for (let j = 0; j < Math.max(...sizing.map((x) => x.length)); j++) {
  baskets.forEach((tickers, i) => {
    if (sizing[i][j]) recipes.push({ tickers, allocation: sizing[i][j] });
  });
}

const momentum = [];
for (const fast of [20, 50, 100]) for (const slow of [75, 100, 150]) {
  if (fast >= slow) continue;
  for (const rebalance of ["W-FRI", "D", "ME"]) {
    momentum.push({ horizons: [fast, slow], rebalance });
  }
}
const reversal = [];
for (const lookback of [10, 20]) for (const entry_z of [-1.5, -2, -2.5]) {
  for (const max_hold of [5, 10]) for (const stop_atr of [2, 3]) reversal.push({ lookback, entry_z, max_hold, stop_atr });
}
const mixed = momentum.flatMap((trend) => reversal.flatMap((revert) => ["fixed", "hmm"].map((regime_model) => ({
  regime_model, ...Object.fromEntries(Object.entries(trend).map(([key, value]) => [`tsmom.${key}`, value])),
  ...Object.fromEntries(Object.entries(revert).map(([key, value]) => [`meanrev.${key}`, value])),
}))));
const profiles = [];
for (let i = 0; i < mixed.length; i++) {
  if (momentum[i]) profiles.push({ family: "tsmom", params: momentum[i] });
  if (reversal[i]) profiles.push({ family: "meanrev", params: reversal[i] });
  profiles.push({ family: "combined", params: mixed[i] });
}
export const searchSize = recipes.length * profiles.length;

export function searchNeighbors(id) {
  const recipe = (id - 1) % recipes.length;
  const profile = (Math.floor((id - 1) / recipes.length) + recipe) % profiles.length;
  const encode = (r, p) => ((p - r + profiles.length) % profiles.length) * recipes.length + r + 1;
  const sameBasket = recipes.flatMap((variant, i) => i !== recipe && variant.tickers === recipes[recipe].tickers ? [encode(i, profile)] : []);
  const nearbyRules = [];
  for (const offset of [1, -1, 2, -2, 3, -3, 5, -5, 8, -8, 16, -16, 48, -48]) {
    const next = (profile + offset + profiles.length) % profiles.length;
    if (profiles[next].family === profiles[profile].family) nearbyRules.push(encode(recipe, next));
  }
  return [...sameBasket, ...nearbyRules];
}

export function searchDesign(id) {
  if (!Number.isInteger(id) || id < 1 || id > searchSize) return null;
  const slot = id - 1;
  const recipe = slot % recipes.length;
  const { tickers, allocation } = recipes[recipe];
  // Each basket eventually receives every profile, starting from different profiles.
  const profile = (Math.floor(slot / recipes.length) + recipe) % profiles.length;
  const { family, params } = profiles[profile];
  const friendly = { tsmom: "Momentum", meanrev: "Mean reversion", combined: "Momentum + reversion" }[family];
  const maxPositions = tickers.length + 1; // The simulator includes SPY for reference signals.
  const liquidity = 2_000_000;
  const sleeveParams = family === "combined" ? { "tsmom.universe": "all", "meanrev.universe": "all",
    "tsmom.max_positions": maxPositions, "meanrev.max_positions": maxPositions,
    "tsmom.min_dollar_volume": liquidity, "meanrev.min_dollar_volume": liquidity } :
    { universe: "all", min_dollar_volume: liquidity };
  const weights = allocation.weights ?? null;
  const sizingLabel = weights ? tickers.map((ticker) => `${weights[ticker] * 100}%`).join("/") : `Model weights · ${100 * allocation.cap}% cap`;
  const horizon = params.horizons ?? params["tsmom.horizons"];
  const lookback = params.lookback ?? params["meanrev.lookback"];
  const windows = [horizon?.join("/"), lookback && `${lookback}-day z-score`].filter(Boolean).join(" + ");
  return { id, family, tickers, name: `${friendly} ${windows} · ${tickers.join(" / ")} · ${sizingLabel}`,
    params: { ...params, ...sleeveParams, max_positions: maxPositions, gross_cap: allocation.gross, per_name_cap: allocation.cap },
    allocations: weights, initialEquity: 10000 };
}
