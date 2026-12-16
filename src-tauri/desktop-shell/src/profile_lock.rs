//! The product's fixed local AppData lock. No PID, stale-file deletion,
//! contents inspection, retries against alternate paths, or implicit import.

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) use unix::ProfileLease;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) const LOCK_NAME: &str = "desktop-instance.lock";

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix {
    use super::LOCK_NAME;
    use crate::{ShellError, APP_ID, LEARNING_PROFILE_DIR};
    use rustix::{
        fd::OwnedFd,
        fs::{self, AtFlags, FileType, Mode, OFlags, Stat},
        io::Errno,
        process::geteuid,
    };
    use std::{
        ffi::OsStr,
        fs::{File, TryLockError},
        path::{Component, Path, PathBuf},
    };

    const DIR_FLAGS: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);
    const LOCK_FLAGS: OFlags = OFlags::RDWR
        .union(OFlags::NOFOLLOW)
        .union(OFlags::NOCTTY)
        .union(OFlags::NONBLOCK)
        .union(OFlags::CLOEXEC);
    const SESSION_OWNER_MODE: Mode = Mode::RUSR.union(Mode::WUSR);
    const NONOWNER_WRITE: Mode = Mode::WGRP.union(Mode::WOTH);

    /// Keeps the process's one real lock handle and directory anchor alive.
    /// Dropping them intentionally leaves the stable directory entry intact.
    pub(crate) struct ProfileLease {
        lock: File,
        dir: OwnedFd,
        app_data: PathBuf,
    }

    impl ProfileLease {
        pub(crate) fn acquire(app_data: &Path) -> Result<Self, ShellError> {
            let dir = open_app_data(app_data)?;
            let lock = open_lock(&dir)?;
            match lock.try_lock() {
                Ok(()) => {}
                Err(TryLockError::WouldBlock) => return Err(ShellError::ProfileInUse),
                Err(_) => return Err(ShellError::ProfileLockUnavailable),
            }
            let lease = Self {
                lock,
                dir,
                app_data: app_data.to_owned(),
            };
            lease.confirm_binding()?;
            Ok(lease)
        }

        /// Only a lease owner can hand the existing business subtree to the
        /// bridge. No creation, enumeration, or first-run marker inspection.
        pub(crate) fn existing_profile(&self) -> Result<PathBuf, ShellError> {
            self.confirm_binding()?;
            let child = fs::openat(&self.dir, LEARNING_PROFILE_DIR, DIR_FLAGS, Mode::empty())
                .map_err(|_| ShellError::IndependentProfileUnavailable)?;
            let opened =
                fs::fstat(&child).map_err(|_| ShellError::IndependentProfileUnavailable)?;
            let named = fs::statat(&self.dir, LEARNING_PROFILE_DIR, AtFlags::SYMLINK_NOFOLLOW)
                .map_err(|_| ShellError::IndependentProfileUnavailable)?;
            if !owned_directory(&opened)
                || !owned_directory(&named)
                || !same_object(&opened, &named)
            {
                return Err(ShellError::IndependentProfileUnavailable);
            }
            self.confirm_binding()?;
            Ok(self.app_data.join(LEARNING_PROFILE_DIR))
        }

        fn confirm_binding(&self) -> Result<(), ShellError> {
            let current_dir = open_app_data(&self.app_data)?;
            let anchored = fs::fstat(&self.dir).map_err(|_| ShellError::ProfileLockUnavailable)?;
            let current =
                fs::fstat(&current_dir).map_err(|_| ShellError::ProfileLockUnavailable)?;
            let inode = fs::fstat(&self.lock).map_err(|_| ShellError::ProfileLockUnavailable)?;
            let named = named_lock(&self.dir).map_err(|_| ShellError::ProfileLockUnavailable)?;
            if !same_object(&anchored, &current)
                || !valid_lock(&inode)
                || !valid_lock(&named)
                || !same_object(&inode, &named)
            {
                return Err(ShellError::ProfileLockUnavailable);
            }
            Ok(())
        }
    }

    fn open_app_data(path: &Path) -> Result<OwnedFd, ShellError> {
        let unavailable = ShellError::IndependentProfileUnavailable;
        if !path.is_absolute() || path.file_name() != Some(OsStr::new(APP_ID)) {
            return Err(unavailable);
        }
        let mut components = path.components();
        if components.next() != Some(Component::RootDir) {
            return Err(unavailable);
        }
        let mut dir = fs::open("/", DIR_FLAGS, Mode::empty()).map_err(|_| unavailable)?;
        for component in components {
            let Component::Normal(name) = component else {
                return Err(unavailable);
            };
            dir = fs::openat(&dir, name, DIR_FLAGS, Mode::empty()).map_err(|_| unavailable)?;
            let stat = fs::fstat(&dir).map_err(|_| unavailable)?;
            if !trusted_ancestor(&stat) {
                return Err(unavailable);
            }
        }
        let end = fs::fstat(&dir).map_err(|_| unavailable)?;
        if !owned_directory(&end) {
            return Err(unavailable);
        }
        Ok(dir)
    }

    fn trusted_ancestor(stat: &Stat) -> bool {
        let mode = Mode::from_raw_mode(stat.st_mode);
        FileType::from_raw_mode(stat.st_mode) == FileType::Directory
            && (stat.st_uid == 0 || stat.st_uid == geteuid().as_raw())
            // The sticky bit protects a user-owned child in a system temp
            // directory. The AppData and business directories below may not
            // be writable by another user even if they happen to be sticky.
            && (!mode.intersects(NONOWNER_WRITE) || mode.contains(Mode::SVTX))
    }

    fn owned_directory(stat: &Stat) -> bool {
        FileType::from_raw_mode(stat.st_mode) == FileType::Directory
            && stat.st_uid == geteuid().as_raw()
            && !Mode::from_raw_mode(stat.st_mode).intersects(NONOWNER_WRITE)
    }

    fn valid_lock(stat: &Stat) -> bool {
        FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
            && stat.st_uid == geteuid().as_raw()
            && stat.st_nlink == 1
            && !Mode::from_raw_mode(stat.st_mode).intersects(NONOWNER_WRITE)
    }

    fn same_object(left: &Stat, right: &Stat) -> bool {
        left.st_dev == right.st_dev && left.st_ino == right.st_ino
    }

    fn named_lock(dir: &OwnedFd) -> Result<Stat, Errno> {
        fs::statat(dir, LOCK_NAME, AtFlags::SYMLINK_NOFOLLOW)
    }

    fn open_lock(dir: &OwnedFd) -> Result<File, ShellError> {
        let fd = match named_lock(dir) {
            Ok(existing) => open_existing(dir, existing)?,
            Err(Errno::NOENT) => {
                // Atomic creation never changes existing bytes/metadata.
                // If another instance wins, validate its exact file as usual.
                match fs::openat(
                    dir,
                    LOCK_NAME,
                    LOCK_FLAGS | OFlags::CREATE | OFlags::EXCL,
                    SESSION_OWNER_MODE,
                ) {
                    Ok(created) => created,
                    Err(Errno::EXIST) => {
                        let existing =
                            named_lock(dir).map_err(|_| ShellError::ProfileLockUnavailable)?;
                        open_existing(dir, existing)?
                    }
                    Err(_) => return Err(ShellError::ProfileLockUnavailable),
                }
            }
            Err(_) => return Err(ShellError::ProfileLockUnavailable),
        };
        let actual = fs::fstat(&fd).map_err(|_| ShellError::ProfileLockUnavailable)?;
        let current = named_lock(dir).map_err(|_| ShellError::ProfileLockUnavailable)?;
        if !valid_lock(&actual) || !valid_lock(&current) || !same_object(&actual, &current) {
            return Err(ShellError::ProfileLockUnavailable);
        }
        Ok(File::from(fd))
    }

    fn open_existing(dir: &OwnedFd, expected: Stat) -> Result<OwnedFd, ShellError> {
        if !valid_lock(&expected) {
            return Err(ShellError::ProfileLockUnavailable);
        }
        let fd = fs::openat(dir, LOCK_NAME, LOCK_FLAGS, Mode::empty())
            .map_err(|_| ShellError::ProfileLockUnavailable)?;
        let actual = fs::fstat(&fd).map_err(|_| ShellError::ProfileLockUnavailable)?;
        if !valid_lock(&actual) || !same_object(&expected, &actual) {
            return Err(ShellError::ProfileLockUnavailable);
        }
        Ok(fd)
    }
}

#[cfg(windows)]
#[path = "profile_lock_windows.rs"]
mod windows;

#[cfg(windows)]
pub(crate) use windows::ProfileLease;
#[cfg(all(windows, test))]
pub(crate) use learnharness_profile_lock_win32::LOCK_NAME;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(crate) struct ProfileLease;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
impl ProfileLease {
    pub(crate) fn acquire(_app_data: &std::path::Path) -> Result<Self, crate::ShellError> {
        // Never open any file or silently run unlocked on another target.
        Err(crate::ShellError::ProfileLockUnavailable)
    }

    pub(crate) fn existing_profile(&self) -> Result<std::path::PathBuf, crate::ShellError> {
        Err(crate::ShellError::ProfileLockUnavailable)
    }
}
