# Dynamic paper trading and condition evidence

The generated strategy catalog is in `.msi-host/Massive/Research/experiments/strategy-search-v1.sqlite3` on the MSI host. The original 658,125 grid IDs and their reports remain the primary keys for historical comparisons. New portfolios, historical reconstructions, and prospective observations have their own records. The [research report](logs/cross-market-v1/results.md) presents results by horizon and instrument, with the [snapshot manifest](logs/cross-market-v1/snapshot.json) identifying the databases used.

## What the records establish

The original workers completed 658,053 evaluations and recorded 72 failures. Each completed trial retained monthly equity and a fill count. The development evaluation ran from July 8, 2025 through July 8, 2026. The original catalog has no contemporaneous numeric forecast at each trade. A recorded buy, a planned increase in target weight, and the probability assigned later by an analyst are three different pieces of evidence.

The generated paper books retained 702,762 fills across 54,356 accounts with fills, plus 679 fills from archived ledger editions. Some books include historical replay up to their funding date. Treat publication time, decision time, and execution time separately. The archived fills contain actual simulated prices, signed shares, target and prior weights, sleeve, entry or exit reason, and cost. A stop records a contingent exit. Selling owned stock realizes cash and can reduce downside exposure.

The 27,648 expanded ETF portfolios use weekly or monthly opening auctions, a continuous $10,000 cash account, whole shares, costs, and position limits. The original corpus contained no options. The expanded options grid includes 14,112 modeled designs covering 14 structures. Of those, 7,093 traded at least once, 6,237 traded in the test period, and 195,738 modeled round trips closed. The separate observed-chain study found zero funded matched round trips. Of the modeled designs, 1,466 earned positive mean quarterly incremental P&L against their matched stock leg or cash. None passed the multiple-comparison, invested-quarter and doubled-cost screen. [Options benchmark results](logs/cross-market-v1/benchmark-review.json)

Among the ETF grid, 676 beat their strongest matched historical control, 580 also beat it under doubled costs, and 53 also passed the retrospective risk and activity checks. The selector trained for 63-session windows compounded 95.40% over the matched test period versus 91.05% for its training-selected control, with a 20.37% drawdown. The selectors for one, five and 21 sessions each compounded 70.74% versus 91.26%. The 252-session selector stayed in cash. The research period does not establish an independently replicated improvement for the existing intraday accounts. [ETF selection and fold results](logs/cross-market-v1/expanded-review.json)

## Reading and reusing condition evidence

