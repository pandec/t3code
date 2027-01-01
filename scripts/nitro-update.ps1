# Private fork: runs on a NitroPC. machine-update.ts sends it over SSH on stdin, and Preflight leaves
# no file behind. Deploy prepares the release, then runs Switch as a scheduled task, because a lost
# SSH session kills its processes and would leave the server down. Windows PowerShell 5.1, ASCII only.
param(
  [Parameter(Mandatory = $true)][ValidateSet('Preflight', 'Deploy', 'Switch')][string]$Mode,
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
$switchTask = "T3 Code update - $env:USERNAME"
$result = "$root\update-result.txt"
$source = $MyInvocation.MyCommand.ScriptBlock.ToString()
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
  # Like hasProviderWork in apps/server/src/background/KeepAwake.ts, plus monitors and background
  # commands, which a restart ends too. Single quotes and backticks only, because PowerShell 5.1
  # drops double quotes from native arguments.
  $query = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const count = (sql) => db.prepare(sql).get().n;
const live = `EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t
  WHERE t.thread_id = work.thread_id AND t.deleted_at IS NULL)`;
const runs = count(`SELECT count(*) n FROM orchestration_v2_projection_runs work
  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting') AND ${live}
    AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)`);
const tasks = count(`SELECT count(*) n FROM orchestration_v2_projection_provider_threads work
  WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 AND ${live}`);
const agents = count(`SELECT count(*) n FROM orchestration_v2_projection_subagents work
  WHERE origin = 'provider_native' AND status = 'running' AND ${live}
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t
      WHERE t.thread_id = work.thread_id AND t.archived_at IS NOT NULL)`);
console.log(runs + ' ' + (tasks + agents));
'@
  $counts = & "$root\$($active.Node)\node.exe" -e $query "$data\statev2.sqlite"
  if ($LASTEXITCODE -or $counts -notmatch '^\d+ \d+$') { throw 'Could not read the thread state' }
  if ($counts -ne '0 0') {
    $runs, $tasks = $counts -split ' '
    throw "T3 Code is busy: $runs active runs, $tasks background tasks or subagents"
  }
}

# Returns stdout. A tool that hangs after the server stopped must fail here, or no rollback runs.
function Invoke-Tool($file, $arguments) {
  $info = New-Object Diagnostics.ProcessStartInfo $file, $arguments
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $process = [Diagnostics.Process]::Start($info)
  try {
    $process.StandardInput.Close()
    $output = $process.StandardOutput.ReadToEndAsync()
    if (!$process.WaitForExit(30000) -or !$output.Wait(5000)) {
      cmd.exe /d /c "taskkill.exe /PID $($process.Id) /T /F >nul 2>&1"
      throw "$file did not finish in time"
    }
    if ($process.ExitCode) { throw "$file failed with exit code $($process.ExitCode)" }
    $output.Result.Trim()
  } finally { $process.Dispose() }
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
  return Invoke-Tool "$env:SystemRoot\System32\cmd.exe" "/d /c $($settings.apiKeyHelper)"
}

