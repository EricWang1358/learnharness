# Isolated filesystem test. Never read or edit the user's shortcuts.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\main-retention.ps1')
$testName = 'learnharness-retention-' + [guid]::NewGuid().ToString('N')
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$testPath = Join-Path $parent $testName
$rootPath = Join-Path $testPath 'builds'
[void][IO.Directory]::CreateDirectory($rootPath)

function New-TestBuild([int]$Number) {
    $id = 'abcde12345-202611' + $Number.ToString('00') + 'T120000000Z'
    $dir = Join-Path $rootPath $id
    $folder = Join-Path $dir 'win-unpacked'
    foreach ($file in @('LearnHarness DSH Main.exe','resources\app.asar','resources\server\dsh\node.exe',
        'resources\server\dsh\worker.ts','resources\server\standalone\server.js','resources\server\standalone\.next\required-server-files.json')) {
        $path = Join-Path $folder $file
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
        [IO.File]::WriteAllText($path, ('{"config":{"env":{"LH_DSH_MAIN_BUILD":"' + $id + '"}}}'))
    }
    $build = Get-MainBuild (Join-Path $folder 'LearnHarness DSH Main.exe') $id
    Write-MainInventory $build
    if ($Number -ne 2) { [IO.File]::WriteAllText((Join-Path $dir '.main-managed'),$id) }
    return $build
}

$junction = $null
try {
    $builds = @{}
    foreach ($number in 1..12) { $builds[$number] = New-TestBuild $number }
    $current = $builds[11]
    $protected = @($builds[3].FullName, $builds[4].FullName)
    [IO.File]::WriteAllText((Join-Path $builds[5].FullName 'win-unpacked\resources\notes.md'), 'handwritten')
    [IO.File]::AppendAllText((Join-Path $builds[6].FullName 'win-unpacked\resources\server\dsh\worker.ts'), 'changed')
    [IO.File]::WriteAllText((Join-Path $builds[7].FullName '.main-managed'), 'invalid')
    [IO.File]::WriteAllText((Join-Path $builds[8].FullName 'win-unpacked\resources\server\standalone\.next\required-server-files.json'), '{}')
    Remove-Item -LiteralPath (Join-Path $builds[9].FullName '.main-inventory')
    $other = Join-Path $testPath 'other'
    [void][IO.Directory]::CreateDirectory($other)
    [IO.File]::WriteAllText((Join-Path $other 'notes.md'),'safe')
    $junction = Join-Path $builds[10].FullName 'win-unpacked\external'
    [void](New-Item -ItemType Junction -Path $junction -Target $other)
    # Replace only the OS providers. All validation, comparisons and removal
    # operate on real files in this throwaway test root.
    function Assert-MainShortcuts([string]$Executable, $Shell) {
        if (!$Shell -or $Executable -ine (Join-Path $current.FullName 'win-unpacked\LearnHarness DSH Main.exe')) { throw 'Test: not activated' }
    }
    function Test-MainReferenced([string]$Path, $Shell) { return $Path -in $protected }
    $refused = $false
    try { Remove-PreviousMainBuilds $current $false } catch { $refused = $true }
    if (!$refused -or $current.Parent.GetDirectories().Count -ne 12) { throw 'Cleanup before activation' }
    Remove-PreviousMainBuilds $current $true
    foreach ($n in 1..12) {
        if ((Test-Path -LiteralPath $builds[$n].FullName) -ne ($n -ge 3)) { throw "Wrong retention decision for build $n" }
    }
    $protected = @($builds[4].FullName)
    Remove-PreviousMainBuilds $current $true
    if ((Test-Path -LiteralPath $builds[3].FullName) -or !(Test-Path -LiteralPath $builds[4].FullName)) { throw 'Reference expiration not respected' }
    if ([IO.File]::ReadAllText((Join-Path $other 'notes.md')) -cne 'safe') { throw 'Linked folder changed' }
    Write-Output 'Main retention verified'
} finally {
    if ($junction -and [IO.Directory]::Exists($junction)) {
        $reparse = Get-Item -LiteralPath $junction -Force
        if (!($reparse.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            !$reparse.FullName.StartsWith($rootPath + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected test link' }
        [IO.Directory]::Delete($reparse.FullName)
    }
    $target = (Resolve-Path -LiteralPath $testPath).ProviderPath
    if ($target -ine (Join-Path $parent $testName) -or $testName -cnotmatch '^learnharness-retention-[0-9a-f]{32}$') { throw 'Unexpected test path' }
    Assert-MainPath $target
    Remove-Item -LiteralPath $target -Recurse -ErrorAction Stop
}
