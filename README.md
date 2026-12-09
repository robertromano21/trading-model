# Trading Model

A local research dashboard for US stocks, macro data and crypto. It covers daily price history and ADX tools, charts,
walk-forward strategy research, simulated (paper) trading accounts and an optional AI analyst. Everything runs on your own
Windows PC at http://localhost:3003. Paper accounts are simulations; no automated, AI or background code can place a
broker order.

## Fresh-clone setup (Windows)

1. Install **Node.js 22.13 or newer** (24 LTS recommended; the server uses the built-in `node:sqlite`) and
   **Python 3.10 or newer** (from python.org, not the Microsoft Store stub). Excel is only needed for the ADX workbook
   update.
2. Clone the repository and open PowerShell in its folder.
3. Set up the local environment and start the dashboard.

   ```powershell
   .\setup.ps1
   .\start-server.ps1
   ```

   The setup script installs Python and Node dependencies into the checkout and reports whether Massive and FRED keys are configured. Use `-Check` to check an existing setup without installing packages. Startup can also install missing dependencies and opens http://localhost:3003. Use `-Port` to pick another port or `-NoBrowser` to skip the browser. If PowerShell
   refuses to run scripts, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.
4. Enter your keys in the app. They are saved on your PC only (gitignored) and are never shown again in the browser:
   - **Massive** (market data) and **FRED** (macro data): Research & data (`/ops.html#keys`) > **Data keys**.
   - **Schwab** (optional, read-only market data): the Schwab chip in the top bar > set up / reauthorize. Create an app
     at developer.schwab.com with the callback `https://127.0.0.1:8182` (separate from the dashboard port).
   - **AI analyst** (optional): `/ai.html` > **API keys...** (OpenAI, xAI or Groq), saved under `keys/`.

   Or copy `.env.example` to `.env.local` and fill it in there. Never commit `.env.local`.
5. Optional models (large, gitignored under `models/`):
   - SID voice: download `en_US-ljspeech-high` and `en_US-ryan-high` (`.onnx` + `.onnx.json`) from
     [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices) into `models/piper/`, then check with
     `node voice/install-voices.mjs` from `server/`. See `server/voice/README.md`. Without them the browser's voice is used.
   - Analyst memory: `node server/ai/memory/install-model.js`.

All market data, research output and paper-trading state live in the gitignored `Massive/` folder, which starts empty on
a fresh clone. The running dashboard starts Coinbase spot and core FRED imports without keys. They populate
`Research/crypto/crypto.sqlite3` and `Macro/fred.sqlite3` in the background. A FRED key also expands the economic catalog.
Saving a valid Massive key starts the stock import immediately and fills the rolling two-year window in
`prices.sqlite3`, newest sessions first. Later launches reuse saved sessions and retry missing ones. The optional
20-year Schwab daily backfill is available in Research & data.

See [Collaboration guide](COLLAB.md) for the Windows share workflow and the local data layout, and [Legacy Windows projects](LEGACY.md) for the status of the C# utilities.
The [engine map](engine/README.md) lists the supported entry points and the Python ADX package.

The daily paper run is `.\run-paper-daily.ps1`. Run it yourself, or schedule it with the `schtasks` command in its header
(it is never registered automatically).

`TESTING-CHECKLIST.md` has a page-by-page click list, the kill switches and where each report is written.

## AI analyst actions

The command console (lower right on every page) takes plain-English requests. Each prompt is matched by one strict-JSON
model call to a single action from a closed list (server/ai/actionRegistry.js: every dashboard action plus the read-only
math tools); the server re-validates the action and its arguments and asks a clarifying question when a request is ambiguous.

- Reads and math (quotes, backtests, deflated Sharpe, regime model, option pricing, ...) run at once.
- Anything that changes state (experiment paper accounts, paper orders, research jobs, settings) shows an **Allow / Cancel**
  prompt with the action, its arguments and the accounts it affects. Enter = Allow, Esc = Cancel; it expires after
  5 minutes and is never allowed automatically.
- Experiment paper accounts use ids 1000-9999 and never touch the live paper config. Limits: TM_MAX_USER_ACCOUNTS
  (active accounts, default 200) and TM_MAX_EXPERIMENT_BACKTESTS (concurrent baseline backtests, default 2).
- Backtests stop before the sealed holdout. Every analyst experiment is counted in
  Massive/Research/experiments/trial_registry.jsonl (local user data, not committed) so multiple-testing statistics include it.
