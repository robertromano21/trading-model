import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";

const pub = new URL("../../public/", import.meta.url);
const summaries = createRequire(import.meta.url)(fileURLToPath(new URL("voice-summary.js", pub)));
const alertSource = fs.readFileSync(new URL("alerts/alerts.js", pub), "utf8");

function setup({ browser = false } = {}) {
  const keys = new Map();
  const captions = [];
  const requests = [];
  const players = [];
  const spoken = [];
  const words = { set textContent(text) { if (text) captions.push(text); } };
  const sub = { dataset: {}, querySelector: (selector) => selector === ".words" ? words : {} };
  const doc = {
    readyState: "loading", visibilityState: "visible",
    addEventListener: (name, fn) => keys.set(name, fn),
    removeEventListener() {},
    getElementById: (id) => id === "tm-alerts-sub" ? sub : null,
  };
  const profile = JSON.stringify({ engine: browser ? "browser" : "sid" });
  const root = {
    localStorage: { getItem: (key) => key === "tm.alerts.settings" ? profile : null, setItem() {} },
    AudioContext: class {
      state = "running";
      createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { speak(utterance) { spoken.push(utterance.text); setImmediate(() => utterance.onend?.()); }, cancel() {} },
    TradingSidPlayer: {
      async open(bytes, options) {
        assert.equal(options.workerUrl, "/voice/sid-worker.js");
        assert.equal(options.workletUrl, "/voice/sidPlayer.js");
        const player = {
          text: bytes, played: false, disposed: false,
          async play() { this.played = true; },
          stop() {},
          dispose() { this.disposed = true; },
        };
        players.push(player);
        return player;
      },
    },
  };
  vm.runInNewContext(alertSource, {
    window: root, document: doc, localStorage: root.localStorage, console, setTimeout, clearTimeout,
    fetch: async (url, req) => {
      assert.equal(url, "/voice/line.sidvoice");
      const { text } = JSON.parse(req.body);
      requests.push(text);
      return { ok: true, arrayBuffer: async () => text, headers: { get: () => "10" } };
    },
  });
  keys.get("pointerdown")();
  const say = (text) => root.TradingAlerts.say(text, { narrate: true, pop: false });
  return { say, stop: root.TradingAlerts.stop, captions, requests, players, spoken, sub };
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Narration did not reach the expected state.");
}

test("verbose summaries preserve prose paragraphs and skip code and tables", () => {
  const reply = { kind: "answer", explanation: "One sentence. Another sentence.\n\n```python\nsample()\n```\n\n| Raw data |\n\nThe final paragraph." };
  assert.equal(summaries.narrateReply(reply), "One sentence. Another sentence.\n\nThe final paragraph.");
  assert.equal(summaries.narrateReply(reply, "light").includes("\n"), false);
});

test("SID opens the next player during playback and holds one caption across the handoff", async () => {
  const voice = setup();
  const parts = ["One sentence. A second sentence.", "A new paragraph. It also has two sentences."];
  voice.say(parts.join("\n\n"));
  await until(() => voice.players.length === 2 && voice.players[0].played);
  assert.equal(voice.players[1].played, false);
  assert.deepEqual(voice.captions.slice(-1), [parts[0]]);
  assert.deepEqual(voice.requests, parts);
  assert.equal(voice.sub.dataset.open, "1");
  voice.players[0].onended();
  await until(() => voice.players[1].played);
  assert.equal(voice.sub.dataset.open, "1");
  assert.equal(voice.captions.at(-1), parts[1]);
  voice.stop();
  await until(() => voice.sub.dataset.open === "0");
  assert.ok(voice.players.every((player) => player.disposed));
});

test("browser speech reads every bounded caption without splitting at every sentence", async () => {
  const voice = setup({ browser: true });
  const text = Array.from({ length: 30 }, (_, i) => "This is sentence number " + (i + 1) + ".").join(" ");
  voice.say(text);
  await until(() => voice.spoken.length > 1 && voice.sub.dataset.open === "0");
  assert.equal(voice.spoken.join(" "), text);
  assert.ok(voice.spoken.every((paragraph) => paragraph.length <= 360));
  assert.deepEqual(voice.requests, []);
});

test("the same-origin SID player script registers its processor inside AudioWorklet", () => {
  const source = fs.readFileSync(new URL("voice/sidPlayer.js", pub), "utf8");
  const worklets = [];
  vm.runInNewContext(source, {
    AudioWorkletProcessor: class {},
    registerProcessor: (name) => worklets.push(name),
  });
  assert.deepEqual(worklets, ["tm-sid-queue"]);
});
