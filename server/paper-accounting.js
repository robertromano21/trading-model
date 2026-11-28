import { canonicalJson } from "./paper-evidence.js";

const quantityTolerance = 1e-8;
const cashMatches = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.005;

export function verifiedBook(book) {
  const { initialEquity, equity, cash, positions, fills, cashEvents, history } = book ?? {};
  if (!(initialEquity > 0) || !Number.isFinite(equity) || !Number.isFinite(cash) || !positions ||
      !Array.isArray(fills) || !Array.isArray(cashEvents) || !Array.isArray(history) || history.length < 2) return null;
  const equityPath = history.at(-1);
  if (equityPath?.date !== book.asOf || !Number.isFinite(equityPath?.equity) || !Number.isFinite(history[0]?.equity) || Math.abs(equityPath.equity - equity) >= .005 ||
      Math.abs(history[0].equity - initialEquity) >= .005 ||
      (!fills.length && !cashEvents.length && (Object.keys(positions).length || Math.abs(equity - initialEquity) >= .005))) return null;
  const reconciliation = reconcilePaperBook({ initialEquity, equity, cash, positions,
    fills: fills.map((fill) => ({ ticker: fill.ticker, quantity: fill.shares, effectivePrice: fill.fill_price,
      executionCost: Number.isFinite(fill.cost_bps) && Number.isFinite(fill.notional) ? Math.abs(fill.notional) * fill.cost_bps / 10000 : null })),
    cashEvents: cashEvents.map(({ reason, notional }) => Number.isFinite(notional) && reason === "tax_payment" ? -notional : notional) });
  return reconciliation && { ...book, ...reconciliation };
}

function calendarDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

// A replay may extend the ledger after the last verified close.
export function appendableForwardBook(book, { inception, initialEquity }, prior, maxDate) {
  if (!book || !calendarDate(book.asOf) || book.asOf < inception || book.asOf > maxDate ||
      book.initialEquity !== initialEquity || !verifiedBook(book) || book.history[0].date >= inception) return false;
  for (const key of ["history", "fills", "cashEvents"]) {
    const dateOf = (row) => key === "history" ? row.date : row.fill_date?.slice(0, 10);
    const entries = book[key];
    if (entries.some((row, i) => {
      const date = dateOf(row), previous = i && dateOf(entries[i - 1]);
      return !calendarDate(date) || date > book.asOf || ((i || key !== "history") && date < inception) ||
        (i && (key === "history" ? date <= previous : date < previous)) || (key === "history" && !Number.isFinite(row.equity));
    })) return false;
    if (prior && canonicalJson(entries.filter((row) => dateOf(row) <= prior.asOf)) !== canonicalJson(prior[key])) return false;
  }
  return true;
}

// Fills must be ordered oldest first. Effective prices incorporate the modeled execution costs.
export function reconcilePaperBook({ initialEquity, equity, cash, positions, fills, cashEvents }) {
  if (!Number.isFinite(initialEquity) || initialEquity <= 0 || !positions || typeof positions !== "object" || Array.isArray(positions) ||
      !Array.isArray(fills) || !Array.isArray(cashEvents)) return null;
  const lots = new Map();
  let replayCash = initialEquity, realized = 0, unrealized = 0, markedValue = 0, cashAdjustments = 0;
  let recordedExecutionCosts = 0, costsComplete = true;
  for (const fill of fills) {
    const { ticker, quantity, effectivePrice, executionCost } = fill ?? {};
    if (!ticker || !Number.isFinite(quantity) || Math.abs(quantity) <= 0 ||
        !Number.isFinite(effectivePrice) || effectivePrice <= 0) return null;
    const lot = lots.get(ticker) ?? { quantity: 0, basis: 0 };
    const next = lot.quantity + quantity;
    if (Math.sign(lot.quantity) === Math.sign(quantity) || lot.quantity === 0) {
      lot.basis = (lot.quantity * lot.basis + quantity * effectivePrice) / next;
    } else {
      const sold = Math.min(Math.abs(quantity), Math.abs(lot.quantity));
      realized += Math.sign(lot.quantity) * sold * (effectivePrice - lot.basis);
      if (Math.sign(next) === Math.sign(quantity)) lot.basis = effectivePrice;
    }
    replayCash -= quantity * effectivePrice;
    lot.quantity = next;
    if (Math.abs(next) <= quantityTolerance) lots.delete(ticker);
    else lots.set(ticker, lot);
    if (Number.isFinite(executionCost) && executionCost >= 0) recordedExecutionCosts += executionCost;
    else costsComplete = false;
  }
  for (const amount of cashEvents) {
    if (!Number.isFinite(amount)) return null;
    cashAdjustments += amount;
  }
  const marks = new Map();
  for (const [ticker, mark] of Object.entries(positions)) {
    const { shares, last, marketValue } = mark ?? {};
    const lot = lots.get(ticker);
    if (!Number.isFinite(shares) || !Number.isFinite(last) || last <= 0 ||
        Math.abs(shares - (lot?.quantity ?? 0)) > quantityTolerance || !cashMatches(shares * last, marketValue)) return null;
    marks.set(ticker, shares);
    markedValue += marketValue;
    if (lot) unrealized += shares * (last - lot.basis);
  }
  if ([...lots].some(([ticker, lot]) => Math.abs(lot.quantity - (marks.get(ticker) ?? 0)) > quantityTolerance) ||
      !cashMatches(replayCash + cashAdjustments, cash) || !cashMatches(cash + markedValue, equity) ||
      !cashMatches(initialEquity + realized + unrealized + cashAdjustments, equity)) return null;
  return { markedValue, realized, unrealized, cashAdjustments,
    recordedExecutionCosts: costsComplete ? recordedExecutionCosts : null, fillCount: fills.length,
    basisMethod: "Average effective fill cost" };
}
