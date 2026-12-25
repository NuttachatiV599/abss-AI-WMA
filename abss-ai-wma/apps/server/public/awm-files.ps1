# AWM file sender. Watches a folder where SAP (or another ERP) puts files, and sends each one to AWM.
# Runs on Windows PowerShell 5.1, which every Windows has; nothing to install.
#
#   Set up, once, as administrator:   powershell -ExecutionPolicy Bypass -File awm-files.ps1 -Setup -Url https://<awm>
#   One round by hand:                powershell -ExecutionPolicy Bypass -File awm-files.ps1
#   Remove:                           Unregister-ScheduledTask -TaskName 'AWM files'
#
# A scheduled task does one round a minute. A file goes from the folder to AWM-sending, and from there to AWM-done, or to
# AWM-error with a .txt beside it that says why. Without an answer it stays in AWM-sending and goes again next round.
# Nothing is sent, and AWM is not called at all, while the folder is empty.

param(
  [switch] $Setup,
  [string] $Url,
  [string] $ConfigPath = (Join-Path $PSScriptRoot 'awm-files.json')
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$TaskName = 'AWM files'
$MaxBytes = 2MB            # AWM refuses more; then only the size is sent
$SettleSeconds = 10        # a file younger than this may still be being written
$Unfinished = '.tmp', '.part', '.filepart', '.crdownload'
$LogPath = Join-Path (Split-Path -Parent $ConfigPath) 'awm-files.log'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Write-Log([string] $Text) {
  if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 5MB) { Move-Item -LiteralPath $LogPath -Destination "$LogPath.old" -Force }
  $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $Text
  Write-Host $line
  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
}

# ─────────────── set up ───────────────

function Install-Sender {
  Add-Type -AssemblyName System.Security
  if (-not $Url) { $script:Url = Read-Host 'ที่อยู่เว็บ AWM (https://...)' }
  $address = $Url.TrimEnd('/')
  if ($address -notmatch '^https://') { throw 'ที่อยู่เว็บต้องขึ้นต้นด้วย https://' }
  $folder = (Read-Host 'โฟลเดอร์ที่ SAP วางไฟล์ เช่น \\server\sap-out').Trim().Trim('"')
  if (-not (Test-Path -LiteralPath $folder -PathType Container)) { throw "เปิดโฟลเดอร์ $folder ไม่ได้" }
  $secret = Read-Host 'คีย์จากหน้า เชื่อมระบบภายนอก (awm_...)' -AsSecureString
  $key = (New-Object Net.NetworkCredential('', $secret)).Password.Trim()

  try { $me = Invoke-RestMethod -Uri "$address/api/v1" -Headers @{ Authorization = "Bearer $key" } -TimeoutSec 60 -UseBasicParsing }
  catch { throw "เรียก AWM ไม่ได้: $($_.Exception.Message)" }
  # Cloudflare Access answers with its own login page while the way in is closed
  if ($me -is [string] -or -not $me.PSObject.Properties['company']) { throw 'AWM ยังไม่เปิดให้ระบบภายนอกเรียก ทำตามขั้นตอนในหน้า เชื่อมระบบภายนอก ก่อน' }
  Write-Host "ต่อกับ $($me.company.name) ได้แล้ว"

  # The key can be read back only on this computer, and the file only by administrators and the account below.
  $account = Get-Credential -Message 'บัญชี Windows ที่เขียนโฟลเดอร์นั้นได้ ใช้ทำงานเบื้องหลัง'
  if (-not $account) { throw 'ต้องใส่บัญชี Windows' }
  $sealed = [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($key), $null, 'LocalMachine'))
  @{ url = $address; folder = $folder; key = $sealed } | ConvertTo-Json | Set-Content -LiteralPath $ConfigPath -Encoding UTF8
  & icacls.exe $ConfigPath /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-18:F' "$($account.UserName):R" | Out-Null
  if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $ConfigPath; throw 'ตั้งสิทธิ์ไฟล์ค่าติดตั้งไม่ได้ ตรวจชื่อบัญชี Windows' }
  if (-not (Test-Path -LiteralPath $LogPath)) { Set-Content -LiteralPath $LogPath -Value '' -Encoding UTF8 }
  & icacls.exe (Split-Path -Parent $LogPath) /grant "$($account.UserName):(OI)(CI)M" | Out-Null

  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ConfigPath `"$ConfigPath`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User $account.UserName -Password $account.GetNetworkCredential().Password -Force | Out-Null
  Write-Host "ติดตั้งแล้ว ดู $folder ทุก 1 นาที บันทึกอยู่ที่ $LogPath"
}

# ─────────────── one round ───────────────

function Read-Config {
  if (-not (Test-Path -LiteralPath $ConfigPath)) { throw 'ยังไม่ได้ติดตั้ง สั่งด้วย -Setup ก่อน' }
  $config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($config.PSObject.Properties['plainKey']) { return $config } # for testing away from Windows
  Add-Type -AssemblyName System.Security
  $key = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($config.key), $null, 'LocalMachine'))
  $config | Add-Member -NotePropertyName plainKey -NotePropertyValue $key
  return $config
}

