const normal = (value) => String(value ?? "").toLowerCase().replace(/^\$/, "").replace(/[^a-z0-9]+/g, " ").trim();

export function findCharts(query, { symbols = [], series = [], coins = [] } = {}) {
  const q = normal(query);
  if (!q) return [];
  const words = q.split(" ");
  const score = (values) => Math.max(0, ...values.map((v) => {
    const text = normal(v);
    if (text === q) return 100;
    if (text.startsWith(q)) return 75;
    if (words.every((word) => text.split(" ").some((part) => part.startsWith(word)))) return 55;
    return 0;
  }));
  const matches = [];
  for (const { id, label, aliases = [], popularity = 0 } of series) {
    const rank = score([id, label, ...aliases]);
    if (rank) matches.push({ kind: "macro", symbol: id, name: label, detail: id === "DXY" ? "Local macro proxy" : "FRED",
      href: "/indicator.html?id=" + encodeURIComponent(id), rank: rank + Math.min(3, popularity / 35) });
  }
  for (const { symbol, name, aliases = [] } of coins) {
    const rank = score([symbol, name, ...aliases]);
    if (rank) matches.push({ kind: "crypto", symbol, name, detail: "Crypto · Coinbase",
      href: "/ticker.html?asset=crypto&symbol=" + encodeURIComponent(symbol), rank: rank + 5 });
  }
  const ticker = String(query).trim().toUpperCase().replace(/^\$/, "");
  if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(ticker)) {
    const prefix = symbols.filter((symbol) => symbol.startsWith(ticker)).slice(0, 8);
    for (const symbol of prefix) {
      matches.push({ kind: "stock", symbol, name: "Stock / ETF", detail: "Local market data",
        href: "/ticker.html?symbol=" + encodeURIComponent(symbol), rank: symbol === ticker ? 102 : 70 });
    }
  }
  return matches.sort((a, b) => b.rank - a.rank || a.symbol.localeCompare(b.symbol)).slice(0, 10);
}

let catalog, catalogExpires = 0;
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("Chart lookup is unavailable.");
  return response.json();
}
function loadCatalog() {
  if (!catalog || Date.now() > catalogExpires) {
    catalogExpires = Date.now() + 60_000;
    catalog = Promise.all([json("/api/chart-references", { cache: "no-cache" }), json("/api/crypto/universe").catch(() => ({ coins: [] }))])
      .then(([refs, crypto]) => ({ ...refs, ...crypto })).catch((error) => { catalog = null; throw error; });
  }
  return catalog;
}

export function mountChartSearch(form, { onSelect, accepts = () => true, allowRemote = false } = {}) {
  const input = form.querySelector("input");
  const menu = document.createElement("div");
  const status = document.createElement("div");
  menu.className = "chart-picker-menu";
  menu.id = input.id + "-results";
  menu.hidden = true;
  status.className = "chart-picker-status";
  status.setAttribute("role", "status");
  input.setAttribute("aria-controls", menu.id);
  input.setAttribute("aria-expanded", "false");
  form.append(menu, status);
  let timer, version = 0;
  function close() {
    version++;
    clearTimeout(timer);
    menu.hidden = true;
    menu.replaceChildren();
    input.setAttribute("aria-expanded", "false");
  }
  function show(matches, focus) {
    menu.replaceChildren(...matches.map((match) => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "chart-picker-option is-" + match.kind;
      for (const [className, text] of [["cp-symbol", match.symbol], ["cp-name", match.name], ["cp-detail", match.detail]]) {
        const span = document.createElement("span");
        span.className = className;
        span.textContent = text;
        option.append(span);
      }
      option.addEventListener("click", () => { close(); onSelect(match); });
      return option;
    }));
    menu.hidden = !matches.length;
    input.setAttribute("aria-expanded", String(!menu.hidden));
    if (focus) menu.querySelector("button")?.focus();
  }
  async function lookup(submit, request) {
    const query = input.value.trim();
    try {
      let matches = await loadCatalog().then((data) => findCharts(query, data).filter(accepts));
      if (submit && allowRemote && !matches.length && /^\$?[a-z][a-z0-9.\-]{0,9}$/i.test(query)) {
        matches = (await json("/api/symbols/lookup?remote=1&q=" + encodeURIComponent(query))).matches;
      }
      if (request !== version) return;
      if (submit && matches.length === 1) { close(); onSelect(matches[0]); }
      else if (matches.length) show(matches, submit);
      else status.textContent = "No matching charts.";
    } catch (error) {
      if (request === version) status.textContent = error.message;
    }
  }
  input.addEventListener("input", () => {
    close();
    status.textContent = "";
    if (input.value.trim().length < 2) return;
    const request = version;
    timer = setTimeout(() => void lookup(false, request), 180);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    close();
    status.textContent = "";
    if (input.value.trim()) void lookup(true, version);
  });
  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { close(); input.focus(); return; }
    if (menu.hidden || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const options = [...menu.querySelectorAll("button")];
    if (!options.length) return;
    event.preventDefault();
    const i = options.indexOf(document.activeElement);
    options[event.key === "ArrowDown" ? (i + 1) % options.length : (i <= 0 ? options.length - 1 : i - 1)].focus();
  });
  form.addEventListener("focusout", (event) => { if (event.relatedTarget && !form.contains(event.relatedTarget)) close(); });
  document.addEventListener("pointerdown", (event) => { if (!form.contains(event.target)) close(); });
}
