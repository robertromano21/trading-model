import assert from "node:assert/strict";
import test from "node:test";
import { webSearchQuery, citationLinks } from "../../../public/analyst-web.js";
import { createCommandHandler } from "../routes.js";
import { createWebSearch } from "../web-search.js";

const question = "Did the NSA urge tech companies to upgrade to post-quantum encryption?";
const url = "https://www.nsa.gov/example";
const citationText = "([nsa.gov](" + url + "))";
const lead = "📄 The agency issued a statement. ";
const message = lead + citationText + " Read [the full statement](" + url + ").";
const annotation = { type: "url_citation", start_index: [...lead].length,
  end_index: [...lead + citationText].length, title: "Original statement", url };
const reply = (annotations = [annotation]) => ({ model: "gpt-6-luna", output: [
  { type: "web_search_call", status: "completed" },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: message, annotations }] },
] });

const models = { apiKey: () => "test-key", current: () => ({ id: "gpt-6-luna" }), hasKey: () => true };

test("public source requests route to web search and local requests keep their context", () => {
  for (const text of [question, "Find the official NSA statement", "Search the internet for copper tariffs",
    "What are today's Federal Reserve headlines?", "Look up the latest SEC filing from Nvidia"]) {
    assert.equal(webSearchQuery(text), text);
  }
  for (const text of ["What is NVDA doing today?", "Find our strategy backtest reports",
    "Look up our portfolio positions and find sources", "Check the black swan indicator",
    "/ask NVDA what are the latest headlines?", "Find local files at C:\\Users\\trader\\"]) {
    assert.equal(webSearchQuery(text), null);
  }
  assert.equal(webSearchQuery("  /web   copper  "), "copper");
  assert.equal(webSearchQuery("/WEB"), "");
});

test("command sends only the search question and maps annotations to clickable citations", async () => {
  const fetchImpl = async (_, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.input, question);
    assert.deepEqual(body.tools, [{ type: "web_search" }]);
    assert.equal(body.tool_choice, "required");
    assert.equal(body.model, "gpt-6-luna");
    assert.equal(body.store, false);
    return Response.json(reply([annotation, annotation, { ...annotation, url: "javascript:alert(1)" }]));
  };
  const webSearch = createWebSearch({ models, fetchImpl });
  const actions = { handle: () => assert.fail("A web search must not invoke dashboard actions.") };
  const dispatch = createCommandHandler({ models, webSearch, actions });
  const answer = await dispatch(question, "groq-gpt-oss-120b", [{ role: "user", content: "Private account data" }]);
  assert.equal(answer.source, "Web search");
  assert.equal(answer.answer, "📄 The agency issued a statement. 【1】 Read the full statement.");
  assert.deepEqual(answer.citations, [{ source: "Original statement", detail: "www.nsa.gov", url, reference: 1 }]);
  const { inline, items } = citationLinks(answer.citations, String);
  assert.match(inline(answer.answer), /<a href="https:\/\/www\.nsa\.gov\/example" target="_blank" rel="noopener noreferrer" title="Original statement">\[1\]<\/a>/);
  assert.match(items, /\[1\] Original statement<\/a>/);
  assert.equal((await dispatch("/web")).kind, "help");
});

test("web search reports missing credentials and surfaces when it has no citable evidence", async () => {
  const missing = createWebSearch({ models: { ...models, apiKey: () => null } });
  await assert.rejects(missing.run(question), { code: "WEB_SEARCH_NO_KEY" });
  const webSearch = createWebSearch({ models, fetchImpl: async () => Response.json(reply([])) });
  const answer = await webSearch.run(question);
  assert.match(answer.answer, /no sources I could cite/);
  assert.deepEqual(answer.citations, []);
});

