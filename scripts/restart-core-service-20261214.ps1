# One-time task (requested by the user 2026-12-14): recreate core-service
# so it picks up the new SCALE_MIN_VALID_WEIGHT_KG=5000 value from .env.
# `docker compose restart` would NOT pick this up — env vars are baked into
# a container at creation, not re-read on a plain restart — so this uses
# `up -d`, which detects the changed .env and recreates the container.
# Scheduled via Windows Task Scheduler to run once at 23:59 on 2026-12-14
# (task name below); deletes its own task at the end so it can never run a
# second time.

$TaskName = 'EixoLink-RestartCoreService-20261214'
$RepoRoot = 'C:\EixoLink'
$LogFile = Join-Path $RepoRoot 'data\restart-core-service-20261214.log'

function Write-Log([string]$msg) {
    $line = "[$(Get-Date -Format o)] $msg"
    Add-Content -Path $LogFile -Value $line
}

Set-Location $RepoRoot
try {
    Write-Log 'Recreating core-service via docker compose up -d...'
    $output = & docker compose -f docker/docker-compose.yml up -d core-service 2>&1 | Out-String
    Write-Log $output
    Write-Log 'docker compose up -d core-service completed.'
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
}

try {
    schtasks /Delete /TN $TaskName /F | Out-Null
    Write-Log "Deleted scheduled task `"$TaskName`" (one-time run complete)."
} catch {
    Write-Log "Could not delete scheduled task `"$TaskName`": $($_.Exception.Message)"
}
