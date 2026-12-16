//! Opt-in, read-only layout validation for the staged first-run role.
//! The installer must keep the resources trusted between validation and use.

use super::{EntryKind, ResourceError, RuntimeResources, NODE};
use std::{
    fmt,
    fs::{self, Metadata},
    io,
    path::{Component, Path, PathBuf},
};

const ROOT: &str = "resource root";
const ROLE: &str = "server/first-run";
const ENTRY: &str = "server/first-run/control.mjs";
const OWNED_WORKER: &str = "server/first-run/owned-worker.mjs";
// The release stager has the same cap for each source metadata file.
const OWNED_WORKER_LIMIT: u64 = 8 * 1024 * 1024;
const LOCK: &str = "server/first-run/first-run.lock.json";
// The reviewed inventory is substantially smaller. No manifest body is
// read here, and nothing in it can supply a path or executable.
const LOCK_LIMIT: u64 = 1024 * 1024;

// The fixed entry, licenses, package shells and their loader entry points.
// This is deliberately not a second list of every transitive staged file.
const DIRECTORIES: &[&str] = &[
    "server",
    "server/dsh",
    ROLE,
    "server/first-run/src",
    "server/first-run/src/core",
    "server/first-run/src/core/contracts",
    "server/first-run/src/server",
    "server/first-run/node_modules",
    "server/first-run/node_modules/zod",
    "server/first-run/node_modules/zod/v4",
    "server/first-run/node_modules/zod/v4/classic",
    "server/first-run/node_modules/zod/v4/core",
    "server/first-run/node_modules/zod/v4/locales",
    "server/first-run/node_modules/typebox",
    "server/first-run/node_modules/typebox/build",
    "server/first-run/node_modules/typebox/build/format",
    "server/first-run/node_modules/typebox/build/system",
    "server/first-run/node_modules/typebox/build/compile",
    "server/first-run/node_modules/typebox/build/value",
    "server/first-run/node_modules/typebox/build/type",
];
const FILES: &[&str] = &[
    NODE,
    ENTRY,
    LOCK,
    "server/first-run/LICENSE",
    "server/first-run/package.json",
    "server/first-run/src/server/legacy-first-run-control.ts",
    "server/first-run/src/server/legacy-first-run-flow.ts",
    "server/first-run/src/server/legacy-first-run-import.ts",
    "server/first-run/node_modules/zod/LICENSE",
    "server/first-run/node_modules/zod/package.json",
    "server/first-run/node_modules/zod/index.js",
    "server/first-run/node_modules/zod/v4/classic/external.js",
    "server/first-run/node_modules/typebox/license",
    "server/first-run/node_modules/typebox/package.json",
    "server/first-run/node_modules/typebox/build/index.mjs",
    "server/first-run/node_modules/typebox/build/typebox.mjs",
    "server/first-run/node_modules/typebox/build/format/index.mjs",
    "server/first-run/node_modules/typebox/build/system/index.mjs",
    "server/first-run/node_modules/typebox/build/compile/index.mjs",
    "server/first-run/node_modules/typebox/build/value/index.mjs",
];

/// Contains only fixed role labels and error kinds, never absolute paths or
/// contents from the installed package.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FirstRunResourceError {
    InvalidRoot,
    Unavailable {
        entry: &'static str,
        kind: io::ErrorKind,
    },
    Redirected {
        entry: &'static str,
    },
    WrongKind {
        entry: &'static str,
        expected: EntryKind,
    },
    InvalidSize {
        entry: &'static str,
    },
    Changed {
        entry: &'static str,
    },
}

impl fmt::Display for FirstRunResourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRoot => {
                f.write_str("the first-run resource root must be a plain absolute path")
            }
            Self::Unavailable { entry, kind } => write!(f, "{entry} is unavailable ({kind})"),
            Self::Redirected { entry } => write!(f, "{entry} is redirected"),
            Self::WrongKind { entry, expected } => write!(f, "{entry} must be a {expected}"),
            Self::InvalidSize { entry } => write!(f, "{entry} has an invalid size"),
            Self::Changed { entry } => write!(f, "{entry} changed since first-run resolution"),
        }
    }
}

impl std::error::Error for FirstRunResourceError {}

type Check<T> = Result<T, FirstRunResourceError>;

/// Only paths checked for the first-run role. This does not verify an
/// installer, authenticate contents, grant launch authority, or run Node.
/// It does not parse the manifest or verify the full transitive module graph.
///
/// On Windows the fixed entries are held open without delete sharing for
/// this object's lifetime. On Unix revalidation compares device/inode
/// metadata. Neither is atomic containment through a later process launch.
pub struct FirstRunResources {
    runtime: RuntimeResources,
    entry: PathBuf,
    lock: PathBuf,
    role: PathBuf,
    checked: Vec<CheckedEntry>,
}

