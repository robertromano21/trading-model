import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadMarketNews, marketNewsContext } from "./market-news.js";
import { buildContext, researchFallbackText } from "./ai/context.js";

test("news search selects dated, distinct reports and gives official sources to the analyst", () => {
  const dir = mkdtempSync(join(tmpdir(), "market-news-"));
  mkdirSync(join(dir, "Research"));
  const now = new Date().toISOString();
  const stories = [
    ["NSA advises migration to post-quantum cryptography", "https://nsa.gov/a", "NSA", "official", "technology"],
    ["FT on post-quantum encryption", "https://ft.com/news?utm_source=test", "FT", "publisher", "technology"],
    ["FT on post-quantum encryption", "https://ft.com/news", "FT", "publisher", "technology"],
    ["BLS publishes the Employment Situation", "https://bls.gov/jobs", "BLS", "official", "macro"],
  ].map(([title, url, publisher, kind, category]) => ({ title, url, publisher, kind, category, published: now }));
  writeFileSync(join(dir, "Research", "market_news.json"), JSON.stringify({ checkedAt: now, items: stories }));
  const q = "NSA post-quantum encryption";
  const hit = loadMarketNews(dir, { query: q });
  assert.deepEqual(hit.items.map(({ url }) => url), ["https://nsa.gov/a", "https://ft.com/news"]);
  assert.equal(hit.stale, false);
  assert.equal(loadMarketNews(dir, { category: "official" }).items.length, 2);
  assert.ok(marketNewsContext(dir, "latest jobs report").includes("https://bls.gov/jobs"));
  assert.match(buildContext([], { dataDir: dir, question: q }), /\[CYBER_NEWS\]/);
  assert.match(researchFallbackText("latest jobs report", { dataDir: dir }), /\[MARKET_NEWS\]/);
  assert.equal(loadMarketNews(dir, { now: Date.now() + 35 * 60_000 }).stale, true);
});
