const pending = new Map();

export function briefAnswer(value) {
  return value?.target && value.reply?.kind === "answer" ? value.reply : value;
}

// Earlier chart/model follow-ups stored the response wrapper as a question-only entry.
export function echoedBriefRequest(entry) {
  const v = entry?.v;
  if (entry?.type !== "analyst" || !/^p:[0-9a-f-]{36}$/.test(entry.id || "") ||
      v?.kind !== "answer" || v.answer || !v.prompt || v.prompt !== v.text) return null;
  return { id: entry.id, requestId: entry.id.slice(2), text: v.prompt, ts: entry.ts };
}

export function briefKey(target) {
  if (target.kind === "macro") return "macro-" + target.id;
  return target.kind === "ticker" ? `${target.asset === "crypto" ? "crypto" : "ticker"}-${target.symbol}` : `model-${target.family}-${target.id}`;
}

export async function fetchBrief(target, question, history) {
  const r = await fetch("/api/ai/brief", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...target, question, history }) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

function toDock(method, data) {
  const call = () => window.TradingAnalystChat?.[method]?.(data);
  if (window.TradingAnalystChat) call();
  else window.addEventListener("trading-analyst-ready", call, { once: true });
}

export function mountBrief(root, target, title) {
  const message = document.createElement("div");
  message.className = "brief-copy";
  message.setAttribute("role", "status");
  const details = document.createElement("small");
  details.className = "muted";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry analyst review";
  retry.hidden = true;
  root.replaceChildren(message, details, retry);
  const selection = { target, title, key: briefKey(target) };
  async function run() {
    message.textContent = target.kind === "model" ? "Reviewing the strategy and its recorded results…" : `Reviewing ${title}…`;
    details.textContent = "";
    retry.hidden = true;
    toDock("openBrief", selection);
    const key = selection.key;
    let job = pending.get(key);
    if (!job) {
      job = fetchBrief(target).finally(() => pending.delete(key));
      pending.set(key, job);
    }
    try {
      const result = await job;
      const { reply } = result;
      message.textContent = reply.answer || "The analyst returned no text.";
      const marketDate = reply.dataAsOf?.[0]?.lastBar;
      const observation = reply.dataAsOf?.[0]?.observation;
      details.textContent = [reply.source === "FALLBACK" ? "Local data summary" : reply.model, marketDate && `Price data through ${marketDate}`,
        observation && `Latest observation ${observation}`]
        .filter(Boolean).join(" · ");
      retry.hidden = reply.source !== "FALLBACK";
      toDock("recordBrief", { ...result, ...selection });
    } catch (error) {
      message.textContent = `Analyst review unavailable. ${error.message}`;
      retry.hidden = false;
    }
  }
  retry.addEventListener("click", run);
  void run();
}
