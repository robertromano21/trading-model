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
Startup replaces prior dashboard sessions launched from this checkout.
If another application uses the default port, startup picks a free port.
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
if ((Test-Path -LiteralPath (Join-Path $PSScriptRoot '.trading-model-host')) -and
    ($env:COMPUTERNAME -ne 'MSI' -or $env:TRADING_SHARED_HOST -ne '1')) {
    throw 'This shared checkout runs on MSI. Use the private dashboard, or open start-host.ps1 on MSI.'
}
$projectRoot = $PSScriptRoot
$serverDirectory = Join-Path $projectRoot 'server'
$serverEntry = Join-Path $serverDirectory 'server.js'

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

function Stop-IdentifiedProcess($Record) {
    $process = Get-Process -Id $Record.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return }
    try {
        # Use the creation time as well as the PID so a recycled PID cannot identify a different process.
        $started = $process.StartTime.ToUniversalTime()
        if ([math]::Abs(($started - $Record.CreationDate.ToUniversalTime()).TotalMilliseconds) -gt 1) { return }
        $process.Kill()
        if (!$process.WaitForExit(5000)) { throw "Process $($Record.ProcessId) did not stop." }
    }
    catch {
        if (!$process.HasExited) { throw }
    }
    finally { $process.Dispose() }
}

function Stop-AttachedPythonWorkers($Parent, $Children) {
    foreach ($worker in $Children[[string]$Parent.ProcessId]) {
        if (!$worker -or $worker.CreationDate -lt $Parent.CreationDate) { continue }
        # These workbench processes are independently managed and adoptable across dashboard restarts.
        if ($worker.CommandLine -match '(?:^|[\s\\/"])(?:schwab_daily\.py"?\s+backfill|macro_nowcast\.py"?\s+(?:refresh|research)|macro_backtest\.py"?\s+run)(?:\s|$)') {
            continue
        }
        Stop-IdentifiedProcess $worker
        Stop-AttachedPythonWorkers $worker $Children
    }
}

function Stop-PriorDashboards {
    # Match the absolute entrypoint as Node's script argument, including a path with spaces.
    $entry = [regex]::Escape($serverEntry)
    $entryPattern = '^\s*(?:"[^"]+"|\S+)\s+(?:"{0}"|{0})(?:\s|$)' -f $entry
    $previous = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -match $entryPattern })
    if (!$previous.Count) { return }
    foreach ($old in $previous) {
        Write-Host "Stopping previous Prices Dashboard (PID $($old.ProcessId))."
        Stop-IdentifiedProcess $old
    }
    # Windows retains the creator PID after the dashboard exits. Its children can no longer be replenished by Node.
    $children = @{}
    Get-CimInstance -ClassName Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" | ForEach-Object {
        $key = [string]$_.ParentProcessId
        $children[$key] += @($_)
    }
    foreach ($old in $previous) { Stop-AttachedPythonWorkers $old $children }
}

$runtime = & (Join-Path $projectRoot 'setup.ps1') -PassThru -SkipKeyCheck
$node = $runtime.Node
$python = $runtime.Python

Stop-PriorDashboards
$requestedPort = $Port
while (Test-LocalPortInUse $Port) {
    if ($PSBoundParameters.ContainsKey('Port')) {
        throw "Port $Port is already in use. Choose a free port with -Port, or omit -Port to select one automatically."
    }
    $Port += 1
    if ($Port -gt 65535) { throw 'No free dashboard port was found.' }
}
if ($Port -ne $requestedPort) {
    Write-Host "Port $requestedPort is in use. Starting Prices Dashboard at http://localhost:$Port"
}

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
    & $node $serverEntry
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
