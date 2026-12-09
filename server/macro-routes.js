// Local macro snapshot and DXY-proxy series for the paper UI and ticker chart.
// Reads gitignored files under Massive/Macro/ and Massive/Research/. No secrets, no broker calls.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const labels = {
  UNRATE: ["Unemployment rate", "unemployment", "jobless rate"], PAYEMS: ["Nonfarm payrolls", "payrolls", "non-farm payrolls"],
  UNEMPLOY: ["Unemployment level", "unemployment", "unemployed people", "jobless level"],
  CPIAUCSL: ["Consumer Price Index", "headline CPI", "CPI", "inflation"], CPILFESL: ["Core CPI", "core inflation"],
  PCEPILFE: ["Core PCE price index", "core PCE"], GDPC1: ["Real GDP", "GDP", "gross domestic product"],
  DTWEXBGS: ["Broad U.S. dollar index", "broad dollar", "trade-weighted dollar", "dollar index", "US dollar", "U.S. dollar", "dollar", "USD"],
  DXY: ["DXY proxy", "DXY", "ICE dollar index proxy"], DCOILWTICO: ["WTI crude oil", "crude oil", "WTI", "oil"],
  DGS2: ["2-year Treasury yield", "two-year Treasury yield", "2y Treasury"], DGS10: ["10-year Treasury yield", "10y Treasury", "ten-year Treasury yield"],
  T10Y2Y: ["10-year minus 2-year yield spread", "yield curve", "10y-2y spread"], DFF: ["Effective federal funds rate", "fed funds rate", "federal funds rate"],
  ICSA: ["Initial jobless claims", "jobless claims", "initial claims"], CCSA: ["Continuing jobless claims", "continuing claims"],
  EXPGSC1: ["Real U.S. exports", "real exports", "exports"], IMPGSC1: ["Real U.S. imports", "real imports", "imports"],
  VIXCLS: ["CBOE Volatility Index", "volatility index", "VIX"], M2SL: ["M2 money stock", "M2", "money supply"],
  CPI_MOM: ["CPI month-over-month"], CORE_CPI_MOM: ["Core CPI month-over-month"], CORE_PCE_MOM: ["Core PCE month-over-month"],
  PCE_MOM: ["PCE month-over-month"],
  GDP_SAAR: ["Real GDP annualized growth"], IMPORTS_SAAR: ["Real imports annualized growth"], EXPORTS_SAAR: ["Real exports annualized growth"],
  PAYROLLS: ["Change in nonfarm payrolls"], DTWEXBGS_YOY: ["Dollar growth from a year ago", "dollar year-over-year", "dollar YoY", "dollar growth"],
};
const units = { UNRATE: "Percent", UNEMPLOY: "Thousands of people", DCOILWTICO: "U.S. dollars per barrel",
  DGS2: "Percent", DGS10: "Percent", T10Y2Y: "Percentage points", DFF: "Percent", DTWEXBGS: "Index", CPIAUCSL: "Index" };
const transforms = { CPI_MOM: ["CPIAUCSL", "monthly"], CORE_CPI_MOM: ["CPILFESL", "monthly"], CORE_PCE_MOM: ["PCEPILFE", "monthly"],
  PCE_MOM: ["PCEPI", "monthly"],
  GDP_SAAR: ["GDPC1", "annualized"], IMPORTS_SAAR: ["IMPGSC1", "annualized"], EXPORTS_SAAR: ["EXPGSC1", "annualized"],
  PAYROLLS: ["PAYEMS", "difference"], DTWEXBGS_YOY: ["DTWEXBGS", "yoy"] };

