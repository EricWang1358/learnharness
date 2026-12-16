use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
};

use crate::{
    flow::{present, Action, Dialog},
    HeldReadOnlySource, LockedFirstRunOwner, Outcome, Pending, Refusal, Slot,
};

fn selected() -> PathBuf {
    #[cfg(target_os = "windows")]
    return PathBuf::from(r"C:\synthetic-only\legacy\data");
    #[cfg(not(target_os = "windows"))]
    PathBuf::from("/synthetic-only/legacy/data")
}

struct Probe {
    trace: RefCell<Vec<&'static str>>,
    source_alive: Cell<bool>,
    slot: Result<Slot, Refusal>,
    /// None means no held snapshot; otherwise this many positive checks remain.
    proof: Option<u8>,
    ack: bool,
}

impl Default for Probe {
    fn default() -> Self {
        Self {
            trace: RefCell::default(),
            source_alive: Cell::default(),
            slot: Ok(Slot::Undecided),
            proof: None,
            ack: true,
        }
    }
}

impl Probe {
    fn record(&self, step: &'static str) {
        self.trace.borrow_mut().push(step);
    }

    fn expect(&self, steps: &[&str]) {
        assert_eq!(self.trace.borrow().as_slice(), steps);
        assert!(!self.source_alive.get());
    }

    fn run(&self, choice: Action, path: Option<PathBuf>) -> Result<Outcome, Refusal> {
        self.step(Ok(choice), Ok(path))
    }

    fn step(
        &self,
        choice: Result<Action, Refusal>,
        path: Result<Option<PathBuf>, Refusal>,
    ) -> Result<Outcome, Refusal> {
        let mut owner = self;
        present(
            &mut owner,
            &mut FakeDialog {
                probe: self,
                choice,
                path,
            },
        )
    }
}

struct FakeDialog<'a> {
    probe: &'a Probe,
    choice: Result<Action, Refusal>,
    path: Result<Option<PathBuf>, Refusal>,
}

impl Dialog for FakeDialog<'_> {
    fn choose(&mut self) -> Result<Action, Refusal> {
        self.probe.record("choose");
        self.choice
    }

    fn pick_folder(&mut self) -> Result<Option<PathBuf>, Refusal> {
        self.probe.record("picker");
        self.path.clone()
    }
}

struct FakeSource<'a> {
    probe: &'a Probe,
    checks: Cell<u8>,
}

impl HeldReadOnlySource for FakeSource<'_> {
    fn still_verified(&self) -> bool {
        assert!(self.probe.source_alive.get());
        self.probe.record("verify");
        let left = self.checks.get();
        self.checks.set(left.saturating_sub(1));
        left != 0
    }
}

impl Drop for FakeSource<'_> {
    fn drop(&mut self) {
        self.probe.record("release");
        assert!(self.probe.source_alive.replace(false));
    }
}

impl<'a> LockedFirstRunOwner for &'a Probe {
    type Source = FakeSource<'a>;

    fn inspect_slot(&mut self) -> Result<Slot, Refusal> {
        self.record("inspect");
        self.slot
    }

    fn hold_selected_source(&mut self, path: &Path) -> Option<Self::Source> {
        assert_eq!(path, selected());
        self.record("hold");
        let checks = self.proof?;
        assert!(!self.source_alive.replace(true));
        Some(FakeSource {
            probe: self,
            checks: Cell::new(checks),
        })
    }

    fn commit_import(&mut self, source: &Self::Source) -> Result<(), Refusal> {
        // Exercise the future owner contract: a second source check just
        // before publish, with the original guard still alive.
        if !source.still_verified() {
            return Err(Refusal::CommitUnconfirmed);
        }
        self.record("publish-import");
        self.ack.then_some(()).ok_or(Refusal::CommitUnconfirmed)
    }

    fn commit_skip(&mut self) -> Result<(), Refusal> {
        self.record("publish-skip");
        self.ack.then_some(()).ok_or(Refusal::CommitUnconfirmed)
    }
}

#[test]
fn close_and_folder_cancel_leave_the_slot_pending() {
    let close = Probe::default();
    assert_eq!(
        close.run(Action::Close, None),
        Ok(Outcome::Pending(Pending::Closed))
    );
    close.expect(&["inspect", "choose"]);

    let cancel = Probe::default();
    assert_eq!(
        cancel.run(Action::Import, None),
        Ok(Outcome::Pending(Pending::PickerCancelled))
    );
    cancel.expect(&["inspect", "choose", "picker"]);
}

#[test]
fn only_explicit_skip_commits_without_a_picker_or_source() {
    let skip = Probe::default();
    assert_eq!(
        skip.run(Action::Skip, Some(selected())),
        Ok(Outcome::Skipped)
    );
    skip.expect(&["inspect", "choose", "publish-skip"]);
}

