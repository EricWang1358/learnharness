#![deny(unsafe_code)]

//! Windows WebView2 *veto only*. There is no permit, presenter, or navigation API.

#[cfg(any(test, all(windows, feature = "native")))]
mod lifecycle;

#[cfg(all(windows, feature = "native"))]
#[allow(unsafe_code)]
mod webview2;

#[cfg(all(windows, feature = "native"))]
pub use webview2::{VetoInstalled, WindowsRequestVeto};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Failure {
    UiUnavailable,
    InstallTimedOut,
    Cancelled,
    WindowNotHidden,
    WindowNotBlank,
    DuplicateController,
    ControllerUnavailable,
    ModernFilterUnavailable,
    NativeRegistrationFailed,
    NativeHookLost,
    NativeVetoFailed,
    NativeProcessFailed,
    WindowDestroyed,
    StateUnavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Teardown {
    /// Includes queued destroy: a successful dispatch is not destruction.
    Unconfirmed,
    WindowDestroyed,
    ShutdownFailed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VetoStatus {
    Pending,
    DefaultDenyInstalled,
    MustStopOwnedRuntime { reason: Failure, teardown: Teardown },
}
