use super::*;
use crate::{ShellError, APP_ID, LEARNING_PROFILE_DIR};
use tempfile::{Builder, TempDir};

const TEMP_PREFIX: &str = "lh-native-first-run-";
const COMPETITOR_TEST: &str = "first_run_control::tests::competing_process_fixture";
const BUSY: &str = "synthetic concurrent profile owner refused";
const SLOT: &str = "legacy-archive";
const SKIP: &[u8] = b"{\"kind\":\"skipped\",\"version\":1}\n";

struct Fixture {
    _temp: TempDir,
    app_data: PathBuf,
    profile: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = Builder::new().prefix(TEMP_PREFIX).tempdir().unwrap();
        let app_data = root.path().canonicalize().unwrap().join(APP_ID);
        let profile = app_data.join(LEARNING_PROFILE_DIR);
        fs::create_dir_all(&profile).unwrap();
        Self {
            _temp: root,
            app_data,
            profile,
        }
    }

    fn owner(&self) -> FirstRunOwner {
        FirstRunOwner::new(ProfileLease::acquire(&self.app_data).unwrap()).unwrap()
    }

    fn assert_other_process_busy(&self) {
        let launch = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", COMPETITOR_TEST, "--nocapture"])
            .current_dir(&self.app_data)
            .env_clear()
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .unwrap();
        assert!(launch.status.success());
        assert!(String::from_utf8_lossy(&launch.stdout).contains(BUSY));
    }
}

fn node() -> PathBuf {
    // Test-runner selection only; not a shell or packaged path override.
    // The Node worker itself receives an empty environment and a fixed entry.
    let path = PathBuf::from(std::env::var_os("LH_TEST_NODE").expect("set trusted fixture Node"));
    assert!(path.is_absolute());
    let canonical = path.canonicalize().unwrap();
    assert!(canonical.is_file());
    canonical
}

fn no_fault(_: u8) -> Observation {
    Observation::Continue
}

#[test]
#[ignore = "spawned by the isolated real-lease tests"]
fn competing_process_fixture() {
    let candidate = std::env::current_dir().unwrap();
    let under_fixture = candidate
        .parent()
        .and_then(Path::file_name)
        .and_then(|entry| entry.to_str())
        .is_some_and(|name| name.starts_with(TEMP_PREFIX));
    if !under_fixture || candidate.file_name().and_then(|entry| entry.to_str()) != Some(APP_ID) {
        return;
    }
    assert!(matches!(
        ProfileLease::acquire(&candidate),
        Err(ShellError::ProfileInUse)
    ));
    println!("{BUSY}");
}

#[test]
#[ignore = "opt-in real trusted Node with existing locked JS dependencies"]
fn locked_round_same_kernel_lease_spans_verified_stage_publication_child_exit_and_reinspection() {
    let fixture = Fixture::new();
    let node = node();
    let mut owner = fixture.owner();
    assert_eq!(
        owner.round(&node, Intent::ExplicitSkip, no_fault),
        Err(Failure::InspectRequired)
    );
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Undecided)
    );
    assert_eq!(fs::read_dir(&fixture.profile).unwrap().count(), 0);
    let slot = fixture.profile.join(SLOT);
    let mut probes = 0;
    let first = owner.round(&node, Intent::ExplicitSkip, |nth| {
        if nth == 3 || nth == 4 {
            fixture.assert_other_process_busy();
            probes += 1;
        }
        if nth == 3 {
            assert!(!slot.exists(), "commit before lease recheck");
            assert_eq!(fs::read_dir(&fixture.profile).unwrap().count(), 1);
        }
        if nth == 4 {
            assert_eq!(fs::read(&slot).unwrap(), SKIP);
        }
        Observation::Continue
    });
    assert_eq!(first, Ok(Receipt::SkipCommitted));
    assert_eq!(probes, 2);
    // Even after the Node child has exited, the same owner still holds the
    // lock; a later runtime handoff must move it instead of reacquiring it.
    fixture.assert_other_process_busy();
    let initial_inode = fs::metadata(&slot).unwrap().ino();
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Skipped)
    );
    assert_eq!(
        owner.round(&node, Intent::ExplicitSkip, no_fault),
        Ok(Receipt::SkipAlreadySaved)
    );
    assert_eq!(fs::metadata(&slot).unwrap().ino(), initial_inode);
    drop(owner);
    assert!(ProfileLease::acquire(&fixture.app_data).is_ok());
}

