# Research and paper-trading verification

## Reproduce the verification

```powershell
.\test-baseline.ps1
```

Use the project virtual environment and the Node version recorded in the baseline summary. The runner records the test files, runtime versions, Git revision, changed-file hashes, timings, and exit codes under `logs/test-baseline-*`. Tests exercise deterministic fixtures and local integrations. Market-data licenses and account state stay with the local installation.

### Recorded baseline

The November 28, 2026 run started at 11:08 a.m. Eastern on checkout `db2b5f3f3f4229e6cd3c103ec8e6c568edfde4d4` with the research-verification changes applied. The exact changed-file hashes and raw logs are in `logs/baseline-complete/`.

| Suite | Runtime | Passed | Failed | Suite time |
| --- | --- | ---: | ---: | ---: |
| Server | Node v24.12.0 | 173 | 0 | 8.5 s |
| Engine | Python 3.14.10 | 395 | 0 | 137.6 s |

Seven isolated HTTP checks also exercised the leaderboard and strategy page, model evidence JSON, published research evidence, combined-risk endpoint, and drawdown CSV. The full engine suite emitted pandas warnings and a missing-token notice during its fixtures.

The initial engine run found a headline freshness test whose expected result expired with the wall clock. The fixture now pins its clock. The server's API classification test also found dashboard routes missing from the route registry. The classification now covers the dashboard flows and keeps manual publication outside the analyst's direct action list.

### Collaboration and maintenance pass

The November 28, 2026 follow-up passed 178 Node tests and 396 Python tests in the local checkout. A separate source copy reused the installed dependencies and ran without provider credentials or market inputs. That run passed 571 tests and skipped three tests that require optional local assets or data. Raw logs are in `logs/baseline-maintenance-verified/` and `logs/ci-dry-run-verified/`.

The follow-up also checked the PowerShell launcher against an isolated health endpoint, the two published research summaries over HTTP, and the source syntax checks used by the Windows workflow.

### Autonomous paper research

The November 28, 2026 run passed 186 Node tests and 398 Python tests. The isolated HTTP check verified that Strategy Lab serves the opt-in control, rejects a run while disabled, and exports the journal. A separate temporary journal tested a real development cycle against the local data and admitted one qualifying rule. The two screen windows ended on July 7, 2025 and July 8, 2026, before the sealed holdout. Forward append and pause behavior used controlled fixtures. Raw logs are in `logs/baseline-autonomous-research/`.

### Managed paper promotion

The November 28, 2026 run passed 192 Node tests and 398 Python tests. The isolated HTTP and command-line checks exercised the panel, disabled default, same-origin settings, review, journal export, and opt-out. Controlled paper records verified funding at a later close, idempotent review, drift-triggered demotion, and redemption at a subsequent verified close. The scheduler tests check that a failed swing or swarm run skips the review.

The local saved stock report selected trend baseline account #1 and had no qualifying challenger. Its pre-holdout deflated Sharpe probability was 70.19%, its PBO was 89.83%, and its holdout Hansen SPA p-value against the trend baseline was 0.8605. The local program remained off. Raw test logs are in `logs/baseline-paper-promotion/`.

### Generated strategy backtests

The November 28, 2026 server suite passed 196 tests. An isolated dashboard launch completed its first 16 backtests against local prices with zero errors. It published both the sequential trials and variants chosen from growth leaders, served model evidence and equity CSV, and preserved the paused setting and results across restart. Resuming continued the same search.

The highest result in those first 16 development runs was 13.46% net CAGR for 20/100-session momentum with 25% fixed targets each for QQQ and GLD. The July 8, 2025 to July 8, 2026 sample had 6.52% maximum drawdown, and the matched SPY benchmark returned 21.17%.

### Generated forward paper accounts

The November 28, 2026 server suite passed 198 tests. The upgrade fixture verified one prospective $10,000 account per previously completed result, including losing backtests. Controlled fills verified position and cash reconciliation, the forward CSV, and preservation of the last close when a replay changed an earlier mark.

An isolated dashboard replay used local prices and two $10,000 accounts opened as of October 9, 2026. With new generation disabled, the worker recorded two fills per account through November 27 and published reconciled equity of $9,909.18 and $10,169.29. The dashboard check covered the shared leaderboard, the strategy pages, the forward equity CSV, and the legacy journal endpoints. No test balances were copied into the main account database.

