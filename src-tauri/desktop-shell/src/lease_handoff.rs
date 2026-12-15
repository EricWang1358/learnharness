//! A checked first-run lease is not desktop readiness. The native launcher
//! has no producer for this handoff until both existing startup proofs exist.
//! Keeping an identity witness and checking it before launch does not pass a
//! directory handle to Node. A hostile same-account replacement after the
//! last check, during spawn or service startup, is outside this guarantee.

use crate::{profile_lock::ProfileLease, ShellError};
use std::path::PathBuf;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::{fs, os::unix::fs::MetadataExt};

struct ProfileBinding {
    named: PathBuf,
    // Keep the original business directory inode live across first-run work.
    // On Windows ProfileLease itself pins and rechecks the business handle.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    original: fs::File,
}

impl ProfileBinding {
    fn capture(lease: &ProfileLease) -> Result<Self, ShellError> {
        let named = lease.existing_profile()?;
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let original = {
            use rustix::fs::{open, Mode, OFlags};
            fs::File::from(
                open(
                    &named,
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map_err(|_| ShellError::IndependentProfileUnavailable)?,
            )
        };
        let binding = Self {
            named,
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            original,
        };
        binding.check(lease)?;
        Ok(binding)
    }

    fn check(&self, lease: &ProfileLease) -> Result<&std::path::Path, ShellError> {
        let unavailable = ShellError::IndependentProfileUnavailable;
        if lease.existing_profile()? != self.named {
            return Err(unavailable);
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let held = self.original.metadata().map_err(|_| unavailable)?;
            let named = fs::symlink_metadata(&self.named).map_err(|_| unavailable)?;
            if !held.is_dir()
                || !named.is_dir()
                || (held.dev(), held.ino()) != (named.dev(), named.ino())
                || self.named.canonicalize().as_ref().ok() != Some(&self.named)
                || lease.existing_profile()? != self.named
            {
                return Err(unavailable);
            }
        }
        Ok(&self.named)
    }
}

// Both are deliberately move-only. This is the same lock handle placed
// under RuntimeOwner, not permission to acquire another lock using a path.
pub(super) struct BoundLease {
    lease: ProfileLease,
    profile: ProfileBinding,
}

impl BoundLease {
    fn profile(&self) -> Result<&std::path::Path, ShellError> {
        self.profile.check(&self.lease)
    }
}

pub(super) struct ConfirmedHandoff(Option<BoundLease>);

impl ConfirmedHandoff {
    pub(super) fn checked_profile(&self) -> Result<PathBuf, ShellError> {
        Ok(self
            .0
            .as_ref()
            .ok_or(ShellError::ProfileLockUnavailable)?
            .profile()?
            .to_owned())
    }

    // No caller gets a path or can move the lease without checking that the
    // same named business directory is still bound just before startup.
    pub(super) fn take_checked(
        &mut self,
        expected: &std::path::Path,
    ) -> Result<BoundLease, ShellError> {
        let actual = self
            .0
            .as_ref()
            .ok_or(ShellError::ProfileLockUnavailable)?
            .profile()?;
        if actual != expected {
            return Err(ShellError::IndependentProfileUnavailable);
        }
        self.0.take().ok_or(ShellError::ProfileLockUnavailable)
    }

    pub(super) fn return_after_confirmed_cleanup(&mut self, lease: BoundLease) {
        assert!(self.0.is_none(), "runtime handoff already holds a lease");
        self.0 = Some(lease);
    }
}

// The only producer lives in tests; there is no receipt from path contents,
// command line, environment, or native window code. A future production
// producer must independently satisfy the sealed desktop startup gate.
#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
pub(super) enum SyntheticReceipt {
    VerifiedSkip,
    MissingOrInvalid,
}

// Preparation requires an already-held native lease, but does not create
// startup eligibility. The native consumer is intentionally not wired yet.
#[allow(dead_code)]
pub(super) struct PendingHandoff {
    lease: Option<ProfileLease>,
    profile: Option<ProfileBinding>,
    unconfirmed: bool,
}

impl PendingHandoff {
    #[allow(dead_code)]
    pub(super) fn prepare(lease: ProfileLease) -> Result<Self, (ShellError, ProfileLease)> {
        match ProfileBinding::capture(&lease) {
            Ok(profile) => Ok(Self {
                lease: Some(lease),
                profile: Some(profile),
                unconfirmed: false,
            }),
            // The caller still holds the only lease when preparation fails.
            Err(error) => Err((error, lease)),
        }
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
impl PendingHandoff {
    // The existing isolated worker owns a temporary move of this same
    // lease. Its cleanup is confirmed before returning ownership. Keep the
    // original identity witness here for the whole worker transaction.
    pub(super) fn move_to_fixture_worker(&mut self) -> Result<ProfileLease, ShellError> {
        let lease = self.available()?;
        self.profile
            .as_ref()
            .ok_or(ShellError::ProfileLockUnavailable)?
            .check(lease)?;
        self.lease.take().ok_or(ShellError::ProfileLockUnavailable)
    }

    pub(super) fn same_fixture_worker_profile(
        &self,
        lease: &ProfileLease,
        worker_name: &std::path::Path,
        worker_identity: (u64, u64),
    ) -> bool {
        self.profile.as_ref().is_some_and(|profile| {
            profile.check(lease).ok() == Some(worker_name)
                && profile
                    .original
                    .metadata()
                    .is_ok_and(|metadata| (metadata.dev(), metadata.ino()) == worker_identity)
        })
    }

    pub(super) fn returned_by_fixture_worker(&mut self, lease: ProfileLease, unconfirmed: bool) {
        assert!(
            self.lease.is_none(),
            "first-run handoff already owns its lease"
        );
        self.lease = Some(lease);
        self.unconfirmed |= unconfirmed;
    }

    pub(super) fn accept_synthetic_receipt(
        &mut self,
        receipt: SyntheticReceipt,
    ) -> Result<ConfirmedHandoff, ShellError> {
        let lease = self.available()?;
        if !matches!(receipt, SyntheticReceipt::VerifiedSkip) {
            return Err(ShellError::ProfileLockUnavailable);
        }
        self.profile
            .as_ref()
            .ok_or(ShellError::ProfileLockUnavailable)?
            .check(lease)?;
        // Only after verification does the owner of the live kernel lock
        // change. A rejected handoff retains the lease and identity witness.
        let profile = self
            .profile
            .take()
            .ok_or(ShellError::ProfileLockUnavailable)?;
        let lease = self
            .lease
            .take()
            .ok_or(ShellError::ProfileLockUnavailable)?;
        Ok(ConfirmedHandoff(Some(BoundLease { lease, profile })))
    }

    fn available(&self) -> Result<&ProfileLease, ShellError> {
        if self.unconfirmed {
            return Err(ShellError::ProfileCleanupUnconfirmed);
        }
        self.lease
            .as_ref()
            .ok_or(ShellError::ProfileLockUnavailable)
    }
}

impl Drop for PendingHandoff {
    fn drop(&mut self) {
        if self.unconfirmed {
            if let Some(lease) = self.lease.take() {
                // A possibly live worker must not overlap a new owner.
                std::mem::forget(lease);
            }
        }
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[path = "lease_handoff_tests.rs"]
mod tests;
