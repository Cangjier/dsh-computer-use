﻿# post-reboot-verify.ps1 — reinstall and verify both virtual devices after a reboot, then report by email.
#
# The failures this script was first written to explain were not the machine's state. The driver was not
# calling VhfReadReportSubmit, so every report died in a local buffer while the IOCTL, the enumeration and the
# kbdhid/mouhid bindings all reported success - and no reboot could ever have fixed that. When this reports
# "no input", suspect the code and the staged binary (build.ps1 step 3c, install-run.ps1 step 2) first. A
# reboot is still worth doing between install cycles, to clear leftover device nodes.
#
# This runs once at logon so the answer arrives without anyone having to watch for it. It is written to be
# legible in the email on its own, because the result is the only thing that will be visible afterwards.

$ErrorActionPreference = 'Continue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$logPath = Join-Path $root 'components\vhfkey\post-reboot-verify.log'
$lines = New-Object System.Collections.Generic.List[string]

function Say($m) {
  $lines.Add($m)
  Write-Output $m
}

function Save { [System.IO.File]::WriteAllLines($logPath, $lines, (New-Object System.Text.UTF8Encoding($false))) }

# The report goes out by mail so nobody has to watch for it, but nothing about the mail is hardcoded: the
# addresses, the SMTP endpoint and the location of the credential file all come from the environment, so this
# file carries no personal data and still works on the machine that wants it.
#
#   DSH_VHF_MAIL_TO      recipient. Unset means "do not send" and the run simply writes its log.
#   DSH_VHF_MAIL_FROM    sender. Defaults to DSH_VHF_MAIL_TO.
#   DSH_VHF_MAIL_SECRET  file holding the SMTP auth code as one line. Required to send.
#   DSH_VHF_SMTP_HOST    defaults to smtp.qq.com
#   DSH_VHF_SMTP_PORT    defaults to 587. STARTTLS: 465 is implicit TLS, which SmtpClient cannot do — it
#                        treats EnableSsl as STARTTLS, so 465 fails with a generic send error.
function Send-Report($subject, $body) {
  $to = $env:DSH_VHF_MAIL_TO
  $secretFile = $env:DSH_VHF_MAIL_SECRET
  if (-not $to -or -not $secretFile) {
    Say '  (DSH_VHF_MAIL_TO / DSH_VHF_MAIL_SECRET not set, email skipped)'
    return
  }
  if (-not (Test-Path $secretFile)) { Say "  (no credential file at $secretFile, email skipped)"; return }

  $from = if ($env:DSH_VHF_MAIL_FROM) { $env:DSH_VHF_MAIL_FROM } else { $to }
  $smtpHost = if ($env:DSH_VHF_SMTP_HOST) { $env:DSH_VHF_SMTP_HOST } else { 'smtp.qq.com' }
  $smtpPort = if ($env:DSH_VHF_SMTP_PORT) { [int]$env:DSH_VHF_SMTP_PORT } else { 587 }

  try {
    $auth = (Get-Content $secretFile -Raw).Trim()

    $mail = New-Object System.Net.Mail.MailMessage
    $mail.From = New-Object System.Net.Mail.MailAddress $from
    $mail.To.Add($to)
    $mail.Subject = $subject
    $mail.Body = $body
    $mail.BodyEncoding = [System.Text.Encoding]::UTF8

    $client = New-Object System.Net.Mail.SmtpClient $smtpHost, $smtpPort
    $client.EnableSsl = $true
    $client.Credentials = New-Object System.Net.NetworkCredential $from, $auth
    $client.Timeout = 60000
    $client.Send($mail)
    $client.Dispose()
    Say '  email sent'
  } catch {
    Say "  email failed: $($_.Exception.Message)"
  }
}

Say "post-reboot verification  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
$os = Get-CimInstance Win32_OperatingSystem
Say ("boot time: {0}   uptime: {1} minutes" -f $os.LastBootUpTime.ToString('HH:mm:ss'), [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalMinutes, 1))
Say ''

# --- clean slate ---------------------------------------------------------------------------------
Say '=== removing every previous node and package ==='
$enum = & pnputil /enum-drivers 2>&1 | Out-String
foreach ($b in ($enum -split "(?m)^\s*$" | Where-Object { $_ -match 'vhfhid|vhfkey' })) {
  $name = ([regex]::Match($b, 'Published Name:\s*(\S+)')).Groups[1].Value
  if ($name) { & pnputil /delete-driver $name /uninstall /force 2>&1 | Out-Null; Say "  deleted $name" }
}
Start-Sleep -Seconds 3
$targets = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
  $_.FriendlyName -like '*Virtual HID*' -or $_.InstanceId -like 'VHF\*' -or
  $_.InstanceId -like 'HID\*VHF*' -or $_.InstanceId -like 'HID\VID_1234*'
})
foreach ($d in $targets) { & pnputil /remove-device $d.InstanceId 2>&1 | Out-Null }
Say "  removed $($targets.Count) device(s)"
Start-Sleep -Seconds 3
$left = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like '*Virtual HID*' -or $_.InstanceId -like 'VHF\*' })
Say "  remaining: $($left.Count)"
Say ''
Save