const firstPrints = {
  UNRATE: ["unrate", "unrate", "% unemployment rate", true], PAYROLLS: ["nfp", "nfp_change", "thousand jobs added", true],
  PAYEMS: ["nfp", "nfp_change", "thousand jobs added", false],
  CPIAUCSL: ["cpi", "mom", "% monthly CPI change", false], CPI_MOM: ["cpi", "mom", "% monthly CPI change", true],
  CPILFESL: ["core_cpi", "core_mom", "% monthly core CPI change", false],
  CORE_CPI_MOM: ["core_cpi", "core_mom", "% monthly core CPI change", true],
  PPIFIS: ["ppi", "mom", "% monthly final-demand PPI change", false],
  GDPC1: ["gdp", "qoq_saar", "% annualized real GDP growth", false, "BEA"],
  GDP_SAAR: ["gdp", "qoq_saar", "% annualized real GDP growth", true, "BEA"],
  PCEPI: ["pce", "mom", "% monthly PCE price change", false, "BEA"],
  PCE_MOM: ["pce", "mom", "% monthly PCE price change", true, "BEA"],
  PCEPILFE: ["core_pce", "mom", "% monthly core PCE price change", false, "BEA"],
  CORE_PCE_MOM: ["core_pce", "mom", "% monthly core PCE price change", true, "BEA"],
};

function readJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function readCsv(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",");
  const dateIdx = headers.findIndex((h) => /^date$/i.test(h.trim()));
  const dxyIdx = headers.findIndex((h) => /^dxy$/i.test(h.trim()));
  if (dateIdx < 0 || dxyIdx < 0) return [];
  const rows = [];
  for (const line of lines.slice(1)) {
    const parts = line.split(",");
    const day = parts[dateIdx];
    const value = Number(parts[dxyIdx]);
    if (!day || !Number.isFinite(value)) continue;
    rows.push({ time: day, value });
  }
  return rows;
}

