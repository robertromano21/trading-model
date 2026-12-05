// One set of research readings for all dynamic paper accounts.
const minutes = 5;
const interval = minutes * 60_000;
const scales = ["short", "medium", "long"];
const reversal = (state) => state === "reclaimed" || state === "stabilizing";
const keyFor = (ticker, type) => (type === "CRYPTO" ? "spot:" : "listed:") + ticker;

export function createBottomMarket({ run, symbols, log = () => {}, now = Date.now }) {
  const histories = new Map();
  let lastStart = -Infinity, current = null, pending;
  const candles = (key) => (histories.get(key)?.closed ?? []).filter(([at]) => at >= now() - 7 * 86400_000);

  function sample(quotes, clock) {
    for (const [ticker, quote] of quotes) {
      if (!Number.isFinite(quote.at) || quote.at > clock || !(quote.mid > 0)) continue;
      const key = keyFor(ticker, quote.assetType);
      const bucket = Math.floor(quote.at / interval) * interval;
      const item = histories.get(key);
      if (item?.lastAt >= quote.at) continue;
      if (!item || bucket !== item.bar[0]) {
        const closed = item?.closed ?? [];
        if (item?.samples >= 3 && item.lastAt - item.firstAt >= interval / 2) closed.push(item.bar);
        histories.set(key, { bar: [bucket, quote.mid, quote.mid, quote.mid, quote.mid], firstAt: quote.at,
          lastAt: quote.at, samples: 1, closed: closed.slice(-175) });
      } else {
        const bar = item.bar;
        bar[2] = Math.max(bar[2], quote.mid);
        bar[3] = Math.min(bar[3], quote.mid);
        bar[4] = quote.mid;
        item.lastAt = quote.at;
        item.samples++;
      }
    }
  }

  function view(clock) {
    if (!current || clock - current.completedAt > 15 * 60_000) return null;
    const counts = Object.fromEntries(scales.map((scale) => [scale, { covered: 0, reversing: 0 }]));
    const readings = {};
    for (const [key, item] of Object.entries(current.readings)) {
      readings[key] = { ...item, scales: { ...item.scales } };
      const short = item.scales.short;
      if (short?.available && clock - Date.parse(short.asof) > 3 * short.barMinutes * 60_000) {
        readings[key].scales.short = { ...short, stale: true };
      }
      for (const scale of scales) {
        const reading = readings[key].scales[scale];
        if (!reading?.available || reading.stale) continue;
        counts[scale].covered++;
        if (reversal(reading.state)) counts[scale].reversing++;
      }
    }
    return { asof: current.asof, counts, readings };
  }

  function scan(quotes, clock = now()) {
    sample(quotes, clock);
    if (!pending && clock - lastStart >= interval) {
      lastStart = clock;
      const quoteBars = Object.fromEntries([...histories.keys()].map((key) => [key, candles(key)]));
      pending = Promise.resolve().then(() => run("bottom_scan", { symbols, quoteBars }, { timeoutMs: 45000, threads: 1 }))
        .then((result) => {
          if (!result.ok) throw new Error(result.error?.message || "Could not evaluate bottoming evidence.");
          current = { ...result.result, completedAt: now() };
        }).catch((error) => log("warn", "Dynamic bottoming evidence delayed", { error: error.message }))
        .finally(() => { pending = null; });
    }
    return view(clock);
  }
  return { scan, candles };
}

