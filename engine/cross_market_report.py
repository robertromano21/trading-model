"""Build a local research report and paper eligibility artifacts from completed experiments."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

from cross_market_snapshot import DEFAULT_OUT, ROOT, readonly, sha, write_json


MATRIX = [
    ("Stocks and ETFs including bond, commodity and FX funds", "US regular", "Daily opening-auction models and partial five-minute/quote replays", "Baseline active where configured. Versioned cohorts require fresh typed quotes and depth.", "Monthly grid summaries cannot establish intraday fills."),
    ("Stocks and ETFs", "US pre-market / after-hours", "Partial bar and quote archive", "Existing calendar windows with session breaks, early closes and spread gates", "No return advantage independently validated for either session."),
    ("23-hour equities", "Overnight exchange session", "No certified symbol-by-date venue and executable quote replay", "Observe only where available. New orders disabled.", "Historical overnight eligibility, limit-order matching, depth, breaks and next-session carry P&L are missing."),
    ("Spot crypto", "24/7, UTC candles", "Dated Coinbase bars. Mixed portfolios sampled on US equity accounting dates.", "Cash-funded fractional spot. Strict candidates require live two-sided level-one book and sizes.", "No complete historical level-one tape for the quote-ranked adapter."),
    ("Funded inverse ETFs", "Supported listed sessions", "Actual daily SH/SPY and PSQ/QQQ histories", "Can buy the fund with fresh evidence and a qualifying artifact", "No matched five-minute inverse series for the intraday shock study."),
    ("Listed options and defined-risk spreads", "Regular, eligible option hours", "Observed-chain feasibility and separately identified modeled overlays", "Dedicated options paper book remains available. Cross-market order admission withheld.", "Sparse sequential package quotes and missing legacy leg times, sizes, multipliers and deliverable details."),
    ("0DTE and extended options", "Contract-specific", "No complete decision, package fill and settlement sequence", "Blocked", "Missing intraday chain sequence, closing auction and settlement evidence."),
    ("Direct bonds", "Venue-specific", "Treasury series and tradable bond ETF proxies", "Blocked for direct bonds", "Missing CUSIP quotes, accrued interest, coupon schedule and settlement ledger."),
    ("Futures and FX forwards", "Exchange sessions and breaks", "ETF proxies and market indicators only", "Blocked", "Missing dated tradable contracts, rolls, margin, variation settlement and executable quotes."),
    ("Direct FX and borrowed short stock", "Venue and borrow-specific", "Directional proxy and exposure-reduction studies", "Blocked", "Missing two-currency cash accounting, financing, dated locates and borrow rates."),
]


def report(out):
    def load(name):
        return json.loads((out/name).read_text(encoding="utf-8"))
    catalog=load("catalog.json")
    inputs=load("verified-inputs.json")
    coverage=load("coverage.json")
    wf=load("walk-forward.json")
    alts=load("alternatives.json")
    select=load("catalog-selection.json")
    direct=load("directional.json")
    options=load("option-comparisons.json")
    intra=load("intraday-discovery.json")
    runtime=load("runtime.json")
    snap=load("snapshot.json")
    replays=[json.loads(f.read_text()) for f in (out/("replays-"+sys.version.split()[0])).glob("*.json")]
    if not replays:
        raise ValueError("Native replay sample missing for this Python runtime")
    if any(v["promotion"] for v in wf["results"].values()) or any(v.get("promotion") for v in alts["results"].values()):
        raise ValueError("A candidate requires an explicit forward adapter and parity review")
    write_json(out/"forward-policies.json",{"version":1,"policies":[]})
    write_json(out/"instrument-sessions.json",[dict(zip(("instrument","session","replay","forwardPaper","blocker"),r)) for r in MATRIX])
    checkpoint={}
    if (out/"long-grid.sqlite3").exists():
        db=readonly(out/"long-grid.sqlite3")
        checkpoint=dict(db.execute("select state,count(*) from runs group by state"))
        db.close()
    files=sorted({*ROOT.glob("engine/cross_market_*.py"),*ROOT.glob("server/*cross-market*.mjs"),
                  *ROOT.glob("server/dynamic-paper*.js"),ROOT/"server/crypto-chart.js",ROOT/"server/workbench.js",
                  ROOT/"server/server.js",ROOT/"server/strategy-search.js",ROOT/"engine/options_data.py",
                  ROOT/"public/paper-leaderboard.js",ROOT/"engine/test_cross_market.py",ROOT/"server/dynamic-paper.test.mjs",
                  ROOT/"engine/condition_journal.py",ROOT/"server/strategy-condition-history.js",ROOT/"server/ai/quant.js",
                  ROOT/"server/ai/actionRegistry.js",ROOT/"server/strategy-search.test.mjs",ROOT/"server/verify-paper-history.mjs",
                  ROOT/"run-cross-market.ps1",ROOT/"test-baseline.ps1"})
    write_json(out/"code-fingerprints.json",{"base":subprocess.check_output(["git","-C",str(ROOT),"rev-parse","HEAD"],text=True).strip(),
        "files":{f.relative_to(ROOT).as_posix():sha(f) for f in files},"inputs":{k:v.get("sha256") for k,v in snap.items()},
        "python":sys.version,"node":subprocess.check_output(["node","--version"],text=True).strip()})
    lines=["# Cross-market paper trading results","",
           "The baseline remains the paper policy at every horizon. The prospective activation manifest contains zero entries.","",
           "## Catalog and input audit","",
           f"The grid contains {catalog['stored']:,} of {catalog['enumerated']:,} designs. Eligibility counts are {inputs['grades']}. All {sum(inputs['inputMatches'].values()):,} completed price-panel hashes were compared across {inputs['baskets']} baskets. The archive contains {inputs['distinctMonthlyPathsAndFillCounts']:,} distinct rounded monthly paths combined with fill counts. Original evaluations have monthly equity marks. The eligibility database preserves losses and failures.","",
           f"The native worker sample contains {len(replays)} designs. {sum(bool(r.get('sameMetrics')) for r in replays)} matched the archived performance and fill counts, {sum(bool(r.get('sameEngine')) for r in replays)} matched the implementation fingerprint, and {sum(bool(r.get('independentLedger')) for r in replays)} reconciled cash, shares and terminal equity. A previously failed row has no archived return for comparison. Each replay records timing, cash residuals, source hashes and sample fills.","",
           f"Chronological family selection across all eligible designs compounded {select['compoundedNetSleeves']:.2%} over seven complete subsequent months and {select['switchStress25bpsPerMonth']:.2%} under the switching stress. The monthly catalog median compounded {select['compoundedMonthlyCatalogMedian']:.2%}. The most recent research IDs are {select['latestResearchShortlist']}. Additional full-length native grid checkpoints by status are {checkpoint}.","",
           "## Data coverage","",
           "| Store | Series | Observations | First | Last | Invalid OHLC/volume | Repeated dates |",
           "|---|---:|---:|---|---|---:|---:|"]
    for tbl in ("daily_long","daily_prices"):
        r=coverage[tbl]
        lines.append(f"| {tbl} | {r['series']:,} | {r['rows']:,} | {r['first']} | {r['last']} | {r['bad']:,} | {r['duplicates']:,} |")
    lines+=["",f"Intraday bar coverage by phase is {coverage['intraday']['barSessions']}. Quote observations by phase and quality are {coverage['intraday']['quotePhases']}. {len(coverage['spot'])} spot series have date-specific histories. The macro table contains {coverage['macro']['observations']:,} observations across {coverage['macro']['series']} series. The long annual histories largely predate the stored distribution ledger. Historical membership and delistings are incomplete.","",
            "## Matched horizon selection","",
            "Returns below compound the annual, independently funded paper cohorts from January 2, 2013 through July 8, 2026. Each period starts with $10,000. Prior years from 2008 train the selector. One embargo session separates training and testing. Cash earns zero. The balanced control targets 25% each in SPY, IEF and GLD. The nonoverlapping window count is an upper bound on independent observations.","",
            "| Sessions per window | Windows | Mean window | 5th percentile | Full net | Balanced net | Lift (pp) | Drawdown | 2× cost net | 2× lift (pp) | Lower daily log lift (bp) |",
            "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for h,r in wf["results"].items():
        ref=r["comparators"][r["strongestComparator"]]
        lines.append(f"| {h} | {r['nonoverlap']:,} | {r['meanHorizonReturn']:.3%} | {r['p05']:.2%} | {r['periodReturn']:.2%} | {ref['periodReturn']:.2%} | {r['lift']*100:+.2f} | {r['drawdown']:.2%} | {r['doubleCost']['periodReturn']:.2%} | {r['doubleCostLift']*100:+.2f} | {r['lowerDailyLogLift']*10000:+.2f} |")
    lines+=["","Fold dates, dispersion, strongest comparators, shared-policy returns, fills, exposure and turnover are in [walk-forward.json](walk-forward.json). No independent final holdout was available. These daily data establish opening-auction simulations only.","",
            "## Additional strategies","",
            "Fixed, cash-funded rules evaluated over the same development dates. Benchmarks share capital, opening fills and costs. Monthly institutional adaptations have their own monthly comparison set, including versions that remove individual rules.","",
            "| Candidate | Net | Drawdown | Strongest control | Control net | Lift (pp) | 2× lift (pp) | Lower daily log lift (bp) |",
            "|---|---:|---:|---|---:|---:|---:|---:|"]
    for name in alts["plan"]["families"]:
        r=alts["results"][name]
        ref=r["strongestControl"]
        c=r["comparisons"][ref]
        lines.append(f"| {name} | {r['test']['1']['periodReturn']:.2%} | {r['test']['1']['drawdown']:.2%} | {ref} | {alts['results'][ref]['test']['1']['periodReturn']:.2%} | {100*c['netLift']:+.2f} | {100*c['doubleCostLift']:+.2f} | {10000*c['lowerDailyLogLift']:+.3f} |")
    lines+=["","The Cambria adaptation ranks nine ETFs by average trailing 1-, 3-, 6- and 12-month returns and buys up to three that pass a ten-month trend filter. The managed-futures research adaptation averages three trend horizons, volatility-sizes ETF sleeves, and reduces negative signals to cash. These portfolios use local ETF data and funded positions. [Cambria investment methodology](https://www.cambriafunds.com/gmom-investment-case) · [Faber tactical allocation](https://mebfaber.com/wp-content/uploads/2016/05/SSRN-id962461.pdf) · [AQR managed-futures study](https://www.aqr.com/-/media/AQR/Documents/Insights/Journal-Article/Demystifying-Managed-Futures.pdf) · [Man AHL implementation research](https://www.man.com/insights/need-for-speed-trend-following)","",
            "## Bearish, intraday and options evidence",""]
    for name,r in direct["matched"].items():
        cond=r["regimes"]["falling"]
        lines.append(f"- {name} returned {r['base']['periodReturn']:.2%} across its full study. Across {cond['sessions']} sessions in falling markets it had {cond['positiveDays']} gains, {cond['negativeDays']} losses and {cond['flatDays']} flat days.")
    lines+=["",f"The price and volume scan found {intra['signalEvents']:,} shocks in {intra['coverage']['regularBars']:,} five-minute bars across {intra['coverage']['symbols']} symbols. Subsequent mean 15-minute gross moves were {intra['outcomes'][0]['meanNext15m']*10000:+.2f} bp after downward shocks and {intra['outcomes'][1]['meanNext15m']*10000:+.2f} bp after upward shocks. The 20 bp round-trip cost eliminated the estimated edge. Executed trades numbered {len(intra['executed'])}.","",
            f"Options had {options['captureCount']} chain captures and {options['regularCaptures']} regular-hours captures. The study screened {sum(x['considered'] for x in options['counts'].values())} financed structure/parameter observations and completed {len(options['pairedObservations'])} matched round trips. The original modeled-overlay benchmarks are included separately in the database by sizing and structure.","",
            "## Instrument and session support","","| Instrument | Session | Research | Paper capability | Missing evidence |","|---|---|---|---|---|"]
    lines.extend("| "+" | ".join(row)+" |" for row in MATRIX)
    lines+=["","## Runtime and reproducibility","",
            "| Local 100-account fixture | Baseline | Revised |","|---|---:|---:|"]
    for key, label in (("tickP95Ms","Tick p95, ms"),("leaderboardReadP95Ms","Leaderboard model p95, ms"),("sampledProcessRssPeakMiB","Sampled process RSS peak, MiB"),("sharedSnapshots","Shared snapshots"),("observedQuotes","Quotes consumed")):
        lines.append(f"| {label} | {runtime['before'][key]:.2f} | {runtime['after'][key]:.2f} |")
    lines+=["",f"Identical synthetic inputs reproduced the first account's ledger. The archived five-minute replay used {runtime['historical']['ticks']} timestamps with published votes disabled. Its first account returned {runtime['historical']['firstAccount']['net']:.2%}. Historic vote evidence is incomplete. The revised workflow records future signal and quote snapshots with paper fills. RSS is whole-process memory, and the leaderboard measurement excludes browser rendering and network transport.","",
            "See [source and input hashes](code-fingerprints.json), [snapshot locations and capture times](snapshot.json), [catalog audit](catalog.json), [eligibility database](eligibility.sqlite3), [risk and exposure results](alternatives.json), and [quote replay](runtime.json)."]
    db=readonly(Path(snap["catalog"]["source"]))
    try:
        original=dict(db.execute("select status,count(*) from trials group by status"))
        additional=db.execute("select count(*) from research_designs").fetchone()[0]
        historical=db.execute("select count(distinct design) from research_evaluations where grade not in ('proposal','coverage limited')").fetchone()[0]
        totals={"original":original,"additional":additional,"designRecords":sum(original.values())+additional,
                "withHistoricalResultIncludingModelAndControl":original.get("complete",0)+historical}
        write_json(out/"audited-totals.json",totals)
    finally: db.close()
    lines+=["","## Registered condition evidence","",
            f"The active project database contains {totals['designRecords']:,} distinct design records. {totals['withHistoricalResultIncludingModelAndControl']:,} have a historical performance result, including controls, modeled prices and portfolios that stayed in cash. [Registry totals](audited-totals.json)"]
    if (out/"worker-evidence.json").exists():
        books=load("worker-evidence.json")["generatedForwardBooks"]
        lines+=["",f"The worker archive includes {books['fills']:,} recorded fills in {books['withFills']:,} current-edition generated books. Decision date, action, target weight, execution price, fees and the sleeve reason can be recovered for those fills. [Worker evidence](worker-evidence.json)"]
    if (out/"marker-audit.json").exists():
        mark=load("marker-audit.json")
        cols=next(row for row in mark["portfolioMonthlyScores"] if row[0]=="portfolio-month reconstruction")
        lines+=["",f"The monthly baseline made {cols[2]:,} chronological predictions over seven shared outcome months. Its average Brier score was {cols[3]:.4f} versus {cols[4]:.4f} for even odds. Average absolute error was {cols[5]:.2%} versus {cols[6]:.2%} for a zero-return forecast.",
                "","| SPY prior 21-session trend | Action | Horizon | Distinct execution dates | Separated blocks | Mean per execution date | Adjusted 95% block-mean interval |",
                "|---|---|---:|---:|---:|---:|---|"]
        for k,r in mark["groups"].items():
            h,side,regime=k.split("/")
            ci=r["simultaneous95"]
            interval=" to ".join(f"{v:+.2%}" for v in ci) if ci else "Insufficient separated blocks"
            avg=r["allDateMean"]
            lines.append(f"| {regime} | {side} | {h} | {r['observedDates']} | {r['nonoverlappingBlocks']} | {avg:+.2%} | {interval} |" if avg is not None else f"| {regime} | {side} | {h} | 0 | 0 | — | — |")
        lines+=["","Each security has one vote per action and execution date. The all-date mean and interval over separated blocks use different weighting. Sales are compared with holding the same units. [Marker audit and assumptions](marker-audit.json)"]
    if (out/"expanded-review.json").exists():
        expanded=load("expanded-review.json")
        lines+=["","## Whole-portfolio ETF grid","",f"{expanded['designs']:,} portfolios yielded {expanded['distinctDailyPathsAndFillCounts']:,} distinct return/fill paths. Of these designs, {expanded['counts']['observedRiskEligible']} passed the retrospective cost, matched-control and risk checks. Training selected the portfolio and comparator before each test year.","",
                "| Selection horizon | Portfolio net | Matched control | Lift | Doubled-cost portfolio | Drawdown | Nonoverlapping windows |","|---:|---:|---:|---:|---:|---:|---:|"]
        for h,r in expanded["matchedWindows"].items():
            lines.append(f"| {h} | {r['net']:.2%} | {r['trainedControlNet']:.2%} | {100*(r['net']-r['trainedControlNet']):+.2f} pp | {r['doubleCostNet']:.2%} | {r['drawdown']:.2%} | {r['nonoverlap']} |")
        lines+=["","[Per-fold portfolios, metrics and controls](expanded-review.json)"]
    if (out/"selector-uncertainty.json").exists():
        u=load("selector-uncertainty.json")["horizons"]["63"]
        lines+=["",f"For the 63-session selector, the paired adjusted interval across {u['completeBlocks']} complete blocks was {u['simultaneous95'][0]*10000:+.2f} to {u['simultaneous95'][1]*10000:+.2f} basis points of daily log lift. The selector beat its comparator in {u['positiveYears']} of {len(u['annual'])} calendar periods. [Statistical audit](selector-uncertainty.json)"]
    if (out/"benchmark-review.json").exists():
        opt=load("option-grid-summary.json"); b=load("benchmark-review.json")
        lines+=["","## Funded modeled options","",f"Across {opt['total']:,} designs, {opt['withTrades']:,} traded at least once, {opt['withTestTrades']:,} traded during the test, and {opt['closedPackages']:,} modeled round trips closed. Of {opt['total']:,} designs, {b['positiveMatchedLift']:,} had positive quarterly matched lift. {b['positiveAdjustedLowerAndStress']} passed the adjusted bound, minimum invested quarters and doubled costs. [Model, comparators and intervals](benchmark-review.json)"]
    for file,field,label in (("grid-signals.json","nativeParityChecks","Native parity checks across original target reconstructions"),
                             ("etf-conditions.json","designs","ETF portfolios with verified signed fill histories"),
                             ("option-conditions.json","designs","Modeled options portfolios with dated condition histories"),
                             ("native-conditions.json","samples","Stratified original designs replayed with complete native decision journals")):
        if (out/file).exists(): lines+=["",f"{label} — {load(file)[field]:,}. [Evidence]({file})"]
    if "historicalBaseline" in runtime:
        lines+=["",f"The first original account returned {runtime['historicalBaseline']['firstAccount']['net']:.2%} on the same {runtime['historical']['ticks']} archived quote snapshots used for the revised account. Quote-subsample comparisons have incomplete depth and historical publication. [Paired runtime replay](runtime.json)"]
    if (out/"marker-consensus.json").exists():
        consensus=load("marker-consensus.json")
        lines+=["","## Original buy and sell marker combinations","",
                "| Entry and exit rule | Training net | Subsequent net | Subsequent net at doubled costs | Subsequent drawdown | All fills |","|---|---:|---:|---:|---:|---:|"]
        for name,rec in consensus["results"].items():
            stress,dd=(f"{rec[k]:.2%}" if k in rec else "Unavailable" for k in ("testNetDoubleCosts","testDrawdown"))
            lines.append(f"| {name} | {rec['trainNet']:.2%} | {rec['testNet']:.2%} | {stress} | {dd} | {rec['fills']} |")
        if "selectedByTrainingReturn" in consensus:
            pick=consensus["selectedByTrainingReturn"]
            lines+=["",f"Selecting among the six rules using the training-period return would have chosen {pick}. It earned {consensus['results'][pick]['testNet']:.2%} in the subsequent period against {consensus['results']['equal']['testNet']:.2%} for the control. The highest subsequent return is a retrospective discovery."]
        lines+=["","[Distinct-prefix voting rules, development split and interval limits](marker-consensus.json)"]
        if (out/"consensus-uncertainty.json").exists():
            audit=load("consensus-uncertainty.json")
            if audit["source"]!=consensus["batch"]: raise ValueError("Consensus uncertainty belongs to a different batch")
            best=max(audit["results"],key=lambda name:consensus["results"][name]["testNet"])
            evidence=audit["results"][best]
            lo,hi=evidence["simultaneous95ByBlock"]["10"]
            lines+=["",f"For the retrospectively strongest rule, {best}, the mean daily paired log-return advantage was {10000*evidence['meanDailyLogLift']:+.2f} basis points. The 10-session block estimate gave a simultaneous 95% interval of {10000*lo:+.2f} to {10000*hi:+.2f} basis points per day across {audit['dates']} sessions. All six rules and three block lengths are included in the error adjustment. [Paired block audit](consensus-uncertainty.json)"]
    if (out/"rule-scores.json").exists():
        scores=load("rule-scores.json")
        lines+=["","## Original rule forecasts","",
                f"The score archive maps {scores['designs']:,} original IDs to {scores['scoredHistories']:,} reconstructed rule histories. It stores {scores['profiles']:,} distinct profiles with per-horizon entry and exit outcomes, decision indices, and estimates made from previously matured observations. A horizon with insufficient history has no calibrated forecast. [Method and counts](rule-scores.json)"]
        if "profileSummary" in scores:
            lines+=["","| Horizon and action | Profiles with outcomes | Profiles with scored forecasts | Beat even odds | Mean profile Brier score |","|---|---:|---:|---:|---:|"]
            for label,row in scores["profileSummary"].items():
                error=f"{row['meanProfileBrier']:.4f}" if row["meanProfileBrier"] is not None else "Unavailable"
                lines.append(f"| {label} | {row['withOutcomes']:,} | {row['withForecasts']:,} | {row['beatNeutralBrier']:,} | {error} |")
            lines+=["","The even-odds Brier score is 0.25. Smaller scores indicate better probability estimates. Profiles reuse the same market dates. Counts in this table describe the sample and cannot establish the number of independent confirmations."]
        if (out/"rule-score-parity.json").exists():
            parity=load("rule-score-parity.json")
            if parity["batch"]==scores["batch"]:
                lines+=["",f"The normal forecast calculation was also applied to {parity['comparedTrials']} native strategy journals. The comparison covered {parity['comparedMarkerRows']:,} marker rows with {len(parity['mismatches'])} mismatched trial, horizon and action groups. [Independent tape comparison](rule-score-parity.json)"]
        if (out/"future-journal-verification.json").exists():
            future=load("future-journal-verification.json")
            if future["workerAndManualMatch"] and future["originalPerformanceMatch"]:
                lines+=["",f"The generated-worker command and manual database archive produced identical forecast journals for trial {future['trial']}. Its original performance matched across {future['dates']} dated targets. [Normal entry-point verification](future-journal-verification.json)"]
    if (out/"learning-replay.json").exists():
        replay=load("learning-replay.json")
        lines+=["","## Intraday adaptation replay","",
                "The live signal and learning code used historical five-minute bars with modeled quotes and sizes at 10 a.m. Eastern. The outcome measures a unit position over the next 30 minutes. Each date receives equal weight.","",
                "| Modeled spread and delay | Forecasts | Matured | Dates | Mean unit return | Lift from shadow sizing | Qualified contexts |","|---|---:|---:|---:|---:|---:|---:|"]
        for case,row in replay["results"].items():
            ret,lift=(f"{row[k]*10000:+.2f} bps" if row[k] is not None else "Unavailable" for k in ("meanDateNet","meanDateShadowLift"))
            lines.append(f"| {case} | {row['predictions']:,} | {row['matured']:,} | {row['dates']} | {ret} | {lift} | {row['validatedContexts']} |")
        lines+=["","A forecast expires if the first independent executable quote arrives too late. Aggregate shadow lift measures a hypothetical reduction in exposure. [Replay design and results](learning-replay.json)"]
    if (out/"durability-audit.json").exists():
        dur=load("durability-audit.json")
        lines+=["","## Original rules before the one-year campaign","",
                f"The stratified sample contained {dur['trials']} eligible designs and {dur['distinctPriorPaths']} distinct prior return paths. They shared {dur['commonPriorSessions']:,} sessions from {dur['commonPriorStart']} through {dur['commonPriorEnd']}. Each path receives equal weight on each shared date. The regime uses SPY's return over the preceding 63 sessions.","",
                "| Prior SPY regime | Shared dates | Mean daily portfolio return after costs | Adjusted 95% interval, bps per day | Positive dates |","|---|---:|---:|---:|---:|"]
        for name,r in dur["priorRegimes"].items():
            avg=f"{10000*r['meanNet']:+.2f} bps" if r["meanNet"] is not None else "Unavailable"
            bounds=dur.get("regimeUncertainty",{}).get(name,{}).get("simultaneous95")
            ci=" to ".join(f"{v*10000:+.2f}" for v in bounds) if bounds else "Insufficient quarters"
            lines.append(f"| {name} | {r['days']:,} | {avg} | {ci} | {r['positiveDates']:,} |")
        lines+=["","The sample contains previous winners and losers. These figures describe the original funded long-or-cash rules in differing market regimes. [Individual returns, drawdowns and calendars](durability-audit.json)"]
    if (out/"durability-scores.json").exists():
        ds=load("durability-scores.json")
        ann=[ds["horizons"][f"252/{side}"] for side in ("enter","exit")]
        lines+=["",f"The {ds['designs']:,} longer native replays also retain the same forecasts as new backtests. At 252 sessions, {ann[0]['designsWithScoredForecasts']} designs produced scored entry probabilities and {ann[1]['designsWithScoredForecasts']} produced scored exit probabilities. These designs and forecast windows overlap. [Long-history horizon coverage](durability-scores.json)"]
    regression=out/"regression"/"baseline.json"
    if regression.exists():
        verified=json.loads(regression.read_text(encoding="utf-8-sig"))
        if verified.get("engineFixtureDirectory") and all(v["exitCode"]==0 for v in verified["suites"].values()):
            lines+=["","## Verification","",
                    "The server and isolated engine regression suites completed successfully. [Suite manifest](regression/baseline.json) · [Server log](regression/server.log) · [Engine log](regression/engine.log)"]
            if (out/"regression"/"fred-integration.log").exists():
                lines+=["","The local FRED integration check also ran with the host data. [Result](regression/fred-integration.log)"]
    verification=out/"host-verification.json"
    checkpoint=out/"host-reload-checkpoint.json"
    pending=json.loads(checkpoint.read_text(encoding="utf-8-sig")) if checkpoint.exists() else None
    live=json.loads(verification.read_text(encoding="utf-8-sig")) if verification.exists() else None
    if live and (not pending or live["engine"]==pending["engine"]):
        lines+=["",f"The installed paper host reported engine `{live['engine']}` on {live['verifiedUtc']}. Its dynamic account count was {live['beforeAccounts']} before reload and {live['afterAccounts']} afterward. [Host verification](host-verification.json)"]
        if live.get("history"):
            lines+=["",f"The reload check matched the saved configurations for {live['history']['accountConfigs']['count']:,} accounts and the full historical prefix of {live['history']['fillHistory']['count']:,} fill records by SHA-256."]
    elif pending:
        lines+=["",f"Paper host rollout is pending. The checkpoint records {pending['accounts']} dynamic accounts before verification of the new engine. [Reload checkpoint](host-reload-checkpoint.json) · [Account and fill checksums](host-ledger-before.json)"]
    (out/"results.md").write_text("\n".join(lines)+"\n",encoding="utf-8")
    print("Saved",out/"results.md")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    report(p.parse_args().out.resolve())
