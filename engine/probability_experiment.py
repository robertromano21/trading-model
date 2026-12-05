"""Replay a draft with and without a probability filter on the same dated price window."""

import hashlib
import io

import pandas as pd

import prob_model as pm
import quant_tools as qt


def compare_filter(args):
    import research as research
    from costs import CostModel
    from metrics import summarize
    from portfolio_sim import simulate

    threshold = qt._num(args, "probability_threshold", 0.60, 0.50, 0.95)
    family = qt._choice(args, "family", "combined", {"tsmom", "meanrev", "combined"})
    panel, _ = qt._panel_for_family(family, args)
    if len(panel.dates) <= research.WARMUP:
        qt.bad("Insufficient warm-up history for the probability comparison.")
    strategy = research.make_strategy(family, qt._strategy_params(family, args.get("params")))
    weights = strategy.target_weights(panel)
    selected = qt._tickers(args, required=False, maximum=600)
    if selected:
        weights.loc[:, ~weights.columns.isin(selected)] = 0
    if args.get("allocations"):
        allocations = pd.Series(args["allocations"]).reindex(weights.columns).fillna(0)
        weights = weights.gt(0).mul(allocations, axis=1)
    eligible = weights.columns[weights.gt(0).any(axis=0)]
    tape_path = pm.MODEL_DIR / "oos_proba.csv"
    if not tape_path.is_file():
        raise qt.ToolError("NO_DATA", "The walk-forward probability tape is unavailable.")
    tape_bytes = tape_path.read_bytes()
    target = "ret_20_0p0"
    tape = pd.read_csv(io.BytesIO(tape_bytes), parse_dates=["date"])
    if target not in tape:
        raise qt.ToolError("NO_DATA", "The walk-forward tape has no 20-session return probability.")
    tape = tape[tape.ticker.isin(eligible) & tape.date.isin(panel.dates)]
    probabilities = tape.pivot(index="date", columns="ticker", values=target).reindex_like(weights)
    evaluation = pd.Timestamp(args.get("evaluation_start") or panel.dates[research.WARMUP])
    covered = probabilities.loc[evaluation:].dropna(how="all")
    if covered.empty:
        raise qt.ToolError("NO_DATA", "No out-of-sample probability observations overlap the draft's positions and dates.")
    first, last = covered.index[[0, -1]]
    seed = panel.dates[panel.dates < first][-1]
    panel = panel.upto(last)
    stops = strategy.stops(panel)
    options = dict(sleeve_of=getattr(strategy, "sleeve_of", None), start=seed,
                   initial_equity=qt._num(args, "initial_equity", 10000, 1000, 1e6),
                   whole_shares=True, cost_model=CostModel.for_broker("schwab"))

    def result(target_weights):
        comparable = target_weights.loc[:last].copy()
        comparable.loc[seed] = 0.0
        replay = simulate(panel, comparable, stops, **options)
        summary = summarize(replay, first)
        return {key: summary["performance"].get(key) for key in ("totalReturn", "sharpe", "maxDrawdown")}

    positive = weights.loc[first:last].gt(0)
    known = probabilities.loc[first:last].notna()
    return {"start": str(first.date()), "end": str(last.date()), "threshold": threshold, "target": target,
            "source": "Saved walk-forward out-of-sample probability tape", "tapeSha256": hashlib.sha256(tape_bytes).hexdigest(),
            "coveredSignals": int((known & positive).sum().sum()), "totalSignals": int(positive.sum().sum()),
            "baseline": result(weights), "filtered": result(weights.where(probabilities.ge(threshold), 0.0))}


if __name__ == "__main__":
    qt.OPS["compare_filter"] = compare_filter
    raise SystemExit(qt.main())

