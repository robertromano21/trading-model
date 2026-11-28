import { readFileSync } from "node:fs";
import { join } from "node:path";

const rows = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
};

// Match engine/price_calculus.py. Each quantity uses completed daily bars only.
export function priceCalculus(bars) {
  const valid = bars.filter(({ close, open }) => close > 0 && open > 0);
  if (valid.length < 70) return null;
  const closes = valid.slice(-70).map((bar) => bar.close);
  const last = closes.at(-1);
  const velocity = Math.log(last / closes.at(-21));
  const previousVelocity = Math.log(closes.at(-21) / closes.at(-41));
  let area = 0;
  for (let i = 49; i < closes.length; i++) {
    const average = closes.slice(i - 49, i + 1).reduce((sum, price) => sum + price, 0) / 50;
    const gap = closes[i] / average - 1;
    area += i === 49 || i === closes.length - 1 ? gap / 2 : gap;
  }
  return { asOf: valid.at(-1).date, momentum50: Math.log(last / closes.at(-51)), velocity20: velocity,
    acceleration20: velocity - previousVelocity, meanTrendGap20: area / 20 };
}

export function macroCalculus(dataDir, selectors = []) {
  const report = rows(join(dataDir, "Research", "macro_calculus.json"));
  if (!Array.isArray(report?.results)) return null;
  const selection = selectors.map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  const matches = selection.length ? report.results.filter((r) => selection.includes(r.symbol.toUpperCase()) ||
    selection.some((value) => r.title.toUpperCase().includes(value))) : report.results.filter((r) => r.symbol === "DTWEXBGS");
  return { start: report.start, tested: report.tested, passed: report.results.filter((r) => r.passes).length,
    series: matches.slice(0, 6), unmatched: selection.filter((value) => !matches.some((r) =>
      value === r.symbol.toUpperCase() || r.title.toUpperCase().includes(value))),
    units: "RMSE and changes are in normalized indicator units. Direction and Brier are fractions.",
    method: "Dated walk-forward predictions using first-release data where available. Benchmarks are flat and own momentum. Gain confidence intervals use moving blocks and the screen corrects for multiple comparisons." };
}

export function priceCalculusStudy(dataDir, symbols) {
  try {
    const [header, ...records] = readFileSync(join(dataDir, "Research", "price_calculus.csv"), "utf8").trim().split(/\r?\n/);
    const columns = header.split(",");
    return records.map((line) => line.split(","))
      .filter((record) => symbols.includes(record[0]))
      .map((record) => Object.fromEntries(columns.map((key, index) => [key, record[index] === "" ? null :
        index >= 6 || key === "costPerSide" ? Number(record[index]) : record[index]])));
  } catch { return []; }
}
