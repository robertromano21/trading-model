const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function pairedLosses(left, right) {
  const dates = [...left.keys()].filter((date) => right.has(date)).sort();
  const a = [], b = [];
  for (let i = 1; i < dates.length; i++) {
    const [from, to] = [dates[i - 1], dates[i]];
    if (daysBetween(from, to) > 4) continue;
    a.push(left.get(to) / left.get(from) - 1);
    b.push(right.get(to) / right.get(from) - 1);
  }
  const n = a.length;
  const coLosses = a.filter((value, i) => value < -1e-10 && b[i] < -1e-10).length;
  const ma = mean(a), mb = mean(b);
  let xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    xx += x * x;
    yy += y * y;
    xy += x * y;
  }
  return { observations: n, coLosses, coLossRate: n ? coLosses / n : null,
    correlation: n >= 10 && xx > 1e-20 && yy > 1e-20 ? Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy))) : null };
}

export function buildForwardRisk(models, histories, since) {
  const coverage = {}, groups = [], exclusions = [], comparisons = [], factorBooks = [];
  for (const model of models) {
    if (model.archived) continue;
    const family = model.family;
    const key = `${family}/${model.id}`;
    const data = histories.get(key);
    const counts = coverage[family] ??= { available: 0, included: 0 };
    counts.available++;
    if (!model.accounting || !data) continue;
    const byDate = new Map(data.rows.filter(([date, equity]) => date >= since && Number.isFinite(equity) && equity > 0));
    if (!byDate.size) continue;
    counts.included++;
    factorBooks.push({ model, key, byDate, clock: data.clock });
  }
  for (const [family, counts] of Object.entries(coverage)) {
    if (counts.available > counts.included) exclusions.push({ family, count: counts.available - counts.included,
      reason: "Reconciled ledger and dated closing equity are required." });
  }
  const aggregates = new Map();
  for (const clock of ["US stock session close", "Crypto UTC daily close"]) {
    const books = factorBooks.filter((book) => book.clock === clock);
    if (!books.length) continue;
    const dates = [...books[0].byDate.keys()].filter((date) => books.every(({ byDate }) => byDate.has(date))).sort();
    const path = [];
    let peak = 0;
    for (const date of dates) {
      const equity = books.reduce((total, { byDate }) => total + byDate.get(date), 0);
      peak = Math.max(equity, peak);
      path.push({ date, equity, drawdown: equity / peak - 1 });
    }
    aggregates.set(clock, new Map(path.map(({ date, equity }) => [date, equity])));
    groups.push({ clock, accountCount: books.length, path, maxDrawdown: path.length >= 2 ? Math.min(...path.map((row) => row.drawdown)) : null });
  }
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const left = groups[i].clock, right = groups[j].clock;
      comparisons.push({ left, right, ...pairedLosses(aggregates.get(left), aggregates.get(right)) });
    }
  }
  for (const group of groups) {
    const books = factorBooks.filter(({ clock }) => clock === group.clock);
    const pairCounts = { pairs: 0, intervals: 0, coLosses: 0, correlationPairs: 0, correlationSum: 0 };
    for (let i = 0; i < books.length; i++) {
      for (let j = i + 1; j < books.length; j++) {
        const stats = pairedLosses(books[i].byDate, books[j].byDate);
        if (!stats.observations) continue;
        pairCounts.pairs++;
        pairCounts.intervals += stats.observations;
        pairCounts.coLosses += stats.coLosses;
        if (stats.correlation != null) {
          pairCounts.correlationPairs++;
          pairCounts.correlationSum += stats.correlation;
        }
      }
    }
    comparisons.push({ left: group.clock, right: group.clock, pairs: pairCounts.pairs, observations: pairCounts.intervals,
      coLosses: pairCounts.coLosses, coLossRate: pairCounts.intervals ? pairCounts.coLosses / pairCounts.intervals : null,
      correlation: pairCounts.correlationPairs ? pairCounts.correlationSum / pairCounts.correlationPairs : null });
  }
  const snapshotBooks = factorBooks.filter(({ model }) => model.asOf && model.riskMarkAt !== null);
  const exposures = [];
  for (const { clock } of groups) {
    const books = snapshotBooks.filter((book) => book.clock === clock);
    const latest = books.map(({ model }) => model.asOf).sort().at(-1);
    if (!latest) continue;
    const common = books.filter(({ model }) => model.asOf === latest);
    const positions = new Map();
    let equity = 0, cash = 0;
    for (const { model } of common) {
      equity += model.accounting.equity;
      cash += model.accounting.cash;
      for (const { ticker, marketValue } of model.positions) {
        const row = positions.get(ticker) ?? { ticker, accounts: 0, long: 0, short: 0 };
        row.accounts++;
        if (marketValue < 0) row.short += -marketValue;
        else row.long += marketValue;
        positions.set(ticker, row);
      }
    }
    exposures.push({ clock, asOf: latest, accounts: common.length, eligibleAccounts: books.length, equity, cash,
      positions: [...positions.values()].map((row) => ({ ...row, gross: row.long + row.short, net: row.long - row.short }))
        .sort((a, b) => b.gross - a.gross) });
  }
  return { since, coverage, exclusions, groups, exposures, comparisons };
}
