param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][string]$BuildId
)
$ErrorActionPreference = 'Stop'
$app = Get-Item -LiteralPath $Executable
if ($app.Name -ne 'LearnHarness DSH Main.exe' -or $app.Directory.Parent.Name -ne $BuildId) {
    throw 'Unexpected Main build path'
}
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
