#Requires -Version 5.1
<#
.SYNOPSIS
Back up the Compose PostgreSQL database (not PGlite) as a custom pg_dump archive.
.EXAMPLE
.\ops\backup-pg.ps1 -Directory .\backups -Compression 6
.EXAMPLE
.\ops\backup-pg.ps1 -Directory .\backups -Prune -KeepDays 30
.NOTES
Requires Docker Compose and the running postgres service. Use a private directory.
Compression is 0 (off) through 9. No deletion by default. -Prune removes only
this script's completed archives older than KeepDays after a successful backup.
Restore with pg_restore into a separate empty database. Keep the vault key separately.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$Directory,
    [ValidateRange(0,9)][int]$Compression = 6,
    [ValidateRange(1,3650)][int]$KeepDays = 14,
    [switch]$Prune
)

$ErrorActionPreference = 'Stop'
$compose = Join-Path (Split-Path -Parent $PSScriptRoot) 'docker-compose.yml'
$folder = [IO.Directory]::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Directory))
$name = 'selection-pg-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N') + '.dump'
$archive = Join-Path $folder.FullName $name
$partial = "$archive.partial"
$remote = "/tmp/$name"

function Invoke-SelectionCompose([string[]]$Arguments) {
    & docker compose -f $compose @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Docker Compose failed ($LASTEXITCODE)" }
}

# Avoid PowerShell 5.1 text redirection, which corrupts binary pg_dump output.
try {
    Invoke-SelectionCompose @('exec','-T','-u','postgres','postgres','pg_dump','-U','selection','-d','selection','-Fc','-Z',"$Compression",'-f',$remote)
    Invoke-SelectionCompose @('exec','-T','-u','postgres','postgres','pg_restore','--list',$remote) | Out-Null
    Invoke-SelectionCompose @('cp',"postgres:$remote",$partial)
    if ((Get-Item -LiteralPath $partial).Length -eq 0) { throw 'Empty archive' }
    [IO.File]::Move($partial, $archive)
} finally {
    if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial }
    & docker compose -f $compose exec -T -u postgres postgres rm -f $remote
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove container file $remote" }
}

Write-Output $archive
if ($Prune) {
    $cutoff = [DateTime]::UtcNow.AddDays(-$KeepDays)
    Get-ChildItem -LiteralPath $folder.FullName -File | Where-Object {
        $_.Name -cmatch '^selection-pg-\d{8}-\d{6}-[a-f0-9]{32}\.dump$' -and $_.LastWriteTimeUtc -lt $cutoff
    } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
}
