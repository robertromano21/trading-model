import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPaperModels, encodeCsv } from "./paper-models.js";
import { createBriefHandler } from "./ai/routes.js";

test("paper models combine saved backtests and daily equity, and export only the chosen account", () => {
  const root = mkdtempSync(join(tmpdir(), "paper-model-"));
  const swarm = join(root, "Research", "swarm");
  const forward = join(swarm, "forward");
  mkdirSync(forward, { recursive: true });
  const account = { id: 1, label: "baseline", swing: { family: "tsmom_baseline" }, ok: true,
    wfOos: { totalReturn: 0.03, cagr: 0.06 }, holdout: { start: "2026-07-09", totalReturn: -0.01 } };
  writeFileSync(join(swarm, "swarm_status.json"), JSON.stringify({
    designHash: "matches", design: { holdoutStart: "2026-07-09" }, leaderboard: [account],
  }));
  writeFileSync(join(swarm, "design.json"), JSON.stringify({ designHash: "matches", forwardExtras: [
    { id: 100, label: "extra", swing: { family: "growth_overlay", growth: { max_hold: 5, entry_z: -2 } } },
  ] }));
  writeFileSync(join(forward, "forward_status.json"), JSON.stringify({ designHash: "matches", end: "2026-11-27", accounts: [
    { id: 1, equity: 10100, totalReturn: 0.01 },
  ] }));
  writeFileSync(join(forward, "forward_equity_swing.csv"), ",1\n2026-11-25,10000\n2026-11-27,10100\n");
  writeFileSync(join(swarm, "returns_swing.csv"), ",0,1\n2026-07-08,0.25,0.01\n2026-07-09,9,-0.01\n");
  const api = createPaperModels(root);
  const unsupported = api.model("stocks", 1);
  assert.equal(unsupported.equity, undefined);
  assert.equal(unsupported.forwardReturn, null);
  assert.match(unsupported.accountingNotice, /fill record/);
  assert.ok(!unsupported.downloads.some((entry) => entry.key === "stock-forward"));
  const snapshot = { initialEquity: 10000, asOf: "2026-11-27", equity: 10100, cash: 5000,
    positions: { XLF: { shares: 100, last: 51, marketValue: 5100 } },
    fills: [{ ticker: "XLF", shares: 100, fill_price: 50, fill_date: "2026-11-27", action: "buy" }], cashEvents: [],
    history: [{ date: "2026-11-25", equity: 10000 }, { date: "2026-11-27", equity: 10100 }] };
  const recoveredFile = join(forward, "verified_books.json");
  writeFileSync(recoveredFile, JSON.stringify({ designHash: "matches", accounts: { 1: snapshot } }));
  const model = api.model("stocks", 1);
  assert.equal(model.backtestReturn, 0.03);
  assert.equal(model.backtestCagr, 0.06);
  assert.ok(Math.abs(model.dailyReturn - 0.01) < 1e-10);
  assert.equal(model.dailyDate, "2026-11-27");
  assert.equal(model.accounting.markedValue, 5100);
  assert.equal(model.positions[0].ticker, "XLF");
  assert.equal(model.trades[0].ticker, "XLF");
  assert.ok(model.downloads.some((entry) => entry.key === "trades"));
  assert.deepEqual(api.series(model, "stock-forward").rows, [["2026-11-25",10000],["2026-11-27",10100]]);
  assert.match(model.rules[0], /50 and 100/);
  assert.equal(api.model("stocks", 100).name, "Trend with growth-adjusted mean reversion");
  assert.deepEqual(api.series(model, "stock-backtest").rows,
    [["2026-07-08", 0.01, "selection"], ["2026-07-09", -0.01, "holdout"]]);
  assert.match(encodeCsv(api.series(model, "stock-backtest")), /2026-07-09,-0.01,holdout/);
  assert.equal(api.model("../swarm", "1"), null);
  writeFileSync(recoveredFile, JSON.stringify({ designHash: "matches", accounts: { 1: { ...snapshot, fills: [] } } }));
  assert.equal(api.model("stocks", 1).equity, undefined);
  writeFileSync(recoveredFile, JSON.stringify({ designHash: "matches", accounts: { 1: { ...snapshot, fills: [{ ...snapshot.fills[0], fill_price: 49 }] } } }));
  assert.equal(api.model("stocks", 1).equity, undefined);
});

