"""Replay one fixed stock trend strategy with cash reserve and profit trims independently varied."""

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from market_data import load_panel
from paper_cash import CASH_FRACTION, StockPaperPolicy
from report_provenance import frame_version, provenance
from swarm import INITIAL_EQUITY, TSMOM_SWING, perf, simulate_swing

SYMBOLS = ("SPY", "QQQ", "IWM", "TLT")


def study(panel, start, end):
    variants = {}
    for name, reserve, trims in [
        ("baseline", 0.0, False), ("reserve", CASH_FRACTION, False),
        ("trim", 0.0, True), ("reserve_and_trim", CASH_FRACTION, True),
    ]:
        policy = StockPaperPolicy(start, reserve, trims)
        result, _, _ = simulate_swing(panel, TSMOM_SWING, start, use_tax=False, end=end, paper_policy=policy)
        if len(result.equity) < 2:
            raise ValueError("At least two dated equity observations are required.")
        sources = result.equity.shift(fill_value=INITIAL_EQUITY)
        variants[name] = {"policy": asdict(policy), **perf(result.returns),
                          "closingEquity": float(result.equity.iloc[-1]),
                          "averageGrossExposure": float(result.gross_exposure.mean()),
                          "totalTurnover": float(result.turnover.sum()),
                          "executionCostsUsd": float((result.costs * sources).sum()),
                          "fills": int(result.decisions["status"].isin(["filled", "written_off"]).sum()),
                          "profitTakingFills": int(result.decisions["reason"].eq("profit_take").sum())}
    base, reserve, trim, both = (variants[key]["totalReturn"] for key in variants)
    fields = {name: getattr(panel, name) for name in ("open", "close", "high", "low", "volume", "dividends", "masked_returns")
              if getattr(panel, name, None) is not None}
    return {"schemaVersion": 1, "phase": "retrospective", "symbols": list(panel.close.columns),
            "start": start, "end": end, "startingEquity": INITIAL_EQUITY,
            "selection": "Fixed TSMOM baseline and four preset variants. All share the same sample.",
            "strategy": TSMOM_SWING, "assumptions": "Next-open rebalances, modeled limit trims, stock execution costs, no simulated taxes.",
            "benchmark": {"label": "Policy-free stock trend baseline", "totalReturn": base},
            "provenance": provenance(("cash_policy_study.py", "swarm.py", "market_data.py", "portfolio_sim.py", "paper_cash.py", "costs.py"),
                                     frame_version(fields), "Indexed values in the selected stock price panel"),
            "effects": {"reserveOnly": reserve - base, "trimOnly": trim - base,
                        "joint": both - base, "interaction": both - reserve - trim + base},
            "variants": variants}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", required=True)
    parser.add_argument("--end", required=True)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    panel = load_panel(start="2018-01-01", end=args.end, tickers=list(SYMBOLS), min_avg_dollar_volume=0, min_avg_price=0)
    report = study(panel, args.start, args.end)
    output = json.dumps(report, indent=2, default=str, allow_nan=False)
    if args.output:
        args.output.write_text(output + "\n", encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
