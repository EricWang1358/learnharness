#![forbid(unsafe_code)]

//! Windowless desktop lifetime ownership, not an authenticated presenter.

use std::fmt;

pub const APP_ID: &str = "io.github.ericwang1358.learnharness.dsh";
pub const PRODUCT_NAME: &str = "LearnHarness DSH Desktop";
pub const LEARNING_PROFILE_DIR: &str = "learning-profile";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShellError {
    UnsafeConfiguration,
    PresenterNotVerified,
    NativeSetupUnavailable,
    InstalledResourcesUnavailable,
    IndependentProfileUnavailable,
    ProfileLockUnavailable,
    ProfileInUse,
    ProfileCleanupUnconfirmed,
    AlreadyStarted,
    SecureRandomUnavailable,
    LoopbackUnavailable,
    RuntimeStart(learnharness_runtime_process::ProcessError),
    RuntimeStop(learnharness_runtime_process::ProcessError),
    RuntimeAddressMismatch,
    RuntimeOwnerUnavailable,
}

impl fmt::Display for ShellError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::UnsafeConfiguration => "the isolated DSH desktop configuration is invalid",
            Self::PresenterNotVerified => {
                "R2 presenter not verified; desktop service was not started"
            }
            Self::NativeSetupUnavailable => "the native desktop event loop could not initialize",
            Self::InstalledResourcesUnavailable => {
                "the installed DSH service resources are unavailable"
            }
            Self::IndependentProfileUnavailable => {
                "the independent DSH desktop profile is unavailable"
            }
            Self::ProfileLockUnavailable => {
                "the independent desktop profile lock could not be verified"
            }
            Self::ProfileInUse => "another desktop instance owns the independent profile",
            Self::ProfileCleanupUnconfirmed => {
                "the last desktop service cleanup was not confirmed; restart is blocked"
            }
            Self::AlreadyStarted => "this desktop instance already owns its service",
            Self::SecureRandomUnavailable => {
                "the operating system could not generate a service secret"
            }
            Self::LoopbackUnavailable => "an IPv4 loopback endpoint could not be reserved",
            Self::RuntimeStart(_) => "the desktop service did not start",
            Self::RuntimeStop(_) => "the desktop service did not confirm clean shutdown",
            Self::RuntimeAddressMismatch => {
                "the desktop service did not confirm its reserved endpoint"
            }
            Self::RuntimeOwnerUnavailable => "the desktop runtime owner is unavailable",
        };
        formatter.write_str(message)
    }
}

impl std::error::Error for ShellError {}

#[cfg(any(test, feature = "native"))]
mod gate {
    use super::{ShellError, APP_ID, PRODUCT_NAME};

    // These witnesses are intentionally not constructible through a public
    // API, a flag, an environment variable, or an on-disk marker here. Future
    // native integration must prove both an independently verified presenter
    // and the trusted first-run choice for this same fixed AppData slot.
    struct VerifiedPresenter(());
    struct NativeFirstRunChoice(());

    pub(super) struct DesktopReadiness {
        _presenter: VerifiedPresenter,
        _first_run_choice: NativeFirstRunChoice,
    }

    pub(super) struct ShellConfiguration<'a> {
        pub identifier: &'a str,
        pub product_name: Option<&'a str>,
        pub has_windows: bool,
        pub with_global_api: bool,
        pub has_capabilities: bool,
        pub bundles: bool,
    }

    pub(super) fn preflight(
        config: ShellConfiguration<'_>,
    ) -> Result<DesktopReadiness, ShellError> {
        if config.identifier != APP_ID
            || config.product_name != Some(PRODUCT_NAME)
            || config.has_windows
            || config.with_global_api
            || config.has_capabilities
            || config.bundles
        {
            return Err(ShellError::UnsafeConfiguration);
        }
        Err(ShellError::PresenterNotVerified)
    }
}

#[cfg(feature = "native")]
mod native;
#[cfg(any(test, feature = "native"))]
mod lease_handoff;
#[cfg(any(test, feature = "native"))]
mod owner;
#[cfg(any(test, feature = "native"))]
mod profile_lock;
#[cfg(feature = "native")]
pub use native::run;

// The staged Unix transport has no caller while desktop readiness is sealed.
#[cfg(all(any(test, feature = "native"), any(target_os = "linux", target_os = "macos")))]
#[cfg_attr(not(test), allow(dead_code))]
mod first_run_control;

#[cfg(test)]
mod profile_lock_tests;
#[cfg(test)]
mod tests;
