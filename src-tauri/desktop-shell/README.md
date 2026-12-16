# LearnHarness DSH Desktop: R1 shell skeleton

The independent application identifier is
`io.github.ericwang1358.learnharness.dsh`. This crate neither builds an
installer nor changes the Electron application or its profiles.

The native executable fails closed before creating a Tauri event loop:
R2 has no verified presenter, so it opens no WebView, looks up no installation
or AppData paths, creates no profile, binds no listener, and launches no
service. There is no command-line switch, environment variable, updater,
browser-mode fallback, credential-bearing URL, or frontend API for starting
it. The Tauri configuration has no default windows or capabilities, and its
bundler is disabled. The current disabled entry exits 2 with a static message.

## Lifecycle after the gate

The sealed launch gate is reserved for two separate native proofs: an
independently verified presenter and a trusted first-run choice for this
same fixed AppData slot. This crate never reads a first-run marker and offers
no alternate path around either requirement.

The native adapter uses Tauri's installed resource directory and the
already existing business directory `learning-profile` inside the
identity-specific AppData directory. This keeps the first-run slot separate
from framework caches. It checks the exact application identifier, rejects
redirected profile directories, and does not create a profile, read
upstream data, or import any existing record.
The existing Rust resource and process crates validate and supervise the
fixed packaged bridge; this shell does not infer missing resources.

The owner selects an OS-assigned IPv4 loopback port and uses a new 32-byte
OS-generated secret for each actual start. The caller releases the port
reservation before the v1 bridge binds it. A collision must fail startup
under the bridge's private readiness contract; a response from an unrelated
HTTP listener does not count as readiness. The bridge is stopped through
the same owner on Tauri exit, or with bounded cleanup on failure. Neither
the address nor the secret is passed to any renderer.

## Local profile exclusion

On Linux, macOS, and eligible Windows volumes the owner takes a
nonblocking OS file lock on
`desktop-instance.lock` in the fixed AppData directory. It holds the checked
file handle through bridge startup and cleanup. The business directory remains
separate and empty until the trusted native first-run flow exists. The shell
never unlinks, truncates, rewrites or interprets the sentinel's contents.
A process exit releases its locks in the OS; an unconfirmed cleanup keeps this
instance's lease until process exit rather than letting it start again.

The Unix implementation opens directory components relative to checked
directory handles without following redirects. It requires a regular lock
file owned by this user, with one hard link and no write access for other
users. It protects cooperating instances on the same host, not a process
deliberately replacing files as the same OS user. An abrupt Unix parent
death can release the lease while a surviving service descendant continues;
the lease alone does not solve process-tree containment.

On Windows, the application slot must be under the trusted native
current-user AppData path on a fixed local volume. The adapter checks the
drive mapping against the mount manager, opens only the verified volume GUID
root, and then opens single components relative to held directory handles.
Redirects, substituted or remote drives, incomplete metadata, and devices
fail closed. The existing sentinel must be a regular, non-pending,
single-link file on that volume. Its full file ID is checked against the
name after taking the lock; none of these handles shares deletion. The
sentinel may be created if absent, but existing bytes are never read,
modified, or removed. Only OS byte-lock contention reports another
instance, not a sharing or accessibility error.

The Windows adapter does not verify the inherited AppData DACL and does not
defend against an administrator, hostile same-user program, or drive mapping
changes after the typed business path is passed to the service. Native
AppData ownership and private DACL inheritance must be verified on a real
Windows machine before enabling it. Other targets still fail closed.

Before enabling the presenter, the trusted first-run choice must hold this
same lease across the profile transaction and hand it to the runtime owner
without a gap. This shell configures no real first-run transaction, takeover,
or auth channel.

## Verify

Default policy and local cross-process lock tests (no Node service or native display):

    cargo test --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline

Opt-in Windows lock and ambient-permission verifier. Use an explicitly
authorized ordinary-user Windows session with working MSVC, Windows
PowerShell 5.1, offline Rust dependencies, and TEMP on a fixed local NTFS
volume with no redirected components:

    cargo test --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline profile_lock_tests::windows::native_fixture -- --exact --ignored --nocapture --test-threads=1

The single entry creates a unique, initially empty scratch folder under the
runner's TEMP and fixed synthetic product slots inside it. It never selects
the application's real AppData path, reads user files, changes permissions,
or uses the network. It checks lock contention, release/reopen after a normal
exit or termination of its own synthetic holder, preservation of existing
sentinel bytes, and rejection of junctions and hard links. A passing run
prints a fixed marker without paths, account identifiers, ACLs, or addresses.

The permission check is a read-only observation of the runner's inherited
ACLs on the new scratch folder and synthetic product directories. It requires
the current user as owner, an effective inherited FullControl entry for that
account, and no unexpected DACL grants or unsupported ACE types. SYSTEM and
built-in Administrators are treated as privileged; an inherit-only
CREATOR OWNER template is not an effective grant. It is not a general
Windows effective-access analyzer. An unsuitable TEMP fails with a fixed
reason such as ambient_owner_unverified, ambient_dacl_unverified, or
ambient_inheritance_unverified, separately from lock failures. Do not change
host ACLs or relax policy to make the fixture pass. This does not verify
production AppData ownership, permissions, first-run handoff, or the native
presenter. Windows cross-compilation only type-checks the Rust entry.

Opt-in Linux/macOS headless ownership tests (already installed trusted Node only):

    LH_TEST_NODE="$(command -v node)" cargo test --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline -- --ignored --test-threads=1

These use the checked-in Node bridge in an isolated synthetic installation,
an empty temporary product-id/learning-profile folder, and a stub HTTP service on loopback.
They verify actual readiness, duplicate start rejection, explicit stop,
cleanup after invalid readiness, rejection of an occupied port,
service-loss reporting, and ownership drop. They do not run real
Next, initialize the DSH user profile, or verify R2.

To build the default-closed native entry on a machine with the
[Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/):

    cargo build --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline --features native

A linked binary or a static refusal from that entry does not prove a
working native event loop, window, authenticated service, distributable
package, or multi-user/profile support. Verify those on explicitly
authorized platform runners before enabling or releasing a presenter.

The Linux x86-64 checks passed 12 default policy/lock tests and five
opt-in synthetic lifecycle tests. The native executable linked and exited
2 before creating a lock or profile in an empty temporary home. macOS ARM64
and Windows MSVC x64 were compile-checked, not run. This was not a Tauri
GUI or real installed-service run. The cloud denied Unix socket binds for
the separate native-window probe; GUI evidence remains open.