impl fmt::Debug for FirstRunResources {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FirstRunResources").finish_non_exhaustive()
    }
}

/// Borrowed native-only resource locations after a successful layout recheck.
pub struct FirstRunPaths<'a> {
    node: &'a Path,
    role: &'a Path,
    entry: &'a Path,
    lock: &'a Path,
}

impl FirstRunPaths<'_> {
    pub fn node(&self) -> &Path {
        self.node
    }
    pub fn role_dir(&self) -> &Path {
        self.role
    }
    pub fn entry(&self) -> &Path {
        self.entry
    }
    pub fn lock_manifest(&self) -> &Path {
        self.lock
    }
}

/// First-run layout plus the staged private worker. Merely locating these
/// assets grants no start/first-run authority and cannot verify a signature
/// or the module graph's contents.
pub struct OwnedFirstRunResources {
    first_run: FirstRunResources,
    worker: CheckedEntry,
}

impl fmt::Debug for OwnedFirstRunResources {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OwnedFirstRunResources")
            .finish_non_exhaustive()
    }
}

/// Only the fixed, checked paths the private worker launcher needs.
pub struct OwnedFirstRunPaths<'a> {
    root: &'a Path,
    role: &'a Path,
    node: &'a Path,
    worker: &'a Path,
}

impl OwnedFirstRunPaths<'_> {
    pub fn resource_root(&self) -> &Path {
        self.root
    }
    pub fn role_dir(&self) -> &Path {
        self.role
    }
    pub fn node(&self) -> &Path {
        self.node
    }
    pub fn worker(&self) -> &Path {
        self.worker
    }
}

impl RuntimeResources {
    /// Resolve the first-run role in a trusted installer-selected directory.
    /// This new opt-in check does not change the legacy R1 resolver.
    pub fn resolve_first_run(
        resource_root: &Path,
    ) -> Result<FirstRunResources, FirstRunResourceError> {
        if !cfg!(any(unix, windows)) || !plain_root(resource_root) {
            return Err(FirstRunResourceError::InvalidRoot);
        }

        // Inspect ancestor names from the drive/root downward, before
        // following any child of an unverified directory.
        let ancestors: Vec<_> = resource_root.ancestors().collect();
        let mut checked = Vec::with_capacity(ancestors.len() + DIRECTORIES.len() + FILES.len());
        for named in ancestors.into_iter().rev() {
            checked.push(CheckedEntry::open(
                named.to_owned(),
                ROOT,
                EntryKind::Directory,
            )?);
        }
        let root = canonical(resource_root, ROOT)?;
        if !same_name(&root, resource_root) {
            return Err(FirstRunResourceError::Redirected { entry: ROOT });
        }
        let held_root = checked.last().ok_or(FirstRunResourceError::InvalidRoot)?;
        held_root.revalidate()?;
        let root_stamp = &held_root.stamp;
        let mut role_entries = Vec::with_capacity(DIRECTORIES.len() + FILES.len());
        for directory in DIRECTORIES {
            role_entries.push(CheckedEntry::open(
                root.join(directory),
                directory,
                EntryKind::Directory,
            )?);
        }
        for file in FILES {
            role_entries.push(CheckedEntry::open(root.join(file), file, EntryKind::File)?);
        }
        for entry in &role_entries {
            if !entry.stamp.same_volume_as(root_stamp) {
                return Err(FirstRunResourceError::Redirected { entry: entry.label });
            }
        }
        checked.extend(role_entries);

        let runtime = Self::resolve(&root).map_err(legacy_error)?;
        if runtime.resource_root() != root || runtime.node() != root.join(NODE) {
            return Err(FirstRunResourceError::Changed { entry: NODE });
        }
        let first_run = FirstRunResources {
            runtime,
            entry: root.join(ENTRY),
            lock: root.join(LOCK),
            role: root.join(ROLE),
            checked,
        };
        first_run.revalidate()?;
        Ok(first_run)
    }

    /// Verify the opt-in first-run layout and the exact private worker within
    /// that same installed tree. Older first-run/R1 consumers do not need it.
    pub fn resolve_owned_first_run(
        resource_root: &Path,
    ) -> Result<OwnedFirstRunResources, FirstRunResourceError> {
        let first_run = Self::resolve_first_run(resource_root)?;
        let worker = CheckedEntry::open(
            first_run.runtime.resource_root().join(OWNED_WORKER),
            OWNED_WORKER,
            EntryKind::File,
        )?;
        let role = first_run
            .checked
            .iter()
            .find(|entry| entry.label == ROLE)
            .ok_or(FirstRunResourceError::InvalidRoot)?;
        if !worker.stamp.same_volume_as(&role.stamp) {
            return Err(FirstRunResourceError::Redirected {
                entry: OWNED_WORKER,
            });
        }
        let resolved = OwnedFirstRunResources { first_run, worker };
        resolved.revalidate()?;
        Ok(resolved)
    }
}

