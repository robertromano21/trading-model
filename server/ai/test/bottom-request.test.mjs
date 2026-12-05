import assert from "node:assert/strict";
import test from "node:test";
import { bottomToolCall } from "../bottom-request.js";
import { planCall } from "../tools.js";

test("bottom requests resolve spot aliases, listed securities and cached futures", () => {
  const spot = bottomToolCall("Check prob model again for Bitcoin. Where will the likely bottom be?");
  assert.deepEqual(spot.tickers, ["BTC"]);
  assert.equal(planCall(spot).op, "bottom_signal");
  assert.deepEqual(bottomToolCall("What is NVDA's candidate support level?", ["NVDA"]).tickers, ["NVDA"]);
  assert.deepEqual(bottomToolCall("Check the bottom for the Grayscale BTC ETF.").options, [{ name: "asset", value: "listed" }]);
  assert.deepEqual(bottomToolCall("Does /BTC have a price floor?").tickers, ["BTC-FUT"]);
  assert.deepEqual(bottomToolCall("Is it bottoming?", ["BTC"], "listed").options, [{ name: "asset", value: "listed" }]);
  assert.equal(bottomToolCall("What is the bottom line for Bitcoin?"), null);
});

