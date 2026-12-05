import { CRYPTO_UNIVERSE } from "../crypto-chart.js";

export function isBottomQuestion(question) {
  const text = String(question || "").replace(/\bbottom line\b/gi, "");
  return /\b(?:bottom(?:ing|ed|s)?|capitulat(?:ion|ed|ing)|price floor|support zone|support levels?)\b/i.test(text);
}

export function bottomToolCall(question, knownTickers = [], defaultAsset) {
  if (!isBottomQuestion(question)) return null;
  const text = String(question).toUpperCase();
  const tokens = new Set(text.replace(/\/(?:M)?(?:BTC|ETH)\b/g, "").match(/[A-Z0-9]+(?:[.-][A-Z0-9]+)*/g) || []);
  const futures = [...new Set([...text.matchAll(/\/(?:M)?(BTC|ETH)\b/g)].map((match) => match[1] + "-FUT"))];
  const listed = /\b(?:GRAYSCALE|ETF|ETP|LISTED SECURITY)\b/.test(text);
  const coins = CRYPTO_UNIVERSE.filter(({ symbol, aliases }) =>
    [symbol, ...aliases].some((alias) => tokens.has(alias))).map(({ symbol }) => symbol);
  const known = knownTickers.filter((symbol) => !futures.includes(symbol + "-FUT") || coins.includes(symbol));
  const tickers = [...new Set([...futures, ...known, ...coins])].slice(0, 4);
  const useListed = !futures.length && (listed || defaultAsset === "listed" && !coins.length);
  if (!tickers.length) return null;
  const end = (text.match(/\b\d{4}-\d{2}-\d{2}\b/) || [])[0];
  return { tool: "BOTTOM_SIGNAL", method: "DEFAULT", tickers,
    ...(end && { end }), options: useListed ? [{ name: "asset", value: "listed" }] : [],
    purpose: "Evaluate downside pressure, support and rebound evidence from completed bars." };
}

