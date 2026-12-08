import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findCharts } from "../public/chart-picker.js";
import { alignChartDays, dateWindow, selectExhaustionEvents, transformSeries } from "../public/chart-series.js";
import { attachMacroRoutes } from "./macro-routes.js";
import { createFredCatalogRefresh } from "./fred-catalog-refresh.js";

const bars = (...rows) => rows.map(([time, value]) => ({ time, value }));

test("one search handles Bitcoin prefixes and economic indicators by title or alias", () => {
  const catalog = { symbols: ["BTA", "BTC", "BTI"], coins: [{ symbol: "BTC", name: "Bitcoin" }],
    series: [{ id: "UNRATE", label: "Unemployment rate" }, { id: "UNEMPLOY", label: "Unemployment level" }] };
  assert.equal(findCharts("BT", catalog)[0].kind, "crypto");
  assert.deepEqual(findCharts("BTC", catalog).map((line) => line.kind), ["crypto", "stock"]);
  assert.deepEqual(findCharts("unemployment", catalog).map((line) => line.symbol).sort(), ["UNEMPLOY", "UNRATE"]);
  assert.equal(findCharts("unemp level", catalog)[0].href, "/indicator.html?id=UNEMPLOY");
});

test("chart ranges handle leap dates, custom inclusive dates, and intraday minute windows", () => {
  assert.equal(dateWindow("2020-01-01", "2024-02-29", "1y").start, "2023-02-28");
  assert.equal(dateWindow("2024-01-01", "2024-05-31", "3mo").start, "2024-02-29");
  assert.deepEqual(dateWindow(1000, 10000, "15min"), { start: 9100, end: 10000 });
  assert.equal(dateWindow(1000, 10000, "custom", { end: "2024-06-01" }).end, Date.parse("2024-06-02") / 1000 - 1);
  assert.equal(dateWindow("2024-01-01", "2024-06-01", "custom", { start: "2024-05-05", end: "2024-05-04" }).invalid, true);
});

test("transforms preserve dated observations, rebase to a chosen date and skip invalid denominators", () => {
  const history = bars(["2023-01-01", 100], ["2024-01-01", 110], ["2024-02-01", 0], ["2024-03-01", 121]);
  assert.ok(Math.abs(transformSeries(history, { units: "yearPct" })[0].value - 10) < 1e-8);
  assert.deepEqual(transformSeries(history, { units: "yearChange" }), bars(["2024-01-01", 10]));
  assert.equal(transformSeries(history, { units: "index", baseDate: "2023-12-31" })[1].value, 100);
  assert.deepEqual(transformSeries(history, { units: "log" }).map((p) => p.time), ["2024-01-01"]);
  assert.deepEqual(transformSeries(bars(["2024-02-01", 10], ["2024-02-25", 20], ["2024-03-01", 5]),
    { frequency: "monthly", aggregate: "average" }), bars(["2024-02-25", 15], ["2024-03-01", 5]));
});

test("alignment moves weekend observations to the next chart session and retains the source date", () => {
  assert.deepEqual(alignChartDays(bars(["2024-01-06", 1], ["2024-01-07", 2], ["2024-01-09", 3]),
    ["2024-01-05", "2024-01-08"]), [{ time: "2024-01-08", value: 2, observation: "2024-01-07" }]);
});

test("automatic exhaustion markers space out neighboring events and prefer the stronger one", () => {
  const events = [{ time: "2024-01-01", direction: "up", strength: .7, streak: 2 },
    { time: "2024-01-02", direction: "up", strength: .8, streak: 4 }, { time: "2024-01-03", direction: "down", strength: .5, streak: 3 }];
  const x = (day) => ({ "2024-01-01": 73, "2024-01-02": 77, "2024-01-03": 180 })[day];
  const settings = { mode: "auto", direction: "both", minStreak: 0, labels: true };
  assert.deepEqual(selectExhaustionEvents(events, settings, null, x), events.slice(1));
  assert.deepEqual(selectExhaustionEvents(events, { ...settings, mode: "all", minStreak: 4 }, null, x), [events[1]]);
  assert.deepEqual(selectExhaustionEvents(events, { ...settings, mode: "off" }, null, x), []);
});

test("downloaded FRED series with SQLite observations are searchable and chartable without CSV files", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "chart-catalog-"));
  const macro = join(dataDir, "Macro");
  mkdirSync(macro);
  const db = new DatabaseSync(join(macro, "fred.sqlite3"));
  db.exec(`CREATE TABLE fred_series(id TEXT PRIMARY KEY,title TEXT,unit TEXT,frequency TEXT,popularity INTEGER);
    CREATE TABLE fred_observations(series_id TEXT,date TEXT,value REAL, PRIMARY KEY(series_id,date));
    INSERT INTO fred_series VALUES ('UNEMPLOY','Unemployment Level','Thousands of people','M',68),
      ('EXAMPLE_DATA','Example Data','Index','W',50),('EMPTY','Without observations','Index','W',63);
    INSERT INTO fred_observations VALUES ('UNEMPLOY','2024-01-01',6090), ('EXAMPLE_DATA','2024-01-01',110)`);
  db.close();
  const routes = new Map();
  attachMacroRoutes({ get: (route, handler) => routes.set(route, handler) }, { dataDir });
  const response = { set() { return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return body; } };
  routes.get("/api/chart-references")({}, response);
  const catalog = response.body;
  assert.ok(catalog.series.some((row) => row.id === "EXAMPLE_DATA" && row.frequency === "W"));
  assert.equal(catalog.series.some((row) => row.id === "EMPTY"), false);
  const handler = routes.get("/api/macro/series/:id");
  await handler({ params: { id: "UNEMPLOY" }, query: {} }, response);
  const history = response.body;
  assert.equal(history.unit, "Thousands of people");
  assert.deepEqual(history.bars, bars(["2024-01-01", 6090]));
  await handler({ params: { id: "EXAMPLE_DATA" }, query: {} }, response);
  assert.equal(response.body.label, "Example Data");
});

test("catalog refresh defers to the nowcast, retries failures, and respects the saved next refresh time", () => {
  const root = mkdtempSync(join(tmpdir(), "fred-catalog-refresh-"));
  mkdirSync(join(root, "Macro"));
  writeFileSync(join(root, "Macro", "fred.sqlite3"), "");
  let forecast = true;
  let clock = Date.parse("2026-12-07T15:00:00Z");
  const children = [];
  const service = createFredCatalogRefresh({ root, dataDir: root, python: "python", forecastRunning: () => forecast,
    now: () => clock, env: { FRED_API_KEY: "fixture" },
    spawnImpl: (_exe, args) => {
      assert.deepEqual(args, ["-B", "fred_catalog.py", "--scheduled"]);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() {} });
      children.push(child);
      return child;
    } });
  try {
    assert.equal(service.tick(), false);
    forecast = false;
    assert.equal(service.tick(), true);
    assert.equal(service.tick(), false);
    children[0].emit("error", Object.assign(new Error("no interpreter"), { code: "ENOENT" }));
    assert.equal(service.tick(), false);
    clock += 5 * 60_000;
    assert.equal(service.tick(), true);
    children[1].stdout.emit("data", JSON.stringify({ series: 325, nextRefreshAt: new Date(clock + 3600_000).toISOString() }));
    children[1].emit("close", 0);
    clock += 59 * 60_000;
    assert.equal(service.tick(), false);
    clock += 60_000;
    assert.equal(service.tick(), true);
  } finally { service.stop(); }
});