#[test]
#[ignore = "opt-in real trusted Node with existing locked JS dependencies"]
fn locked_round_replacement_directory_at_the_same_path_cannot_get_a_publish_grant() {
    let fixture = Fixture::new();
    let node = node();
    let mut owner = fixture.owner();
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Undecided)
    );
    let moved = fixture.app_data.join("retired-fixture-generation");
    let reply = owner.round(&node, Intent::ExplicitSkip, |nth| {
        if nth == 3 {
            fs::rename(&fixture.profile, &moved).unwrap();
            fs::create_dir(&fixture.profile).unwrap();
        }
        Observation::Continue
    });
    assert_eq!(reply, Err(Failure::LeaseDenied));
    assert!(!moved.join(SLOT).exists());
    assert_eq!(fs::read_dir(&fixture.profile).unwrap().count(), 0);
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Err(Failure::ProfileUnverified)
    );
    fixture.assert_other_process_busy();
}

#[test]
#[ignore = "opt-in real trusted Node with existing locked JS dependencies"]
fn locked_round_closing_owner_channel_before_publish_cleans_only_the_child_stage() {
    let fixture = Fixture::new();
    let node = node();
    let mut owner = fixture.owner();
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Undecided)
    );
    let failed = owner.round(&node, Intent::ExplicitSkip, |nth| {
        if nth == 3 {
            assert_eq!(fs::read_dir(&fixture.profile).unwrap().count(), 1);
            Observation::CloseOwnerChannel
        } else {
            Observation::Continue
        }
    });
    assert_eq!(failed, Err(Failure::NoReceipt));
    assert_eq!(fs::read_dir(&fixture.profile).unwrap().count(), 0);
    fixture.assert_other_process_busy();
    assert_eq!(
        owner.round(&node, Intent::ExplicitSkip, no_fault),
        Err(Failure::InspectRequired)
    );
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Undecided)
    );
}

#[test]
#[ignore = "opt-in real trusted Node with existing locked JS dependencies"]
fn locked_round_lost_post_publication_receipt_can_only_be_reconciled_by_new_inspect() {
    let fixture = Fixture::new();
    let node = node();
    let mut owner = fixture.owner();
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Undecided)
    );
    let slot = fixture.profile.join(SLOT);
    let missed = owner.round(&node, Intent::ExplicitSkip, |nth| {
        if nth == 4 {
            assert_eq!(fs::read(&slot).unwrap(), SKIP);
            Observation::CloseOwnerChannel
        } else {
            Observation::Continue
        }
    });
    assert_eq!(missed, Err(Failure::NoReceipt));
    fixture.assert_other_process_busy();
    let original = fs::metadata(&slot).unwrap().ino();
    assert_eq!(
        owner.round(&node, Intent::ExplicitSkip, no_fault),
        Err(Failure::InspectRequired)
    );
    assert_eq!(
        owner.round(&node, Intent::Inspect, no_fault),
        Ok(Receipt::Skipped)
    );
    assert_eq!(
        owner.round(&node, Intent::ExplicitSkip, no_fault),
        Err(Failure::InspectRequired)
    );
    assert_eq!(fs::metadata(&slot).unwrap().ino(), original);
}

#[test]
fn an_unbound_or_wrong_operation_reply_cannot_confirm_publication() {
    let success = b"{\"version\":1,\"op\":\"skipped\",\"changed\":true}\n";
    assert_eq!(
        decode_reply(
            Intent::ExplicitSkip,
            Checks {
                count: 4,
                denied: false,
                finished: false
            },
            success
        ),
        Err(Failure::ControlInvalid)
    );
    assert_eq!(
        decode_reply(
            Intent::ExplicitSkip,
            Checks {
                count: 3,
                denied: false,
                finished: true
            },
            success
        ),
        Err(Failure::ControlInvalid)
    );
    assert_eq!(
        decode_reply(
            Intent::ExplicitSkip,
            Checks {
                count: 4,
                denied: true,
                finished: true
            },
            success
        ),
        Err(Failure::ControlInvalid)
    );
    assert_eq!(
        decode_reply(
            Intent::Inspect,
            Checks {
                count: 4,
                denied: false,
                finished: true
            },
            success
        ),
        Err(Failure::ControlInvalid)
    );
}

#[test]
fn trailing_control_bytes_after_a_terminal_frame_are_not_ignored() {
    let fixture = Fixture::new();
    let owner = fixture.owner();
    let (mut control, mut worker) = UnixStream::pair().unwrap();
    worker.write_all(&[VERSION, 0, 0]).unwrap();
    assert!(matches!(
        serve_checks(
            &mut control,
            owner.lease.as_ref().unwrap(),
            &owner.profile,
            Instant::now() + Duration::from_secs(2),
            &mut no_fault,
        ),
        Err(Failure::ControlInvalid)
    ));
}
