param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][string]$BuildId,
    [switch]$RecordOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'main-retention.ps1')
$build = Get-MainBuild $Executable $BuildId
if ($RecordOnly) {
    Write-MainInventory $build
    return
}
$marker = Join-Path $build.FullName '.main-managed'
Assert-MainPath $marker
if ([IO.File]::ReadAllText($marker) -cne $BuildId) { throw 'Missing Main approval marker' }
Assert-MainInventory $build
$app = Get-Item -LiteralPath $Executable
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in @('Programs', 'DesktopDirectory')) {
    $entry = Join-Path ([Environment]::GetFolderPath($folder)) 'LearnHarness DSH Main.lnk'
    $link = $shell.CreateShortcut($entry)
    $link.TargetPath = $app.FullName
    $link.WorkingDirectory = $app.DirectoryName
    $link.Description = "LearnHarness DSH - Local main $BuildId"
    $link.IconLocation = $app.FullName + ',0'
    $link.Save()
    if ($shell.CreateShortcut($entry).TargetPath -ne $app.FullName) { throw 'Cannot verify Main shortcut' }
}
Assert-MainShortcuts $app.FullName $shell
try { Remove-PreviousMainBuilds $build $shell }
catch { Write-Warning "Main shortcuts updated. Cleanup deferred - $($_.Exception.Message)" }
