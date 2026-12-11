"""Evaluate fixed ETF breadth and pullback rules against matched, cash-funded controls."""
import argparse
import os
from pathlib import Path

import numpy as np
import pandas as pd

from cross_market_snapshot import DEFAULT_OUT, sha, write_json
from cross_market_study import END, FIRST_TEST, HORIZONS, simulate, stats, study_inputs


EQUITY = ["SPY", "QQQ", "IWM"]
DEFENSE = ["IEF", "GLD"]
GLOBAL = ["SPY","IWM","EFA","EEM","IEF","TLT","GLD","USO","UUP"]
PLAN = {
    "version": 1, "end": END, "testFrom": FIRST_TEST, "capital": 10000,
    "equity": EQUITY, "defense": DEFENSE, "trendSessions": 200, "pullbackSessions": 5,
    "entryWeight": .25, "maxGross": .75, "rebalance": "next available weekly opening auction",
    "families": {
        "breadth-to-cash": "When two of the three equity indices exceed their trailing 200-session mean, hold each confirming equity ETF at 25%. Otherwise keep cash.",
        "breadth-to-defense": "Same equity rule. In a weak breadth regime put 25% into each of IEF and GLD above its own 200-session mean.",
        "trend-pullback": "In each equity ETF above its own 200-session mean, buy a five-session decline of at least 2%. Release the allocation when either condition ends.",
        "institutional-multispeed-trend": "Average the signs of 1, 3 and 12 completed month returns across nine ETF proxies. Apply the positive fraction to each inverse-volatility sleeve and leave the rest in cash.",
        "institutional-global-momentum": "Rank nine ETFs by the mean of 1, 3, 6 and 12 completed month returns. Allocate 25% to each of the top third above its own ten-month average, leaving other sleeves in cash.",
    },
    "institutionalUniverse": GLOBAL,
    "sources": {
        "institutional-multispeed-trend": ["https://www.aqr.com/-/media/AQR/Documents/Insights/Journal-Article/Demystifying-Managed-Futures.pdf",
            "https://www.man.com/insights/need-for-speed-trend-following"],
        "institutional-global-momentum": ["https://www.cambriafunds.com/gmom-investment-case",
            "https://mebfaber.com/wp-content/uploads/2016/05/SSRN-id962461.pdf"],
    },
    "institutionalAdaptations": "Monthly, unlevered listed ETF proxies, local distributions where available, zero interest on idle cash, 75% maximum target gross. Public method approximations. No futures shorts, financing or proprietary fund weights.",
    "controls": ["equity-basket", "balanced", "cash"],
    "statistic": "Paired daily log return with 21-session circular blocks and familywise lower bound",
}


