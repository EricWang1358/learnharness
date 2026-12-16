# Only run by the ignored Rust fixture. The parent creates the unique
# scratch directory and checks the drive/ancestors by handle beforehand.
# No use of the user's AppData location, setting ACLs, ACL values in output,
# credentials, machine settings, or caller-controlled PowerShell source.
$ErrorActionPreference = 'Stop'
try {
    $root = $env:LH_LEASE_FIXTURE_ROOT
    $phase = $env:LH_LEASE_FIXTURE_PHASE
    if ($root -notmatch '\A[A-Za-z]:\\' -or
        [IO.Path]::GetFileName($root) -cnotmatch '\Alh-win-lease-[A-Za-z0-9]{16}\z') { exit 10 }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
    if ($drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -cne 'NTFS') { exit 10 }

    $account = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $system = 'S-1-5-18'
    $administrators = 'S-1-5-32-544'
    $creatorOwner = 'S-1-3-0'
    if ($account -eq $system -or $account -eq $administrators) { exit 11 }
    $ownerSections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
    $inherited = [int][Security.AccessControl.AceFlags]::Inherited
    $inheritOnly = [int][Security.AccessControl.AceFlags]::InheritOnly
    $full = [int][Security.AccessControl.FileSystemRights]::FullControl
    $present = [int][Security.AccessControl.ControlFlags]::DiscretionaryAclPresent
    $protected = [int][Security.AccessControl.ControlFlags]::DiscretionaryAclProtected
    $id = 'io.github.ericwang1358.learnharness.dsh'
    $data = 'learning-profile'

    function Require-Directory([string] $path) {
        $attr = [IO.File]::GetAttributes($path)
        if (($attr -band [IO.FileAttributes]::Directory) -eq 0 -or
            ($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 10 }
    }

    function Require-PrivateInheritedAcl([string] $path) {
        Require-Directory $path
        $security = [IO.Directory]::GetAccessControl($path, $ownerSections)
        $raw = [Security.AccessControl.RawSecurityDescriptor]::new($security.GetSecurityDescriptorBinaryForm(), 0)
        if ($null -eq $raw.Owner -or $raw.Owner.Value -ne $account) { exit 11 }
        $flags = [int]$raw.ControlFlags
        if ($null -eq $raw.DiscretionaryAcl -or ($flags -band $present) -eq 0) { exit 12 }
        if (($flags -band $protected) -ne 0) { exit 13 }

        $inheritedFull = $false
        foreach ($ace in $raw.DiscretionaryAcl) {
            # Refuse ambiguous cases rather than estimating effective access
            # from unknown groups, object ACEs, conditions, or deny ordering.
            if ($ace -isnot [Security.AccessControl.CommonAce] -or
                $ace.IsCallback -or $ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed) { exit 12 }
            $principal = $ace.SecurityIdentifier.Value
            $flags = [int]$ace.AceFlags
            $template = ($flags -band $inheritOnly) -ne 0
            if ($principal -eq $creatorOwner -and $template) { continue }
            if ($principal -ne $account -and $principal -ne $system -and $principal -ne $administrators) { exit 12 }
            if ($principal -eq $account -and -not $template -and
                ($flags -band $inherited) -ne 0 -and ($ace.AccessMask -band $full) -eq $full) {
                $inheritedFull = $true
            }
        }
        if (-not $inheritedFull) { exit 13 }
    }

    function Require-Empty([string] $path) {
        $entries = [IO.Directory]::EnumerateFileSystemEntries($path).GetEnumerator()
        try {
            if ($entries.MoveNext()) { exit 14 }
        } finally {
            if ($entries -is [IDisposable]) { $entries.Dispose() }
        }
    }

    Require-PrivateInheritedAcl $root
    switch -CaseSensitive ($phase) {
        'fresh' {
            Require-Empty $root
        }
        'profiles' {
            foreach ($name in @('primary', 'independent')) {
                $parent = [IO.Path]::Combine($root, $name)
                $slot = [IO.Path]::Combine($parent, $id)
                $profile = [IO.Path]::Combine($slot, $data)
                Require-PrivateInheritedAcl $parent
                Require-PrivateInheritedAcl $slot
                Require-PrivateInheritedAcl $profile
                Require-Empty $profile
            }
        }
        'junction' {
            $target = [IO.Path]::Combine($root, 'junction-target')
            Require-PrivateInheritedAcl $target
            Microsoft.PowerShell.Management\Set-Location -LiteralPath $root
            $null = Microsoft.PowerShell.Management\New-Item -Path . -Name 'junction-entry' -ItemType Junction -Target $target
            $attr = [IO.File]::GetAttributes([IO.Path]::Combine($root, 'junction-entry'))
            if (($attr -band [IO.FileAttributes]::ReparsePoint) -eq 0 -or
                ($attr -band [IO.FileAttributes]::Directory) -eq 0) { exit 15 }
        }
        default { exit 10 }
    }
    exit 0
} catch {
    # Do not print exception objects, ACLs, SIDs, usernames, or paths.
    if ($phase -ceq 'junction') { exit 15 }
    exit 16
}
