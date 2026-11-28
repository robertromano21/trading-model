# Python engine

Run the supported command scripts from the project root or through the dashboard. The PowerShell launcher and Node job registry call the top-level scripts by their filenames.

| Area | Entry points and modules |
| --- | --- |
| Data ingestion and history | `fetch_and_model.py`, `price_history.py`, `market_data.py`, `schwab_data.py`, `crypto_data.py` |
| Indicators | `indicators.py` serves the chart and research tools. `adx_indicators/adx.py` contains shared ADX and moving-average calculations. `adx_summary.py` and `adx_history.py` read SQLite and publish dashboard data. |
| Optional workbook updates | `excel_adx.py` adapts the ADX calculations to the workbook. `fetch_and_model.py` opens it through Excel only for workbook updates. |
| Strategy definitions and sizing | `strategies/`, `risk.py`, `paper_cash.py` |
| Research and evidence | `research.py`, `swarm.py`, the strategy study scripts, and `report_provenance.py` |
| Paper execution | `paper_trader.py`, `daytrader.py`, `crypto_intraday.py`, `dollar_paper.py`, `options_paper.py` |
| Macro data and models | `fred_macro.py`, `macro_nowcast.py`, `macro_calculus.py`, `dollar_study.py` |

Keep the launch scripts stable when organizing internals. Moving an execution source file can change a registered strategy's implementation fingerprint. See [the forward observation workflow](../README.md#frozen-forward-observations) when editing registered rule paths.
