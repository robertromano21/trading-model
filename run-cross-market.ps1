param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot "logs/cross-market-v1"),
    [string]$Python,
    [string]$DataDirectory,
    [ValidateSet("Study", "LongBatch", "DurabilityAudit", "DurabilityScores", "Report", "Register", "VerifyServer", "VerifyEngine", "VerifyAll",
        "WorkerAudit", "MarkerAudit", "GridSignals", "NativeConditions", "ForecastParity", "Expanded", "ETFConditions",
        "OptionsGrid", "OptionConditions", "Benchmarks", "Consensus", "ConsensusAudit", "RuleScores", "SelectorAudit", "ReplayPaper", "LearningReplay", "ReloadHost")]
    [string]$Stage = "Study",
    [ValidateRange(1, 658125)][int]$Batch = 8,
    [switch]$WaitForIdle
)
$ErrorActionPreference = "Stop"
if (!$Python) {
    $Python = Join-Path $PSScriptRoot ".msi-host/.venv/Scripts/python.exe"
    if (!(Test-Path -LiteralPath $Python)) { $Python = Join-Path $PSScriptRoot ".venv/Scripts/python.exe" }
}
$Python = (Get-Item -LiteralPath $Python).FullName
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$env:TRADING_PYTHON = $Python
$env:QUANT_PYTHON = $Python
$env:TRADING_CRYPTO_SNAPSHOT = "off"
$env:OPENBLAS_NUM_THREADS = "1"
$env:OMP_NUM_THREADS = "1"
function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable $($Arguments[0]) exited $LASTEXITCODE" }
}
Push-Location $PSScriptRoot
try {
    switch ($Stage) {
        "VerifyAll" {
            & .\test-baseline.ps1 -Python $Python -OutputDirectory (Join-Path $OutputDirectory "regression")
            if ($LASTEXITCODE -ne 0) { throw "Full regression failed" }
        }
        "VerifyServer" {
            $suites = @(Get-ChildItem -LiteralPath server -Recurse -File | Where-Object {
                $_.Name -match '\.test\.(mjs|js)$' -and $_.FullName -notmatch '[\\/]node_modules[\\/]'
            } | Sort-Object FullName | ForEach-Object FullName)
            if (!$suites.Count) { throw "No server tests found" }
            $log = Join-Path $OutputDirectory "server-regression.tap"
            Push-Location server
            try {
                & node --test --test-concurrency=4 --test-timeout=120000 --test-reporter=tap @suites > $log
                if ($LASTEXITCODE -ne 0) { throw "Server tests failed. See $log" }
                Get-Content -LiteralPath $log -Tail 9
            } finally { Pop-Location }
        }
        "VerifyEngine" {
            Push-Location engine
            try { Invoke-Checked $Python @("-m","unittest","test_cross_market","test_options") }
            finally { Pop-Location }
        }
        "LongBatch" {
            Invoke-Checked $Python @("engine/cross_market_direction.py","--out",$OutputDirectory,"--batch",$Batch)
            Invoke-Checked $Python @("engine/cross_market_durability_audit.py","--out",$OutputDirectory,"--scores")
        }
        "DurabilityScores" { Invoke-Checked $Python @("engine/cross_market_durability_audit.py","--out",$OutputDirectory,"--scores") }
        "DurabilityAudit" { Invoke-Checked $Python @("engine/cross_market_durability_audit.py","--out",$OutputDirectory) }
        "WorkerAudit" { Invoke-Checked $Python @("engine/cross_market_worker_evidence.py","--out",$OutputDirectory) }
        "MarkerAudit" { Invoke-Checked $Python @("engine/cross_market_markers.py","--out",$OutputDirectory,"--register") }
        "GridSignals" { Invoke-Checked $Python @("engine/cross_market_signal_pool.py","--out",$OutputDirectory,"--workers","3","--register") }
        "NativeConditions" { Invoke-Checked $Python @("engine/cross_market_native_conditions.py","--out",$OutputDirectory,"--register") }
        "ForecastParity" { Invoke-Checked $Python @("engine/cross_market_native_conditions.py","--out",$OutputDirectory,"--verify-scores") }
        "Expanded" {
            Invoke-Checked $Python @("engine/cross_market_grid.py","--out",$OutputDirectory)
            Invoke-Checked $Python @("engine/cross_market_grid_review.py","--out",$OutputDirectory,"--register")
            Invoke-Checked $Python @("engine/cross_market_grid_tapes.py","--out",$OutputDirectory,"--register")
        }
        "ETFConditions" { Invoke-Checked $Python @("engine/cross_market_grid_tapes.py","--out",$OutputDirectory,"--register") }
        "OptionsGrid" {
            Invoke-Checked $Python @("engine/cross_market_option_grid.py","--out",$OutputDirectory)
            Invoke-Checked $Python @("engine/cross_market_option_conditions.py","--out",$OutputDirectory)
        }
        "OptionConditions" { Invoke-Checked $Python @("engine/cross_market_option_conditions.py","--out",$OutputDirectory) }
        "SelectorAudit" { Invoke-Checked $Python @("engine/cross_market_selector_uncertainty.py","--out",$OutputDirectory) }
        "Benchmarks" { Invoke-Checked $Python @("engine/cross_market_benchmarks.py","--out",$OutputDirectory) }
        "Consensus" { Invoke-Checked $Python @("engine/cross_market_consensus.py","--out",$OutputDirectory,"--register") }
        "ConsensusAudit" { Invoke-Checked $Python @("engine/cross_market_consensus_audit.py","--out",$OutputDirectory) }
        "RuleScores" { Invoke-Checked $Python @("engine/cross_market_rule_scores.py","--out",$OutputDirectory) }
        "LearningReplay" { Invoke-Checked node @("server/replay-cross-market-learning.mjs",$OutputDirectory) }
        "ReplayPaper" { Invoke-Checked node @("server/replay-cross-market.mjs",$OutputDirectory,"efeb257bf8ee9f645b4bb91392df1b5faf0c8a93") }
        "ReloadHost" {
            $url = "http://localhost:3003"
            function Get-HostJson([string]$Route) {
                for ($attempt=0;;$attempt++) {
                    try { return Invoke-RestMethod -TimeoutSec 45 ($url+$Route) }
                    catch [System.Net.WebException] {
                        if (!$WaitForIdle -or $attempt -ge 9 -or $_.Exception.Status -notin @("Timeout","ConnectionClosed","ConnectFailure","ReceiveFailure")) { throw }
                        Start-Sleep -Seconds 3
                    }
                }
            }
            $task = Get-ScheduledTask -TaskName 'Trading Model Host'
            $expectedLauncher = Join-Path $PSScriptRoot 'start-host-at-boot.ps1'
            if ($task.Actions.Arguments -notlike "*$expectedLauncher*") { throw "Unexpected scheduled host launcher" }
            $health = Get-HostJson "/api/health"
            $life = Get-HostJson "/api/lifecycle"
            $state = Get-HostJson "/api/status"
            $auto = Get-HostJson "/api/autopilot"
            $before = Get-HostJson "/api/paper/dynamic"
            if ($health.projectDir -ne $PSScriptRoot -or $state.dataDir -ne (Join-Path $PSScriptRoot ".msi-host\Massive")) {
                throw "Unexpected active workspace or account directory"
            }
            if ($WaitForIdle -and ($state.job.status -eq "running" -or $auto.running)) {
                Write-Output "Waiting for the active scheduled work to finish before reloading the host."
                do {
                    Start-Sleep -Seconds 30
                    $state=Get-HostJson "/api/status"
                    $auto=Get-HostJson "/api/autopilot"
                } while ($state.job.status -eq "running" -or $auto.running)
                $life=Get-HostJson "/api/lifecycle"
                $health=Get-HostJson "/api/health"
                if ($health.projectDir -ne $PSScriptRoot -or $state.dataDir -ne (Join-Path $PSScriptRoot ".msi-host\Massive")) {
                    throw "Workspace changed while waiting for the host"
                }
                $before=Get-HostJson "/api/paper/dynamic"
            }
            if ($state.job.status -eq "running" -or $auto.running) { throw "An active data or autopilot job is using the host" }
            $node = Get-Process -Id $life.pid
            if ($node.ProcessName -ne "node" -or !$life.running) { throw "Unexpected dashboard process" }
            $originalPid = $node.Id
            $expectedVersion = (& node --input-type=module -e "import {paperEngineVersion} from './server/dynamic-paper-policy.js';console.log(paperEngineVersion)")
            if (!$expectedVersion -or $LASTEXITCODE -ne 0) { throw "Missing paper engine fingerprint" }
            $checkpointFile=Join-Path $OutputDirectory 'host-reload-checkpoint.json'
            $ledgerFile=Join-Path $OutputDirectory 'host-ledger-before.json'
            $verificationFile=Join-Path $OutputDirectory 'host-verification.json'
            $checkpoint=$null
            if (Test-Path -LiteralPath $checkpointFile) {
                $checkpoint=Get-Content -Raw -LiteralPath $checkpointFile | ConvertFrom-Json
                if ($checkpoint.engine -ne $expectedVersion -and (Test-Path -LiteralPath $verificationFile)) { $checkpoint=$null }
            }
            if ($before.engineVersion -ne $expectedVersion) {
                $ops=Get-HostJson "/api/ops/jobs"
                $reauth=Get-HostJson "/api/schwab/reauth"
                if (@($ops.jobs | Where-Object status -eq 'running').Count -or $reauth.job.status -eq 'running' -or
                    (Get-HostJson "/api/autopilot").running -or (Get-HostJson "/api/status").job.status -eq 'running') {
                    throw "A scheduled or dashboard job is active"
                }
            }
            if ($checkpoint -or ((Test-Path -LiteralPath $ledgerFile) -and !(Test-Path -LiteralPath $verificationFile))) {
                Invoke-Checked node @("server/verify-paper-history.mjs","verify",$state.dataDir,$ledgerFile)
            } else {
                Invoke-Checked node @("server/verify-paper-history.mjs","capture",$state.dataDir,$ledgerFile)
            }
            if (!$checkpoint) {
                $checkpoint=[ordered]@{pid=$originalPid;accounts=$before.accounts;enabled=$before.enabled;engine=$expectedVersion;observedUtc=[DateTime]::UtcNow.ToString("o")}
                $checkpoint | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath $checkpointFile
            }
            if ($before.engineVersion -ne $expectedVersion) {
                if ((Get-ScheduledTask -TaskName 'Trading Model Host').State -ne 'Running') { throw "The previous dashboard still serves port 3003 outside its scheduled task. Resume ReloadHost after an orderly host restart. The ledger checkpoint is saved." }
                Stop-ScheduledTask -InputObject $task -ErrorAction Stop
                for ($i=0;$i -lt 60;$i++) {
                    if (!(Get-Process -Id $originalPid -ErrorAction SilentlyContinue) -and
                        (Get-ScheduledTask -TaskName 'Trading Model Host').State -ne 'Running') { break }
                    Start-Sleep -Seconds 1
                }
                if (Get-Process -Id $originalPid -ErrorAction SilentlyContinue) { throw "The old host is still serving. Check the scheduled task before restarting." }
                Start-ScheduledTask -InputObject $task -ErrorAction Stop
            }
            $after=$null
            for ($i=0;$i -lt 60;$i++) {
                try {
                    $after=Invoke-RestMethod -TimeoutSec 8 "$url/api/paper/dynamic"
                    if ($after.engineVersion -eq $expectedVersion) { break }
                } catch {}
                Start-Sleep -Seconds 2
            }
            if ($after.engineVersion -ne $expectedVersion -or $after.accounts -lt $checkpoint.accounts -or $checkpoint.enabled -ne $after.enabled) {
                throw "Could not verify the running paper engine, account count and saved program status"
            }
            $newLife=Invoke-RestMethod -TimeoutSec 15 "$url/api/lifecycle"
            $ledgerCheck=(& node server/verify-paper-history.mjs verify $state.dataDir $ledgerFile | ConvertFrom-Json)
            if ($LASTEXITCODE -ne 0 -or !$ledgerCheck) { throw "Historical ledger verification failed" }
            $verify=[ordered]@{beforePid=$checkpoint.pid;afterPid=$newLife.pid;engine=$after.engineVersion;scope=$after.sharedPolicyScope;
                beforeAccounts=$checkpoint.accounts;afterAccounts=$after.accounts;enabled=$after.enabled;history=$ledgerCheck;verifiedUtc=[DateTime]::UtcNow.ToString("o")}
            $verify | ConvertTo-Json | Set-Content -Encoding UTF8 $verificationFile
            $verify | ConvertTo-Json -Compress
        }
        "Register" { Invoke-Checked $Python @("engine/cross_market_registry.py","--out",$OutputDirectory) }
        "Report" { Invoke-Checked $Python @("engine/cross_market_report.py","--out",$OutputDirectory) }
        "Study" {
            $argsSnapshot = @("engine/cross_market_snapshot.py","--out",$OutputDirectory)
            if ($DataDirectory) { $argsSnapshot += @("--data",$DataDirectory) }
            Invoke-Checked $Python $argsSnapshot
            Invoke-Checked node @("server/audit-cross-market.mjs",$OutputDirectory)
            foreach ($study in @("verify_inputs","coverage","catalog","replay","study","direction","options","intraday","alternatives")) {
                $arguments = @("engine/cross_market_$study.py","--out",$OutputDirectory)
                if ($study -eq "replay") { $arguments += @("--id","2","--id","3") }
                Invoke-Checked $Python $arguments
            }
            Invoke-Checked node @("server/replay-cross-market.mjs",$OutputDirectory,"efeb257bf8ee9f645b4bb91392df1b5faf0c8a93")
            Invoke-Checked $Python @("engine/cross_market_report.py","--out",$OutputDirectory)
        }
    }
    if ($Stage -in @("Register","Expanded","Consensus","Report","Study")) {
        Invoke-Checked $Python @("engine/publish_research_leaderboard.py","--out",$OutputDirectory)
    }
} finally { Pop-Location }
