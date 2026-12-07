import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createAutopilot } from "./autopilot.js";

test("autopilot checks the completed UTC crypto close on startup, even on a weekend", async () => {
  const root = mkdtempSync(join(tmpdir(), "autopilot-startup-"));
  const paperDir = join(root, "Research", "crypto", "paper");
  mkdirSync(paperDir, { recursive: true });
  const calls = [];
  const autopilot = createAutopilot({
    root, dataDir: root, now: () => Date.parse("2026-12-06T12:00:00Z"),
    env: { TRADING_BLACKSWAN: "off", TRADING_CRYPTO_INTRADAY: "off" },
    spawnImpl(_exe, args) {
      const [, , script] = args;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      calls.push(script);
      queueMicrotask(() => {
        child.stdout.end("{}");
        child.emit("close", 0);
      });
      return child;
    },
  });
  const statusFile = join(paperDir, "crypto_paper_status.json");
  writeFileSync(statusFile, JSON.stringify({ dataEnd: "2026-12-05" }));
  await autopilot.tick();
  assert.deepEqual(calls, []);
  writeFileSync(statusFile, JSON.stringify({ dataEnd: "2026-12-04" }));
  await autopilot.tick();
  assert.ok(calls.includes("crypto_paper.py"));
  assert.equal(autopilot.status().last.crypto_daily.ok, true);
  await autopilot.tick();
  assert.equal(calls.filter((name) => name === "crypto_paper.py").length, 1);
});

test("a failed evening job gets a cooldown and is eligible again afterward", () => {
  const root = mkdtempSync(join(tmpdir(), "autopilot-cooldown-"));
  const autopilot = createAutopilot({ root, dataDir: root, env: {} });
  autopilot._state.last = {
    daytrade_close: { startedAt: "2026-12-03T21:10:00Z", ok: true },
    swing: { startedAt: "2026-12-04T02:30:00Z", ok: true },
    schwab_daily: { startedAt: "2026-12-04T03:15:00Z", ok: false },
  };
  const now = { date: "2026-12-03", weekday: true, minute: 22 * 60 + 40 };
  const scheduled = createAutopilot({
    root, dataDir: root, env: {}, now: () => Date.parse("2026-12-04T03:40:00Z"),
  });
  scheduled._state.last = autopilot._state.last;
  assert.equal(scheduled.due(now, false), null);
  const later = createAutopilot({
    root, dataDir: root, env: {}, now: () => Date.parse("2026-12-04T03:46:00Z"),
  });
  later._state.last = autopilot._state.last;
  assert.equal(later.due({ ...now, minute: now.minute + 6 }, false), "schwab_daily");
});
