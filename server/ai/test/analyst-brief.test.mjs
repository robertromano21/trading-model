import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { briefAnswer, echoedBriefRequest } from "../../../public/analyst-brief.js";

const target = { kind: "ticker", symbol: "VIXY" };
const prompt = "Which conditions must be met to initiate a position?";
const result = { kind: "answer", source: "LLM", answer: "The strategy checks the volatility level, percentile and term structure." };
const brief = { id: "brief-id", title: target.symbol, target, prompt, reply: result };

test("chart and paper model follow-ups display the answer inside the saved brief", () => {
  assert.equal(briefAnswer(brief), result);
  assert.equal(briefAnswer({ ...brief, target: { kind: "model", family: "stocks", id: 1 } }), result);
  assert.equal(briefAnswer(result), result);
  const command = { kind: "choice", prompt, options: ["Stock", "Crypto"] };
  assert.equal(briefAnswer(command), command);
});

test("a question-only saved brief can recover its answer using the original request ID", () => {
  const requestId = "a0000000-0000-4000-8000-000000000001";
  const ts = "2026-01-02T15:30:00.000Z";
  const entry = { type: "analyst", id: "p:" + requestId, ts, v: { kind: "answer", prompt, text: prompt } };
  assert.deepEqual(echoedBriefRequest(entry), { id: entry.id, requestId, text: prompt, ts });
  assert.equal(echoedBriefRequest({ ...entry, v: { ...entry.v, answer: result.answer } }), null);
  assert.equal(echoedBriefRequest({ ...entry, id: "brief-id" }), null);
  assert.equal(echoedBriefRequest({ ...entry, v: { ...entry.v, kind: "choice" } }), null);
});

test("the dock unwraps follow-ups before compacting them into the conversation", () => {
  const dock = readFileSync(new URL("../../../public/analyst-dock.js", import.meta.url), "utf8");
  if (dock.includes("function waitForReply(")) {
    assert.match(dock, /briefAnswer\(await waitForReply\(pending, receipt\)\)/);
    assert.match(dock, /resolvePending\(chat\.id, echoedRequest\)/);
  } else {
    assert.match(dock, /briefAnswer\(await api\("brief"/);
  }
});

