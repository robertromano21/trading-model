import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPaperModels } from "./paper-models.js";
import { registerObservation } from "./forward-observation.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const data = resolve(process.env.PRICES_DATA_DIR || join(root, "Massive"));
const wanted = process.argv.slice(2);
if (wanted.length === 0 || wanted.some((key) => !/^(stocks|intraday)\/\d+$/.test(key))) {
  throw new Error("Usage: node server/register-forward.mjs stocks/1 intraday/224 [additional family/id]");
}
const { models } = createPaperModels(data).catalog();
const selections = wanted.map((key) => {
  const model = models.find(({ family, id }) => `${family}/${id}` === key);
  if (!model) throw new Error(`Account ${key} is unavailable.`);
  return model;
});
const now = new Date();
for (const model of selections) {
  const entry = registerObservation(join(data, "Research", "forward-observation"), model, now);
  console.log(`${entry.family}/${entry.id} ${entry.version.slice(0, 12)} ${entry.registeredAt} ${entry.name}`);
}
