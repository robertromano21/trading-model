// The research runner publishes one ranking row per design. Detailed evidence stays in SQLite.
function searchTerms(text) {
  return text.toLowerCase().replace(/[_-]/g, " ").replace(/\b(options|etfs)\b/g, term => term.slice(0, -1));
}

export function rankingPath(dataDirectory) {
  let key = 2166136261;
  const path = dataDirectory.replaceAll("\\", "/");
  for (const byte of new TextEncoder().encode(path)) key = Math.imul(key ^ byte, 16777619);
  return "/research-rankings/" + (key >>> 0).toString(16).padStart(8, "0") + ".json.gz";
}

export function researchModels(index, dataDirectory) {
  if (index.version !== 1 || index.dataDirectory !== dataDirectory.replaceAll("\\", "/")) {
    throw new Error("Research index belongs to a different catalog or version.");
  }
  return index.rows.map(([id, strategyFamily, grade, title, period, backtestReturn, maxDrawdown, backtestCagr, walkForward, symbols, batch]) => {
    const name = title || id;
    return { family: "research", id, name, strategyFamily, status: grade, batch, backtestReturn, maxDrawdown, backtestCagr, walkForward,
      backtestLabel: period || grade, backtestCagrNote: period,
      searchText: searchTerms([id, name, strategyFamily, grade, symbols].join(" ")) };
  });
}

export function researchMatches(models, { query, minCagr, sort, direction }) {
  const words = searchTerms(query.trim().replace(/^#/, "")).split(/\s+/).filter(Boolean);
  return models.filter(row => words.every(word => row.searchText.includes(word)) &&
    (minCagr === "" || Number.isFinite(row.backtestCagr) && row.backtestCagr >= Number(minCagr)))
    .sort((a, b) => compareMetric(a, b, sort, direction) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function compareMetric(a, b, sort, direction) {
  const left = a[sort], right = b[sort];
  if (Number.isFinite(left) !== Number.isFinite(right)) return Number(Number.isFinite(right)) - Number(Number.isFinite(left));
  if (!Number.isFinite(left)) return 0;
  return direction === "asc" ? left - right : right - left;
}

// Each input is independently sorted. On ties preserve the paper leaderboard's existing order.
export function mergeRankingPage(paper, research, cursor, limit, sort, direction) {
  const models = [];
  let p = 0, r = cursor.research;
  while (models.length < limit && (p < paper.length || r < research.length)) {
    if (p < paper.length && (r === research.length || compareMetric(paper[p], research[r], sort, direction) <= 0)) {
      models.push(paper[p++]);
    } else {
      models.push(research[r++]);
    }
  }
  return { models, nextCursor: { paper: cursor.paper + p, research: r } };
}

// Random access for API clients. Find how many rows of each sorted source precede the offset.
export function rankingPageAtOffset(readPaper, research, offset, limit, sort, direction) {
  const first = readPaper(0, limit);
  const found = first.found + research.length;
  const start = Math.min(offset, found);
  let low = Math.max(0, start - first.found), high = Math.min(start, research.length);
  while (low < high) {
    const r = Math.floor((low + high) / 2), p = start - r;
    const paperBefore = p <= first.models.length ? first.models[p - 1] : readPaper(p - 1, 1).models[0];
    if (paperBefore && compareMetric(paperBefore, research[r], sort, direction) > 0) low = r + 1;
    else high = r;
  }
  const cursor = { paper: start - low, research: low };
  const paper = cursor.paper === 0 ? first.models : cursor.paper === first.found ? [] : readPaper(cursor.paper, limit).models;
  const page = mergeRankingPage(paper, research, cursor, limit, sort, direction);
  return { ...first, models: page.models, found, offset: start, limit, paperCount: first.found, researchCount: research.length };
}

let cached, pending, checked = 0, etag, catalogDirectory;
export async function publishedRankings() {
  if (cached && Date.now() - checked < 60000) return cached;
  if (pending) return pending;
  pending = (async () => {
    if (!catalogDirectory) {
      const status = await fetch("/api/status", { cache: "no-store" });
      if (!status.ok) throw new Error("Could not identify the active catalog.");
      catalogDirectory = (await status.json()).dataDir;
    }
    const response = await fetch(rankingPath(catalogDirectory), {
      cache: "no-cache", headers: etag ? { "If-None-Match": etag } : {},
    });
    if (response.status === 404) { cached = []; etag = null; }
    else if (response.status !== 304 && !(etag && response.ok && response.headers.get("ETag") === etag)) {
      if (!response.ok) throw new Error("Research rankings HTTP " + response.status);
      const uncompressed = response.body.pipeThrough(new DecompressionStream("gzip"));
      const index = await new Response(uncompressed).json();
      cached = researchModels(index, catalogDirectory);
      etag = response.headers.get("ETag");
    }
    checked = Date.now();
    return cached;
  })();
  try { return await pending; } finally { pending = null; }
}