# Errors here must never contain the token.
function Assert-Agents {
  $line = [regex]::Match([IO.File]::ReadAllText("$root\serve.cmd"), '(?im)^set "PATH=([^"]*)"').Groups[1].Value
  if (!$line) { throw 'serve.cmd sets no PATH' }
  $inherited = $env:Path
  try {
    # The order of readWindowsRegistryPath in packages/shared/src/shell.ts: the PATH that serve.cmd
    # gives the server, then the registry.
    $env:Path = @(
      $line.Replace('%PATH%', '')
      [Environment]::GetEnvironmentVariable('Path', 'Machine')
      [Environment]::GetEnvironmentVariable('Path', 'User')
    ) -join ';'
    $paths = @{}
    foreach ($tool in 'claude', 'codex') {
      $found = Get-Command $tool -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
      if (!$found -or !$found.Source.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
        throw "T3 Code does not find the NitroDev $tool on its PATH"
      }
      $version = Invoke-Tool $found.Source '--version'
      if (!$version) { throw "$($found.Source) does not start" }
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
  $userPath = Get-UserPath
  if ($userPath.Contains($from)) { Set-UserPath $userPath.Replace($from, $to) }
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
  $archive = "$root\downloads\nitro-$ref-$($Digest.Substring(0, 8)).tgz"
  try {
    # Windows releases the lock when this process ends. The task covers a switch that outlived it.
    try { $lock = [IO.File]::Open("$root\update.lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { throw 'Another update is still running' }
    $running = Get-ScheduledTask -TaskName $switchTask -ErrorAction SilentlyContinue
    if ($running -and $running.State -in 'Running', 'Queued') { throw 'Another update is still running' }
    Install-Release $ref $archive
    Invoke-SwitchTask
  } finally {
    Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue
    if ($lock) { $lock.Dispose() }
  }
}

function Install-Release($ref, $archive) {
  $active = Get-ActiveRelease
  if ($active.Release -eq $ref) { throw "$ref is already active" }
  $newNode = "node-v$NodeVersion-win-x64"
  $node = "$root\$newNode\node.exe"
  if (!(Test-Path $node)) { throw "Install $newNode in $root first" }

  if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $Digest) { throw 'Archive checksum mismatch' }
  $runtime = "$root\releases\$ref"
  # A release that never became active, or was rolled back, is safe to replace.
  if (Test-Path $runtime) { Remove-Item -LiteralPath $runtime -Recurse -Force }
  New-Item -ItemType Directory $runtime | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $runtime
  if ($LASTEXITCODE -or !(Test-Path "$runtime\dist\client\index.html")) { throw 'Extraction failed' }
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
}

function Invoke-SwitchTask {
  if (Test-Path $result) { Remove-Item -LiteralPath $result }
  $file = "$root\update.ps1"
  [IO.File]::WriteAllText($file, $source, $utf8)
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument (
    "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$file`" -Mode Switch -Revision $Revision -NodeVersion $NodeVersion")
  # S4U is how the server itself runs. By default a task would not start, or would stop, on battery.
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  Register-ScheduledTask -TaskName $switchTask -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $switchTask
  $deadline = (Get-Date).AddMinutes(12)
  while (!(Test-Path $result)) {
    if ((Get-Date) -gt $deadline) { throw "The update still runs. Its result will be in $result" }
    Start-Sleep -Seconds 1
  }
  Unregister-ScheduledTask -TaskName $switchTask -Confirm:$false
  $code, $text = [IO.File]::ReadAllText($result) -split "`n", 2
  if ($code.Trim() -ne '0') { throw $text.Trim() }
  $text.Trim()
}

# Antivirus and indexing can hold a file for a moment.
function Invoke-Retry($action) {
  for ($try = 1; ; $try++) {
    try { & $action; return } catch { if ($try -ge 10) { throw }; Start-Sleep -Seconds 1 }
  }
}

function Get-UserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  try { [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } finally { $key.Close() }
}

function Set-UserPath($value) {
  # [Environment]::SetEnvironmentVariable would flatten %VAR% entries.
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try { $key.SetValue('Path', $value, $key.GetValueKind('Path')) } finally { $key.Close() }
}

function Restore-Release($before, $saved) {
  # Without the stop, the new server still owns the database, so nothing may be restored under it.
  Stop-Server
  $problems = @()
  foreach ($file in $before.Files.Keys) {
    try {
      Invoke-Retry {
        if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -cne [Convert]::ToBase64String($before.Files[$file])) {
          [IO.File]::WriteAllBytes($file, $before.Files[$file])
        }
      }
    } catch { $problems += "$file was not restored: $_" }
  }
  try { if ((Get-UserPath) -cne $before.UserPath) { Set-UserPath $before.UserPath } } catch { $problems += "The user PATH was not restored: $_" }
  # The new server may have migrated the database, which the old one cannot be trusted to open. An
  # old server without its database would start an empty one, so a failure here must end the rollback.
  try {
    Invoke-Retry {
      Remove-Item "$data\statev2.sqlite*"
      Copy-Item "$saved\statev2.sqlite*" $data
    }
    # The new release would migrate the restored database again.
    if (![IO.File]::ReadAllText($launcher).Contains("\releases\$($before.Release)\")) { throw "$launcher still starts the new release" }
  } catch { throw (@($problems) + "The server stays down. Its database backup is in ${saved}: $_" -join '. ') }
  Start-ScheduledTask -TaskName $task
  try { Wait-Server $before.Release } catch { $problems += "$_" }
  if ($problems) { throw ($problems -join '. ') }
}

function Invoke-Switch {
  $ref = $Revision.Substring(0, 8)
  $newNode = "node-v$NodeVersion-win-x64"
  $active = Get-ActiveRelease
  # A failure here, before the stop, leaves the old server running. It also proves that a failure
  # of the same check after the switch comes from the update.
  Assert-Agents | Out-Null
  $before = @{ Release = $active.Release; Files = @{}; UserPath = Get-UserPath }
  foreach ($file in $launcher, "$root\serve.cmd", "$root\open-t3.ps1", "$root\Sync-NitroAccess.ps1") {
    if (Test-Path $file) { $before.Files[$file] = [IO.File]::ReadAllBytes($file) }
  }
  $next = $active.Text.Replace("\releases\$($active.Release)\", "\releases\$ref\").Replace($active.Node, $newNode)
  $saved = "$root\backups\before-$ref"
  $switched = $false
  Assert-Idle $active
  try {
    Stop-Server
    New-Item -ItemType Directory $saved -Force | Out-Null
    Remove-Item "$saved\statev2.sqlite*"
    Copy-Item "$data\statev2.sqlite*" $saved
    [IO.File]::WriteAllText("$root\bin\t3-before-$ref.cmd", $active.Text, $utf8)
    $switched = $true
    [IO.File]::WriteAllText($launcher, $next, $utf8)
    if ($active.Node -ne $newNode) { Set-NodePin $active.Node $newNode }
    # Before the start: once clients reach the new server, restoring the database would lose their work.
    Assert-Agents
    Start-ScheduledTask -TaskName $task
    Wait-Server $ref
  } catch {
    $reason = "$_"
    try {
      if ($switched) { Restore-Release $before $saved } else { Start-ScheduledTask -TaskName $task; Wait-Server $active.Release }
    } catch { throw "$reason. The rollback to $($active.Release) had problems: $_" }
    throw "$reason. Rolled back to $($active.Release)"
  }
  "$env:COMPUTERNAME now runs $ref"
}

try {
  if ($env:COMPUTERNAME -notlike '*-NitroPC' -or !(Test-Path $launcher)) { throw 'This is not a NitroPC with T3 Code' }
  $env:Path = "$root\Git\cmd;$env:Path"
  if ($Mode -eq 'Switch') {
    try { $report = "0`n$(Invoke-Switch | Out-String)" } catch { $report = "47`n$_" }
    [IO.File]::WriteAllText("$result.tmp", $report, $utf8)
    Move-Item -LiteralPath "$result.tmp" -Destination $result -Force
  } elseif ($Mode -eq 'Deploy') { Invoke-Deploy } else { Invoke-Preflight }
  exit 0
} catch {
  [Console]::Error.WriteLine("$_")
  exit $(if ($Mode -eq 'Preflight') { 46 } else { 47 })
}
