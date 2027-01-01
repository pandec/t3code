# Private fork: runs on a NitroPC. machine-update.ts sends it over SSH on stdin, so nothing is
# installed there and Preflight leaves no file behind. Windows PowerShell 5.1, ASCII only.
param(
  [Parameter(Mandatory = $true)][ValidateSet('Preflight', 'Deploy')][string]$Mode,
  [string]$Revision,
  [string]$Digest,
  [string]$NodeVersion
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = "$env:LOCALAPPDATA\Programs\NitroDev"
$repo = "$HOME\repos\t3code"
$data = "$HOME\.t3\userdata"
$launcher = "$root\bin\t3.cmd"
$task = "T3 Code - $env:USERNAME"
$utf8 = New-Object Text.UTF8Encoding $false
$latin1 = [Text.Encoding]::GetEncoding(28591)

function Get-ActiveRelease {
  $text = [IO.File]::ReadAllText($launcher)
  $release = [regex]::Match($text, '\\releases\\([a-f0-9]+)\\dist\\bin\.mjs').Groups[1].Value
  $node = [regex]::Match($text, 'node-v[\d.]+-win-x64').Value
  if (!$release -or !$node) { throw "Unknown runtime layout in $launcher" }
  @{ Text = $text; Release = $release; Node = $node }
}

function Test-Server($release) {
  try {
    $state = [IO.File]::ReadAllText("$data\server-runtime.json") | ConvertFrom-Json
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.pid)"
    return $process.CommandLine.Contains("$root\releases\$release\dist\bin.mjs") -and
      (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "$($state.origin)/").StatusCode -eq 200
  } catch { return $false }
}

function Assert-Idle($active) {
  # The task can read Ready while its server still runs, so ask the server.
  if (!(Test-Server $active.Release)) { throw "T3 Code is not running on $($active.Release)" }
  # Single quotes and backticks only: PowerShell 5.1 drops double quotes from native arguments.
  $query = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const count = (sql) => db.prepare(sql).get().n;
const runs = count(`SELECT count(*) n FROM orchestration_v2_projection_runs
  WHERE status IN ('preparing', 'starting', 'running', 'waiting')`);
const tasks = count(`SELECT count(*) n FROM orchestration_v2_projection_provider_threads
  WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0`);
console.log(runs + ' ' + tasks);
'@
  $counts = & "$root\$($active.Node)\node.exe" -e $query "$data\statev2.sqlite"
  if ($LASTEXITCODE -or $counts -notmatch '^\d+ \d+$') { throw 'Could not read the thread state' }
  if ($counts -ne '0 0') {
    $runs, $tasks = $counts -split ' '
    throw "T3 Code is busy: $runs active runs, $tasks threads with background work"
  }
}