- Live orders, the live-trading switch, API keys and Schwab sign-in are manual steps; the analyst only points you to the page.
## Tests

```powershell
.\test-baseline.ps1
```

The runner writes both suite logs and a machine-readable summary under `logs/test-baseline-*`. The summary records the Git revision, hashes of changed files, runtime versions, test files, timings, and exit codes. See [Verification baseline](RESEARCH-VERIFICATION.md) for the recorded run and cash-policy comparison.

GitHub Actions runs the baseline and source syntax checks on pushes and pull requests.

## Research to paper trading

1. Explore research and read the evidence manifest for its sample dates, costs, benchmarks, and available provenance.
2. Open **Strategy lab** to set assumptions and save a pre-holdout backtest. Placement uses published runs with matching dates, starting capital, input version, and execution.
3. Publish a design to paper trading. Open it from the leaderboard to review positions, fills, and the separate forward results.
4. Open **Combined forward risk** for closing equity, drawdown, marked exposure, loss overlap, and registered observations.
5. For an optional real order, use the manual live ticket and review its preview before confirming.

Evidence JSON is available on strategy pages, saved Strategy lab runs, and the linked research panels. Older reports can have unrecorded inputs or code versions. To reproduce a run, retain the exact code, parameters, runtime and dependency versions, and a private copy of the corresponding market inputs. For SQLite sources in use, take an online backup that includes committed WAL transactions. Keep the copy and generated publications outside Git. A file-stat identity records the source observed by the stock cache. A panel fingerprint identifies the processed values supplied to a run.

### Frozen forward observations

```powershell
node server/register-forward.mjs stocks/1 intraday/224 intraday/227
```

Registration saves the selected account configuration and execution code hashes under `Massive/Research/forward-observation/` or the equivalent configured data folder. Scheduled publishers record matching closes strictly after the UTC registration date. Repeating the command for an existing version keeps the original timestamp. A changed configuration or implementation needs a new registration. Prior versions retain their recorded marks. Observations start from the existing paper account at its first eligible close, including any positions it already held.

### Generated strategies and forward paper

The Paper trading leaderboard combines all models and ranks by verified daily return for the latest completed stock session in the local database. Older returns remain dated on the row while the account catches up. Use **Current holdings** to match an exact combination of security types. Bond, commodity, currency, and crypto funds count by their exposure. Residual cash does not affect the mix, and **Cash only** selects accounts with a recorded empty position snapshot.

The dashboard starts the search in the background at launch. Open **Paper trading** to see active workers, successful backtests, errors, recent throughput, and the estimated time remaining. You can sort by after-cost backtest CAGR or paper results, filter by a 12%, 18%, 24%, or 30% backtest CAGR floor, and open a strategy for positions, fills, evidence, and CSV data. **Pause search** stops new claims immediately and lets current trials finish. The setting persists across launches. Set `TRADING_STRATEGY_SEARCH=off` to pause new generation for a server instance. The paper accounts continue to receive price updates in either case.

Run `.\start-server.ps1 -Overnight -NoBrowser` to keep the server running without open dashboard tabs. The tested default is 12 backtest workers. Use `-StrategyWorkers 1` for serial operation or set `TRADING_STRATEGY_WORKERS` to an integer from 1 to 24. A missing Python executable suspends new claims and returns affected work to the queue. Run `.\setup.ps1` to restore the runtime. The dashboard retries automatically once the executable is back.

The first grid has 658,125 combinations. It tests momentum, mean reversion, and combined rules with different lookbacks, rebalance schedules, exits, regimes, model sizing, and fixed weights. It covers every one- to three-position basket from ten stock, bond, commodity, and dollar instruments. After the initial trials, the search spends up to two turns out of three testing variants of the highest-growth results. The remaining turns explore previously untested grid points. Each completed trial, including flat and losing backtests, gets an independent simulated $10,000 account. Legacy accounts from Strategy Lab continue making observations, and their journal remains available from the lab.

The search pins a matched 252-session window before the sealed holdout, with 150 earlier SPY sessions for indicator warmup. It saves the cursor, per-trial leases, errors, and result evidence in `Massive/Research/experiments/strategy-search-v1.sqlite3`. The simulator uses local data and modeled Schwab stock execution costs. Rankings describe the common development window and use each trial's recorded data fingerprint.

Generated accounts search the available history before prospective tracking for the last qualifying fill that opened a position. A fresh $10,000 replay starts on that date and carries later exits, cash, and positions forward. Any replaced ledger is downloadable from the strategy page. Accounts with no qualifying historical entry wait for their prospective signal. Historical entries may come from dates inside the stock holdout. The reconstruction stays on the paper ledger; the strategy search still uses development results for selection.

