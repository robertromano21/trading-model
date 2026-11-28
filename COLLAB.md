# Working from the Windows share

Open the mapped drive or `\\<host>\Trading-Model` with **File → Open Folder** in VS Code. A share gives both collaborators access to the same files and Git checkout. Coordinate file ownership before editing the shared copy. For parallel work, give each person a local clone and a feature branch, then exchange changes through GitHub.

## Editing and running

- Before starting a shared-folder session, agree who owns the files and who will run Git commands. Coordinate pulls, branch changes, merges, and commits because they affect the shared checkout.
- Work on different source files or use separate clones when both people need to edit the same files. Tell each other when a change is ready to integrate or when a local server needs a restart.
- Run the dashboard and scheduled paper jobs from each person's **local clone**. Put its data, dependencies, logs, models, and credentials on that machine's local disk. An ignored file created inside the share is still visible on the share.
- Use one owner per data directory. Keep SQLite databases, their WAL and SHM files, and writable paper state off the network share. If transferring a permitted data snapshot, stop its writers first or use SQLite's online backup API. Exchange derived reports or snapshots only when the data license permits it.
- Configure Massive and FRED in each local copy. The settings page can write `.env.local` beside the source. Keep Schwab credentials and tokens and analyst keys local as well. Review staged files before committing.

## Local files

| Location | How it is used |
| --- | --- |
| `Massive/` | Generated market history, downloaded provider data, research outputs, and paper accounts |
| `Massive/prices.sqlite3` and companion files | Generated daily price history and related SQLite tables |
| `Massive/Research/` | Generated test results for strategies, reports, jobs, observation versions, and experiment records |
| `.env.local`, `keys/`, Schwab token files | Local credentials and sign-in state |
| `.venv/`, `server/node_modules/`, `.runtime/` | Local dependencies and runtimes |
| `logs/`, `models/` | Local runtime logs and optional model downloads |
| `ADX worksheet 2.0.xlsm` | Optional workbook for manual Excel updates. Use your own local copy when running an update. |

`PRICES_DATA_DIR` can point to another local data folder. `ADX_WORKBOOK_PATH` overrides the workbook path. Settings and other runtime files can still be written beside the code, so use a local clone even if the data path is overridden.

## Commands from a local clone

```powershell
.\setup.ps1
.\start-server.ps1
.\run-paper-daily.ps1
.\test-baseline.ps1
```

Run the baseline before sharing a substantial change. Commit and push the feature branch when the work is ready for the other collaborator to review or pull.
