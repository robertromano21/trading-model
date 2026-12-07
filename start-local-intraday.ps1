if ((Test-Path -LiteralPath (Join-Path $PSScriptRoot '.trading-model-host')) -and
    ($env:COMPUTERNAME -ne 'MSI' -or $env:TRADING_SHARED_HOST -ne '1')) {
    throw 'This shared checkout runs on MSI. Use the private dashboard, or open start-host.ps1 on MSI.'
}
$ErrorActionPreference = 'Stop'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    throw 'Run setup.ps1 to create the Python environment first.'
}

$dataDirectory = if ($env:PRICES_DATA_DIR) { $env:PRICES_DATA_DIR } else { Join-Path $PSScriptRoot 'Massive' }
$source = Join-Path $dataDirectory 'intraday.sqlite3'
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
if (-not $localAppData) { throw 'Windows could not locate Local AppData.' }
$destination = Join-Path $localAppData 'TradingModel\intraday.sqlite3'

@'
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory


def verify_cache(connection):
    if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise SystemExit("The local intraday cache failed SQLite integrity verification.")
    bars, latest = connection.execute(
        "SELECT COUNT(*), MAX(session_date) FROM intraday_bars"
    ).fetchone()
    if not bars:
        raise SystemExit("The local intraday cache has no bars.")
    return bars, latest


source = Path(sys.argv[1]).resolve()
destination = Path(sys.argv[2]).resolve()
try:
    if destination.is_file():
        with closing(sqlite3.connect(destination.as_uri() + "?mode=ro", uri=True)) as local:
            bars, latest = verify_cache(local)
    else:
        destination.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=destination.parent) as temp:
            staged = Path(temp) / destination.name
            with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original:
                with closing(sqlite3.connect(staged)) as local:
                    original.backup(local)
                    bars, latest = verify_cache(local)
            staged.rename(destination)
except (OSError, sqlite3.Error) as error:
    raise SystemExit(f"Could not prepare the intraday cache from {source}: {error}") from error

print(f"Local intraday cache: {destination} ({bars:,} bars through {latest})")
'@ | & $python -B - $source $destination

if ($LASTEXITCODE -ne 0) { throw 'The cache check failed. The dashboard path was not changed.' }

[Environment]::SetEnvironmentVariable('PRICES_INTRADAY_DB', $destination, 'User')
$env:PRICES_INTRADAY_DB = $destination
$logDirectory = Join-Path $localAppData 'TradingModel\logs'
[Environment]::SetEnvironmentVariable('TRADING_LOG_DIR', $logDirectory, 'User')
$env:TRADING_LOG_DIR = $logDirectory
& (Join-Path $PSScriptRoot 'start-server.ps1')