### Continuous generated paper accounts

The November 28, 2026 server suite passed 200 tests. A migration fixture funded a waiting account after the sealed holdout, replayed its first qualifying trade, and carried the same position, cash, and configuration into the first prospective close. The fixture checked equity against the historical CAGR over the same number of sessions and verified that extending the sealed holdout preserved the last recorded ledger.

An isolated dashboard replay used local prices to verify both phases, dated fills, reconciled cash and equity, the chart marker, and the phase column in the continuous equity CSV. The main database check found 94 completed generated strategies with 94 paper accounts and zero recorded closes before the upgrade.

### Last-entry replay and holdings filters

The November 28, 2026 server suite passed 204 tests. Fixtures verified that eligible generated accounts replay from highest to lowest after-cost backtest CAGR, that published ledgers are archived before replacement, and that an executed exit leaves the rebuilt account in cash. Holdings checks covered exact single and mixed exposures, short positions, funds classified by exposure, cash accounts, and missing position snapshots.

An isolated dashboard replay found two earlier generated funding dates, July 31, 2025 and September 21, 2026. Both ledgers reconciled through November 27, 2026 and both were flat after their exits. Native stock swarm, daily spot crypto, and Strategy Lab replay probes also produced reconciled ledgers. The unified leaderboard's holdings controls were exercised independently. The native intraday, dollar, options, and scheduled-account runners have separate ledger formats and did not use the last-entry adapters in this pass.

## Cash reserve and profit trims

This retrospective replay used the stock time-series momentum baseline on IWM, QQQ, SPY, and TLT. Each run started with $10,000 and used the same 980 sessions from January 3, 2023 through November 27, 2026. It used whole shares, next-open rebalances, simulated intraday limit trims, and the modeled stock cost schedule. Taxes were disabled. Execution costs shown below are included in the returns.

| Policy | Net return | Max drawdown | Average gross exposure | Execution costs | Fills |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline | 26.44% | −8.64% | 62.33% | $41.69 | 292 |
| 25% entry reserve | 25.46% | −8.41% | 59.28% | $40.99 | 315 |
| Profit trims | 14.41% | −4.37% | 24.35% | $18.54 | 114 |
| Both | 14.94% | −4.35% | 24.13% | $18.33 | 116 |

The reserve alone reduced return by 0.98 percentage points. The trim policy reduced it by 12.03 points and substantially lowered average exposure. Both controls together reduced return by 11.50 points and reduced the depth of the maximum drawdown by 4.29 points. The standalone replay measures the trade-off for one stock strategy and one period.

```powershell
.\.venv\Scripts\python.exe engine/cash_policy_study.py --start 2023-01-03 --end 2026-11-27 --output logs/cash-policy-study.json
```

Panel fingerprint `632093b0594e5aa35accbe12fa493215308d4507abc345924fc9bbbdc3972cbe`. Implementation fingerprint `44a4e635dd8e2ce74100dd04e58f6d000015cb2c7b76986abc0e95f4212162a4`. The JSON records individual file hashes, the short list of inputs, and the arithmetic for each policy effect. Matching these results requires the same private input snapshot.

## Forward observation

The initial local registrations were recorded November 28, 2026 at 11:07 a.m. Eastern.

| Account | Strategy | Version |
| --- | --- | --- |
| Stock shadow #1 | 50/100-day trend baseline | `8dcd9b17752d` |
| Intraday #224 | BTC moving-average momentum | `b7f8175a5c79` |
| Intraday #227 | ETH price breakout | `4cbb62d5fcca` |

The next closed sessions will establish their first marks. A return requires two subsequent marks on the registered version. Registration records configuration and scoped source hashes and keeps one immutable published mark per close. Positions and balances come from each existing simulated account.

## Reading combined risk

The view includes accounts with a reconciled ledger and dated closing equity. Some legacy publications contain recent fills or position snapshots only. The coverage counts show how many books qualified in each family. Drawdown aggregates the recorded paper capital by closing clock and uses shared dates across a fixed set of accounts. Loss overlap pairs returns on shared date intervals of up to four calendar days. Cross-market returns use each market's own closing time. Exposure uses signed instrument market values at a common mark and can differ from the economic exposure of leveraged or inverse instruments.

The local check found one common stock close and two common crypto closes. Those observations are too few for a return-correlation estimate.
