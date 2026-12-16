"use strict";

const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { win32 } = require("node:path");

const PRODUCT_PROFILE_LEAF = "LearnHarness DSH Private Beta";
const markerName = ".learnharness-dsh-private-beta-product-profile-v1";
const markerBytes = Buffer.from("learnharness-dsh-private-beta-product-profile-v1\n");
const historicalMarkers = Object.freeze([".learnharness-dsh-private-beta-v1", "FIRST-HOP-RESULT.json"]);
const full = 0x1f01ff; // FileSystemRights.FullControl
const readOnly = 0x1200a9; // ReadAndExecute | Synchronize (no write/delete/ACL rights)
const phaseTimeout = 4_000;
const maxReply = 8_192;
const hex = /^[a-f0-9]{64}$/u;
const refuse = () => new Error("The Windows private beta product profile could not be verified.");

function dosPath(value, rootAllowed = false) {
	if (typeof value !== "string" || value.length > 248 || !/^[A-Za-z]:\\/u.test(value) ||
		Buffer.from(value, "utf8").toString("utf8") !== value || win32.normalize(value) !== value) return false;
	if (value.length === 3) return rootAllowed;
	return value.slice(3).split("\\").every(part => part && !/[<>:"/|?*\u0000-\u001f\u007f]/u.test(part) &&
		!/[. ]$/u.test(part) && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(part));
}

const sameDosCase = (left, right) => left.toUpperCase() === right.toUpperCase();
const drive = value => win32.parse(value).root.toUpperCase();

function inspected(path, directory, exactCase) {
	const info = fs.lstatSync(path, { bigint: true });
	if (!(directory ? info.isDirectory() : info.isFile()) || info.isSymbolicLink() || info.dev <= 0n || info.ino <= 0n) throw refuse();
	const actual = fs.realpathSync.native(path);
	if (!dosPath(actual, directory) || (exactCase
			? actual.slice(2) !== path.slice(2) || drive(actual) !== drive(path)
			: !sameDosCase(actual, path))) throw refuse();
	return { dev: info.dev, ino: info.ino, actual, nlink: info.nlink, size: info.size };
}

function chain(path, volume, exactCase) {
	const root = win32.parse(path).root;
	const records = [inspected(root, true, exactCase)];
	let current = root;
	for (const part of path.slice(root.length).split("\\").filter(Boolean)) {
		current = win32.join(current, part);
		records.push(inspected(current, true, exactCase));
	}
	const dev = volume ?? records[0].dev;
	if (!records.every(record => record.dev === dev)) throw refuse();
	return records;
}

function sameObjects(previous, next) {
	if (previous.length !== next.length || !previous.every((object, index) => {
		const now = next[index];
		return object.dev === now.dev && object.ino === now.ino && object.actual === now.actual;
	})) throw refuse();
}

function systemPowerShell() {
	// On Windows Node enumerates modules of this process with the OS and
	// GetModuleFileNameW. Paths are not chosen through SystemRoot, PATH, or
	// the result of running a candidate interpreter. Do not write a report.
	const report = process.report;
	if (typeof report?.excludeEnv !== "boolean" || typeof report.excludeNetwork !== "boolean") throw refuse();
	const previousEnv = report.excludeEnv;
	const previousNetwork = report.excludeNetwork;
	let modules;
	try {
		report.excludeEnv = true;
		report.excludeNetwork = true;
		if (report.excludeEnv !== true || report.excludeNetwork !== true) throw refuse();
		modules = report.getReport().sharedObjects;
	} finally {
		report.excludeEnv = previousEnv;
		report.excludeNetwork = previousNetwork;
	}
	if (!Array.isArray(modules)) throw refuse();
	const anchors = ["kernel32.dll", "ntdll.dll"].map(name => {
		const loaded = modules.filter(item => typeof item === "string" && win32.basename(item).toLowerCase() === name);
		if (loaded.length !== 1 || !dosPath(loaded[0])) throw refuse();
		const directories = chain(win32.dirname(loaded[0]), undefined, false);
		const library = inspected(loaded[0], false, false);
		if (library.dev !== directories.at(-1).dev) throw refuse();
		return library;
	});
	const system = win32.dirname(anchors[0].actual);
	if (system !== win32.dirname(anchors[1].actual) || win32.basename(system).toLowerCase() !== "system32") throw refuse();
	const dev = anchors[0].dev;
	if (anchors[1].dev !== dev) throw refuse();
	const home = win32.join(system, "WindowsPowerShell", "v1.0");
	const modulesDir = win32.join(home, "Modules");
	const security = win32.join(modulesDir, "Microsoft.PowerShell.Security");
	const program = win32.join(home, "powershell.exe");
	const manifest = win32.join(security, "Microsoft.PowerShell.Security.psd1");
	const directories = chain(security, dev, false);
	const programs = [inspected(program, false, false), inspected(manifest, false, false)];
	if (!programs.every(item => item.dev === dev)) throw refuse();
	return { dev, system, modulesDir, security, program, manifest, directories, programs };
}

// The command is constant. Its only external inputs are three bounded
// UTF-8 fields on an anonymous stdin pipe: phase, previous ACL fingerprint
// (or "-"), and the immutable Windows path returned by Electron. A received
// path is compared to the OS Known Folder before any profile FS operation.
// The child returns neither SIDs, paths, exception messages, nor raw ACLs.
const command = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$PSModuleAutoLoadingPreference = 'None'

function Require-Directory([string] $target) {
    $a = [IO.File]::GetAttributes($target)
    if (($a -band [IO.FileAttributes]::Directory) -eq 0 -or
        ($a -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Offline)) -ne 0) { throw 'directory' }
}

