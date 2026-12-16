use std::path::{Component, Path, PathBuf};

use crate::{HeldReadOnlySource, LockedFirstRunOwner, Outcome, Pending, Refusal, Slot};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Action {
    Close,
    Import,
    Skip,
}

/// Private seam: the native entry does not accept injected chooser results,
/// raw paths, or a decision from an IPC caller. Only tests use a fake dialog.
pub(super) trait Dialog {
    fn choose(&mut self) -> Result<Action, Refusal>;
    fn pick_folder(&mut self) -> Result<Option<PathBuf>, Refusal>;
}

pub(super) fn present(
    owner: &mut impl LockedFirstRunOwner,
    dialog: &mut impl Dialog,
) -> Result<Outcome, Refusal> {
    if owner.inspect_slot().map_err(|_| Refusal::SlotUnavailable)? == Slot::Decided {
        return Ok(Outcome::PreviouslyDecided);
    }

    match dialog.choose()? {
        Action::Close => Ok(Outcome::Pending(Pending::Closed)),
        Action::Skip => {
            owner
                .commit_skip()
                .map_err(|_| Refusal::CommitUnconfirmed)?;
            Ok(Outcome::Skipped)
        }
        Action::Import => {
            let Some(path) = dialog.pick_folder()? else {
                return Ok(Outcome::Pending(Pending::PickerCancelled));
            };
            if !local_candidate(&path) {
                return Ok(Outcome::Pending(Pending::SourceUnverified));
            }
            let Some(source) = owner.hold_selected_source(&path) else {
                return Ok(Outcome::Pending(Pending::SourceUnverified));
            };
            drop(path);
            if !source.still_verified() {
                return Ok(Outcome::Pending(Pending::SourceUnverified));
            }

            // Keep the source hold alive through the private transaction. A
            // missing receipt must never be interpreted as permission to Skip.
            owner
                .commit_import(&source)
                .map_err(|_| Refusal::CommitUnconfirmed)?;
            Ok(Outcome::Imported)
        }
    }
}

fn local_candidate(path: &Path) -> bool {
    if !path.is_absolute()
        || !path
            .components()
            .any(|part| matches!(part, Component::Normal(_)))
        || path.components().any(|part| part == Component::ParentDir)
    {
        return false;
    }
    // This only validates syntax. Filesystem identity, mount type and closure
    // are the responsibility of the host's verified source hold.
    #[cfg(target_os = "windows")]
    if !matches!(
        path.components().next(),
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
    ) {
        return false;
    }
    true
}
