import assert from "node:assert/strict";
import test from "node:test";
import { createBottomMarket } from "./bottom-market.js";

test("a shared scan keeps only completed observed quote buckets and expires old intraday evidence", async () => {
  let at = Date.parse("2026-12-05T15:30:00Z");
  const start = at;
  const requests = [];
  const market = createBottomMarket({ now: () => at, symbols: { spot: ["BTC"] }, run: async (op, args) => {
    requests.push({ op, args });
    return { ok: true, result: { asof: new Date(at).toISOString(), readings: {
      "spot:BTC": { scales: { short: { available: true, barMinutes: 5, asof: new Date(start).toISOString(), state: "reclaimed" } } },
    } } };
  } });
  function quote(delta, mid) {
    at = start + delta;
    return market.scan(new Map([["BTC", { at, mid, assetType: "CRYPTO" }]]));
  }
  quote(0, 100);
  await new Promise(setImmediate);
  quote(60_000, 103);
  quote(180_000, 95);
  quote(299_000, 101);
  assert.deepEqual(market.candles("spot:BTC"), []);
  quote(300_000, 102);
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].op, "bottom_scan");
  assert.deepEqual(requests[1].args.quoteBars["spot:BTC"], [[start, 100, 103, 95, 101]]);
  assert.equal(quote(901_000, 99).counts.short.covered, 0);
});

