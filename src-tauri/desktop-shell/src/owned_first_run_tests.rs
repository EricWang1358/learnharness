use super::*;
use crate::{
    lease_handoff::{PendingHandoff, SyntheticReceipt},
    owner::RuntimeOwner,
    ShellError, APP_ID, LEARNING_PROFILE_DIR,
};
use learnharness_runtime_resources::RuntimeResources;
use std::{
    io::{BufRead, BufReader},
    net::{SocketAddrV4, TcpStream},
    os::unix::fs::PermissionsExt,
    sync::mpsc::{self, Receiver},
};
use tempfile::{Builder, TempDir};

const STAGE_FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/stage-owned-first-run.mjs"
);
const STAGE_CREATED: &[u8] = b"LH_OWNED_FIRST_RUN_STAGE_CREATED\n";
const MARKER: &[u8] = b"{\"kind\":\"skipped\",\"version\":1}\n";
const OWNED_WORKER: &str = "server/first-run/owned-worker.mjs";
const WAIT: Duration = Duration::from_secs(8);

// Share the existing genuine competing-process witness rather than introduce
// a second monitor. It only operates under its guarded private prefix.
const PROBE: &str = "lease_handoff::tests::other_process";
const PROBE_MODE: &str = "LH_TEST_HANDOFF_COMPETITOR";
const BUSY: &str = "LH_HANDOFF_BUSY";
const AVAILABLE: &str = "LH_HANDOFF_AVAILABLE";
const WATCHING: &str = "LH_HANDOFF_WATCHING";
const NO_GAP: &str = "LH_HANDOFF_NO_OBSERVED_GAP";

struct StagedFixture {
    _temp: TempDir,
    root: PathBuf,
}

impl StagedFixture {
    fn prepare() -> Self {
        let temp = Builder::new()
            .prefix("lh-owned-first-run-stage-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let private = temp.path().canonicalize().unwrap();
        let host = PathBuf::from(
            std::env::var_os("LH_TEST_NODE").expect("select the installed fixture Node"),
        );
        assert!(host.is_absolute());
        let host = host.canonicalize().unwrap();
        assert!(host.is_file());
        let result = Command::new(host)
            .arg(STAGE_FIXTURE)
            .current_dir(&private)
            .env_clear()
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "actual stager synthetic input failed: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(result.stdout, STAGE_CREATED);
        let root = private.join("synthetic-repo/.next/tauri-resources");
        let installed = RuntimeResources::resolve_owned_first_run(&root).unwrap();
        let paths = installed.checked_paths().unwrap();
        assert_eq!(paths.worker(), root.join(OWNED_WORKER));
        assert_eq!(
            paths.node(),
            RuntimeResources::resolve(&root).unwrap().node()
        );
        Self { _temp: temp, root }
    }

    fn resources(&self) -> OwnedFirstRunResources {
        RuntimeResources::resolve_owned_first_run(&self.root).unwrap()
    }
}

struct ProfileFixture {
    _temp: TempDir,
    app_data: PathBuf,
    profile: PathBuf,
}

impl ProfileFixture {
    fn new() -> Self {
        let temp = Builder::new()
            .prefix("lh-synthetic-lease-handoff-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let app_data = temp.path().canonicalize().unwrap().join(APP_ID);
        let profile = app_data.join(LEARNING_PROFILE_DIR);
        fs::create_dir_all(&profile).unwrap();
        Self {
            _temp: temp,
            app_data,
            profile,
        }
    }

    fn take_lock(&self) -> ProfileLease {
        ProfileLease::acquire(&self.app_data).unwrap()
    }

    fn probe(&self, busy: bool) {
        probe(&self.app_data, busy);
    }

    fn marker(&self) -> PathBuf {
        self.profile.join("legacy-archive")
    }
}

fn witness_command(app_data: &Path, mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--ignored", "--exact", PROBE, "--nocapture"])
        .env_clear()
        .env(PROBE_MODE, mode)
        .current_dir(app_data)
        .stderr(Stdio::null());
    command
}

fn probe(app_data: &Path, busy: bool) {
    let (mode, marker) = if busy {
        ("busy", BUSY)
    } else {
        ("available", AVAILABLE)
    };
    let result = witness_command(app_data, mode)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(result.status.success());
    assert!(String::from_utf8_lossy(&result.stdout).contains(marker));
}

struct Watch {
    child: Child,
    signals: Receiver<String>,
}

impl Watch {
    fn start(app_data: &Path) -> Self {
        let child = witness_command(app_data, "watch")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (send, signals) = mpsc::channel();
        let mut watch = Self { child, signals };
        let pipe = watch.child.stdout.take().unwrap();
        thread::spawn(move || {
            for line in BufReader::new(pipe)
                .take(4096)
                .lines()
                .map_while(Result::ok)
            {
                if let Some(marker) = [WATCHING, NO_GAP]
                    .into_iter()
                    .find(|marker| line.ends_with(marker))
                {
                    let _ = send.send(marker.to_owned());
                }
            }
        });
        assert_eq!(watch.signals.recv_timeout(WAIT).as_deref(), Ok(WATCHING));
        watch
    }

