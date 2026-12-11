param([string]$OutputDirectory, [string]$Python)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
if (!$OutputDirectory) {
    $OutputDirectory = Join-Path $root ("logs/test-baseline-" + [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss-fff"))
}
if (!$Python) { $Python = Join-Path $root ".venv/Scripts/python.exe" }
$output = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
$env:TRADING_CRYPTO_SNAPSHOT = "off"
$env:OPENBLAS_NUM_THREADS = "1"
$env:OMP_NUM_THREADS = "1"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Invoke-BaselineSuite($Name, $Directory, $Executable, $Arguments) {
    Push-Location $Directory
    try {
        $started = [DateTime]::UtcNow
        $log = Join-Path $output "$Name.log"
        # Windows PowerShell can wrap native stderr as errors, even on success.
        $ErrorActionPreference = "Continue"
        $stream = [IO.FileStream]::new($log, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
        $writer = [IO.StreamWriter]::new($stream)
        try {
            $writer.AutoFlush = $true
            & $Executable @Arguments 2>&1 | ForEach-Object { $writer.WriteLine("$_") }
            $code = $LASTEXITCODE
        } finally { $writer.Dispose() }
        Write-Host "$Name exited $code. $log"
        [ordered]@{ exitCode = $code; seconds = ([DateTime]::UtcNow - $started).TotalSeconds; log = "$Name.log" }
    } finally { Pop-Location }
}

if (!(Test-Path -LiteralPath $Python -PathType Leaf)) { $Python = (Get-Command $Python).Source }
$server = Join-Path $root "server"
$tests = @(Get-ChildItem -LiteralPath $server -Recurse -File |
    Where-Object { $_.Name -match '\.test\.(mjs|js)$' -and $_.FullName -notmatch '[\\/]node_modules[\\/]' } |
    Sort-Object FullName | ForEach-Object FullName)
if (!$tests.Count) { throw "No server tests found." }
$changedFiles = [ordered]@{}
git -C $root -c core.quotePath=false ls-files --modified --others --exclude-standard |
    Sort-Object -Unique | ForEach-Object {
        $file = Join-Path $root $_
        if (Test-Path -LiteralPath $file -PathType Leaf) { $changedFiles[$_] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
    }
$result = [ordered]@{
    startedUtc = [DateTime]::UtcNow.ToString("o")
    commit = (git -C $root rev-parse HEAD)
    workingTree = @(git -C $root status --short)
    modifiedFileSha256 = $changedFiles
    node = (node --version)
    python = (& $Python --version)
    serverTests = @($tests | ForEach-Object { $_.Substring($server.Length + 1).Replace('\', '/') })
    cryptoSnapshot = $env:TRADING_CRYPTO_SNAPSHOT
    data = "Repository test fixtures and any local inputs used by the suites. See test logs for skips."
    suites = [ordered]@{}
}
$result.suites.server = Invoke-BaselineSuite "server" $server "node" (@("--test", "--test-concurrency=4", "--test-timeout=120000", "--test-reporter=tap") + $tests)
$priorData = $env:PRICES_DATA_DIR
$engineFixtures = Join-Path $output ("engine-fixtures-" + [Guid]::NewGuid().ToString("N"))
$result.engineFixtureDirectory = (New-Item -ItemType Directory -Path $engineFixtures).FullName
try {
    # Some paper-trader tests refresh the default analyst scorecard as part of a paper day.
    $env:PRICES_DATA_DIR = $engineFixtures
    $result.suites.engine = Invoke-BaselineSuite "engine" (Join-Path $root "engine") $Python @("-W", "ignore::DeprecationWarning", "-m", "unittest", "discover", "-p", "test_*.py")
} finally {
    $env:PRICES_DATA_DIR = $priorData
}
$result | ConvertTo-Json -Depth 8 | Set-Content -Encoding UTF8 (Join-Path $output "baseline.json")
if ($result.suites.server.exitCode -ne 0 -or $result.suites.engine.exitCode -ne 0) { exit 1 }
