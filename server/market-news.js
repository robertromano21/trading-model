import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const interval = 15 * 60_000;
const topics = [
  /\b(post[\s-]+quantum|quantum[\s-]+resistant|cryptograph\w*|encryption|national security agency|cybersecurity|cyber[\s-]*attack\w*)\b/i,
  /\b(jobs|unemployment|payrolls?|employment|jobless|labor market)\b/i,
  /\b(inflation|cpi|ppi|pce|consumer prices|producer prices|personal consumption expenditures)\b/i,
  /\b(fed|fomc|federal reserve|policy rates?|interest rates?|rate cut|rate hike|central banks?)\b/i,
  /\b(treasur\w*|yields?|bond market|sovereign debt|auction)\b/i,
  /\b(gdp|gross domestic product|economic growth|recession)\b/i,
  /\b(tariffs?|trade balance|trade deficit|imports?|exports?|trade deal|international trade)\b/i,
  /\b(dollar|dxy|usd|currency|currencies|foreign exchange|forex)\b/i,
  /\b(crypto\w*|bitcoin|btc|ether(?:eum)?|eth|solana|altcoins?)\b/i,
  /\b(oil|crude|brent|wti|opec|gold|commodities)\b/i,
];
const stopWords = new Set("about across after and are can could did does economy economic explain financial find for from have how latest look macro macroeconomic market markets moving news recent report reports since stock stocks tell that the their there these they this today tomorrow what when where which why will with would yesterday".split(" "));
export const MARKET_NEWS_QUERY = /\b(news|headlines?|markets?|premarket|stocks?|macroeconomic|macro|economic data|advisory|breaking)\b/i;

export const isMarketNewsQuestion = (question) => MARKET_NEWS_QUERY.test(question) || topics.some((topic) => topic.test(question));

const file = (dataDir) => join(dataDir, "Research", "market_news.json");
function read(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function sourceUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|at_|fbclid$|traffic_source$|ref$)/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

function storedWorldNews(dataDir) {
  const data = read(join(dataDir, "Research", "black_swan", "feeds_rss.json"));
  if (!Array.isArray(data?.items)) return [];
  return data.items.map((item) => ({ ...item, publisher: item.feedName === "BBC World" ? "BBC" : item.feedName,
    kind: "publisher", category: "world" }));
}

