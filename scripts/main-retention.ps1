# Main builds are local, immutable program directories. Keep this file ASCII
# for Windows PowerShell 5.1. All checks and removal run in this process.
$mainIdPattern = '^[0-9a-f]{10,40}-[0-9]{8}T[0-9]{9}Z$'

function Assert-MainPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.FullName -ine [IO.Path]::GetFullPath($Path) -or
        (Resolve-Path -LiteralPath $Path -ErrorAction Stop).ProviderPath -ine $item.FullName) {
        throw 'Unexpected Main path'
    }
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked Main path' }
        if ($item -is [IO.FileInfo]) { $item = $item.Directory } else { $item = $item.Parent }
    }
}

function Get-MainBuild([string]$Executable, [string]$Id) {
    if ($Id -cnotmatch $mainIdPattern) { throw 'Invalid Main build ID' }
    Assert-MainPath $Executable
    $app = Get-Item -LiteralPath $Executable -Force -ErrorAction Stop
    if ($app -isnot [IO.FileInfo] -or $app.Name -cne 'LearnHarness DSH Main.exe' -or
        $app.Directory.Name -cne 'win-unpacked' -or $app.Directory.Parent.Name -cne $Id -or
        $app.Directory.Parent.Parent.Name -cne 'builds') { throw 'Unexpected Main executable' }
    $build = $app.Directory.Parent
    $config = 'resources\server\standalone\.next\required-server-files.json'
    foreach ($file in @($app.Name,'resources\app.asar','resources\server\dsh\node.exe',
        'resources\server\dsh\worker.ts','resources\server\standalone\server.js',$config)) {
        $path = Join-Path $app.DirectoryName $file
        Assert-MainPath $path
        if ([IO.FileInfo]::new($path).Length -le 0) { throw 'Incomplete Main package' }
    }
    $envInfo = ([IO.File]::ReadAllText((Join-Path $app.DirectoryName $config)) | ConvertFrom-Json).config.env
    if ($envInfo.LH_DSH_MAIN_BUILD -cne $Id) { throw 'Mismatched Main package metadata' }
    return $build
}