impl FirstRunResources {
    pub fn revalidate(&self) -> Result<(), FirstRunResourceError> {
        for entry in &self.checked {
            entry.revalidate()?;
        }
        Ok(())
    }

    pub fn checked_paths(&self) -> Result<FirstRunPaths<'_>, FirstRunResourceError> {
        self.revalidate()?;
        Ok(FirstRunPaths {
            node: self.runtime.node(),
            role: &self.role,
            entry: &self.entry,
            lock: &self.lock,
        })
    }
}

impl OwnedFirstRunResources {
    pub fn revalidate(&self) -> Result<(), FirstRunResourceError> {
        self.first_run.revalidate()?;
        self.worker.revalidate()
    }

    pub fn checked_paths(&self) -> Result<OwnedFirstRunPaths<'_>, FirstRunResourceError> {
        self.revalidate()?;
        Ok(OwnedFirstRunPaths {
            root: self.first_run.runtime.resource_root(),
            role: &self.first_run.role,
            node: self.first_run.runtime.node(),
            worker: &self.worker.named,
        })
    }
}

fn legacy_error(error: ResourceError) -> FirstRunResourceError {
    match error {
        ResourceError::RootNotAbsolute => FirstRunResourceError::InvalidRoot,
        ResourceError::Unavailable { entry, source } => unavailable(entry, source),
        ResourceError::OutsideRoot { entry } => FirstRunResourceError::Redirected { entry },
        ResourceError::WrongKind { entry, expected } => {
            FirstRunResourceError::WrongKind { entry, expected }
        }
    }
}

struct CheckedEntry {
    named: PathBuf,
    label: &'static str,
    kind: EntryKind,
    stamp: Stamp,
    #[cfg(windows)]
    handle: fs::File,
}

impl CheckedEntry {
    fn open(named: PathBuf, label: &'static str, kind: EntryKind) -> Check<Self> {
        let before = inspect(&named, label, kind)?;
        let stamp = Stamp::of(&before, kind);
        #[cfg(windows)]
        let handle = pin_windows(&named, label, kind)?;
        let result = Self {
            named,
            label,
            kind,
            stamp,
            #[cfg(windows)]
            handle,
        };
        result.revalidate()?;
        Ok(result)
    }

    fn revalidate(&self) -> Check<()> {
        let observed = Stamp::of(&inspect(&self.named, self.label, self.kind)?, self.kind);
        if observed != self.stamp {
            return Err(FirstRunResourceError::Changed { entry: self.label });
        }
        #[cfg(windows)]
        {
            let handle = self
                .handle
                .metadata()
                .map_err(|e| unavailable(self.label, e))?;
            check_metadata(&handle, self.label, self.kind)?;
            if observed != Stamp::of(&handle, self.kind) {
                return Err(FirstRunResourceError::Changed { entry: self.label });
            }
        }
        Ok(())
    }
}

fn inspect(named: &Path, label: &'static str, kind: EntryKind) -> Check<Metadata> {
    let first = fs::symlink_metadata(named).map_err(|e| unavailable(label, e))?;
    check_metadata(&first, label, kind)?;
    let actual = canonical(named, label)?;
    if !same_name(&actual, named) {
        return Err(FirstRunResourceError::Redirected { entry: label });
    }
    let second = fs::symlink_metadata(named).map_err(|e| unavailable(label, e))?;
    check_metadata(&second, label, kind)?;
    if Stamp::of(&first, kind) != Stamp::of(&second, kind) {
        return Err(FirstRunResourceError::Changed { entry: label });
    }
    Ok(second)
}

fn check_metadata(metadata: &Metadata, label: &'static str, kind: EntryKind) -> Check<()> {
    if metadata.file_type().is_symlink() || redirected_windows(metadata) {
        return Err(FirstRunResourceError::Redirected { entry: label });
    }
    let required = match kind {
        EntryKind::File => metadata.is_file(),
        EntryKind::Directory => metadata.is_dir(),
    };
    if !required {
        return Err(FirstRunResourceError::WrongKind {
            entry: label,
            expected: kind,
        });
    }
    if kind == EntryKind::File
        && (metadata.len() == 0
            || (label == LOCK && metadata.len() > LOCK_LIMIT)
            || (label == OWNED_WORKER && metadata.len() > OWNED_WORKER_LIMIT))
    {
        return Err(FirstRunResourceError::InvalidSize { entry: label });
    }
    #[cfg(unix)]
    if label == OWNED_WORKER {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(FirstRunResourceError::Redirected { entry: label });
        }
    }
    Ok(())
}

