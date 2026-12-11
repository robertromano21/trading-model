import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { rankingPath, researchModels, researchMatches, rankingPageAtOffset } from "../public/research-rankings.js";

const decompress = promisify(gunzip);
export function createResearchLeaderboard(publicDir, dataDir) {
  const path = join(publicDir, rankingPath(dataDir));
  let cached, loading;
  async function catalog() {
    const file = await stat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!file) return [];
    const version = file.mtimeMs + "/" + file.size;
    if (cached?.version === version) return cached.models;
    if (loading?.version !== version) {
      const promise = readFile(path).then(decompress).then(bytes => researchModels(JSON.parse(bytes), dataDir));
      loading = { version, promise };
    }
    const pending = loading;
    try {
      const models = await pending.promise;
      if (loading === pending) cached = { version, models };
      return models;
    } finally { if (loading === pending) loading = null; }
  }
  return async (params, readPaper) => {
    const sort = ["dailyReturn","backtestCagr","backtestReturn","forwardReturn","walkForward","holdout","maxDrawdown","equity"].includes(params.sort)
      ? params.sort : "dailyReturn";
    const direction = params.direction === "asc" ? "asc" : "desc";
    const matches = researchMatches(await catalog(), { sort, direction, query: String(params.query ?? ""), minCagr: params.minCagr ?? "" });
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(params.limit) || 30)));
    const offset = Math.max(0, Math.trunc(Number(params.offset) || 0));
    return rankingPageAtOffset(readPaper, matches, offset, limit, sort, direction);
  };
}