# First launch of a packaged Next server materializes a copy of its
# prerendered icon. Verify every path and byte apart from Next's timestamp.
# Never exempt a whole cache tree or accept additional files inside it.
function Assert-MainIconCopy([IO.DirectoryInfo]$Cache) {
    $source = Join-Path $Cache.Parent.FullName 'app\icon.svg'
    foreach ($ext in @('meta','body')) { Assert-MainPath "$source.$ext" }
    if ([IO.FileInfo]::new("$source.meta").Length -gt 8192) { throw 'Unexpected Main icon metadata' }
    $meta = [IO.File]::ReadAllText("$source.meta")
    $key = ($meta | ConvertFrom-Json).routeCache.key
    if ($key -cnotmatch '^/route-cache/APP_ROUTE/([0-9a-f]{64})/\$/icon\.svg\z') { throw 'Unexpected icon route' }
    $dir = $Cache
    foreach ($name in @('APP_ROUTE', $Matches[1], '$')) {
        $entries = $dir.GetFileSystemInfos()
        if ($entries.Length -ne 1 -or $entries[0] -isnot [IO.DirectoryInfo] -or $entries[0].Name -cne $name -or
            ($entries[0].Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected Main cache entry' }
        $dir = $entries[0]
    }
    $files = $dir.GetFileSystemInfos()
    if ($files.Length -ne 2) { throw 'Unexpected Main icon files' }
    foreach ($file in $files) {
        if ($file -isnot [IO.FileInfo] -or $file.Name -cnotin @('icon.svg.body','icon.svg.meta') -or
            ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected Main icon file' }
    }
    $copy = Join-Path $dir.FullName 'icon.svg'
    $stamp = ',"routeCacheLastModified":'
    $pattern = '\A' + [regex]::Escape($meta.Substring(0, $meta.Length - 1) + $stamp) + '[0-9]{13}}\z'
    if ([IO.FileInfo]::new("$copy.meta").Length -ne ([IO.FileInfo]::new("$source.meta").Length + $stamp.Length + 13) -or
        [IO.FileInfo]::new("$source.body").Length -gt 1MB -or
        [IO.FileInfo]::new("$copy.body").Length -ne [IO.FileInfo]::new("$source.body").Length -or
        ![Collections.StructuralComparisons]::StructuralEqualityComparer.Equals(
            [IO.File]::ReadAllBytes("$copy.body"), [IO.File]::ReadAllBytes("$source.body")) -or
        [IO.File]::ReadAllText("$copy.meta") -cnotmatch $pattern) { throw 'Changed Main icon copy' }
}

function Get-MainInventory([IO.DirectoryInfo]$Build, [switch]$WithoutIconCopy) {
    # Include every directory, hidden file, size and write time. Do not follow
    # junctions, even if they point back inside the package.
    $stack = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $stack.Push($Build)
    $rows = [Collections.Generic.List[string]]::new()
    while ($stack.Count) {
        $parent = $stack.Pop()
        foreach ($item in $parent.EnumerateFileSystemInfos()) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked package entry' }
            if ($parent.FullName -ieq $Build.FullName) {
                if ($item.Name -cin @('.main-managed','.main-inventory') -and $item -is [IO.FileInfo]) { continue }
                if (!(($item.Name -ceq 'win-unpacked' -and $item -is [IO.DirectoryInfo]) -or
                      ($item.Name -ceq 'builder-debug.yml' -and $item -is [IO.FileInfo]))) { throw 'Unexpected Main build entry' }
            }
            $relative = $item.FullName.Substring($Build.FullName.Length + 1)
            if ($item -is [IO.DirectoryInfo]) {
                if ($WithoutIconCopy -and $relative -ceq 'win-unpacked\resources\server\standalone\.next\server\route-cache') {
                    Assert-MainIconCopy $item
                    continue
                }
                $rows.Add("D $relative")
                $stack.Push($item)
            } else {
                $rows.Add("F $relative $($item.Length) $($item.LastWriteTimeUtc.Ticks)")
            }
        }
    }
    $rows.Sort([StringComparer]::Ordinal)
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $data = [Text.Encoding]::UTF8.GetBytes([string]::Join("$([char]10)", $rows))
        return $Build.Name + ' ' + [BitConverter]::ToString($hash.ComputeHash($data)).Replace('-', '')
    } finally { $hash.Dispose() }
}

function Write-MainInventory([IO.DirectoryInfo]$Build) {
    $stamp = Get-MainInventory $Build
    $path = Join-Path $Build.FullName '.main-inventory'
    $file = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($stamp)
        $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
}

function Assert-MainInventory([IO.DirectoryInfo]$Build) {
    $stamp = Join-Path $Build.FullName '.main-inventory'
    Assert-MainPath $stamp
    $expected = [IO.File]::ReadAllText($stamp)
    if ($expected -cne (Get-MainInventory $Build) -and $expected -cne (Get-MainInventory $Build -WithoutIconCopy)) {
        throw 'Main package contents changed'
    }
}

function Test-MainReferenced([string]$Path, $Shell) {
    $prefix = $Path.TrimEnd('\') + '\'
    foreach ($proc in Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) {
        if ($proc.Name -eq 'LearnHarness DSH Main.exe' -and !$proc.ExecutablePath -and !$proc.CommandLine) {
            throw 'Cannot identify running Main process'
        }
        foreach ($value in @($proc.ExecutablePath,$proc.CommandLine)) {
            if ($value -and $value.Replace('/','\').IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
        }
    }
    $folders = @('DesktopDirectory','Programs','CommonDesktopDirectory','CommonPrograms') |
        ForEach-Object { [Environment]::GetFolderPath($_) }
    $folders += Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned'
    foreach ($folder in $folders) {
        if (!$folder -or !(Test-Path -LiteralPath $folder -PathType Container)) { continue }
        foreach ($entry in Get-ChildItem -LiteralPath $folder -Filter '*.lnk' -File -Force -Recurse -ErrorAction Stop) {
            $link = $Shell.CreateShortcut($entry.FullName)
            foreach ($value in @($link.TargetPath,$link.Arguments,$link.WorkingDirectory,$link.IconLocation)) {
                if (!$value) { continue }
                $value = [Environment]::ExpandEnvironmentVariables($value).Replace('/','\')
                if ($value -ieq $Path -or $value.IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
            }
        }
    }
    return $false
}

function Assert-MainShortcuts([string]$Executable, $Shell) {
    foreach ($folder in @('Programs','DesktopDirectory')) {
        $entry = Join-Path ([Environment]::GetFolderPath($folder)) 'LearnHarness DSH Main.lnk'
        if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Missing Main shortcut' }
        $link = $Shell.CreateShortcut($entry)
        if ($link.TargetPath -ine $Executable -or $link.WorkingDirectory -ine [IO.Path]::GetDirectoryName($Executable)) {
            throw 'Cannot verify current Main shortcut'
        }
    }
}

# Windows PowerShell 5.1 can enumerate a long file in the inventory, then
# fail partway through Remove-Item. Use the extended form of the same
# absolute path only after checking the root, links, identity and contents.
function Get-MainExtendedPath([string]$Path) {
    if ($Path -match '^[A-Z]:\\') { return '\\?\' + $Path }
    if ($Path -match '^\\\\[^\\?.][^\\]*\\[^\\]+\\') { return '\\?\UNC\' + $Path.Substring(2) }
    throw 'Expected an absolute Main path'
}

# Runtime base assembly hardlinks read-only (0o444) cache files into packages.
# NTFS hardlinks share attributes, so packaged node_modules files carry the
# ReadOnly bit and [IO.Directory]::Delete throws EACCES on them. Clearing the
# bit on links inside the old package never removes the shared cache inode.
function Clear-MainReadOnly([string]$Path) {
    $stack = [Collections.Generic.Stack[string]]::new()
    $stack.Push((Get-MainExtendedPath $Path))
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop()
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
            $attr = [IO.File]::GetAttributes($entry)
            if ($attr -band [IO.FileAttributes]::ReparsePoint) { continue }
            if ($attr -band [IO.FileAttributes]::Directory) { $stack.Push($entry); continue }
            if ($attr -band [IO.FileAttributes]::ReadOnly) {
                [IO.File]::SetAttributes($entry, $attr -band (-bnot [IO.FileAttributes]::ReadOnly))
            }
        }
    }
}

function Remove-PreviousMainBuilds([IO.DirectoryInfo]$Current, $Shell) {
    $root = $Current.Parent.FullName
    $exe = Join-Path $Current.FullName 'win-unpacked\LearnHarness DSH Main.exe'
    if ((Get-MainBuild $exe $Current.Name).FullName -ine $Current.FullName) { throw 'Unverified Main root' }
    $approved = Join-Path $Current.FullName '.main-managed'
    Assert-MainPath $approved
    if ([IO.File]::ReadAllText($approved) -cne $Current.Name) { throw 'Main is not activated' }
    Assert-MainShortcuts $exe $Shell
    $stamp = $Current.Name.Split('-')[1]
    foreach ($item in $Current.Parent.EnumerateDirectories()) {
        $id = $item.Name
        if ($id -cnotmatch $mainIdPattern -or $id.Split('-')[1] -ge $stamp) { continue }
        try {
            $expected = Join-Path $root $id
            if ($item.FullName -ine $expected -or $item.Parent.FullName -ine $root) { throw 'Outside the Main builds folder' }
            $oldApp = Join-Path $expected 'win-unpacked\LearnHarness DSH Main.exe'
            $old = Get-MainBuild $oldApp $id
            if ($old.FullName -ine $expected) { throw 'Unexpected Main build directory' }
            $marker = Join-Path $expected '.main-managed'
            if (Test-Path -LiteralPath $marker) {
                Assert-MainPath $marker
                if ([IO.File]::ReadAllText($marker) -cne $id) { throw 'Invalid Main marker' }
            }
            # Only our earlier packaging step creates this inventory, including
            # staged builds that failed smoke tests before shortcut activation.
            if (Test-MainReferenced $expected $Shell) { Write-Host "Keeping referenced Main $id"; continue }
            Assert-MainInventory $old
            Assert-MainShortcuts $exe $Shell
            if (Test-MainReferenced $expected $Shell) { Write-Host "Keeping referenced Main $id"; continue }
            Assert-MainPath $expected
            if ((Resolve-Path -LiteralPath $expected).ProviderPath -ine $old.FullName -or
                $old.Parent.FullName -ine $root -or $expected -ieq $Current.FullName) { throw 'Main path changed' }
            Clear-MainReadOnly $expected
            [IO.Directory]::Delete((Get-MainExtendedPath $expected), $true)
            if (Test-Path -LiteralPath $expected) { throw 'Incomplete Main removal' }
            Write-Host "Removed previous Main $id"
        } catch { Write-Warning "Skipped Main $id - $($_.Exception.Message)" }
    }
}