export function attachMacroRoutes(app, { dataDir, fetchImpl = globalThis.fetch, now = Date.now }) {
  const fredDirs = [join(dataDir, "Macro", "fred_long"), join(dataDir, "Macro", "fred")];
  const identifiers = () => [...new Set(fredDirs.flatMap((folder) => {
    try { return readdirSync(folder).filter((name) => /^[A-Z][A-Z0-9]+\.csv$/.test(name)).map((name) => name.slice(0, -4)); }
    catch { return []; }
  }))];
  const macroDir = join(dataDir, "Macro");
  const macroDatabase = join(macroDir, "fred.sqlite3");
  function storedFred(run) {
    if (!existsSync(macroDatabase)) return null;
    let db;
    try {
      db = new DatabaseSync(macroDatabase, { readOnly: true });
      db.exec("PRAGMA busy_timeout=250");
      return run(db);
    } catch { return null; }
    finally { db?.close(); }
  }
  const releases = join(macroDir, "releases.jsonl");
  let releaseStamp = -1, releaseRows = [];
  function releaseInfo(id, source) {
    const [eventId, headline, unit, comparable, agency = "BLS"] = firstPrints[id] ?? [];
    const events = readJson(join(macroDir, "calendar.json"))?.events ?? [];
    const clock = now();
    const available = events.filter((event) => event.id === eventId || event.fred === source ||
      (["GDPC1", "IMPGSC1", "EXPGSC1"].includes(source) && event.id === "gdp"));
    const officialMonths = new Set(available.filter((event) => !event.scheduleSource?.startsWith("fallback"))
      .map((event) => `${event.id}:${event.date?.slice(0, 7)}`));
    const upcoming = available.filter((e) => Date.parse(e.datetimeEt) >= clock - 15 * 60_000 &&
      (!e.scheduleSource?.startsWith("fallback") || !officialMonths.has(`${e.id}:${e.date?.slice(0, 7)}`)))
      .sort((a, b) => Date.parse(a.datetimeEt) - Date.parse(b.datetimeEt))[0];
    let officialRelease;
    if (eventId) {
      if (existsSync(releases)) {
        const stamp = statSync(releases).mtimeMs;
        if (stamp !== releaseStamp) {
          releaseRows = readFileSync(releases, "utf8").trimEnd().split(/\r?\n/).slice(-500).flatMap((line) => {
            try { return [JSON.parse(line)]; } catch { return []; }
          });
          releaseStamp = stamp;
        }
      }
      const captured = readJson(join(macroDir, "official", `${eventId}.json`));
      const release = [...releaseRows, captured].findLast((row) => row?.eventId === eventId && row.publishedDate === row.scheduledEt?.slice(0, 10) &&
        row.publishedDate && Date.parse(row.fetchedAt) >= Date.parse(row.scheduledEt) && Date.parse(row.scheduledEt) <= clock &&
        Number.isFinite(row.parsed?.[headline]));
      if (release) officialRelease = { value: release.parsed[headline], unit, comparable, source: release.releaseSource ?? agency,
        scheduledAt: release.scheduledEt, observedAt: release.fetchedAt, observationDate: release.observationDate };
    }
    return { officialRelease, releaseWindow: upcoming ? { at: upcoming.datetimeEt, agency: upcoming.agency,
      estimated: upcoming.scheduleSource?.startsWith("fallback") ?? false } : null };
  }
  const fredLatest = new Map();
  async function refreshFred(source) {
    const current = fredLatest.get(source);
    if (current?.until > now()) return current.job;
    const cutoff = new Date(now());
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 2);
    const url = new URL("https://fred.stlouisfed.org/graph/fredgraph.csv");
    url.search = new URLSearchParams({ id: source, cosd: cutoff.toISOString().slice(0, 10) });
    const job = (async () => {
      try {
        const upstream = await fetchImpl(url, { signal: AbortSignal.timeout(4000), headers: { Accept: "text/csv" } });
        if (!upstream.ok) return [];
        return (await upstream.text()).split(/\r?\n/).slice(1).flatMap((line) => {
          const [time, raw] = line.split(",");
          return /^\d{4}-\d\d-\d\d$/.test(time) && raw?.trim() && Number.isFinite(Number(raw)) ? [[time, Number(raw)]] : [];
        });
      } catch { return []; }
    })();
    fredLatest.set(source, { job, until: now() + 5 * 60_000 });
    return job;
  }
  let symbolCache = { until: 0, symbols: [] };
  app.get("/api/chart-references", (_request, response) => {
    if (Date.now() > symbolCache.until) {
      let db;
      try {
        db = new DatabaseSync(join(dataDir, "prices.sqlite3"), { readOnly: true });
        // Skip directly from ticker to ticker through the (ticker, date) primary key.
        const symbols = db.prepare(`WITH RECURSIVE symbol_list(ticker) AS (
          SELECT min(ticker) FROM daily_prices UNION ALL
          SELECT (SELECT min(ticker) FROM daily_prices WHERE ticker > symbol_list.ticker) FROM symbol_list WHERE ticker IS NOT NULL
        ) SELECT ticker FROM symbol_list WHERE ticker IS NOT NULL`).all().map((row) => row.ticker);
        symbolCache = { until: Date.now() + 300000, symbols };
      } catch { symbolCache.until = Date.now() + 30000; }
      finally { db?.close(); }
    }
    const known = readJson(join(dataDir, "Research", "macro_calculus.json"))?.results || [];
    const titles = new Map(known.map((row) => [row.symbol, row.title]));
    const stored = new Map((storedFred((db) => db.prepare(`SELECT id,title,unit,frequency,popularity FROM fred_series s
      WHERE EXISTS (SELECT 1 FROM fred_observations o WHERE o.series_id=s.id)`).all()) ?? []).map((row) => [row.id, row]));
    const series = [...new Set([...identifiers(), ...stored.keys(), "DXY", ...Object.keys(transforms)])].map((id) =>
      ({ id, label: labels[id]?.[0] || stored.get(id)?.title || titles.get(id) || id, aliases: labels[id] ?? [],
        unit: stored.get(id)?.unit, frequency: stored.get(id)?.frequency, popularity: stored.get(id)?.popularity }));
    response.set("Cache-Control", "private, max-age=300").json({ symbols: symbolCache.symbols, series });
  });
  async function series(id, latest = false) {
    const [source, operation] = Object.hasOwn(transforms, id) ? transforms[id] : [id];
    if (id === "DXY") {
      const bars = readCsv(join(dataDir, "Macro", "dxy_proxy.csv")) || [];
      return bars.length ? { id, label: labels.DXY[0], source: "Local DXY-style proxy", unit: "Index", bars } : null;
    }
    if (!/^[A-Z0-9][A-Z0-9_]{1,63}$/.test(source)) return null;
    const cached = storedFred((db) => ({
      info: db.prepare("SELECT title,unit,frequency FROM fred_series WHERE id=?").get(source),
      rows: db.prepare("SELECT date,value FROM fred_observations WHERE series_id=? ORDER BY date").all(source),
    }));
    const observations = new Map(cached?.rows.map(({ date, value }) => [date, value]));
    for (const folder of fredDirs.slice().reverse()) {
      const file = join(folder, `${source}.csv`);
      if (!existsSync(file)) continue;
      const lines = readFileSync(file, "utf8").trim().split(/\r?\n/);
      for (const line of lines.slice(1)) {
        const [time, raw] = line.split(","), value = Number(raw);
        if (/^\d{4}-\d\d-\d\d$/.test(time) && raw?.trim() && Number.isFinite(value)) observations.set(time, value);
      }
    }
    if (!observations.size) return null;
    if (latest && !source.endsWith("_LONG")) {
      for (const [time, value] of await refreshFred(source)) observations.set(time, value);
    }
    const rows = [...observations].sort(([a], [b]) => a.localeCompare(b)).map(([time, value]) => ({ time, value }));
    let yearIndex = 0;
    const bars = !operation ? rows : rows.flatMap(({ time, value }, i) => {
      if (!i) return [];
      let prior = rows[i - 1].value;
      if (operation === "yoy") {
        const old = new Date(`${time}T12:00:00Z`);
        old.setUTCFullYear(old.getUTCFullYear() - 1);
        const day = old.toISOString().slice(0, 10);
        if (rows[0].time > day) return [];
        while (rows[yearIndex + 1]?.time <= day && yearIndex + 1 < i) yearIndex++;
        prior = rows[yearIndex].value;
      }
      const next = operation === "difference" ? value - prior : ((value / prior) ** (operation === "annualized" ? 4 : 1) - 1) * 100;
      return Number.isFinite(next) ? [{ time, value: next }] : [];
    });
    const title = labels[id]?.[0] || cached?.info?.title || readJson(join(dataDir, "Research", "macro_calculus.json"))?.results?.find((row) => row.symbol === id)?.title || id;
    const unit = operation === "difference" ? "Thousands of jobs" : operation ? "Percent" : units[source] ?? cached?.info?.unit;
    return { id, label: title, source: source.endsWith("_LONG") ? "Local chained FRED series" : `FRED · ${source}`,
      unit, frequency: cached?.info?.frequency, bars, ...releaseInfo(id, source) };
  }
  app.get("/api/macro/series/:id", async (request, response) => {
    const result = await series(request.params.id.toUpperCase(), request.query?.latest === "1");
    if (result) return response.json(result);
    return response.status(404).json({ error: "Economic series history is unavailable." });
  });
  const snapshotPaths = [
    join(dataDir, "Macro", "snapshot.json"),
    join(dataDir, "Research", "macro_snapshot.json"),
  ];
  app.get("/api/macro/snapshot", (_request, response) => {
    const outlook = readJson(join(dataDir, "Macro", "dxy_outlook.json"))
      || readJson(join(dataDir, "Research", "dxy_forecast_outlook.json"));
    for (const path of snapshotPaths) {
      const payload = readJson(path);
      if (payload) {
        if (outlook && !payload.dxyOutlook) payload.dxyOutlook = outlook;
        return response.json(payload);
      }
    }
    response.json({ available: false, reason: "Macro snapshot not built yet. Run python macro_data.py update." });
  });
  app.get("/api/macro/dxy", (_request, response) => {
    const rows = readCsv(join(dataDir, "Macro", "dxy_proxy.csv")) || [];
    response.json({ source: "DXY-style proxy (ICE weights; not ICE futures)", bars: rows, n: rows.length });
  });
  return { series };
}
