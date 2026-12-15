//! Bind the handle adapter to the one fixed slot selected by trusted native
//! AppData resolution. The renderer cannot supply this path or a lock name.

use crate::{ShellError, APP_ID, LEARNING_PROFILE_DIR};
use learnharness_profile_lock_win32::{Basename, Directory, Error, LockedSentinel};
use std::{
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::Mutex,
};

const EXTENDED_DOS: [u16; 4] = [92, 92, 63, 92];

pub(crate) struct ProfileLease {
    sentinel: LockedSentinel,
    original: PathBuf,
    selected: FixedPath,
    slot: Slot,
    // Keep the checked business directory anchored until its owner releases
    // the lease. This slot never creates or reads the business directory.
    business: Mutex<Option<Directory>>,
}

impl ProfileLease {
    pub(crate) fn acquire(path: &Path) -> Result<Self, ShellError> {
        let selected = FixedPath::parse(path).map_err(profile_error)?;
        let slot = Slot::open(&selected).map_err(profile_error)?;
        slot.confirm(&selected).map_err(profile_error)?;
        let attempt = slot.directory().lock_sentinel();
        // Revalidate even when the lock was busy. Disappearing or remapped
        // paths cannot count as a successful acquire or a trustworthy busy.
        slot.confirm(&selected).map_err(lease_error)?;
        let sentinel = attempt.map_err(lease_error)?;
        sentinel
            .confirm_name(slot.directory())
            .map_err(lease_error)?;
        Ok(Self {
            sentinel,
            original: path.to_owned(),
            selected,
            slot,
            business: Mutex::new(None),
        })
    }

    pub(crate) fn existing_profile(&self) -> Result<PathBuf, ShellError> {
        self.confirm()?;
        let name = Basename::new(&LEARNING_PROFILE_DIR.encode_utf16().collect::<Vec<_>>())
            .map_err(profile_error)?;
        let mut retained = self.business.lock().map_err(|_| profile_error(Error::Io))?;
        let business = self
            .slot
            .directory()
            .open_child(&name)
            .map_err(profile_error)?;
        let named = self
            .slot
            .directory()
            .open_child(&name)
            .map_err(profile_error)?;
        business
            .confirm_same_directory(&named)
            .map_err(profile_error)?;
        if let Some(held) = retained.as_ref() {
            held.confirm_same_directory(&business)
                .map_err(profile_error)?;
        }
        self.confirm()?;
        if retained.is_none() {
            *retained = Some(business);
        }
        Ok(self.original.join(LEARNING_PROFILE_DIR))
    }

    fn confirm(&self) -> Result<(), ShellError> {
        self.slot.confirm(&self.selected).map_err(lease_error)?;
        self.sentinel
            .confirm_name(self.slot.directory())
            .map_err(lease_error)
    }
}

struct FixedPath {
    drive: u8,
    names: Vec<Basename>,
}
impl FixedPath {
    fn parse(path: &Path) -> Result<Self, Error> {
        // Validate raw UTF-16 before touching a drive. Path::components
        // silently drops "."/duplicate separators, which we do not accept.
        let wide: Vec<u16> = path.as_os_str().encode_wide().take(32_768).collect();
        if wide.len() >= 32_768 {
            return Err(Error::InvalidPath);
        }
        let wide = wide.strip_prefix(&EXTENDED_DOS).unwrap_or(&wide);
        let [letter, 58, 92, tail @ ..] = wide else {
            return Err(Error::InvalidPath);
        };
        let drive = u8::try_from(*letter)
            .ok()
            .filter(u8::is_ascii_alphabetic)
            .ok_or(Error::InvalidPath)?;
        let mut parts = tail.split(|&u| u == u16::from(b'\\')).peekable();
        let mut names = Vec::new();
        while let Some(part) = parts.next() {
            if parts.peek().is_none() && !part.iter().copied().eq(APP_ID.encode_utf16()) {
                return Err(Error::InvalidPath);
            }
            names.push(Basename::new(part)?);
        }
        Ok(Self { drive, names })
    }
}

// Hold every verified directory handle along the chain without DELETE share.
struct Slot(Vec<Directory>);
impl Slot {
    fn open(path: &FixedPath) -> Result<Self, Error> {
        let mut chain = Self(vec![Directory::open_local_drive(path.drive)?]);
        for name in &path.names {
            chain.0.push(chain.directory().open_child(name)?);
        }
        Ok(chain)
    }

    fn directory(&self) -> &Directory {
        self.0
            .last()
            .expect("validated fixed-volume root is always held")
    }

    fn confirm(&self, path: &FixedPath) -> Result<(), Error> {
        let other = Self::open(path)?;
        if self.0.len() != other.0.len() {
            return Err(Error::Changed);
        }
        for (held, named) in self.0.iter().zip(&other.0) {
            held.confirm_same_directory(named)?;
        }
        Ok(())
    }
}

fn profile_error(_: Error) -> ShellError {
    ShellError::IndependentProfileUnavailable
}

fn lease_error(err: Error) -> ShellError {
    if err == Error::Busy {
        ShellError::ProfileInUse
    } else {
        ShellError::ProfileLockUnavailable
    }
}