function Read-Acl([string] $target, [string] $kind) {
    $directory = $kind -cne 'M'
    if ($directory) { Require-Directory $target }
    else {
        $attributes = [IO.File]::GetAttributes($target)
        if (($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint -bor
            [IO.FileAttributes]::Offline -bor [IO.FileAttributes]::Device)) -ne 0) { throw 'marker' }
    }
    $acl = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $target
    if (($directory -and $acl -isnot [Security.AccessControl.DirectorySecurity]) -or
        (-not $directory -and $acl -isnot [Security.AccessControl.FileSecurity])) { throw 'descriptor' }
    $bytes = $acl.GetSecurityDescriptorBinaryForm()
    if ($bytes.Length -eq 0 -or $bytes.Length -gt 8192) { throw 'descriptor' }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)
    if ($null -eq $raw.Owner -or $raw.Owner.Value -cne $sid -or $null -eq $raw.DiscretionaryAcl -or
        ($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -eq 0 -or
        $raw.DiscretionaryAcl.Count -lt 1 -or $raw.DiscretionaryAcl.Count -gt 48) { throw 'descriptor' }
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
    $protected = [int](($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -ne 0)
    $lines = [Collections.Generic.List[string]]::new()
    $lines.Add(('{0} {1} {2} {3}' -f $kind, $protected, $digest, $raw.DiscretionaryAcl.Count))
    foreach ($ace in $raw.DiscretionaryAcl) {
        if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
            $ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or $ace.AccessMask -lt 1) { throw 'ace' }
        $principal = $ace.SecurityIdentifier.Value
        $category = 'x'
        if ($principal -ceq $sid) { $category = 'u' }
        elseif ($principal -ceq 'S-1-5-18') { $category = 's' }
        elseif ($principal -ceq 'S-1-5-32-544') { $category = 'a' }
        elseif ($principal -ceq 'S-1-3-0') { $category = 'c' }
        $lines.Add(('{0} {1} {2}' -f $category, [int]$ace.AceFlags, $ace.AccessMask))
    }
    return [PSCustomObject]@{ Digest = $digest; Rows = $lines }
}