#[test]
fn absent_revoked_or_changing_source_never_saves_a_choice() {
    let absent = Probe::default();
    assert_eq!(
        absent.run(Action::Import, Some(selected())),
        Ok(Outcome::Pending(Pending::SourceUnverified))
    );
    absent.expect(&["inspect", "choose", "picker", "hold"]);

    let revoked = Probe {
        proof: Some(0),
        ..Probe::default()
    };
    assert_eq!(
        revoked.run(Action::Import, Some(selected())),
        Ok(Outcome::Pending(Pending::SourceUnverified))
    );
    revoked.expect(&["inspect", "choose", "picker", "hold", "verify", "release"]);

    let mid_commit = Probe {
        proof: Some(1),
        ..Probe::default()
    };
    assert_eq!(
        mid_commit.run(Action::Import, Some(selected())),
        Err(Refusal::CommitUnconfirmed)
    );
    mid_commit.expect(&[
        "inspect", "choose", "picker", "hold", "verify", "verify", "release",
    ]);
}

#[test]
fn import_preserves_the_same_guard_through_acknowledged_commit() {
    let state = Probe {
        proof: Some(2),
        ..Probe::default()
    };
    assert_eq!(
        state.run(Action::Import, Some(selected())),
        Ok(Outcome::Imported)
    );
    state.expect(&[
        "inspect",
        "choose",
        "picker",
        "hold",
        "verify",
        "verify",
        "publish-import",
        "release",
    ]);
}

#[test]
fn uncertain_commit_never_retries_or_converts_to_another_choice() {
    let state = Probe {
        ack: false,
        proof: Some(2),
        ..Probe::default()
    };
    assert_eq!(
        state.run(Action::Import, Some(selected())),
        Err(Refusal::CommitUnconfirmed)
    );
    state.expect(&[
        "inspect",
        "choose",
        "picker",
        "hold",
        "verify",
        "verify",
        "publish-import",
        "release",
    ]);

    let state = Probe {
        ack: false,
        ..Probe::default()
    };
    assert_eq!(
        state.run(Action::Skip, None),
        Err(Refusal::CommitUnconfirmed)
    );
    state.expect(&["inspect", "choose", "publish-skip"]);
}

#[test]
fn corrupt_and_previously_set_slots_do_not_prompt_or_write() {
    let decided = Probe {
        slot: Ok(Slot::Decided),
        ..Probe::default()
    };
    assert_eq!(
        decided.run(Action::Skip, None),
        Ok(Outcome::PreviouslyDecided)
    );
    decided.expect(&["inspect"]);

    let corrupt = Probe {
        slot: Err(Refusal::SlotUnavailable),
        ..Probe::default()
    };
    assert_eq!(
        corrupt.run(Action::Import, Some(selected())),
        Err(Refusal::SlotUnavailable)
    );
    corrupt.expect(&["inspect"]);
}

#[test]
fn unavailable_dialog_or_picker_does_not_commit() {
    let state = Probe::default();
    assert_eq!(
        state.step(Err(Refusal::DialogUnavailable), Ok(None)),
        Err(Refusal::DialogUnavailable)
    );
    state.expect(&["inspect", "choose"]);

    let state = Probe::default();
    assert_eq!(
        state.step(Ok(Action::Import), Err(Refusal::DialogUnavailable)),
        Err(Refusal::DialogUnavailable)
    );
    state.expect(&["inspect", "choose", "picker"]);
}

#[test]
fn relative_parent_and_root_paths_cannot_reach_source_verification() {
    let mut paths = vec![PathBuf::from("data"), selected().join("..").join("data")];
    #[cfg(target_os = "windows")]
    paths.extend([PathBuf::from(r"C:\"), PathBuf::from(r"\\server\share\data")]);
    #[cfg(not(target_os = "windows"))]
    paths.push(PathBuf::from("/"));

    for path in paths {
        let state = Probe::default();
        assert_eq!(
            state.run(Action::Import, Some(path)),
            Ok(Outcome::Pending(Pending::SourceUnverified))
        );
        state.expect(&["inspect", "choose", "picker"]);
    }
}

#[test]
fn windows_refusal_path_never_touches_owner_or_slot() {
    let state = Probe::default();
    let mut owner = &state;
    #[cfg(all(feature = "native", target_os = "windows"))]
    let receipt = crate::present_first_run(&mut owner);
    #[cfg(not(all(feature = "native", target_os = "windows")))]
    let receipt = crate::refuse_unavailable(&mut owner);
    assert_eq!(receipt, Err(Refusal::DialogUnavailable));
    state.expect(&[]);
}
