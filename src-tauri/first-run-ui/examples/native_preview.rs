//! No-storage manual QA on the real OS UI thread. This example has no command
//! arguments, trusted source permission, runtime launch or writable profile.

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn main() {
    use learnharness_dsh_first_run_ui::{
        present_first_run, HeldReadOnlySource, LockedFirstRunOwner, Refusal, Slot,
    };
    use std::path::Path;

    enum NoSource {}
    impl HeldReadOnlySource for NoSource {
        fn still_verified(&self) -> bool {
            match *self {}
        }
    }

    struct NoStorage;
    impl LockedFirstRunOwner for NoStorage {
        type Source = NoSource;

        fn inspect_slot(&mut self) -> Result<Slot, Refusal> {
            Ok(Slot::Undecided)
        }

        fn hold_selected_source(&mut self, _: &Path) -> Option<NoSource> {
            None
        }

        fn commit_import(&mut self, source: &NoSource) -> Result<(), Refusal> {
            match *source {}
        }

        fn commit_skip(&mut self) -> Result<(), Refusal> {
            Err(Refusal::CommitUnconfirmed)
        }
    }

    println!("{:?}", present_first_run(&mut NoStorage));
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn main() {
    eprintln!("Native first-run preview unavailable.");
}
