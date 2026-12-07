[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$SkipKeyCheck,
    [switch]$PassThru
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$runtime = Join-Path $root '.runtime'
$server = Join-Path $root 'server'
$venv = if ($env:TRADING_PYTHON_VENV) { $env:TRADING_PYTHON_VENV } else { Join-Path $root '.venv' }
$python = Join-Path $venv 'Scripts/python.exe'

$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) {
    $node = Get-ChildItem -LiteralPath $runtime -Directory -Filter 'node-*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'node.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (-not $node) { throw 'Install Node.js 22.13 or newer and reopen PowerShell.' }
& $node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major < 22 || major === 22 && minor < 13 ? 1 : 0)"
if ($LASTEXITCODE -ne 0) { throw 'Node.js 22.13 or newer is required.' }

if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
    if ($Check) { throw 'The local Python environment is missing. Run setup.ps1 to create it.' }
    $basePython = $env:PRICES_PYTHON
    if (-not $basePython) {
        $basePython = (Get-Command python.exe -All -ErrorAction SilentlyContinue |
            Where-Object Source -NotLike '*\Microsoft\WindowsApps\*' | Select-Object -First 1).Source
    }
    if (-not $basePython) {
        $basePython = Get-ChildItem -LiteralPath $runtime -Directory -Filter 'python-*' -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName 'tools/python.exe' } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    if (-not $basePython) {
        $launcher = (Get-Command py.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if ($launcher) { $basePython = & $launcher -3 -c 'import sys; print(sys.executable)' }
    }
    if (-not $basePython) { throw 'Install Python 3.10 or newer and reopen PowerShell.' }
    & $basePython -c 'import sys; sys.exit(sys.version_info < (3, 10))'
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.10 or newer is required.' }
    & $basePython -m venv $venv | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the Python environment.' }
}
& $python -c 'import sys; sys.exit(sys.version_info < (3, 10))'
if ($LASTEXITCODE -ne 0) { throw 'The local Python environment requires Python 3.10 or newer.' }

$requirements = Join-Path $root 'engine/requirements.txt'
$pythonStamp = Join-Path $venv '.requirements.sha256'
$pythonHash = (Get-FileHash -LiteralPath $requirements -Algorithm SHA256).Hash
& $python -c "from importlib.util import find_spec; import sys; sys.exit(any(find_spec(x) is None for x in ('win32com','numpy','pandas','exchange_calendars','schwab','scipy','statsmodels','arch')))"
$pythonMissing = $LASTEXITCODE -ne 0
$requirementsChanged = (Test-Path -LiteralPath $pythonStamp) -and (Get-Content -LiteralPath $pythonStamp -Raw).Trim() -ne $pythonHash
if ($pythonMissing -or $requirementsChanged) {
    if ($Check) { throw 'Python dependencies need an update. Run setup.ps1.' }
    Write-Host 'Installing Python dependencies...'
    & $python -m pip --disable-pip-version-check install -r $requirements | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Could not install Python dependencies.' }
}

Push-Location -LiteralPath $server
try {
    & $node -e "for (const name of ['chart.js','express','onnxruntime-node','phonemizer','retort-js','winston','winston-daily-rotate-file','ws']) { try { require.resolve(name) } catch { process.exit(1) } }"
    $nodeMissing = $LASTEXITCODE -ne 0
    $nodeStamp = Join-Path $server 'node_modules/.package-lock.sha256'
    $nodeHash = (Get-FileHash -LiteralPath (Join-Path $server 'package-lock.json') -Algorithm SHA256).Hash
    $lockChanged = (Test-Path -LiteralPath $nodeStamp) -and (Get-Content -LiteralPath $nodeStamp -Raw).Trim() -ne $nodeHash
    if ($nodeMissing -or $lockChanged) {
        if ($Check) { throw 'Node dependencies need an update. Run setup.ps1.' }
        $npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
        if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'npm is required to install Node.js dependencies.' }
        Write-Host 'Installing Node dependencies...'
        & $npm ci --no-fund | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Could not install Node.js dependencies.' }
    }
    if (-not $Check) { Set-Content -LiteralPath $nodeStamp -Value $nodeHash }
} finally {
    Pop-Location
}

if (-not $PassThru) {
    & $python -m pip --disable-pip-version-check check | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'The Python package check reported incompatible dependencies.' }
}
if (-not $Check) { Set-Content -LiteralPath $pythonStamp -Value $pythonHash }

if (-not $SkipKeyCheck) {
    $envFile = if ($env:TRADING_ENV_FILE) { $env:TRADING_ENV_FILE } else { Join-Path $root '.env.local' }
    & $node -e @'
const fs = require('node:fs');
const file = process.argv[1];
try { if (fs.existsSync(file)) process.loadEnvFile(file); }
catch { console.error('Could not read .env.local.'); process.exit(1); }
for (const [label, key] of [['Massive price sync', 'MASSIVE_API_KEY'], ['FRED macro updates', 'FRED_API_KEY']]) {
  console.log(label + ' - ' + (process.env[key]?.trim() ? 'key configured' : 'add a key in Research & data'));
}
'@ $envFile | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Could not check local key configuration.' }
}

if ($PassThru) { [pscustomobject]@{ Node = $node; Python = $python } }
else { Write-Host 'Local dependencies are ready.' }
