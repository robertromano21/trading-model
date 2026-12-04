import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildContext, researchFallbackText } from "../context.js";
import { classify, fallbackIntent } from "../command.js";

const question = "Did the NSA urge tech companies to upgrade to post-quantum encryption?";

test("cybersecurity questions use recent cached headlines and links in both analyst paths", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trading-cyber-news-"));
  const dir = join(dataDir, "Research", "black_swan");
  mkdirSync(dir, { recursive: true });
  const published = new Date().toISOString();
  const uri = "https://news.example.com/encryption";
  writeFileSync(join(dir, "feeds_rss.json"), JSON.stringify({ fetchedAt: published, items: [
    { title: "Tech companies issue security call", summary: "Migration to post-quantum cryptography",
      feedName: "Example News", published, url: uri },
    { title: "Market closes", published, url: "https://news.example.com/markets" },
    { title: "Old encryption article", published: "2000-01-01", url: "https://news.example.com/archive" },
  ] }));
  for (const text of [buildContext([], { dataDir, question }), researchFallbackText(question, { dataDir })]) {
    assert.match(text, /\[CYBER_NEWS\]/);
    assert.ok(text.includes(uri));
    assert.ok(text.includes(published));
    assert.doesNotMatch(text, /Market closes|Old encryption article/);
  }
  assert.doesNotMatch(buildContext([], { dataDir, question: "Review stock momentum" }), /\[CYBER_NEWS\]/);
});

test("NSA agency headlines avoid a stock lookup while explicit NSA equity requests still work", async () => {
  assert.deepEqual(fallbackIntent(question).tickers, []);
  assert.equal((await classify(question)).intent, "GENERAL");
  assert.deepEqual((await classify("How might encryption changes affect $NSA?")).tickers, ["NSA"]);
  assert.deepEqual((await classify("/ask NSA")).tickers, ["NSA"]);
});
