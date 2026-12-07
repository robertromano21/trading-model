import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAnalystReplies } from "./replies.js";

test("a reply survives leaving the page and a repeated submission runs once", async () => {
  const db = new DatabaseSync(":memory:");
  const replies = createAnalystReplies(db);
  const id = randomUUID();
  let calls = 0, complete;
  const answer = () => {
    calls++;
    return new Promise((resolve) => { complete = resolve; });
  };
  const response = { status(code) { assert.equal(code, 202); return this; }, json: (body) => body };
  assert.deepEqual(await replies.respond(response, id, answer), { status: "pending" });
  assert.deepEqual(await replies.respond(response, id, answer), { status: "pending" });
  assert.equal(calls, 1);
  assert.deepEqual(replies.read(id), { status: "pending" });
  complete({ kind: "answer", answer: "Recovered the completed answer." });
  await new Promise(setImmediate);
  const nextServer = createAnalystReplies(db);
  assert.equal(nextServer.read(id).reply.answer, "Recovered the completed answer.");
  assert.equal(nextServer.read(randomUUID()), null);
  db.close();
});

test("failed and server-interrupted requests report their status without starting again", async () => {
  const db = new DatabaseSync(":memory:");
  const replies = createAnalystReplies(db);
  const response = { status() { return this; }, json: (body) => body };
  const failed = randomUUID(), interrupted = randomUUID();
  await replies.respond(response, failed, () => { throw Error("Analyst failed"); });
  await new Promise(setImmediate);
  assert.deepEqual(replies.read(failed), { status: "failed", error: "Analyst failed" });
  await replies.respond(response, interrupted, () => new Promise(() => {}));
  const restarted = createAnalystReplies(db);
  assert.match(restarted.read(interrupted).error, /restarted/);
  assert.deepEqual(await restarted.respond({ json: (body) => body }, undefined, () => ({ direct: true })), { direct: true });
  db.close();
});
