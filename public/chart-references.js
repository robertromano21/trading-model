// Match named data series, plus validated symbols in text and explicitly labeled tables.
const market = new Map(Object.entries({ gold: "GLD", silver: "SLV", bitcoin: "BTC", ethereum: "ETH", solana: "SOL", "s&p 500": "SPY", nasdaq: "QQQ" }));
const coins = new Set(["BTC", "ETH", "SOL", "AVAX", "LINK", "XRP", "DOGE", "LTC"]);
const ambiguous = new Set(["AI", "AM", "PM", "AT", "ON", "OR", "IT", "ALL", "ARE", "FOR", "OUT", "OPEN", "LOW", "HIGH", "BUY", "SELL", "HOLD", "DATA", "US", "UK", "ET", "SA", "OK", "NEW", "REAL", "NEWS", "LIVE", "RUN", "FAST", "CASH", "API"]);
const technical = new Map(Object.entries({ rsi: "rsi", "rsi 14": "rsi", "rsi14": "rsi", "rsi 2": "rsi2", "rsi2": "rsi2", adx: "adx", "adx 14": "adx", "adx14": "adx", macd: "macd", atr: "atr", "atr 14": "atr", atr14: "atr", vwap: "vwap", "relative strength vs spy": "rs", "bollinger bands": "bb20", "z-score": "z" }));
for (const ma of ["sma", "ema"]) for (const n of [20, 50, 100, 200]) for (const label of [`${ma}${n}`, `${ma} ${n}`, `${n}-day ${ma}`]) technical.set(label, `${ma}${n}`);
const escapePattern = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const chart = (symbol, indicator) => `/ticker.html?symbol=${encodeURIComponent(symbol)}${coins.has(symbol) ? "&asset=crypto" : ""}${indicator ? `&indicator=${indicator}` : ""}`;
const macroChart = (id) => `/indicator.html?id=${encodeURIComponent(id)}`;

fetch("/api/chart-references").then(async (result) => {
  if (!result.ok) return;
  const { symbols, series } = await result.json();
  const validate = new Set([...symbols, ...coins]);
  const macro = new Map(series.flatMap((x) => [x.id, x.label, ...x.aliases].map((name) => [name.toLowerCase(), x.id])));
  const literals = [...macro.keys(), ...market.keys(), ...technical.keys()].sort((a, b) => b.length - a.length).map(escapePattern);
  const expression = new RegExp(`(?<!\\w)(${literals.join("|")}|\\$?[A-Z](?:[A-Z0-9.\\-]{0,10}[A-Z0-9])?)(?!\\w|[.\\-][A-Z0-9])`, "gi");
  const excluded = "a, button, label[for], summary, select, option, input, textarea, canvas, svg, pre, script, style, .suite-nav, .indicator-view, [data-no-chart-links]";
  function explicitSymbol(node) {
    const cell = node.closest("td");
    if (!cell) return false;
    const header = cell.closest("table")?.tHead?.rows[0]?.cells[cell.cellIndex]?.textContent?.trim();
    return /^(ticker|symbol|coin|etf|target|asset)s?$/i.test(header || "");
  }
  function relatedSymbol(node) {
    const explicit = node.closest("[data-symbol], [data-ticker]");
    const current = new URLSearchParams(location.search).get("symbol");
    const row = node.closest("tr");
    const first = row?.cells[0]?.textContent.trim();
    return explicit?.dataset.symbol || explicit?.dataset.ticker || (validate.has(first) ? first : current) || "SPY";
  }
  function annotate(root) {
    if (!root || !root.isConnected || root.nodeType === 1 && root.closest(excluded)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = root.nodeType === 3 ? [root] : [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const parent = node.parentElement;
      if (!parent || parent.closest(excluded) || !node.nodeValue?.trim()) continue;
      const text = node.nodeValue;
      const fragment = document.createDocumentFragment();
      let from = 0;
      for (const match of text.matchAll(expression)) {
        const raw = match[0], lower = raw.toLowerCase(), symbol = raw.replace(/^\$/, "");
        const plainUnit = /^dollars?$/i.test(raw) && /\d\s*$/.test(text.slice(0, match.index));
        const href = !plainUnit && macro.has(lower) ? macroChart(macro.get(lower)) : market.has(lower) ? chart(market.get(lower))
          : technical.has(lower) ? chart(relatedSymbol(parent), technical.get(lower))
          : /^[A-Z][A-Z0-9.\-]+$/.test(symbol) && validate.has(symbol) && (!ambiguous.has(symbol) || raw.startsWith("$") || explicitSymbol(parent))
            ? chart(symbol) : explicitSymbol(parent) && validate.has(symbol) ? chart(symbol) : null;
        if (!href) continue;
        const link = document.createElement("a");
        link.className = "chart-reference";
        link.href = href;
        link.textContent = raw;
        link.title = `Open ${raw} chart`;
        fragment.append(text.slice(from, match.index), link);
        from = match.index + raw.length;
      }
      if (from) {
        fragment.append(text.slice(from));
        node.replaceWith(fragment);
      }
    }
  }
  annotate(document.body);
  const observer = new MutationObserver((updates) => {
    for (const update of updates) {
      if (update.type === "characterData") annotate(update.target);
      else for (const node of update.addedNodes) annotate(node);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}).catch(() => {});
