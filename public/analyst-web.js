// Public lookup intent is shared by the command router and the dock.
const publicSource = /\b(?:news|headlines?|press releases?|statements?|announcements?|advisory|advisories|filings?|transcripts?|sources?|articles?|website|reports?)\b/i;
const lookup = /\b(?:find|look\s+up|search(?:\s+for)?|verify|fact.check|cite|track\s+down|link\s+to|what\s+did|where\s+(?:is|can)|latest|recent|today)\b/i;
const agencyClaim = /\b(?:did|what did|has|when did)\s+(?:the\s+)?(?:NSA|CISA|SEC|BLS|BEA|Federal Reserve|Treasury)\b.{0,80}\b(?:urge|say|announce|publish|release|warn|issue|recommend|report)\b/i;
const privateContext = /\b(?:my|our)\s+(?:accounts?|portfolio|positions|holdings|trades|strateg(?:y|ies)|backtests?|logs?|files?)\b|\b(?:paper\s+account|paper\s+trad(?:e|ing)|backtest|leaderboard|strategy\s+lab|black.swan\s+(?:indicator|status))\b|(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)\b|[a-z]:\\/i;

export function webSearchQuery(text) {
  const clean = String(text ?? "").trim();
  const explicit = /^\/web(?:\s+([\s\S]*))?$/i.exec(clean);
  if (explicit) return explicit[1]?.trim() || "";
  // Keep ordinary ticker questions and local account requests on the existing analyst path.
  if (clean.startsWith("/") || privateContext.test(clean)) return null;
  if (/\b(?:search|browse)\s+(?:the\s+)?(?:web|internet)\b|\blook\s+(?:it\s+)?up\s+online\b/i.test(clean)) return clean;
  return agencyClaim.test(clean) || (lookup.test(clean) && publicSource.test(clean)) ? clean : null;
}

export function citationLinks(citations, escapeHtml) {
  const links = new Map();
  const items = (citations || []).map((citation) => {
    const { source, url, reference, asOf, detail } = citation;
    if (/^https?:\/\//i.test(url || "") && Number.isInteger(reference) && reference > 0) {
      const open = '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer" title="' + escapeHtml(source) + '">';
      links.set(String(reference), open + "[" + reference + "]</a>");
      return "<li>" + open + "[" + reference + "] " + escapeHtml(source) + "</a> (" + escapeHtml(detail) + ")</li>";
    }
    return "<li>" + escapeHtml(source) + (asOf ? " (" + escapeHtml(asOf) + ")" : "") + ": " + escapeHtml(detail) + "</li>";
  }).join("");
  return {
    inline: (html) => links.size ? html.replace(/【(\d+)】/g, (marker, ref) => links.get(ref) || marker) : html,
    items,
  };
}