function Create-OwnedDirectory([string] $target) {
    if ([IntPtr]::Size -ne 8) { throw 'architecture' }
    # Self-relative descriptor; no Set-Acl, file rewrite, or inherited write
    # interval. The only native call is the non-recursive Win32 creation.
    $sddl = 'O:' + $sid + 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $sid + ')'
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
    $binary = [byte[]]::new($descriptor.BinaryLength)
    $descriptor.GetBinaryForm($binary, 0)
    $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
        [Reflection.AssemblyName]::new('LearnHarnessProductProfileWin32'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
    $module = $assembly.DefineDynamicModule('DirectoryCreate')
    $type = $module.DefineType('FixedDirectoryCreate', [Reflection.TypeAttributes]::Public)
    $parameters = [Type[]]@([string], [IntPtr])
    $method = $type.DefinePInvokeMethod('Create', 'kernel32.dll', 'CreateDirectoryW',
        ([Reflection.MethodAttributes]::Public -bor [Reflection.MethodAttributes]::Static -bor [Reflection.MethodAttributes]::PinvokeImpl),
        [Reflection.CallingConventions]::Standard, [int], $parameters,
        [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
    $call = $type.CreateType().GetMethod('Create', $parameters)
    # SECURITY_ATTRIBUTES on Windows x64: DWORD at 0, aligned pointer at
    # 8, BOOL at 16, sizeof 24. The descriptor remains pinned for the
    # entire synchronous call; the attributes are never shared/inherited.
    $pin = [Runtime.InteropServices.GCHandle]::Alloc($binary, [Runtime.InteropServices.GCHandleType]::Pinned)
    $attrs = [IntPtr]::Zero
    try {
        $attrs = [Runtime.InteropServices.Marshal]::AllocHGlobal(24)
        [Runtime.InteropServices.Marshal]::WriteInt64($attrs, 0, 24)
        [Runtime.InteropServices.Marshal]::WriteIntPtr($attrs, 8, $pin.AddrOfPinnedObject())
        [Runtime.InteropServices.Marshal]::WriteInt64($attrs, 16, 0)
        # False includes ERROR_ALREADY_EXISTS. Never open, alter, or
        # reclassify an already present object as our new directory.
        if ([int]$call.Invoke($null, [object[]]@($target, $attrs)) -eq 0) { throw 'create' }
    } finally {
        if ($attrs -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($attrs) }
        $pin.Free()
    }
}

try {
    if ($PSVersionTable.PSEdition -cne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
        $PSVersionTable.PSVersion.Minor -ne 1 -or $ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage') { throw 'engine' }
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false, 1024)
    try {
        $chars = [char[]]::new(512)
        $length = $reader.ReadBlock($chars, 0, $chars.Length)
        if ($length -lt 1 -or $length -ge $chars.Length) { throw 'input' }
        $parts = [string]::new($chars, 0, $length) -csplit '\n'
    } finally { $reader.Dispose() }
    if ($parts.Length -ne 3) { throw 'input' }
    $phase, $wanted, $appData = $parts
    $profileLeaf = 'LearnHarness DSH Private Beta'
    $productMarker = '.learnharness-dsh-private-beta-product-profile-v1'
    if (($phase -ceq 'preflight' -and $wanted -cne '-') -or
        ($phase -cin @('create', 'root', 'open') -and $wanted -cnotmatch '\A[a-f0-9]{64}\z') -or
        $phase -cnotin @('preflight', 'create', 'root', 'open') -or
        ($appData.Length + $profileLeaf.Length + $productMarker.Length + 2) -gt 248 -or $appData -cnotmatch '\A[A-Za-z]:\\[^:\r\n]+\z') { throw 'input' }

    $system = [Environment]::SystemDirectory
    $expectedHome = [IO.Path]::Combine($system, 'WindowsPowerShell', 'v1.0')
    if (-not [string]::Equals($PSHOME, $expectedHome, [StringComparison]::OrdinalIgnoreCase)) { throw 'engine' }
    $known = [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData, [Environment+SpecialFolderOption]::DoNotVerify)
    # Requiring exact native spelling except ASCII drive case also refuses
    # different trees under Windows per-directory case-sensitive settings.
    if ($known.Length -lt 4 -or -not [string]::Equals($known.Substring(2), $appData.Substring(2), [StringComparison]::Ordinal) -or
        -not [string]::Equals($known.Substring(0, 2), $appData.Substring(0, 2), [StringComparison]::OrdinalIgnoreCase) -or
        -not [string]::Equals([IO.Path]::GetFullPath($appData), $appData, [StringComparison]::OrdinalIgnoreCase)) { throw 'known folder' }
    $root = [IO.Path]::GetPathRoot($appData)
    if (-not [string]::Equals($root, [IO.Path]::GetPathRoot($system), [StringComparison]::OrdinalIgnoreCase)) { throw 'volume' }
    $volume = [IO.DriveInfo]::new($root)
    if ($volume.DriveType -ne [IO.DriveType]::Fixed -or $volume.DriveFormat -cne 'NTFS') { throw 'volume' }
    $inspection = $root
    Require-Directory $inspection
    foreach ($component in $appData.Substring($root.Length).Split([char]92)) {
        $inspection = [IO.Path]::Combine($inspection, $component)
        Require-Directory $inspection
    }
    $target = [IO.Path]::Combine($appData, $profileLeaf)

    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        if ($null -eq $identity.User -or $identity.IsAnonymous -or $identity.IsSystem) { throw 'identity' }
        $sid = $identity.User.Value
        if ($sid -cnotmatch '\AS-1-(?:[0-9]+-){1,15}[0-9]+\z' -or $sid -cin @('S-1-5-18','S-1-5-19','S-1-5-20','S-1-5-32-544','S-1-3-0')) { throw 'identity' }
    } finally { $identity.Dispose() }
    $manifest = [IO.Path]::Combine($expectedHome, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1')
    $null = Import-Module -Name $manifest -ErrorAction Stop
    $parent = Read-Acl $appData 'P'
    if ($phase -cne 'preflight' -and $parent.Digest -cne $wanted) { throw 'parent changed' }
    $out = [Collections.Generic.List[string]]::new()
    $out.Add('P1 ' + $phase)
    if ($phase -ceq 'create') {
        Create-OwnedDirectory $target
        $out.Add('OK')
    } else {
        $out.AddRange([string[]]$parent.Rows)
        if ($phase -cin @('root', 'open')) {
            $profileAcl = Read-Acl $target 'L'
            $out.AddRange([string[]]$profileAcl.Rows)
        }
        if ($phase -ceq 'open') {
            $markerAcl = Read-Acl ([IO.Path]::Combine($target, $productMarker)) 'M'
            $out.AddRange([string[]]$markerAcl.Rows)
        }
    }
    [Console]::Out.Write(($out -join [char]10))
    exit 0
} catch {
    # Whether the engine, policy or create failed is not diagnostic input
    # to the desktop; never print a thrown object, path, SID, or descriptor.
    exit 17
}
`;
const encoded = Buffer.from(command, "utf16le").toString("base64");
const powershellArguments = Object.freeze(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);

function readProof(result, phase) {
	if (result.error || result.status !== 0 || result.signal !== null || !Buffer.isBuffer(result.stdout) ||
		!Buffer.isBuffer(result.stderr) || result.stderr.length || result.stdout.length > maxReply) throw refuse();
	const parts = result.stdout.toString("utf8").split("\n");
	if (parts.shift() !== "P1 " + phase) throw refuse();
	if (phase === "create") {
		if (parts.length !== 1 || parts[0] !== "OK") throw refuse();
		return true;
	}
	let i = 0;
	function acl(label) {
		const header = /^([PLM]) ([01]) ([a-f0-9]{64}) ([1-9][0-9]?)$/u.exec(parts[i++] ?? "");
		if (!header || header[1] !== label) throw refuse();
		const count = Number(header[4]);
		if (count > 48) throw refuse();
		const entries = Array.from({ length: count }, () => {
			const row = /^([usacx]) (0|[1-9][0-9]{0,2}) ([1-9][0-9]{0,9})$/u.exec(parts[i++] ?? "");
			if (!row) throw refuse();
			const flags = Number(row[2]), mask = Number(row[3]);
			if (flags > 31 || ((flags & 12) !== 0 && (flags & 3) === 0) || mask > 0x7fffffff) throw refuse();
			return { kind: row[1], flags, mask };
		});
		return { digest: header[3], protected: header[2] === "1", entries };
	}
	const parent = acl("P");
	const child = phase === "root" || phase === "open" ? acl("L") : undefined;
	const marker = phase === "open" ? acl("M") : undefined;
	if (i !== parts.length) throw refuse();
	return { parent, child, marker };
}

function runPhase(shell, phase, appData, hash = "-") {
	if (phase !== "preflight" && !hex.test(hash)) throw refuse();
	sameObjects(shell.directories, chain(shell.security, shell.dev, false));
	sameObjects(shell.programs, [inspected(shell.program, false, false), inspected(shell.manifest, false, false)]);
	const root = win32.dirname(shell.system);
	const result = spawnSync(shell.program, powershellArguments, {
		cwd: shell.system, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
		input: Buffer.from([phase, hash, appData].join("\n"), "utf8"),
		env: { SystemRoot: root, WINDIR: root, PATH: shell.system, PSModulePath: shell.modulesDir },
		timeout: phaseTimeout, maxBuffer: maxReply, killSignal: "SIGKILL",
	});
	return readProof(result, phase);
}

function checkParent({ entries }) {
	let ownFullControl = false;
	for (const { kind, flags, mask } of entries) {
		if (kind === "x") {
			if ((mask & ~readOnly) !== 0) throw refuse();
		} else if (kind === "c") {
			if ((flags !== 11 && flags !== 27) || (mask & ~full) !== 0) throw refuse();
		} else {
			if ((mask & ~full) !== 0) throw refuse();
			if (kind === "u" && (flags & 8) === 0 && mask === full) ownFullControl = true;
		}
	}
	if (!ownFullControl) throw refuse();
}

function checkPrivateAcl({ entries, protected: isProtected }, protectedExpected, inheritableFlags) {
	if (isProtected !== protectedExpected || entries.length !== 3 || new Set(entries.map(item => item.kind)).size !== 3 ||
		!entries.every(item => ["u", "s", "a"].includes(item.kind) && item.flags === inheritableFlags && item.mask === full)) throw refuse();
}

function stableParent(context) {
	sameObjects(context.parentObjects, chain(context.appData, context.shell.dev, true));
}

function stableRoot(context, root) {
	stableParent(context);
	sameObjects([root], [inspected(context.userData, true, true)]);
}

function checkParentReply(context, parent) {
	if (parent.digest !== context.parentDigest) throw refuse();
	checkParent(parent);
}

function absentHistoricalMarkers(context) {
	// A former QA result or beta stamp is never a product marker, even
	// alongside a well-formed new marker. Metadata only: never open either.
	for (const name of historicalMarkers) {
		if (fs.lstatSync(win32.join(context.userData, name), { throwIfNoEntry: false, bigint: true })) throw refuse();
	}
}

function verifyRoot(context, proposed) {
	stableParent(context);
	const proof = runPhase(context.shell, "root", context.appData, context.parentDigest);
	checkParentReply(context, proof.parent);
	checkPrivateAcl(proof.child, true, 3); // explicit protected OI|CI; no other principal
	const identity = inspected(context.userData, true, true);
	if (identity.dev !== context.shell.dev || (proposed && (identity.dev !== proposed.dev || identity.ino !== proposed.ino))) throw refuse();
	stableParent(context);
	absentHistoricalMarkers(context);
	return { identity, digest: proof.child.digest };
}

function markerStat(info, volume, size) {
	if (!info.isFile() || info.isSymbolicLink() || info.dev !== volume || info.ino <= 0n || info.nlink !== 1n || info.size !== size) throw refuse();
	return info;
}

function createMarker(context, root) {
	const dir = fs.opendirSync(context.userData);
	try { if (dir.readSync() !== null) throw refuse(); }
	finally { dir.closeSync(); }
	stableRoot(context, root.identity);

	// The newly verified directory grants access only to the three known
	// principals, and its OI|CI ACEs propagate to this exclusive new file.
	// No existing file is writable here, including on an EEXIST race.
	const fd = fs.openSync(context.marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
		(fs.constants.O_NOFOLLOW ?? 0), 0o600);
	try {
		const initial = markerStat(fs.fstatSync(fd, { bigint: true }), root.identity.dev, 0n);
		stableRoot(context, root.identity);
		fs.writeFileSync(fd, markerBytes);
		fs.fsyncSync(fd);
		const saved = markerStat(fs.fstatSync(fd, { bigint: true }), initial.dev, BigInt(markerBytes.length));
		if (saved.ino !== initial.ino) throw refuse();
		return { dev: saved.dev, ino: saved.ino };
	} finally { fs.closeSync(fd); }
}

function inspectMarker(context, root, proposed) {
	stableRoot(context, root.identity);
	absentHistoricalMarkers(context);
	const proof = runPhase(context.shell, "open", context.appData, context.parentDigest);
	checkParentReply(context, proof.parent);
	checkPrivateAcl(proof.child, true, 3);
	if (proof.child.digest !== root.digest) throw refuse();
	checkPrivateAcl(proof.marker, false, 16); // exactly three inherited ACEs on a plain file

	const expectedSize = BigInt(markerBytes.length);
	const info = inspected(context.marker, false, true);
	if (info.dev !== root.identity.dev || info.nlink !== 1n || info.size !== expectedSize ||
		(proposed && (proposed.dev !== info.dev || proposed.ino !== info.ino))) throw refuse();
	const fd = fs.openSync(context.marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const before = markerStat(fs.fstatSync(fd, { bigint: true }), info.dev, expectedSize);
		if (before.ino !== info.ino) throw refuse();
		// Bound the physical read even if another same-account process changes
		// the file concurrently. Do not parse another profile or print bytes.
		const bytes = Buffer.alloc(markerBytes.length + 1);
		const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
		const after = markerStat(fs.fstatSync(fd, { bigint: true }), info.dev, expectedSize);
		if (size !== markerBytes.length || !markerBytes.equals(bytes.subarray(0, size)) || after.ino !== info.ino) throw refuse();
	} finally { fs.closeSync(fd); }
	stableRoot(context, root.identity);
	sameObjects([info], [inspected(context.marker, false, true)]);
	absentHistoricalMarkers(context);
	return { identity: info, digest: proof.marker.digest };
}

/** Persistent product root only. Call with app.getPath("appData") from
 * Electron's trusted native owner before it binds storage. The future
 * owner still must take the single-instance lock and anchor each data,
 * session and scratch directory independently before using it.
 *
 * Revalidate repeats local native checks for the same root and marker;
 * loss of proof permanently revokes this receipt. It is not a runtime or
 * renderer authorization, a cross-process lock, or protection against
 * the same SID, administrators, or hostile changes to ancestor bindings.
 */
function openPrivateBetaProductProfile(appData) {
	try {
		if (process.platform !== "win32" || process.arch !== "x64" || !dosPath(appData) ||
			appData.length + PRODUCT_PROFILE_LEAF.length + markerName.length + 2 > 248) throw refuse();
		const shell = systemPowerShell();
		if (drive(appData) !== drive(shell.system)) throw refuse();
		const userData = win32.join(appData, PRODUCT_PROFILE_LEAF);
		const { parent } = runPhase(shell, "preflight", appData);
		checkParent(parent); // authentic Known Folder before any profile lstat
		const context = {
			appData, shell, userData, marker: win32.join(userData, markerName),
			parentDigest: parent.digest, parentObjects: chain(appData, shell.dev, true),
		};

		const prior = fs.lstatSync(userData, { throwIfNoEntry: false, bigint: true });
		if (prior && (!prior.isDirectory() || prior.isSymbolicLink() || prior.dev !== shell.dev || prior.ino <= 0n)) throw refuse();
		const created = !prior;
		if (created) {
			stableParent(context);
			// CreateDirectoryW assigns the private descriptor in the same
			// create. A concurrent winner is a refusal, not a reopen.
			runPhase(shell, "create", appData, parent.digest);
		}
		const root = verifyRoot(context, prior);
		const written = created ? createMarker(context, root) : undefined;
		const marker = inspectMarker(context, root, written);
		let revoked = false;
		const receipt = { userData, created };
		Object.defineProperty(receipt, "revalidate", { value() {
			try {
				if (revoked) throw refuse();
				// No data paths are touched until the same current OS account
				// and local Known Folder are confirmed again in PowerShell.
				const before = runPhase(shell, "preflight", appData);
				checkParentReply(context, before.parent);
				const currentRoot = verifyRoot(context, root.identity);
				if (currentRoot.digest !== root.digest) throw refuse();
				const currentMarker = inspectMarker(context, currentRoot, marker.identity);
				if (currentMarker.digest !== marker.digest) throw refuse();
				return true;
			} catch {
				revoked = true;
				throw refuse();
			}
		} });
		return Object.freeze(receipt);
	} catch {
		// A half-created root is neither adopted nor cleaned up here. Reopen
		// only an already verified product root with its exact marker.
		throw refuse();
	}
}

module.exports = Object.freeze({ PRODUCT_PROFILE_LEAF, openPrivateBetaProductProfile });
