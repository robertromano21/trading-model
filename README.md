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
a fresh clone. With a Massive key, each launch downloads the latest daily sessions. The 20-year Schwab daily backfill is
optional; start it from Research & data.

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

### Autonomous paper research

The opt-in control lives at **Strategy lab → Autonomous paper research**. It starts off. Once enabled, run a cycle from the lab or let a successful scheduled swing paper run start it. There is one cycle per Eastern date, at most three proposals per cycle, one admission per cycle, and three total forward candidates. The search stops when the cohort fills, all 18 configurations have been attempted, or 18 cycles have been used. Turning it off stops new screens and admissions. Previously admitted candidates continue their scheduled paper observation.

The proposer chooses from fixed long-only ETF baskets and trend or mean-reversion profiles. A configured analyst receives rule definitions, development dates, and the previously attempted profile pairs. When a provider is unavailable in settings, local templates propose the hypotheses. The journal has the distinct `autonomous_research` origin and records proposals, duplicate decisions, every screen, the result, and the frozen version of admitted candidates. Download it from the lab.

Each candidate uses two disjoint development windows ending before the sealed holdout. Each window requires at least 120 sessions, five simulated fills, positive net return, Sharpe of at least 0.30, and maximum drawdown of at most 20%. A candidate must also exceed SPY on Sharpe in at least one matching window. These screens select candidates for observation from data used during the search.

The dedicated SQLite journal lives in `Massive/Research/experiments/`. Admitted designs freeze their parameters, engine sources and runtime versions. The separate paper ledger starts after admission and appends dated snapshots. A changed implementation or a replay that alters an earlier mark or fill pauses that candidate and preserves its saved snapshots. The workflow contains only paper simulations. Broker execution stays in the manual ticket.

### Generated strategy backtests

The dashboard starts the search in the background at launch. Open **Paper trading → Generated backtests** to watch each run, sort by after-cost CAGR, filter by a 12%, 18%, 24%, or 30% CAGR floor, and open the strategy page for rules, provenance, and CSV data. The **Pause search** setting persists across launches and lets any in-progress run finish. Set `TRADING_STRATEGY_SEARCH=off` to disable the worker for a server instance.

The first grid has 658,125 combinations. It tests momentum, mean reversion, and combined rules with different lookbacks, rebalance schedules, exits, regimes, model sizing, and fixed weights. It covers every one- to three-position basket from ten stock, bond, commodity, and dollar instruments. After the initial trials, the search spends up to two turns out of three testing variants of the highest-growth results. The remaining turns explore previously untested grid points. Each completed trial appears on the generated leaderboard, including flat and losing trials. These are historical development results. Forward paper observation and funding use their separate controls.

The search pins a matched 252-session window before the sealed holdout, with 150 earlier SPY sessions for indicator warmup. It saves a cursor, outstanding lease, errors, and result evidence in `Massive/Research/experiments/strategy-search-v1.sqlite3`. The simulator uses local data and modeled Schwab stock execution costs. Rankings describe the common development window and use each trial's recorded data fingerprint.

### Managed paper promotion

Open **Paper trading → Managed paper promotion** to compare the saved stock swing holdout with newly observed paper returns, inspect each gate, and download the decision journal. The program starts off. Once enabled, the dashboard scheduler and `run-paper-daily.ps1` review the program after a successful swing run and swarm publication. Use **Review now** to check already published data. The analyst can explain the saved evidence from the command prompt.

The research gate reviews the challenger selected before holdout against stock trend account #1. It requires matched dated holdout results, an identified design, data and implementation, one research look, a pre-holdout deflated Sharpe probability of at least 95%, PBO below 50%, and holdout SPA and challenger Holm-adjusted p-values of 0.05 or less. The challenger also needs positive holdout return and a higher holdout Sharpe than the baseline.

Each qualifying challenger starts a prospective comparison against the frozen baseline. The program reviews after 60, 90, 120, and 180 matched daily returns. Each review uses a one-sided paired excess-return test with Newey–West standard errors and a Bonferroni allocation of the 5% error budget across the four planned looks. The challenger also needs to lead on cumulative return, reach a Sharpe of at least 0.50, and keep maximum drawdown at or below 15%.

The managed paper account starts with $10,000 simulated cash. A passing challenger can receive up to 75% of that balance at a later verified close. The account holds simulated units in the existing strategy, whose underlying positions and fills are on its model page. The program requests an exit after a 10% managed peak-to-trough drawdown, 5% relative underperformance over 20 sessions for three consecutive closes, a version change, or when you turn it off. Exits use a subsequent verified close from the originally funded version. Local state and decisions are in `Massive/Research/paper_promotion/pipeline.sqlite3`. The pilot covers stock swing strategies and has no broker execution path.

## Safety

- Automated Schwab workflows read market data. The manual live ticket can submit real orders after preview and typed confirmation. Enable it by starting the dashboard with `LIVE_TRADING_ALLOWED=1` and turning on the live switch in the panel.
- The research uses a sealed holdout window. Every look at it is logged in `Massive/Research/swarm/holdout_ledger.json`.
- This is research software, not investment advice.