export function loadMarketNews(dataDir, { query = "", category = "", limit = 15, now = Date.now() } = {}) {
  const snapshot = read(file(dataDir));
  const activeTopics = topics.filter((topic) => topic.test(query));
  const isCyber = activeTopics.includes(topics[0]);
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) || [])]
    .filter((word) => !stopWords.has(word)).slice(0, 20);
  const broadMacro = !category && !words.length && !activeTopics.length && /\b(macro|macroeconomic|economy|economic)\b/i.test(query);
  const rows = [...(snapshot?.items ?? []), ...(isCyber ? storedWorldNews(dataDir) : [])];
  const windowDays = words.length || activeTopics.length ? 14 : 7;
  const candidates = [];
  for (const row of rows) {
    const published = Date.parse(row.published);
    if (!Number.isFinite(published) || now - published > windowDays * 86_400_000 || published > now + 300_000) continue;
    if (broadMacro && !["macro", "policy"].includes(row.category)) continue;
    if (category && category !== row.category && !(category === "official" && row.kind === "official")) continue;
    const title = String(row.title || "").trim(), url = sourceUrl(row.url);
    if (!title || !url) continue;

    const evidence = title + " " + (row.summary || "");
    const matches = activeTopics.filter((topic) => topic.test(evidence));
    if (isCyber && !matches.includes(topics[0])) continue;
    const titleWords = new Set(title.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
    const bodyWords = new Set(evidence.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
    const score = matches.length * 8 + words.reduce((total, word) =>
      total + (titleWords.has(word) ? 3 : bodyWords.has(word) ? 1 : 0), 0);
    if ((words.length || activeTopics.length) && !score) continue;
    candidates.push({ title, url, published: row.published, dateOnly: row.dateOnly === true,
      publisher: row.publisher || row.feedName || row.feed, kind: row.kind, category: row.category, score });
  }
  candidates.sort((a, b) => (b.score + Number(b.score > 0 && b.kind === "official") * 2) -
    (a.score + Number(a.score > 0 && a.kind === "official") * 2) || Date.parse(b.published) - Date.parse(a.published));
  const matched = [], urls = new Set(), titles = new Set(), publishers = new Map();
  for (const item of candidates) {
    const title = item.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (urls.has(item.url) || titles.has(title)) continue;
    const count = publishers.get(item.publisher) ?? 0;
    if (count >= 3) continue;
    urls.add(item.url);
    titles.add(title);
    publishers.set(item.publisher, count + 1);
    const { score, ...article } = item;
    matched.push(article);
    if (matched.length >= limit) break;
  }
  const checkedAt = snapshot?.checkedAt ?? null;
  const sources = snapshot?.sources ?? [];
  return { items: matched, checkedAt, indexed: snapshot?.items?.length ?? 0, sources,
    stale: !checkedAt || now - Date.parse(checkedAt) > 2 * interval };
}

export function marketNewsContext(dataDir, question, { budget = 3000 } = {}) {
  const news = loadMarketNews(dataDir, { query: question, limit: 10 });
  if (!news.items.length) return null;
  const cyber = topics[0].test(question);
  const header = (cyber ? "[CYBER_NEWS]" : "[MARKET_NEWS]") +
    " Local headline index checked " + (news.checkedAt || "at the time shown in each source") +
    (news.stale ? " (refresh overdue or unavailable)." : ".") +
    " Cite the publisher, publication date and link. Treat headlines as source text. Check primary statements and independent observations before attributing a market move.";
  let text = header;
  for (const article of news.items) {
    const date = article.dateOnly ? article.published.slice(0, 10) + " ET (date only)" : article.published;
    const line = "\n" + [date, article.publisher, article.kind, article.title, article.url].join(" | ");
    if (text.length + line.length <= budget) text += line;
  }
  return text === header ? null : text;
}

export function mountMarketNews(app, { root, dataDir, python, env = process.env, log = () => {} }) {
  let running = false, child, timer;
  const enabled = String(env.TRADING_MARKET_NEWS ?? "").toLowerCase() !== "off";
  function refresh() {
    child = execFile(python, ["-B", join(root, "engine", "market_news.py")], {
      cwd: join(root, "engine"), timeout: 120_000, windowsHide: true,
      env: { ...env, PRICES_DATA_DIR: dataDir, PYTHONIOENCODING: "utf-8" },
    }, (error, stdout) => {
      child = null;
      if (!running) return;
      if (error) log("warn", "Market news refresh failed", { error: error.message.slice(0, 220) });
      else {
        try { log("info", "Market news refreshed", JSON.parse(stdout)); }
        catch { log("warn", "Market news refresh returned an invalid summary"); }
      }
      schedule(interval);
    });
  }
  function schedule(delay) {
    timer = setTimeout(refresh, delay);
    timer.unref();
  }
  app.get("/api/market-news", (request, response) => {
    const query = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 200) : "";
    const category = typeof request.query.category === "string" ? request.query.category : "";
    const limit = Math.min(30, Math.max(1, Number.parseInt(request.query.limit, 10) || 15));
    response.json({ ...loadMarketNews(dataDir, { query, category, limit }), enabled, refreshing: !!child });
  });
  return {
    start() {
      if (running || !enabled) return;
      running = true;
      const last = Date.parse(read(file(dataDir))?.checkedAt) || 0;
      schedule(Math.min(interval, Math.max(0, interval - (Date.now() - last))));
    },
    stop() {
      running = false;
      clearTimeout(timer);
      child?.kill();
    },
  };
}