function Get-CpaToken($claude) {
  # The unsigned launchers in bin read the sealed token themselves. Without them, Claude Code and
  # Codex call the helper, so use the command that they are configured with.
  if ($claude.StartsWith("$root\bin\", [StringComparison]::OrdinalIgnoreCase)) {
    Add-Type -AssemblyName System.Security
    $sealed = [IO.File]::ReadAllBytes("$root\Secrets\cliproxyapi.dpapi")
    return [Text.Encoding]::UTF8.GetString(
      [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'LocalMachine'))
  }
  $settings = [IO.File]::ReadAllText("$HOME\.claude\settings.json") | ConvertFrom-Json
  if (!$settings.apiKeyHelper -or !$settings.env.ANTHROPIC_BASE_URL) {
    throw 'Claude Code is not set up for CLIProxyAPI'
  }
  if ([IO.File]::ReadAllText("$HOME\.codex\config.toml") -notmatch '(?m)^auth = .*Get-CpaToken\.ps1') {
    throw 'Codex is not set up for CLIProxyAPI'
  }
  $token = cmd.exe /d /c $settings.apiKeyHelper
  if ($LASTEXITCODE) { throw 'The CLIProxyAPI token helper failed' }
  return $token
}

# Errors here must never contain the token.
function Assert-Agents {
  $line = [regex]::Match([IO.File]::ReadAllText("$root\serve.cmd"), '(?im)^set "PATH=([^"]*)"').Groups[1].Value
  if (!$line) { throw 'serve.cmd sets no PATH' }
  $inherited = $env:Path
  try {
    # The T3 server looks in the registry PATH first, then in the PATH that serve.cmd gave it.
    $env:Path = @(
      [Environment]::GetEnvironmentVariable('Path', 'Machine')
      [Environment]::GetEnvironmentVariable('Path', 'User')
      $line.Replace('%PATH%', '')
    ) -join ';'
    $paths = @{}
    foreach ($tool in 'claude', 'codex') {
      $found = Get-Command $tool -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
      if (!$found -or !$found.Source.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
        throw "T3 Code does not find the NitroDev $tool on its PATH"
      }
      $version = & $found.Source --version
      if ($LASTEXITCODE -or !$version) { throw "$($found.Source) does not start" }
      $paths[$tool] = $found.Source
      "${tool}: $version ($($found.Source))"
    }
    $base = [regex]::Match([IO.File]::ReadAllText("$HOME\.codex\config.toml"), '(?m)^base_url = "([^"]+)"').Groups[1].Value
    if (!$base) { throw 'Codex has no CLIProxyAPI address' }
    $token = Get-CpaToken $paths['claude']
    if (!$token) { throw 'No CLIProxyAPI token' }
    for ($try = 1; ; $try++) {
      try {
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Uri "$base/models" -Headers @{ Authorization = "Bearer $token" } | Out-Null
        break
      } catch {
        if ($try -ge 3) { throw "CLIProxyAPI did not accept the token: $($_.Exception.Message)" }
        Start-Sleep -Seconds 3
      }
    }
    'CLIProxyAPI accepts the token'
  } finally {
    $env:Path = $inherited
  }
}

# Stop-ScheduledTask ends only cmd.exe. An orphaned node.exe keeps the port and the log file, and
# the next start fails.
function Stop-Server {
  $ids = @()
  if (Test-Path "$data\server-runtime.json") {
    $ids += ([IO.File]::ReadAllText("$data\server-runtime.json") | ConvertFrom-Json).pid
  }
  $shells = @(Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains("$root\serve.cmd") } |
      ForEach-Object { $_.ProcessId })
  $ids += @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.ParentProcessId -in $shells } | ForEach-Object { $_.ProcessId })
  Stop-ScheduledTask -TaskName $task
  foreach ($id in ($ids | Select-Object -Unique)) {
    $server = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if (!$server -or $server.ExecutablePath -notlike "$root\node-v*\node.exe" -or
      !$server.CommandLine.Contains("$root\releases\")) { continue }
    # taskkill reports children that are already exiting; the loop below decides.
    cmd.exe /d /c "taskkill.exe /PID $id /T /F >nul 2>&1"
    for ($i = 0; $i -lt 20 -and (Get-Process -Id $id -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
    if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw "Could not stop server process $id" }
  }
}

function Wait-Server($release) {
  $deadline = (Get-Date).AddSeconds(120)
  do {
    Start-Sleep -Seconds 2
    if (Test-Server $release) { return }
  } while ((Get-Date) -lt $deadline)
  throw "The server did not start on $release"
}

# Only a changed Node version touches these files and the user PATH, and only its folder name.
# open-t3.ps1 rejects a server that runs on another Node path, so the pins must follow t3.cmd.
function Set-NodePin($from, $to) {
  foreach ($name in 'serve.cmd', 'open-t3.ps1', 'Sync-NitroAccess.ps1') {
    $file = "$root\$name"
    if (!(Test-Path $file)) { continue }
    $text = $latin1.GetString([IO.File]::ReadAllBytes($file))
    if ($text.Contains($from)) { [IO.File]::WriteAllBytes($file, $latin1.GetBytes($text.Replace($from, $to))) }
  }
  # [Environment]::SetEnvironmentVariable would flatten %VAR% entries.
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try {
    $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    if ($userPath.Contains($from)) { $key.SetValue('Path', $userPath.Replace($from, $to), $key.GetValueKind('Path')) }
  } finally { $key.Close() }
}

function Invoke-Preflight {
  $active = Get-ActiveRelease
  Assert-Idle $active
  Assert-Agents | Out-Null
  Set-Location $repo
  $branch = git branch --show-current
  if ($LASTEXITCODE -or $branch -ne 'dev') { throw "Expected the dev branch in $repo" }
  $changes = git status --porcelain
  if ($LASTEXITCODE) { throw "Could not read $repo" }
  $dirty = if ($changes) { '1' } else { '0' }
  [Console]::Out.Write("`0__T3_PREFLIGHT_V1__`0$repo`0$branch`0$dirty`0$($active.Release)`0")
}

function Invoke-Deploy {
  if ($Revision -notmatch '^[a-f0-9]{40}$' -or $Digest -notmatch '^[a-f0-9]{64}$' -or
    $NodeVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release' }
  $ref = $Revision.Substring(0, 8)
  $active = Get-ActiveRelease
  if ($active.Release -eq $ref) { throw "$ref is already active" }
  $newNode = "node-v$NodeVersion-win-x64"
  $node = "$root\$newNode\node.exe"
  if (!(Test-Path $node)) { throw "Install $newNode in $root first" }

  $archive = "$root\downloads\nitro-$ref.tgz"
  if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $Digest) { throw 'Archive checksum mismatch' }
  $runtime = "$root\releases\$ref"
  # A release that never became active, or was rolled back, is safe to replace.
  if (Test-Path $runtime) { Remove-Item -LiteralPath $runtime -Recurse -Force }
  New-Item -ItemType Directory $runtime | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $runtime
  if ($LASTEXITCODE -or !(Test-Path "$runtime\dist\client\index.html")) { throw 'Extraction failed' }
  Remove-Item -LiteralPath $archive
  & $node "$runtime\dist\bin.mjs" --version
  if ($LASTEXITCODE) { throw 'Runtime check failed' }
  Push-Location $runtime
  try {
    & $node -e "require('node-pty');require('koffi');require('ffi-rs')"
    if ($LASTEXITCODE) { throw 'Native dependency check failed' }
  } finally { Pop-Location }

  Set-Location $repo
  if ((git branch --show-current) -ne 'dev' -or (git status --porcelain) -or $LASTEXITCODE) { throw 'Expected a clean dev checkout' }
  git fetch --quiet origin dev
  if ($LASTEXITCODE) { throw 'Could not fetch dev' }
  git merge --quiet --ff-only $Revision
  if ($LASTEXITCODE -or (git rev-parse HEAD) -ne $Revision) { throw 'Could not fast-forward the checkout' }

  # A failure here, before the stop, leaves the old server running. It also proves that a failure
  # of the same check after the switch comes from the update.
  Assert-Agents | Out-Null
  Assert-Idle $active
  $next = $active.Text.Replace("\releases\$($active.Release)\", "\releases\$ref\").Replace($active.Node, $newNode)
  $saved = "$root\backups\before-$ref"
  $switched = $false
  try {
    Stop-Server
    New-Item -ItemType Directory $saved -Force | Out-Null
    Remove-Item "$saved\statev2.sqlite*"
    Copy-Item "$data\statev2.sqlite*" $saved
    [IO.File]::WriteAllText("$root\bin\t3-before-$ref.cmd", $active.Text, $utf8)
    $switched = $true
    [IO.File]::WriteAllText($launcher, $next, $utf8)
    if ($active.Node -ne $newNode) { Set-NodePin $active.Node $newNode }
    Start-ScheduledTask -TaskName $task
    Wait-Server $ref
    Assert-Agents
  } catch {
    $reason = "$_"
    if ($switched) {
      Stop-Server
      [IO.File]::WriteAllText($launcher, $active.Text, $utf8)
      if ($active.Node -ne $newNode) { Set-NodePin $newNode $active.Node }
      # The new server may have migrated the database, which the old one cannot be trusted to open.
      Remove-Item "$data\statev2.sqlite*"
      Copy-Item "$saved\statev2.sqlite*" $data
    }
    Start-ScheduledTask -TaskName $task
    try { Wait-Server $active.Release } catch { throw "$reason. Then the rollback failed: $_" }
    throw "$reason. Rolled back to $($active.Release)"
  }
  "$env:COMPUTERNAME now runs $ref"
}

try {
  if ($env:COMPUTERNAME -notlike '*-NitroPC' -or !(Test-Path $launcher)) { throw 'This is not a NitroPC with T3 Code' }
  $env:Path = "$root\Git\cmd;$env:Path"
  if ($Mode -eq 'Preflight') { Invoke-Preflight } else { Invoke-Deploy }
  exit 0
} catch {
  [Console]::Error.WriteLine("$_")
  exit $(if ($Mode -eq 'Preflight') { 46 } else { 47 })
}
