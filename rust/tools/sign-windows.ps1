#requires -Version 7.0
param(
    [Parameter(Mandatory, ParameterSetName = 'Init')][switch]$Initialize,
    [Parameter(Mandatory, ParameterSetName = 'Check')][switch]$Verify,
    [Parameter(Mandatory, ParameterSetName = 'Build')][string]$PackageDir,
    [Parameter(Mandatory, ParameterSetName = 'Build')][string]$Output
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Для подписи через DPAPI нужна Windows.' }
$pin = Join-Path $PSScriptRoot 'release-public-key.txt'
$secretHome = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'SoundCloudDesktopRelease'
$secretFile = Join-Path $secretHome 'Ed25519-v1.dpapi'
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne 'D702DAA815EABBFF763C7D3808E235CF031CF2CA70211B56847BC72F51E240E5') {
    throw 'Для выпуска требуется проверенный Node.js 24.22.1 x64.'
}
function Start-ReleaseNode([string]$Script, [string[]]$Parameters) {
    $start = [Diagnostics.ProcessStartInfo]::new($node)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.WorkingDirectory = $PSScriptRoot
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    foreach ($key in @('NODE_OPTIONS','NODE_PATH','NODE_V8_COVERAGE','SC_RELEASE_KEY','SC_BUILD_CHANNEL')) {
        [void]$start.Environment.Remove($key)
    }
    $start.ArgumentList.Add('-e')
    $start.ArgumentList.Add($Script)
    foreach ($value in $Parameters) { $start.ArgumentList.Add($value) }
    return [Diagnostics.Process]::Start($start)
}

if (Test-Path -LiteralPath $secretHome) {
    $dir = Get-Item -LiteralPath $secretHome
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Некорректная папка ключа.'
    }
}
if ($Initialize) {
    if ((Test-Path -LiteralPath $pin) -or (Test-Path -LiteralPath $secretFile)) {
        throw 'Ключ уже существует. Замена запрещена.'
    }
    [void][IO.Directory]::CreateDirectory($secretHome)
    $script = @'
const {generateKeyPairSync}=require('node:crypto');
const pair=generateKeyPairSync('ed25519');
const secret=pair.privateKey.export({format:'der',type:'pkcs8'});
const pin=pair.publicKey.export({format:'der',type:'spki'});
process.stdout.write(Buffer.concat([pin,secret]));
'@
    $process = Start-ReleaseNode $script @()
    $memory = [IO.MemoryStream]::new()
    try {
        $process.StandardInput.Close()
        $process.StandardOutput.BaseStream.CopyTo($memory)
        $process.WaitForExit()
        if ($process.ExitCode -ne 0 -or $memory.Length -ne 92) { throw 'Ошибка создания ключа.' }
        $bytes = $memory.GetBuffer()
        $encoded = [Convert]::ToBase64String($bytes, 0, 44)
        $private = [byte[]]::new(48)
        try {
            [Array]::Copy($bytes, 44, $private, 0, 48)
            $protected = [Security.Cryptography.ProtectedData]::Protect($private, $null, $scope)
        } finally { [Array]::Clear($private, 0, $private.Length) }
        $stream = [IO.File]::Open($secretFile, 'CreateNew', 'Write', 'None')
        try { $stream.Write($protected, 0, $protected.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        $stream = [IO.File]::Open($pin, 'CreateNew', 'Write', 'None')
        try {
            $publicBytes = [Text.Encoding]::ASCII.GetBytes($encoded + [char]10)
            $stream.Write($publicBytes, 0, $publicBytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
    } finally {
        [Array]::Clear($memory.GetBuffer(), 0, [int]$memory.Length)
        $memory.Dispose()
        $process.Dispose()
    }
}
foreach ($file in $pin,$secretFile) {
    $item = Get-Item -LiteralPath $file
    if ($item.PSIsContainer -or $item.Length -gt 16384 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Некорректный файл ключа.'
    }
}
$script = @'
const fs=require('node:fs'), crypto=require('node:crypto');
const input=fs.readFileSync(0);
const key=crypto.createPrivateKey({key:input,format:'der',type:'pkcs8'});
input.fill(0);
const publicKey=crypto.createPublicKey(key);
const pin=fs.readFileSync('release-public-key.txt','utf8').trim();
const probe=crypto.randomBytes(64);
if(key.asymmetricKeyType!=='ed25519'||publicKey.export({type:'spki',format:'der'}).toString('base64')!==pin||
   !crypto.verify(null,probe,publicKey,crypto.sign(null,probe,key))) throw Error('Несовпадение ключей');
console.log('Ed25519 OK');
if(process.argv.length===3){
    const [packageDir,output]=process.argv.slice(1);
    const {version}=require('../../package.json');
    require('./upgrade.cjs').assemble({packageDir,output,version,privateKey:key,expectedPublicKey:pin,testOnly:false})
        .then(()=>console.log('Verified '+version)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
'@
$values = @()
if ($PSCmdlet.ParameterSetName -eq 'Build') {
    if (![IO.Path]::IsPathFullyQualified($PackageDir) -or ![IO.Path]::IsPathFullyQualified($Output)) {
        throw 'Для сборки укажи абсолютные пути.'
    }
    $values = @($PackageDir, $Output)
}
$process = Start-ReleaseNode $script $values
try {
    $private = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($secretFile), $null, $scope)
    try {
        $process.StandardInput.BaseStream.Write($private, 0, $private.Length)
    } finally {
        [Array]::Clear($private, 0, $private.Length)
        $process.StandardInput.Close()
    }
    $outputText = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw 'Не удалось проверить ключ или собрать выпуск.' }
    Write-Output $outputText.Trim()
} finally { $process.Dispose() }
