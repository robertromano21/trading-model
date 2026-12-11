import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { createResearchLeaderboard } from "./research-leaderboard.js";
import { mergeRankingPage, rankingPageAtOffset, rankingPath, researchMatches, researchModels } from "../public/research-rankings.js";

function sorted(rows, direction) {
  return rows.sort((a, b) => {
    const x = a.backtestReturn, y = b.backtestReturn;
    if (x == null || y == null) return Number(y != null) - Number(x != null);
    return direction === "asc" ? x - y : y - x;
  });
}

test("combined pages match a single stable sort for gains, zero, losses, ties and missing metrics", () => {
  for (const direction of ["asc", "desc"]) {
    for (const paperSize of [0, 1, 31, 128]) {
      for (const researchSize of [0, 1, 13, 72]) {
        const rows = (n, family) => sorted(Array.from({ length: n }, (_, i) => ({
          id: family + i, backtestReturn: i % 5 === 0 ? null : i % 9 - 4,
        })), direction);
        const paper = rows(paperSize, "p"), research = rows(researchSize, "r");
        const all = sorted([...paper, ...research], direction);
        const read = (offset, limit) => ({ models: paper.slice(offset, offset + limit), found: paper.length });
        let cursor = { paper: 0, research: 0 };
        for (let offset = 0; offset < all.length + 7; offset += 7) {
          const expected = all.slice(offset, offset + 7);
          const browser = mergeRankingPage(read(cursor.paper, 7).models, research, cursor, 7, "backtestReturn", direction);
          assert.deepEqual(browser.models, expected);
          cursor = browser.nextCursor;
          const api = rankingPageAtOffset(read, research, offset, 7, "backtestReturn", direction);
          assert.deepEqual(api.models, expected);
          assert.equal(api.found, all.length);
        }
      }
    }
  }
});

test("catalog-scoped publication supports research ID and symbol search, preserves absent marks, and refreshes revisions", async t => {
  const root = await mkdtemp(join(tmpdir(), "rank-research-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "market"), file = join(root, rankingPath(dataDir));
  const index = {version: 1, dataDirectory: dataDir.replaceAll("\\", "/"), rows: [
    ["xm.option1", "modeled options", "modeled", "Bear call spread", "2013–2026", 0, -.05, 0, null, "GLD", "a"],
    ["xm.put1", "option packages", "coverage limited", "Long put", "", null, null, null, null, "SPY", "b"],
  ]};
  assert.throws(() => researchModels(index, root));
  const models = researchModels(index, dataDir);
  const filter = { sort: "backtestReturn", direction: "desc", query: "gld bear_call", minCagr: "" };
  assert.equal(researchMatches(models, filter)[0].id, "xm.option1");
  assert.equal(researchMatches(models, { ...filter, query: "#xm.put1" })[0].dailyReturn, undefined);
  assert.equal(researchMatches(models, { ...filter, query: "", minCagr: "0" }).length, 1);
  const load = createResearchLeaderboard(root, dataDir);
  const paper = () => ({found: 1, models: [{id: 123, backtestReturn: -.1}]});
  assert.equal((await load({}, paper)).found, 1);
  await mkdir(join(root, "research-rankings"));
  await writeFile(file, gzipSync(JSON.stringify(index)));
  const result = await load({sort: "backtestReturn"}, paper);
  assert.deepEqual(result.models.map(row => row.id), ["xm.option1", 123, "xm.put1"]);
  index.rows.pop();
  await writeFile(file, gzipSync(JSON.stringify(index)));
  assert.equal((await load({}, paper)).found, 2);
});
