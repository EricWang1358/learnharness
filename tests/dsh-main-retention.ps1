# Isolated filesystem test. Never read or edit the user's shortcuts.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\main-retention.ps1')
if ((Get-MainExtendedPath '\\storage\apps\builds\old') -cne '\\?\UNC\storage\apps\builds\old') { throw 'Wrong UNC path' }
$relativeRejected = $false
try { Get-MainExtendedPath 'builds\old' } catch { $relativeRejected = $true }
if (!$relativeRejected) { throw 'Relative path accepted' }
# Leave room for Next's 64-character route key on Windows PowerShell 5.1.
$testName = 'lh-' + [guid]::NewGuid().ToString('N').Substring(0, 16)
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$testPath = Join-Path $parent $testName
if (Test-Path -LiteralPath $testPath) { throw 'Existing test path' }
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
    $server = $null
    if ($Number -in @(1,5,6,11,12,13)) {
        $server = Join-Path $folder 'resources\server\standalone\.next\server'
        $key = '/route-cache/APP_ROUTE/' + ('a' * 64) + '/$/icon.svg'
        $meta = '{"status":200,"routeCache":{"key":"' + $key + '"}}'
        [void][IO.Directory]::CreateDirectory((Join-Path $server 'app'))
        [IO.File]::WriteAllText((Join-Path $server 'app\icon.svg.meta'),$meta)
        [IO.File]::WriteAllText((Join-Path $server 'app\icon.svg.body'),'<svg/>')
    }
    if ($Number -eq 2) {
        # Real inspector descriptions can exceed MAX_PATH, including on
        # the Windows PowerShell 5.1 shipped with Windows.
        $docs = Join-Path $folder 'resources\server\dsh\node_modules\inspector\lib\devtools\models\issues_manager\descriptions'
        [void][IO.Directory]::CreateDirectory($docs)
        $file = [IO.Path]::Combine($docs, ('description-' + ('a' * 112) + '.md'))
        if ($file.Length -lt 260) { throw 'Test path is too short' }
        [IO.File]::WriteAllText((Get-MainExtendedPath $file), 'Packaged description')
        [IO.File]::SetAttributes((Get-MainExtendedPath $file), [IO.FileAttributes]::ReadOnly)
        $roNode = Join-Path $folder 'resources\server\dsh\node.exe'
        [IO.File]::SetAttributes($roNode, [IO.FileAttributes]::ReadOnly)
    }
    Write-MainInventory $build
    if ($server) {
        $cacheFile = Join-Path $server ($key.TrimStart('/').Replace('/','\'))
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($cacheFile))
        [IO.File]::WriteAllText("$cacheFile.body",'<svg/>')
        [IO.File]::WriteAllText("$cacheFile.meta", $meta.Substring(0,$meta.Length-1) + ',"routeCacheLastModified":1797573099808}')
        if ($Number -eq 11) { [IO.File]::WriteAllText("$cacheFile.body", 'edited') }
        if ($Number -eq 12) { [IO.File]::WriteAllText("$cacheFile.meta", ([IO.File]::ReadAllText("$cacheFile.meta")).Replace('200,','301,')) }
        if ($Number -eq 13) { [IO.File]::WriteAllText((Join-Path $server 'route-cache\notes.md'), 'mine') }
    }
    if ($Number -ne 2) { [IO.File]::WriteAllText((Join-Path $dir '.main-managed'),$id) }
    return $build
}

$junction = $null
try {
    $builds = @{}
    foreach ($number in 1..15) { $builds[$number] = New-TestBuild $number }
    $current = $builds[14]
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
    if (!$refused -or $current.Parent.GetDirectories().Count -ne 15) { throw 'Cleanup before activation' }
    Remove-PreviousMainBuilds $current $true
    foreach ($n in 1..15) {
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
    if ($target -ine (Join-Path $parent $testName) -or $testName -cnotmatch '^lh-[0-9a-f]{16}$') { throw 'Unexpected test path' }
    Assert-MainPath $target
    Clear-MainReadOnly $target
    [IO.Directory]::Delete((Get-MainExtendedPath $target), $true)
}
