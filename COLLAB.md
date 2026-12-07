# Working from the Windows share

Open the mapped drive or `\\<host>\Trading-Model` with **File → Open Folder** in VS Code. A share gives both collaborators access to the same files and Git checkout. Coordinate file ownership before editing the shared copy. For parallel work, give each person a local clone and a feature branch, then exchange changes through GitHub.

## Editing and running

- Before starting a shared-folder session, agree who owns the files and who will run Git commands. Coordinate pulls, branch changes, merges, and commits because they affect the shared checkout.
- Work on different source files or use separate clones when both people need to edit the same files. Tell each other when a change is ready to integrate or when a local server needs a restart.
- MSI runs the shared dashboard from the OneDrive checkout. Both collaborators use that host through its private Tailscale dashboard. Keep MSI as the sole writer of its paper database. An ignored file created inside OneDrive is still synchronized.
- Use one owner per data directory. MSI is the only writer of the live state under `.msi-host/`. Use the Tailscale dashboard on the other PC. If transferring a permitted data snapshot, stop its writers first or use SQLite's online backup API. Exchange derived reports or snapshots only when the data license permits it.
- Configure Massive and FRED in each local copy. The settings page can write `.env.local` beside the source. The MSI host reads its Schwab credentials, token, and analyst keys from the ignored `.msi-host/` directory. Review staged files before committing.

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

On MSI, the scheduled task and desktop shortcut invoke the machine-local launchers in the OneDrive checkout. The live data, credentials, logs, and Python runtimes are under `.msi-host/`, inside the same OneDrive project. This directory and its ownership marker are ignored by Git. The older `Massive/` copy is retained for comparing the two histories. Keep the OneDrive source and launcher files available offline. Shared edits are served from that checkout. Restart the **Trading Model Host** task to reload Node.js code. The other PC uses the private dashboard in its browser.

## Commands from a local clone

```powershell
.\setup.ps1
.\start-server.ps1
.\run-paper-daily.ps1
.\test-baseline.ps1
```

Run the baseline before sharing a substantial change. Commit and push the feature branch when the work is ready for the other collaborator to review or pull.