The [strategy leaderboard](http://localhost:3003/paper2.html#model-leaderboard) opens on **All strategies**, sorted by backtest return. Its count combines visible paper strategies with one row per registered cross-market design. The original grid worker counter tracks its own 658,125 trials. Research rows link to their saved evaluations. The 14 coverage-only designs have blank returns. Current holdings, daily marks and forward returns come from paper ledgers. Test periods appear alongside the historical return when available. ETF designs rank using the continuous account when both continuous and annually reset evaluations exist.

The research runner rebuilds the per-catalog dashboard index after the Register, Expanded, Consensus, Study and Report stages. To refresh it directly from the saved project database, run `.\.msi-host\.venv\Scripts\python.exe engine/publish_research_leaderboard.py`.

| Data in the project catalog | Interpretation |
|---|---|
| `trials` | Original design with universe, horizons, gates, allocation, and worker report |
| `grid_signal_designs`, `grid_signal_paths`, `grid_signal_calendars` | Reconstructed long/flat exposure and target size at each decision close. Targets are stored in basis points with a separate bit for exact positive exposure. Family, allocation, and HMM strata are checked against native strategy output. |
| `reconstructed_condition_history`, `generated_condition_history` | Full native replay journals for the stratified historical sample and complete decision journals emitted directly by future generated workers. Both record decision clocks, target, stop, market marks, filled and unfilled orders, and daily equity. |
| `marker_fills`, `marker_marks`, `marker_outcomes` | Actual generated account fills and later outcomes at 1, 5, 21, 63, and 252 sessions. Buys are compared with cash. Sales are compared with keeping the same units. |
| `marker_monthly_baselines` | Seven chronological next-month predictions per completed original portfolio. The average Brier score was 0.2615 versus 0.2500 for even odds. The test uses realized portfolio returns and produces an analyst reconstruction. |
| `research_designs`, `research_evaluations`, `research_return_paths` | Versioned ETF, option, control and selector definitions. Evaluations retain losing and cash-only designs. The continuous and annual-cohort ETF studies keep separate daily curves. |
| `research_etf_conditions`, `research_etf_condition_calendars` | Decision and execution dates with target, held shares, desired shares, signed fill and modeled cost for each ETF in each portfolio. |
| `research_option_scores`, `research_signal_benchmarks` | Matched quarterly option results and the publication-dated historical benchmark available to future forecasts. Individual modeled option package legs and cash P&L are in the corresponding research evaluation. |
| `grid_marker_score_profiles`, `grid_marker_score_designs`, `grid_marker_score_methods` | Original IDs linked to reconstructed dated entries and exits, their subsequent unit returns, and forecasts using earlier matured outcomes. Identical rule histories within each basket share storage. |
| `research_condition_journals`, `research_durability_journals` | Funded experimental consensus portfolios and original designs rerun over their longest usable histories. Both retain daily targets, funded cash-equity outcomes and signed decisions. |
| `research_durability_scores` | Dated marker forecasts over the full available histories of completed durability replays, joined by original ID, source journal and forecast implementation. `LongBatch` appends missing scores after each batch. |
| `research_learning_replays` | Date-weighted historical tests of the intraday learning code under alternate execution costs and delays. The individual forecast tape is in the adjacent research output `learning-replay.sqlite3`. |

Use `GET /api/research/cross-market/generated/1/conditions` for one original design. It returns the design, available target history, monthly forecast tape, logged paper fills and, when available, the full native replay. The `ruleScores` field gives dated unit-entry and unit-exit forecasts at one, five, 21, 63 and 252 sessions when their reconstructed conditions and outcomes are available. Future outcomes must mature before they enter a later forecast. Use `GET /api/research/cross-market?prefix=xm.&limit=100&offset=0` to page through registered additional designs. The modeled option legs, original fill fields and reconstruction grades remain queryable in SQLite.

New generated and dashboard native strategy backtests embed `ruleScores` in the same checksummed journal as their prices, target weights, fills and equity. A composite marker keeps its decision date when a called instrument lacks a later price. Its outcome is null in that snapshot. A recorded forecast is an empirical baseline inferred from the rule's earlier calls.

## Forward paper behavior

Every active and future dynamic account reads the shared opportunity set within its existing instrument mandate. The runtime ranks eligible entries, rechecks positions for exits and opportunities to rotate, and can hold cash. A validated directional policy can reduce an existing holding or buy a funded inverse ETF. A reversal requires a new independent quote, a qualifying edge after costs, and sufficient buying power. Liquid regular-session orders use modeled market fills. Pre-market and after-hours listed orders use expiring limits matched against a later quote, subject to displayed size and the limit price. A marketable limit can miss or fill partially. Overnight listed trading requires instrument-by-session availability and executable venue evidence. Spot crypto uses its own clock and book.

The dynamic paper SQLite database holds the prospective signal tape and fills. A five-minute archive cannot establish what a 30-second trader could have filled in between. The runtime journals a signal before its subsequent quote and observes a 30-minute after-cost outcome. Weak contexts can propose smaller rankings after 20 completed observation days. Each proposed adjustment is recorded in shadow before its outcome. Applying it requires positive aggregate lift and a sequential weekly sign-evidence gate with an error allocation by context. The learner can reduce an edge. New buy, sell or hedge policies still require the strategy-level validation recorded in their artifact.

Separate `dynamic_horizon_forecasts` records retain the published historical reference for comparable regular-session buys and reductions. They attach later opening and closing marks only after the outcome date. Horizons use trading sessions for listed instruments and UTC days for spot. The quote-scale outcome and the multi-session benchmark are available separately. The [instrument and session matrix](logs/cross-market-v1/instrument-sessions.json) lists missing product coverage and accounting support.

## Reproduction and rollback

Run from the repository root. `Study` reuses fingerprinted snapshots. A changed source store or execution implementation requires a distinct evidence version. `LongBatch` resumes at the saved checkpoint and prioritizes the eligible stratified sample and the shortlist. Once those journals are present, `DurabilityAudit` measures their pre-campaign returns in prior-close market regimes.

```powershell
.\run-cross-market.ps1 -Stage Study
.\run-cross-market.ps1 -Stage WorkerAudit
.\run-cross-market.ps1 -Stage Expanded
.\run-cross-market.ps1 -Stage OptionsGrid
.\run-cross-market.ps1 -Stage Register
.\run-cross-market.ps1 -Stage MarkerAudit
.\run-cross-market.ps1 -Stage GridSignals
.\run-cross-market.ps1 -Stage NativeConditions
.\run-cross-market.ps1 -Stage ETFConditions
.\run-cross-market.ps1 -Stage Benchmarks
.\run-cross-market.ps1 -Stage Consensus
.\run-cross-market.ps1 -Stage ConsensusAudit
.\run-cross-market.ps1 -Stage RuleScores
.\run-cross-market.ps1 -Stage ForecastParity
.\run-cross-market.ps1 -Stage ReplayPaper
.\run-cross-market.ps1 -Stage LearningReplay
.\run-cross-market.ps1 -Stage LongBatch -Batch 32
.\run-cross-market.ps1 -Stage DurabilityAudit
.\run-cross-market.ps1 -Stage Report
.\run-cross-market.ps1 -Stage VerifyServer
.\run-cross-market.ps1 -Stage VerifyEngine
```

Some instruments have usable prices back to 2006. Run `.\run-cross-market.ps1 -Stage LongBatch -Batch 8` to advance eight more eligible original designs over their available histories. Each completed ID commits its performance and journal. The current counts are in the research report.

The policy artifact path is `TRADING_DYNAMIC_POLICY_FILE`. To withdraw a research policy, remove its revision from the artifact and reload the existing host. An empty artifact is `{"version":1,"policies":[]}`. Existing holdings continue through the account's standing exit rules. The existing paper program control can pause new admissions. Keep the catalog and ledgers in place for rollback and attribution. `ReloadHost` verifies the scheduled task, workspace, data directory, idle jobs, account count, enabled state and engine fingerprint.

If Windows stops the task wrapper while its Node process still serves port 3003, the previous engine continues running. At the next idle maintenance window, an operator with permission to stop that host process can stop it and start the existing **Trading Model Host** task. An orderly Windows restart also runs the boot task. Then run `.\run-cross-market.ps1 -Stage ReloadHost -WaitForIdle` followed by `.\run-cross-market.ps1 -Stage Report`. Verification reuses the saved account and fill checksums from before the restart.
