#![forbid(unsafe_code)]

//! Resolve the installed LearnHarness runtime layout, without launching it.
//!
//! Only the desktop shell's trusted absolute resource directory is an input.
//! This is a layout check, not a filesystem lock or a signature check: the
//! installation must remain trusted between resolution and process launch.

use std::error::Error;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

mod first_run;
pub use first_run::{
    FirstRunPaths, FirstRunResourceError, FirstRunResources, OwnedFirstRunPaths,
    OwnedFirstRunResources,
};

const NODE: &str = if cfg!(windows) {
    "server/dsh/node.exe"
} else {
    "server/dsh/node"
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Directory,
}

impl fmt::Display for EntryKind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::File => "regular file",
            Self::Directory => "directory",
        })
    }
}

#[derive(Debug)]
pub enum ResourceError {
    RootNotAbsolute,
    Unavailable {
        entry: &'static str,
        source: io::Error,
    },
    OutsideRoot {
        entry: &'static str,
    },
    WrongKind {
        entry: &'static str,
        expected: EntryKind,
    },
}

impl fmt::Display for ResourceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RootNotAbsolute => {
                formatter.write_str("the desktop resource root must be absolute")
            }
            Self::Unavailable { entry, source } => {
                write!(formatter, "{entry} is unavailable: {source}")
            }
            Self::OutsideRoot { entry } => write!(
                formatter,
                "{entry} resolves outside the desktop resource root"
            ),
            Self::WrongKind { entry, expected } => {
                write!(formatter, "{entry} must be a {expected}")
            }
        }
    }
}

impl Error for ResourceError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Unavailable { source, .. } => Some(source),
            _ => None,
        }
    }
}

/// Validated absolute paths in the packaged Electron-compatible server tree.
#[derive(Debug)]
pub struct RuntimeResources {
    resource_root: PathBuf,
    standalone_dir: PathBuf,
    server_entry: PathBuf,
    dsh_dir: PathBuf,
    node: PathBuf,
    worker: PathBuf,
    node_license: PathBuf,
    node_modules: PathBuf,
}

impl RuntimeResources {
    pub fn resolve(resource_root: &Path) -> Result<Self, ResourceError> {
        if !resource_root.is_absolute() {
            return Err(ResourceError::RootNotAbsolute);
        }
        let resource_root = canonical(resource_root, "resource root")?;
        require_kind(&resource_root, "resource root", EntryKind::Directory)?;

        // Validate the directory chain as well as the final assets. A redirect
        // cannot escape at an intermediate directory and link back at a leaf.
        required(&resource_root, "server", EntryKind::Directory)?;
        let standalone_dir = required(&resource_root, "server/standalone", EntryKind::Directory)?;
        let server_entry = required(
            &resource_root,
            "server/standalone/server.js",
            EntryKind::File,
        )?;
        let dsh_dir = required(&resource_root, "server/dsh", EntryKind::Directory)?;
        let node = required(&resource_root, NODE, EntryKind::File)?;
        let worker = required(&resource_root, "server/dsh/worker.ts", EntryKind::File)?;
        let node_license = required(&resource_root, "server/dsh/LICENSE-node", EntryKind::File)?;
        let node_modules = required(
            &resource_root,
            "server/dsh/node_modules",
            EntryKind::Directory,
        )?;

        Ok(Self {
            resource_root,
            standalone_dir,
            server_entry,
            dsh_dir,
            node,
            worker,
            node_license,
            node_modules,
        })
    }

    pub fn resource_root(&self) -> &Path {
        &self.resource_root
    }

    pub fn standalone_dir(&self) -> &Path {
        &self.standalone_dir
    }

    pub fn server_entry(&self) -> &Path {
        &self.server_entry
    }

    pub fn dsh_dir(&self) -> &Path {
        &self.dsh_dir
    }

    pub fn node(&self) -> &Path {
        &self.node
    }

    pub fn worker(&self) -> &Path {
        &self.worker
    }

    pub fn node_license(&self) -> &Path {
        &self.node_license
    }

    pub fn node_modules(&self) -> &Path {
        &self.node_modules
    }
}

fn canonical(path: &Path, entry: &'static str) -> Result<PathBuf, ResourceError> {
    fs::canonicalize(path).map_err(|source| ResourceError::Unavailable { entry, source })
}

fn require_kind(
    path: &Path,
    entry: &'static str,
    expected: EntryKind,
) -> Result<(), ResourceError> {
    let metadata =
        fs::metadata(path).map_err(|source| ResourceError::Unavailable { entry, source })?;
    if match expected {
        EntryKind::File => metadata.is_file(),
        EntryKind::Directory => metadata.is_dir(),
    } {
        Ok(())
    } else {
        Err(ResourceError::WrongKind { entry, expected })
    }
}

fn required(
    resource_root: &Path,
    entry: &'static str,
    expected: EntryKind,
) -> Result<PathBuf, ResourceError> {
    let path = canonical(&resource_root.join(entry), entry)?;
    if path == resource_root || !path.starts_with(resource_root) {
        return Err(ResourceError::OutsideRoot { entry });
    }
    require_kind(&path, entry, expected)?;
    Ok(path)
}