test("crypto CAGR uses the saved long-window evidence and keeps short replays and missing backtests distinct", () => {
  const root = mkdtempSync(join(tmpdir(), "paper-crypto-cagr-"));
  const dir = join(root, "Research", "crypto", "paper");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "crypto_paper_status.json"), JSON.stringify({
    initialEquity: 10000, accounts: [
      { id: 203, label: "BTC trend", preHoldoutBacktest: { start: "2017-01-01", end: "2026-07-08", totalReturn: 18.5, cagr: .366 } },
      { id: 220, label: "BTC with SBIT", shadow: true },
      { id: 223, label: "Unmatched BTC with SBIT", shadow: true },
    ],
  }));
  const short = join(root, "Research", "crypto", "short");
  mkdirSync(short);
  writeFileSync(join(short, "crypto_short_report.json"), JSON.stringify({ codeVersion: "crypto-short-1",
    window: { start: "2025-01-01", end: "2025-12-31", days: 365 }, all: [{ id: 5, cagr: .13, sharpe: null }],
  }).replace('"sharpe":null', '"sharpe":NaN'));
  writeFileSync(join(short, "crypto_short_returns.csv"), "date,5\n2025-01-01,0.13\n");
  const updatedAt = "2026-12-01T08:00:00Z";
  writeFileSync(join(dir, "crypto_intraday_status.json"), JSON.stringify({ updatedAt, initialEquity: 10000,
    accounts: [{ id: 224, symbol: "BTC", strategy: "Moving-average momentum" }, { id: 240, symbol: "ETH", strategy: "Hourly trend" }],
    candidateStudy: { accounts: [{ id: 240, windows: {}, evaluation: {
      start: "2025-11-28T06:00:00Z", end: "2026-11-28T06:00:00Z", totalReturn: -.18,
    } }], baselines: { ETH: { "1y": .05 } } },
  }));
  writeFileSync(join(dir, "crypto_intraday_replay.json"), JSON.stringify({ updatedAt, accounts: { 224: [
    { at: "2026-11-29T08:00:00Z", equity: 10000 }, { at: updatedAt, equity: 10100 },
  ] } }));
  const api = createPaperModels(root);
  assert.equal(api.model("crypto", 203).backtestCagr, .366);
  const sbit = api.model("crypto", 220);
  assert.equal(sbit.backtestCagr, .13);
  assert.match(sbit.backtestLabel, /SBIT signal study/);
  assert.ok(Math.abs(sbit.backtestReturn - .13) < 1e-10);
  assert.deepEqual(api.series(sbit, "crypto-short-backtest").rows, [["2025-01-01", .13]]);
  assert.equal(api.model("crypto", 223).backtestCagrNote, "No saved backtest");
  assert.ok(Math.abs(api.model("intraday", 240).backtestCagr + .18) < 1e-10);
  const recent = api.model("intraday", 224);
  assert.equal(recent.backtestCagr, undefined);
  assert.equal(recent.backtestCagrNote, "Short replay");
  assert.ok(Math.abs(recent.backtestReturn - .01) < 1e-10);
});

test("automatic analyst reviews are coalesced and remain scoped to the selected ticker or model", async () => {
  const calls = [];
  const brief = createBriefHandler({ async ask(...args) {
    calls.push(args);
    return { source: "LLM", answer: "Evidence-based review" };
  } }, { model: (family, id) => ({ family, id, name: "Test model", rules: ["50-day rule"], periods: [], asOf: "2026-11-27",
    cash: 5000, positions: [{ ticker: "XLF", shares: 100 }], trades: [{ fill_date: "2026-11-27", ticker: "XLF", action: "buy", shares: 100, fill_price: 50 }] }) });
  const ticker = { kind: "ticker", symbol: "NVDA" };
  const [a, b] = await Promise.all([brief(ticker), brief(ticker)]);
  assert.equal(a.id, b.id);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ["NVDA"]);
  assert.equal(calls[0][2].useTools, false);
  await brief({ kind: "model", family: "stocks", id: 1, question: "What are the risks?" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1][1], []);
  assert.match(calls[1][2].modelEvidence, /50-day rule/);
  const trading = JSON.parse(calls[1][2].modelEvidence).trading;
  assert.equal(trading.positions[0].ticker, "XLF");
  assert.equal(trading.fills[0].effectivePrice, 50);
  const generated = await brief({ kind: "model", family: "generated", id: 658125 });
  assert.deepEqual(generated.target, { kind: "model", family: "generated", id: 658125 });
  await assert.rejects(() => brief({ kind: "model", family: "../secrets", id: 1 }), { status: 400 });
});
