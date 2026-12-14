[CmdletBinding()]
param(
    [ValidateSet('Save', 'Inspect', 'Restore', 'Import')]
    [string] $Action,
    [string] $Archive,
    [string] $Hash,
    [switch] $ConfirmRestore,
    [string] $Name
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Test-LocalPath([string] $Path) {
    if ($Path -notmatch '^[a-zA-Z]:[\\/]' -or $Path.Substring(2).Contains(':')) { return $false }
    $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    return $volume.DriveType -in @([IO.DriveType]::Fixed, [IO.DriveType]::Removable)
}

$mutex = $null
$created = $false
$code = 1
try {
    if (-not $Action) {
        [Console]::Error.WriteLine('Выберите действие Save, Inspect, Restore или Import.')
        exit 1
    }
    if ($Action -eq 'Save' -and ($Archive -or $Hash -or $ConfirmRestore -or $Name)) {
        [Console]::Error.WriteLine('Для Save нужен только параметр Action.')
        exit 1
    }
    if ($Action -ne 'Save' -and (-not (Test-LocalPath $Archive) -or $Archive -notmatch '\.scbackup$')) {
        [Console]::Error.WriteLine('Укажите полный путь к файлу .scbackup на локальном диске.')
        exit 1
    }
    if ($Action -eq 'Inspect' -and ($Hash -or $ConfirmRestore -or $Name)) {
        [Console]::Error.WriteLine('Для Inspect достаточно указать файл .scbackup.')
        exit 1
    }
    if ($Action -in @('Restore', 'Import') -and (-not $ConfirmRestore -or $Hash -notmatch '^[0-9a-f]{64}$')) {
        [Console]::Error.WriteLine('Для Restore и Import нужны SHA-256 из Inspect и флаг ConfirmRestore.')
        exit 1
    }
    if ($Action -eq 'Restore' -and $Name) {
        [Console]::Error.WriteLine('Имя нового профиля задаётся только для Import.')
        exit 1
    }
    if ($Action -eq 'Import' -and [string]::IsNullOrWhiteSpace($Name)) {
        [Console]::Error.WriteLine('Для Import укажите локальное имя нового профиля параметром Name.')
        exit 1
    }
    if (-not (Test-LocalPath $env:LOCALAPPDATA)) {
        [Console]::Error.WriteLine('Папка LOCALAPPDATA недоступна на локальном диске.')
        exit 1
    }

    $entry = Join-Path $PSScriptRoot 'worker\backup.cjs'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
        [Console]::Error.WriteLine('Положите Backup.ps1 рядом с папкой worker из комплекта приложения.')
        exit 1
    }
    $node = Join-Path $PSScriptRoot 'runtime\node.exe'
    if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
        $node = (Get-Command -Name node.exe -CommandType Application | Select-Object -First 1).Source
    }

    # Клиент держит открытым дескриптор mutex, даже когда его поток им не владеет.
    # Сам факт существования означает, что хранилище уже занято.
    $mutex = [Threading.Mutex]::new($true, 'Local\VolnaPreview.WebView2.v1', [ref] $created)
    if (-not $created) {
        [Console]::Error.WriteLine('Хранилище занято. Закройте приложение, включая значок в трее.')
        exit 1
    }
    $version = & $node --version
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v24\.') {
        [Console]::Error.WriteLine('Для резервной копии нужен Node.js 24.')
        exit 1
    }

    $arguments = @('--no-warnings', $entry, $Action.ToLowerInvariant())
    if ($Action -ne 'Save') { $arguments += $Archive }
    if ($Action -in @('Restore', 'Import')) { $arguments += @($Hash, '--confirm-restore') }
    if ($Action -eq 'Import') {
        $arguments += [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Name.Trim()))
    }
    & $node @arguments
    $code = $LASTEXITCODE
}
catch {
    [Console]::Error.WriteLine('Не удалось запустить инструмент резервного копирования.')
    $code = 1
}
finally {
    if ($null -ne $mutex) {
        if ($created) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
exit $code