fn canonical(path: &Path, label: &'static str) -> Check<PathBuf> {
    fs::canonicalize(path).map_err(|e| unavailable(label, e))
}

fn unavailable(entry: &'static str, source: io::Error) -> FirstRunResourceError {
    FirstRunResourceError::Unavailable {
        entry,
        kind: source.kind(),
    }
}

fn plain_root(path: &Path) -> bool {
    let mut parts = path.components();
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(parts.next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return false;
        }
    }
    parts.next() == Some(Component::RootDir)
        && parts.all(|part| matches!(part, Component::Normal(_)))
}

#[cfg(not(windows))]
fn same_name(a: &Path, b: &Path) -> bool {
    a == b
}

#[cfg(windows)]
fn same_name(a: &Path, b: &Path) -> bool {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    fn ordinary(path: &Path) -> PathBuf {
        const VERBATIM: [u16; 4] = [92, 92, 63, 92];
        let name: Vec<_> = path.as_os_str().encode_wide().collect();
        PathBuf::from(OsString::from_wide(
            name.strip_prefix(&VERBATIM).unwrap_or(&name),
        ))
    }
    plain_root(a) && plain_root(b) && ordinary(a) == ordinary(b)
}

#[cfg(windows)]
fn redirected_windows(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // Windows also gives reparse attributes to junctions and offline
    // placeholders which aren't reported as ordinary symlinks by std.
    const UNSUITABLE: u32 = 0x40 | 0x400 | 0x1000 | 0x10000 | 0x40000 | 0x100000 | 0x400000;
    metadata.file_attributes() & UNSUITABLE != 0
}

#[cfg(not(windows))]
fn redirected_windows(_: &Metadata) -> bool {
    false
}

#[cfg(windows)]
fn pin_windows(path: &Path, entry: &'static str, kind: EntryKind) -> Check<fs::File> {
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    // Win32: FILE_READ_ATTRIBUTES | SYNCHRONIZE, plus FILE_TRAVERSE
    // (directory) or FILE_READ_DATA (file) so sharing checks apply. Read
    // and write sharing are allowed; DELETE sharing/inheritance is not.
    const ATTR_AND_SYNC: u32 = 0x80 | 0x100000;
    const SHARE_READ_WRITE: u32 = 0x1 | 0x2;
    const OPEN_REPARSE_AND_NO_RECALL: u32 = 0x200000 | 0x100000;
    const BACKUP_SEMANTICS: u32 = 0x2000000;
    let (access, flags) = match kind {
        EntryKind::Directory => (
            ATTR_AND_SYNC | 0x20,
            OPEN_REPARSE_AND_NO_RECALL | BACKUP_SEMANTICS,
        ),
        EntryKind::File => (ATTR_AND_SYNC | 0x1, OPEN_REPARSE_AND_NO_RECALL),
    };
    OpenOptions::new()
        .access_mode(access)
        .share_mode(SHARE_READ_WRITE)
        .custom_flags(flags)
        .open(path)
        .map_err(|e| unavailable(entry, e))
}

#[cfg(unix)]
#[derive(Eq, PartialEq)]
struct Stamp(u64, u64);

#[cfg(unix)]
impl Stamp {
    fn same_volume_as(&self, root: &Self) -> bool {
        self.0 == root.0
    }

    fn of(metadata: &Metadata, _: EntryKind) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self(metadata.dev(), metadata.ino())
    }
}

#[cfg(windows)]
#[derive(Eq, PartialEq)]
struct Stamp {
    created: u64,
    attributes: u32,
    file_shape: Option<(u64, u64)>,
}

#[cfg(windows)]
impl Stamp {
    // Windows mount points are rejected as reparse entries by the checked
    // path chain. Do not pretend the stable metadata supplies a volume ID.
    fn same_volume_as(&self, _: &Self) -> bool {
        true
    }

    fn of(metadata: &Metadata, kind: EntryKind) -> Self {
        use std::os::windows::fs::MetadataExt;
        // Not a file ID or an authenticity proof. In addition to this
        // metadata check the checked Windows objects keep deletion pins.
        Self {
            created: metadata.creation_time(),
            attributes: metadata.file_attributes(),
            file_shape: (kind == EntryKind::File)
                .then(|| (metadata.file_size(), metadata.last_write_time())),
        }
    }
}

#[cfg(not(any(unix, windows)))]
#[derive(Eq, PartialEq)]
struct Stamp(Option<std::time::SystemTime>, u64);

#[cfg(not(any(unix, windows)))]
impl Stamp {
    fn same_volume_as(&self, _: &Self) -> bool {
        false
    }

    fn of(metadata: &Metadata, kind: EntryKind) -> Self {
        Self(
            metadata.created().ok(),
            if kind == EntryKind::File {
                metadata.len()
            } else {
                0
            },
        )
    }
}