    fn prove_busy_until(mut self) {
        drop(self.child.stdin.take());
        assert_eq!(self.signals.recv_timeout(WAIT).as_deref(), Ok(NO_GAP));
        assert!(wait_until(&mut self.child, Instant::now() + WAIT)
            .unwrap()
            .success());
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = wait_until(&mut self.child, Instant::now() + CLEANUP);
        }
    }
}

// No Skip factory exists in the installed owner API. A trusted native test
// injects just this one choice after a real staged inspect reported undecided.
fn choose_synthetic_skip(
    owner: &mut StagedFirstRunOwner,
    observe: impl FnMut(u8) -> Observation,
) -> Result<Receipt, Failure> {
    owner.transport.perform_round(
        WorkerSource::Installed(&owner.installed),
        Intent::ExplicitSkip,
        observe,
    )
}

fn bind(staged: &StagedFixture, lease: ProfileLease) -> StagedFirstRunOwner {
    StagedFirstRunOwner::bind(lease, staged.resources()).unwrap_or_else(|(failure, _lease)| {
        panic!("could not bind staged first-run owner: {failure:?}")
    })
}

fn verify_loopback(address: SocketAddrV4) {
    let mut stream = TcpStream::connect_timeout(&address.into(), WAIT).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.set_write_timeout(Some(WAIT)).unwrap();
    stream
        .write_all(
            b"GET /synthetic-first-run HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .unwrap();
    let mut reply = String::new();
    stream.take(4096).read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 200"));
    // Node can choose chunked transfer; check just the fixed body.
    assert!(reply.contains("synthetic staged runtime"));
}

fn assert_full_handoff(staged: &StagedFixture) {
    let profile = ProfileFixture::new();
    let mut pending = PendingHandoff::prepare(profile.take_lock())
        .unwrap_or_else(|(error, _lease)| panic!("could not prepare synthetic profile: {error}"));
    let watch = Watch::start(&profile.app_data);
    let mut owner = bind(staged, pending.move_to_fixture_worker().unwrap());
    assert_eq!(
        choose_synthetic_skip(&mut owner, |_| Observation::Continue),
        Err(Failure::InspectRequired)
    );
    assert_eq!(owner.inspect(), Ok(Receipt::Undecided));
    assert_eq!(fs::read_dir(&profile.profile).unwrap().count(), 0);
    let mut seen = Vec::new();
    let reply = choose_synthetic_skip(&mut owner, |checkpoint| {
        if checkpoint == 3 {
            assert!(!profile.marker().exists());
            profile.probe(true);
            seen.push(checkpoint);
        } else if checkpoint == 4 {
            assert_eq!(fs::read(profile.marker()).unwrap(), MARKER);
            profile.probe(true);
            seen.push(checkpoint);
        }
        Observation::Continue
    });
    assert_eq!(seen, [3, 4]);
    assert_eq!(reply, Ok(Receipt::SkipCommitted));
    assert!(!owner.transport.cleanup_unconfirmed);
    assert!(pending.same_fixture_worker_profile(
        owner.transport.lease.as_ref().unwrap(),
        &owner.transport.profile.named,
        owner.transport.profile.identity,
    ));
    let installed = owner.installed.checked_paths().unwrap();
    let lease = owner.transport.lease.take().unwrap();
    pending.returned_by_fixture_worker(lease, owner.transport.cleanup_unconfirmed);
    let mut handoff = pending
        .accept_synthetic_receipt(SyntheticReceipt::VerifiedSkip)
        .unwrap();
    drop(pending);
    profile.probe(true);

    let mut runtime = RuntimeOwner::default();
    runtime
        .test_start_handoff_at_checkpoint(installed.resource_root(), &mut handoff, || {
            owner.installed.revalidate().unwrap();
            profile.probe(true);
        })
        .unwrap();
    assert_eq!(
        handoff.checked_profile(),
        Err(ShellError::ProfileLockUnavailable)
    );
    drop(handoff);
    let address = runtime.test_address().unwrap();
    verify_loopback(address);
    profile.probe(true);

    let held_path = profile.profile.clone();
    let app_data = profile.app_data.clone();
    let unlock_stop = thread::spawn(move || {
        let deadline = Instant::now() + WAIT;
        while !held_path.join("synthetic-stop-started").is_file() {
            assert!(Instant::now() < deadline, "no real bridge STOP");
            thread::sleep(Duration::from_millis(5));
        }
        probe(&app_data, true);
        watch.prove_busy_until();
        fs::write(held_path.join("synthetic-allow-stop"), "").unwrap();
    });
    assert_eq!(runtime.stop(), Ok(()));
    unlock_stop.join().unwrap();
    assert!(profile.profile.join("synthetic-stop-finished").is_file());
    assert!(TcpStream::connect_timeout(&address.into(), Duration::from_millis(200)).is_err());
    profile.probe(false);
}

fn assert_lost_receipt(staged: &StagedFixture) {
    let profile = ProfileFixture::new();
    let mut owner = bind(staged, profile.take_lock());
    assert_eq!(owner.inspect(), Ok(Receipt::Undecided));
    let result = choose_synthetic_skip(&mut owner, |checkpoint| {
        if checkpoint == 4 {
            assert_eq!(fs::read(profile.marker()).unwrap(), MARKER);
            Observation::CloseOwnerChannel
        } else {
            Observation::Continue
        }
    });
    assert!(matches!(
        result,
        Err(Failure::NoReceipt | Failure::WorkerFailed | Failure::ControlInvalid)
    ));
    assert!(!owner.transport.cleanup_unconfirmed);
    profile.probe(true);
    let marker_identity = identity(&fs::metadata(profile.marker()).unwrap());
    assert_eq!(
        choose_synthetic_skip(&mut owner, |_| Observation::Continue),
        Err(Failure::InspectRequired)
    );
    assert_eq!(owner.inspect(), Ok(Receipt::Skipped));
    assert_eq!(
        choose_synthetic_skip(&mut owner, |_| Observation::Continue),
        Err(Failure::InspectRequired)
    );
    assert_eq!(
        identity(&fs::metadata(profile.marker()).unwrap()),
        marker_identity
    );
    assert!(!profile.profile.join("synthetic-stop-started").exists());
    drop(owner);
    profile.probe(false);
}

fn assert_rebound_profile(staged: &StagedFixture) {
    let profile = ProfileFixture::new();
    let mut owner = bind(staged, profile.take_lock());
    assert_eq!(owner.inspect(), Ok(Receipt::Undecided));
    let old = profile.app_data.join("synthetic-retired");
    let result = choose_synthetic_skip(&mut owner, |checkpoint| {
        if checkpoint == 3 {
            fs::rename(&profile.profile, &old).unwrap();
            fs::create_dir(&profile.profile).unwrap();
        }
        Observation::Continue
    });
    assert_eq!(result, Err(Failure::LeaseDenied));
    assert!(!old.join("legacy-archive").exists());
    assert_eq!(fs::read_dir(&profile.profile).unwrap().count(), 0);
    assert_eq!(owner.inspect(), Err(Failure::ProfileUnverified));
    profile.probe(true);
    drop(owner);
    profile.probe(false);
}

fn assert_rebound_worker(staged: &StagedFixture) {
    let profile = ProfileFixture::new();
    let mut owner = bind(staged, profile.take_lock());
    let path = staged.root.join(OWNED_WORKER);
    assert_eq!(owner.inspect(), Ok(Receipt::Undecided));
    let result = choose_synthetic_skip(&mut owner, |checkpoint| {
        if checkpoint == 3 {
            let old = path.with_file_name("synthetic-retired-worker.mjs");
            fs::rename(&path, old).unwrap();
            fs::write(&path, "// A replaced synthetic resource; never execute.\n").unwrap();
        }
        Observation::Continue
    });
    assert_eq!(result, Err(Failure::StagedResourcesUnverified));
    assert_eq!(owner.inspect(), Err(Failure::StagedResourcesUnverified));
    assert!(!profile.marker().exists());
    profile.probe(true);
    drop(owner);
    profile.probe(false);
}

#[test]
fn reply_reader_requires_bounded_physical_pipe_eof() {
    let (read, mut write) = io::pipe().unwrap();
    write.write_all(b"fixture").unwrap();
    assert_eq!(
        read_reply(read, Instant::now() + Duration::from_millis(30)),
        Err(Failure::Deadline)
    );
    drop(write);

    let (read, mut write) = io::pipe().unwrap();
    write.write_all(&[0; REPLY_LIMIT + 1]).unwrap();
    drop(write);
    assert_eq!(
        read_reply(read, Instant::now() + WAIT),
        Err(Failure::ControlInvalid)
    );

    let (read, mut write) = io::pipe().unwrap();
    write.write_all(b"fixture").unwrap();
    drop(write);
    assert_eq!(read_reply(read, Instant::now() + WAIT).unwrap(), b"fixture");
}

#[test]
#[ignore = "private synthetic staging, preinstalled same Node and locked dependency inputs"]
fn actual_stager_worker_same_lease_bridge_and_recovery() {
    let staged = StagedFixture::prepare();
    assert_full_handoff(&staged);
    assert_lost_receipt(&staged);
    assert_rebound_profile(&staged);
    assert_rebound_worker(&staged);
}