def run(out):
    write_json(out/"alternatives-plan.json", PLAN)
    os.environ["PRICES_DATA_DIR"] = str(out/"snapshot")
    market, legacy = study_inputs(out)
    close = pd.DataFrame(market.close, index=market.dates, columns=market.names)
    above = close > close.rolling(200).mean()
    breadth = above[EQUITY].sum(axis=1) >= 2
    blank = pd.DataFrame(0., index=close.index, columns=close.columns)
    equity = blank.copy()
    equity[EQUITY] = .25
    cash_rule = blank.copy()
    cash_rule[EQUITY] = above[EQUITY].mul(breadth, axis=0) * .25
    defense_rule = cash_rule.copy()
    defense_rule[DEFENSE] = above[DEFENSE].mul(~breadth, axis=0) * .25
    pullback = blank.copy()
    pullback[EQUITY] = (above[EQUITY] & (close[EQUITY] / close[EQUITY].shift(5) <= .98)) * .25
    weights = {"equity-basket": equity, "balanced": legacy["balanced"], "cash": blank,
               "breadth-to-cash": cash_rule, "breadth-to-defense": defense_rule, "trend-pullback": pullback}
    # Put each month-end signal on the last observed session of its own month.
    # The simulator consumes only the preceding date's weights at the next opening.
    returns = (close + pd.DataFrame(market.div, index=close.index, columns=close.columns))/close.shift()-1
    index = (1+returns[GLOBAL]).cumprod()
    monthly = index.groupby(index.index.to_period("M")).tail(1)
    changes = {n: monthly/monthly.shift(n)-1 for n in (1,3,6,12)}
    sizing = 1/returns[GLOBAL].rolling(63).std().reindex(monthly.index).replace(0, np.nan)
    sizing = sizing.div(sizing.sum(axis=1),axis=0).mul(.75).clip(upper=.25)
    sign = sum(np.sign(changes[n]) for n in (1,3,12))/3
    ranking = (sum(changes.values())/4).rank(axis=1, ascending=False, method="first")
    monthly_weights = {
        "institutional-multispeed-trend": sizing * sign.clip(lower=0),
        "institutional-global-momentum": ((ranking<=3) & (monthly>monthly.rolling(10).mean()))*.25,
        "monthly-risk-sized": sizing,
        "monthly-ranking-only": (ranking<=3)*.25,
        "monthly-trend-only": (monthly>monthly.rolling(10).mean())*(.75/len(GLOBAL)),
        "monthly-global-basket": pd.DataFrame(.75/len(GLOBAL), index=monthly.index,columns=GLOBAL),
    }
    for name, w in monthly_weights.items():
        weights[name] = w.reindex(index=close.index,method="ffill").reindex(columns=close.columns,fill_value=0)
    weights["monthly-balanced"] = legacy["balanced"]
    books = {k: [simulate(market,w,scale,"monthly" if k in monthly_weights or k=="monthly-balanced" else "weekly")
                 for scale in (1,2)] for k,w in weights.items()}
    results = {}
    for name, (full, stress) in books.items():
        base = full[full.index.year >= FIRST_TEST]
        stressed = stress.loc[base.index]
        metrics = {str(h): stats(base,h) for h in HORIZONS}
        folds = {str(y): stats(f,1)["periodReturn"] for y,f in base.groupby(base.index.year)}
        result = {"history": stats(full,1), "test": metrics, "doubleCost": stats(stressed,1),
                  "foldReturns": folds, "first": str(base.index[0].date()), "last": str(base.index[-1].date()),
                  "positiveDays": int((base.r > 0).sum()), "negativeDays": int((base.r < 0).sum()),
                  "flatDays": int((base.r == 0).sum()), "promotion": False}
        if name in PLAN["families"]:
            controls = list(PLAN["controls"])
            if name.startswith("institutional-"):
                controls = ["monthly-global-basket", "monthly-balanced", "cash"]
                if name == "institutional-multispeed-trend":
                    controls.append("monthly-risk-sized")
                else:
                    controls += ["monthly-ranking-only","monthly-trend-only"]
            if name == "breadth-to-defense":
                controls.append("breadth-to-cash")
            paired = {}
            for control in controls:
                ref, costly = (b.loc[base.index] for b in books[control])
                diff = (np.log1p(base.r) - np.log1p(ref.r)).to_numpy()
                length = 21
                sums = np.convolve(np.r_[diff, diff[:length-1]], np.ones(length), mode="valid")[:len(diff)]
                rng = np.random.default_rng(7891)
                daily = sums[rng.integers(len(sums),size=(20000,int(np.ceil(len(diff)/length))))].mean(axis=1)/length
                paired[control] = {"netLift": metrics["1"]["periodReturn"] - stats(ref,1)["periodReturn"],
                    "doubleCostLift": result["doubleCost"]["periodReturn"] - stats(costly,1)["periodReturn"],
                    "lowerDailyLogLift": float(np.quantile(daily,.05/19))}
            result["comparisons"] = paired
            result["strongestControl"] = min(paired,key=lambda k: paired[k]["netLift"])
        results[name] = result
    write_json(out/"alternatives.json", {"plan": PLAN, "results": results, "implementationSha256": sha(Path(__file__)),
               "unseenHoldout": None, "interpretation": "Fixed-rule development diagnostics. Shared opening fills, capital, cost function, position caps and dates. Past price regimes and the development period have previously been examined."})
    for name in PLAN["families"]:
        r = results[name]
        print(name, r["test"]["1"]["periodReturn"], r["strongestControl"], r["comparisons"][r["strongestControl"]])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(parser.parse_args().out.resolve())
