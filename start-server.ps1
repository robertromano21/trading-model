<#
.SYNOPSIS
Starts the local Prices dashboard in the current PowerShell window.
.DESCRIPTION
Reads JSON and SQLite history from the project's Massive folder by default.
Uses ADX worksheet 2.0.xlsm in the project folder for Excel updates.
Set PRICES_DATA_DIR or ADX_WORKBOOK_PATH in PowerShell to use different paths.
Each launch updates SQLite with the latest daily market prices from Massive.
Set MASSIVE_API_KEY in the environment or .env.local to enable downloads.
Local JSON imports need no API key.
Choose a date, a date range, or all pending files in the dashboard.
Use the History tab to build local SQLite history and look up a ticker.
Select Update Excel with latest session to refresh the workbook.
Stop the server with Ctrl+C, or close the last dashboard browser tab
(it exits after a short grace period so reloads and other tabs stay up).
Set DASHBOARD_AUTO_SHUTDOWN=off to keep it running with no tab open.
-Overnight keeps the dashboard running with no browser tabs until you stop it.
-StrategyWorkers overrides the number of concurrent generated backtests for this launch.
A long Schwab daily backfill keeps running after the dashboard exits.
Use -NoBrowser to skip opening localhost.
The default launch reuses a running dashboard or picks a free port when
starting with a different configuration.
Run this script as .\start-server.ps1 (note the backslash).
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 3003,
    [switch]$NoBrowser,
    [switch]$Overnight,
    [ValidateRange(1, 24)]
    [int]$StrategyWorkers
)

$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$serverDirectory = Join-Path $projectRoot 'server'

function Test-LocalPortInUse([int]$LocalPort) {
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
        $client.Connect('127.0.0.1', $LocalPort)
        return $true
    }
    catch [System.Net.Sockets.SocketException] {
        return $false
    }
    finally {
        $client.Dispose()
    }
}

$requestedPort = $Port
$usesOverrides = $env:MASSIVE_API_KEY -or $env:PRICES_DATA_DIR -or $env:ADX_WORKBOOK_PATH -or $env:PRICES_PYTHON
while (Test-LocalPortInUse $Port) {
    $url = "http://localhost:$Port"
    if (-not $usesOverrides) {
        $health = $null
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -UseBasicParsing -TimeoutSec 2
        }
        catch {
            # A different service may own this port.
        }
        if ($health.service -eq 'prices-dashboard') {
            if ($Overnight -or $StrategyWorkers) {
                throw "Prices Dashboard is already running on port $Port. Stop it with Ctrl+C before applying different launch settings."
            }
            $localVersion = (Get-FileHash -LiteralPath (Join-Path $serverDirectory 'server.js') -Algorithm SHA256).Hash
            if ($health.serverVersion -ne $localVersion) {
                throw "An older Prices Dashboard is running on port $Port. Stop it with Ctrl+C in its PowerShell window and run start-server.ps1 again."
            }
            $sync = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/sync-prices" -Method Post `
                -ContentType 'application/json' -Body '{}' -UseBasicParsing -TimeoutSec 5
            Write-Host "Prices dashboard is already running at $url"
            if ($sync.queued) { Write-Host 'Price update queued after the current job.' }
            else { Write-Host 'Checking for the latest market prices.' }
            if (-not $NoBrowser) { Start-Process $url }
            return
        }
    }
    if ($PSBoundParameters.ContainsKey('Port')) {
        throw "Port $Port is already in use. Choose a free port with -Port, or omit -Port to select one automatically."
    }
    $Port += 1
    if ($Port -gt 65535) { throw 'No free dashboard port was found.' }
}
if ($Port -ne $requestedPort) {
    Write-Host "Port $requestedPort is in use. Starting Prices Dashboard at http://localhost:$Port"
}

$runtime = & (Join-Path $projectRoot 'setup.ps1') -PassThru -SkipKeyCheck
$node = $runtime.Node
$python = $runtime.Python

$previousPython = $env:PRICES_PYTHON
$previousPort = $env:PRICES_PORT
$previousBrowser = $env:PRICES_OPEN_BROWSER
$previousStrategyWorkers = $env:TRADING_STRATEGY_WORKERS
$previousAutoShutdown = $env:DASHBOARD_AUTO_SHUTDOWN
Push-Location -LiteralPath $serverDirectory
try {
    $env:PRICES_PYTHON = $python
    $env:PRICES_PORT = "$Port"
    $env:PRICES_OPEN_BROWSER = if ($NoBrowser) { '0' } else { '1' }
    if ($StrategyWorkers) { $env:TRADING_STRATEGY_WORKERS = "$StrategyWorkers" }
    if ($Overnight) { $env:DASHBOARD_AUTO_SHUTDOWN = 'off' }
    & $node (Join-Path $serverDirectory 'server.js')
    if ($LASTEXITCODE -ne 0) { throw "The Node.js server stopped with exit code $LASTEXITCODE." }
}
finally {
    Pop-Location
    $env:PRICES_PYTHON = $previousPython
    $env:PRICES_PORT = $previousPort
    $env:PRICES_OPEN_BROWSER = $previousBrowser
    $env:TRADING_STRATEGY_WORKERS = $previousStrategyWorkers
    $env:DASHBOARD_AUTO_SHUTDOWN = $previousAutoShutdown
}