The strategy page shows one cumulative paper return and one continuous equity curve. The curve and CSV distinguish opening cash, reconstructed closes, and prospective closes. The page compares current equity to $10,000 compounded at the historical backtest CAGR over the same number of observed trading sessions, using 252 sessions per year.

As soon as a price import finishes, the worker pool checks for a new completed session. It catches up established paper ledgers first, then resumes development backtests and processes first-time historical replays from highest to lowest after-cost backtest CAGR in batches. Independent simulations can run concurrently while each verified ledger commit is serialized. If a replay cannot verify its engine version or reproduce a previously verified mark or fill for that version, the account retains its last verified ledger.

The legacy reconstruction worker uses the native simulator for stock swarm, daily spot crypto, and published Strategy Lab and autonomous accounts. It keeps each original ledger available. Legacy accounts that require different historical inputs or have manually chosen entry dates continue to use their recorded ledgers.

### Dynamic day traders

Open **Paper trading → Dynamic day traders**. The program funds 100 simulated $10,000 accounts on its first U.S. trading session and up to 50 more per later session while enabled. At the 1,000-account active limit, the oldest cash-only accounts retire first. Their ledgers stay available with **Show archived strategies**.

Every account shares one market scan every 30 seconds. The scanner reads Schwab bid and ask quotes for its stock and ETF universe, Coinbase quotes for supported spot coins, completed local history for estimating net signal returns, and current published positions for confirmation. Bond, commodity, and currency exposure comes through ETFs. Schwab uses the dashboard’s shared market-data budget. A scan yields near the budget limit and stale or delayed prices cannot execute simulated fills.

Each account has frozen sizing, holding, exit, and switching settings. It can rotate into stronger opportunities, close at a loss or profit threshold, or hold cash. Stocks and ETFs use fresh eligible quotes in the regular, pre-market, and after-hours windows. The engine tries to flatten equities near the end of extended hours. Spot crypto can trade around the clock while the dashboard runs.

Use the **Dynamic day traders** checkbox on the main leaderboard to rank these accounts by today's live return. The combined board ranks completed daily returns for the latest imported stock date. Dynamic accounts close their daily books at Eastern midnight using verified marks. The strategy page retains fills, costs, holdings, and daily equity.

### Managed paper promotion

Open **Paper trading → Managed paper promotion** to compare the saved stock swing holdout with newly observed paper returns, inspect each gate, and download the decision journal. The program starts off. Once enabled, the dashboard scheduler and `run-paper-daily.ps1` review the program after a successful swing run and swarm publication. Use **Review now** to check already published data. The analyst can explain the saved evidence from the command prompt.

The research gate reviews the challenger selected before holdout against stock trend account #1. It requires matched dated holdout results, an identified design, data and implementation, one research look, a pre-holdout deflated Sharpe probability of at least 95%, PBO below 50%, and holdout SPA and challenger Holm-adjusted p-values of 0.05 or less. The challenger also needs positive holdout return and a higher holdout Sharpe than the baseline.

Each qualifying challenger starts a prospective comparison against the frozen baseline. The program reviews after 60, 90, 120, and 180 matched daily returns. Each review uses a one-sided paired excess-return test with Newey–West standard errors and a Bonferroni allocation of the 5% error budget across the four planned looks. The challenger also needs to lead on cumulative return, reach a Sharpe of at least 0.50, and keep maximum drawdown at or below 15%.

The managed paper account starts with $10,000 simulated cash. A passing challenger can receive up to 75% of that balance at a later verified close. The account holds simulated units in the existing strategy, whose underlying positions and fills are on its model page. The program requests an exit after a 10% managed peak-to-trough drawdown, 5% relative underperformance over 20 sessions for three consecutive closes, a version change, or when you turn it off. Exits use a subsequent verified close from the originally funded version. Local state and decisions are in `Massive/Research/paper_promotion/pipeline.sqlite3`. The pilot covers stock swing strategies and has no broker execution path.

## Safety

- Automated Schwab workflows read market data. The manual live ticket can submit real orders after preview and typed confirmation. Enable it by starting the dashboard with `LIVE_TRADING_ALLOWED=1` and turning on the live switch in the panel.
- The research uses a sealed holdout window. Every look at it is logged in `Massive/Research/swarm/holdout_ledger.json`.
- This is research software, not investment advice.