function Get-FreePath([string] $Folder, [string] $Name) {
  $path = Join-Path $Folder $Name
  if (-not (Test-Path -LiteralPath $path)) { return $path }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  return Join-Path $Folder ('{0}_{1}{2}' -f [IO.Path]::GetFileNameWithoutExtension($Name), $stamp, [IO.Path]::GetExtension($Name))
}

# True once nobody is writing the file any more.
function Test-Finished($File) {
  if ($Unfinished -contains $File.Extension.ToLowerInvariant()) { return $false }
  if (([DateTime]::UtcNow - $File.LastWriteTimeUtc).TotalSeconds -lt $SettleSeconds) { return $false }
  try { [IO.File]::Open($File.FullName, 'Open', 'Read', 'None').Dispose(); return $true } catch { return $false }
}

function Send-File($Config, $File) {
  $address = '{0}/api/v1/files?name={1}' -f $Config.url, [Uri]::EscapeDataString($File.Name)
  $body = [byte[]] @()
  if ($File.Length -gt $MaxBytes) { $address += "&size=$($File.Length)" } else { $body = [IO.File]::ReadAllBytes($File.FullName) }
  # The answer is read as UTF-8 here: PowerShell 5.1 takes JSON for Latin-1.
  $reply = Invoke-WebRequest -Method Post -Uri $address -Headers @{ Authorization = "Bearer $($Config.plainKey)" } -ContentType 'application/octet-stream' -Body $body -TimeoutSec 180 -UseBasicParsing
  $answer = [Text.Encoding]::UTF8.GetString($reply.RawContentStream.ToArray())
  try { $answer = $answer | ConvertFrom-Json } catch { throw 'คำตอบไม่ได้มาจาก AWM ตรวจว่าเปิดทางใน Cloudflare Access แล้ว' }
  if (-not $answer.PSObject.Properties['status'] -or @('accepted', 'rejected') -notcontains $answer.status) { throw 'AWM ตอบแบบที่ไม่รู้จัก' }
  return $answer
}

function Invoke-Round {
  $config = Read-Config
  if (-not (Test-Path -LiteralPath $config.folder -PathType Container)) { throw "เปิดโฟลเดอร์ $($config.folder) ไม่ได้" }
  $sending = Join-Path $config.folder 'AWM-sending'
  $done = Join-Path $config.folder 'AWM-done'
  $refused = Join-Path $config.folder 'AWM-error'

  # Oldest first: products before the orders that name them. What an earlier round left waiting goes before what is new.
  $waiting = @(if (Test-Path -LiteralPath $sending) { Get-ChildItem -LiteralPath $sending -File | Sort-Object LastWriteTimeUtc, Name })
  $new = @(Get-ChildItem -LiteralPath $config.folder -File | Where-Object { Test-Finished $_ } | Sort-Object LastWriteTimeUtc, Name)
  if ($waiting.Count + $new.Count -eq 0) { return }
  foreach ($folder in $sending, $done, $refused) { if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder | Out-Null } }

  foreach ($file in $waiting + $new) {
    # Moved before it is sent: a folder we cannot write to must not have its files sent again every minute.
    if ($file.DirectoryName -ne (Get-Item -LiteralPath $sending).FullName) {
      $target = Join-Path $sending $file.Name
      if (Test-Path -LiteralPath $target) { continue } # one of this name still waits; this one follows it
      Move-Item -LiteralPath $file.FullName -Destination $target
      $file = Get-Item -LiteralPath $target
    }
    $answer = Send-File $config $file # no answer ends the round here, so that later files do not overtake this one
    if ($answer.status -eq 'accepted') {
      Move-Item -LiteralPath $file.FullName -Destination (Get-FreePath $done $file.Name)
      Write-Log "รับแล้ว  $($file.Name)"
    } else {
      $target = Get-FreePath $refused $file.Name
      Move-Item -LiteralPath $file.FullName -Destination $target
      $why = @($answer.problems | ForEach-Object { if ($null -ne $_.row) { "แถว $($_.row): $($_.text)" } else { $_.text } })
      if ($answer.problemCount -gt $why.Count) { $why += "และอีก $($answer.problemCount - $why.Count) จุด" }
      Set-Content -LiteralPath "$target.txt" -Value $why -Encoding UTF8
      Write-Log "ไม่รับ  $($file.Name)  $($why[0])"
    }
  }
}

try {
  if ($Setup) { Install-Sender } else { Invoke-Round }
} catch {
  if ($Setup) { Write-Host $_.Exception.Message -ForegroundColor Red } else { Write-Log "ส่งไม่ได้  $($_.Exception.Message)" }
  exit 1
}
