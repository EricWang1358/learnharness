//! Isolated native first-run presenter, not installed in the desktop shell.
//! It registers no IPC and never opens or writes a profile itself.

use std::path::Path;

#[cfg(any(
    test,
    all(feature = "native", any(target_os = "linux", target_os = "macos"))
))]
mod flow;
#[cfg(all(feature = "native", any(target_os = "linux", target_os = "macos")))]
mod native;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Slot {
    Undecided,
    Decided,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Pending {
    Closed,
    PickerCancelled,
    SourceUnverified,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Pending(Pending),
    PreviouslyDecided,
    Imported,
    Skipped,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    SlotUnavailable,
    DialogUnavailable,
    /// The commit was not acknowledged. Read the same durable slot on restart;
    /// never retry as a different decision on the strength of this error.
    CommitUnconfirmed,
}

/// A held, positively verified read-only snapshot or a guard that excludes
/// both the legacy writer and its children. A picked folder is not proof.
pub trait HeldReadOnlySource {
    fn still_verified(&self) -> bool;
}

/// Implement only in the trusted native startup owner, with the *same* fork
/// AppData lease held through inspect, dialogs, transaction receipt and
/// eventual runtime takeover. This is neither a lease nor a sealed shell proof.
/// This crate supplies no production implementation.
pub trait LockedFirstRunOwner {
    type Source: HeldReadOnlySource;

    /// Inspect the fixed fork's slot; refuse corrupt/ambiguous state. Do not
    /// initialize the business profile or look for an old app on inspection.
    fn inspect_slot(&mut self) -> Result<Slot, Refusal>;

    /// Accept only the native selection and hold a canonical source with
    /// positive quiescence/readonly evidence. Reject unresolved links and
    /// foreign mounts. Do not read the old source before verification.
    fn hold_selected_source(&mut self, selected: &Path) -> Option<Self::Source>;

    /// Complete the existing private archive transaction under this owner and
    /// this held source; reverify both at the transaction checkpoints. Success
    /// means an acknowledged matching imported state, not a prepared stage.
    fn commit_import(&mut self, source: &Self::Source) -> Result<(), Refusal>;

    /// Apply the explicit skip to the same durable slot. Do not touch old data.
    fn commit_skip(&mut self) -> Result<(), Refusal>;
}

/// Called on the native UI thread while the trusted owner holds its lease,
/// before starting a WebView or service. No path is returned to the caller.
#[cfg(all(feature = "native", any(target_os = "linux", target_os = "macos")))]
pub fn present_first_run(owner: &mut impl LockedFirstRunOwner) -> Result<Outcome, Refusal> {
    flow::present(owner, &mut native::DesktopDialog)
}

/// No verified Windows folder picker forbids user modifications to the source
/// in this slice. Refuse the entire entry before any inspection, UI or commit.
#[cfg(all(feature = "native", target_os = "windows"))]
pub fn present_first_run(owner: &mut impl LockedFirstRunOwner) -> Result<Outcome, Refusal> {
    refuse_unavailable(owner)
}

#[cfg(any(test, all(feature = "native", target_os = "windows")))]
fn refuse_unavailable(_: &mut impl LockedFirstRunOwner) -> Result<Outcome, Refusal> {
    Err(Refusal::DialogUnavailable)
}

#[cfg(test)]
mod tests;