# A note before the install, so a silent run can be told apart from a stuck one. The driver install can raise
# the Windows security confirmation dialog, which needs a click; without this, that would leave the script
# waiting and nothing to show that it had started at all.
$nodesBefore = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like '*Virtual HID*' }).Count
Send-Report 'DSH 任务进行中｜重启后复验已开始' @"
机器已重启，自动复验开始。

接下来会依次：清除旧驱动包与设备节点、重新安装、复验键盘与鼠标，然后发结果。

收到结果邮件说明一切顺利。
只收到这一封说明安装停住了，多半是「Windows 安全中心」驱动安装确认框在等待点击——
那种情况下需要在桌面点「始终安装此驱动程序软件」。

重启前残留的设备节点: $nodesBefore

时间: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
"@

Say ''
Save

# --- install -------------------------------------------------------------------------------------
Say '=== installing ==='
& powershell -ExecutionPolicy Bypass -File (Join-Path $root 'components\vhfkey\clean-install.ps1') *>&1 |
  Select-Object -Last 12 | ForEach-Object { Say "  $_" }
Start-Sleep -Seconds 5
Save

$nodes = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like '*Virtual HID*' })
Say "nodes present: $($nodes.Count)"
foreach ($n in $nodes) { Say "  $($n.FriendlyName) [$($n.Status)]  $($n.InstanceId)" }
Say ''
Save

# --- interfaces ----------------------------------------------------------------------------------
Say '=== device interfaces, in the order a client sees them ==='
& powershell -ExecutionPolicy Bypass -File (Join-Path $root 'components\vhfkey\smoke\list-interfaces.ps1') 2>&1 |
  ForEach-Object { Say "  $_" }
Say ''
Save

# --- keyboard ------------------------------------------------------------------------------------
Say '=== keyboard (typed into Notepad and read back as hex) ==='
$orig = (Get-WinUserLanguageList).LanguageTag -join ','
try {
  Set-WinUserLanguageList (New-WinUserLanguageList 'en-US') -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 4
  $kb = & node (Join-Path $root 'components\vhfkey\smoke\verify-virtual-keyboard.mjs') 2>&1 | Out-String
  foreach ($l in ($kb -split "`r?`n")) { if ($l.Trim()) { Say "  $l" } }
} catch {
  Say "  keyboard test failed to run: $($_.Exception.Message)"
} finally {
  try {
    $r = New-WinUserLanguageList 'zh-Hans-CN'; $r.Add('en-US')
    Set-WinUserLanguageList $r -Force -ErrorAction SilentlyContinue
  } catch { }
}
Say ''
Save

# --- mouse ---------------------------------------------------------------------------------------
Say '=== mouse (absolute positioning, buttons, wheel) ==='
try {
  $ms = & node (Join-Path $root 'components\vhfkey\smoke\verify-virtual-mouse.mjs') 2>&1 | Out-String
  foreach ($l in ($ms -split "`r?`n")) { if ($l.Trim()) { Say "  $l" } }
} catch {
  Say "  mouse test failed to run: $($_.Exception.Message)"
}
Say ''
Save

# --- verdict and report --------------------------------------------------------------------------
$text = $lines -join "`n"
# The keyboard check reads the verdict line the verifier prints. It used to match a quoted string instead, and
# that string was the one the verifier compared wrongly, so the check inherited the bug: it could never pass.
$kbOk = $text -match 'keyboard verdict:\s+WORKING'
$msOk = $text -match 'all positions accurate' -and $text -match 'left button: received'
$mouseWorks = $text -match 'HID-compliant mouse'

Say '=== verdict ==='
Say ("  keyboard: {0}" -f $(if ($kbOk) { 'WORKING' } elseif ($text -match 'keyboard verdict:\s+DIFFERENT') { 'no input' } else { 'unknown' }))
Say ("  mouse:    {0}" -f $(if ($msOk) { 'WORKING' } else { 'no input confirmed' }))
Save

$subject = "DSH 任务完成（全部结束）｜虚拟键盘与鼠标复验：键盘 $(if ($kbOk) { '通过' } else { '未通过' })、鼠标 $(if ($msOk) { '通过' } else { '未通过' })"
$body = @"
重启后自动复验的结果。

键盘：$(if ($kbOk) { '通过' } else { '未通过' })
鼠标：$(if ($msOk) { '通过' } else { '未通过' })

完整日志见：
$logPath

日志内容：

$text
"@
Send-Report $subject $body
Say ''
Say "log: $logPath"
Save
