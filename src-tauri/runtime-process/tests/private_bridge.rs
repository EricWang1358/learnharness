use learnharness_runtime_process::{
    BridgeFailure, DesktopApiSecret, DshEntryRefusal, NativeDshEntry, ProcessError, RuntimeProcess,
    StartConfig, BRIDGE_SHUTDOWN_GRACE,
};
use learnharness_runtime_resources::RuntimeResources;
use std::fs;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::num::NonZeroU16;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BRIDGE: &str = "server/tauri-service-bridge.cjs";
const NODE: &str = if cfg!(windows) {
    "server/dsh/node.exe"
} else {
    "server/dsh/node"
};
const READY: Duration = Duration::from_secs(5);
const STOP: Duration = BRIDGE_SHUTDOWN_GRACE;
static SEQUENCE: AtomicU32 = AtomicU32::new(0);
// On Unix a parallel child fork may briefly inherit the file being copied
// before close-on-exec applies. Keep fixture installation and child launch
// from overlapping; installed product binaries are not copied while running.
static COPY_OR_LAUNCH: Mutex<()> = Mutex::new(());

struct Fixture {
    temp: PathBuf,
    root: PathBuf,
    profile: PathBuf,
    address: SocketAddrV4,
}

impl Fixture {
    fn new(scenario: &str) -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp = std::env::temp_dir().join(format!(
            "lh-private-bridge-{}-{stamp}-{sequence}",
            std::process::id()
        ));
        fs::create_dir(&temp).unwrap();
        let temp = fs::canonicalize(temp).unwrap();
        let address = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap();
        let std::net::SocketAddr::V4(address) = address else {
            unreachable!()
        };
        let tree = Self {
            root: temp.join("installed resources"),
            profile: temp.join("private fork profile 课"),
            temp,
            address,
        };
        fs::create_dir_all(tree.root.join("server/standalone")).unwrap();
        fs::create_dir_all(tree.root.join("server/dsh/node_modules")).unwrap();
        fs::create_dir(&tree.profile).unwrap();
        for path in [
            "server/standalone/server.js",
            "server/dsh/worker.ts",
            "server/dsh/LICENSE-node",
        ] {
            fs::write(tree.root.join(path), "fixture; the entry is not executed").unwrap();
        }
        let node = PathBuf::from(
            std::env::var_os("LH_TEST_NODE")
                .expect("set LH_TEST_NODE to the installed Node binary for this fixture"),
        );
        assert!(node.is_absolute());
        {
            let _guard = COPY_OR_LAUNCH.lock().unwrap();
            let target = tree.root.join(NODE);
            if fs::hard_link(&node, &target).is_err() {
                fs::copy(node, target).unwrap();
            }
        }
        let scenario = serde_json::to_string(scenario).unwrap();
        fs::write(
            tree.root.join(BRIDGE),
            format!(
                "const scenario = {scenario};\n{}",
                include_str!("bridge_fixture.cjs")
            ),
        )
        .unwrap();
        tree
    }

    fn start_with_profile(
        &self,
        profile: &Path,
        ready: Duration,
        stop: Duration,
    ) -> Result<RuntimeProcess, ProcessError> {
        self.start_timed(profile, ready, stop).0
    }

    fn start_timed(
        &self,
        profile: &Path,
        ready: Duration,
        stop: Duration,
    ) -> (Result<RuntimeProcess, ProcessError>, Duration) {
        let _guard = COPY_OR_LAUNCH.lock().unwrap();
        let resources = RuntimeResources::resolve(&self.root).unwrap();
        let began = Instant::now();
        let result = RuntimeProcess::start(
            &resources,
            StartConfig {
                profile_dir: profile,
                desktop_api_secret: DesktopApiSecret::new(SECRET).ok().unwrap(),
                port: NonZeroU16::new(self.address.port()).unwrap(),
                readiness_timeout: ready,
                shutdown_timeout: stop,
            },
        );
        (result, began.elapsed())
    }

    fn start(&self, ready: Duration, stop: Duration) -> Result<RuntimeProcess, ProcessError> {
        self.start_with_profile(&self.profile, ready, stop)
    }

    fn assert_reclaimed(&self) {
        assert!(
            self.profile.join("start-witness").is_file(),
            "must check a child that really listened"
        );
        assert!(
            TcpStream::connect_timeout(&self.address.into(), Duration::from_millis(250)).is_err()
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.temp);
    }
}

fn start_error(result: Result<RuntimeProcess, ProcessError>) -> ProcessError {
    match result {
        Ok(_) => panic!("the unexpected bridge status must not be accepted"),
        Err(error) => error,
    }
}

#[test]
fn starts_and_stops_a_real_private_loopback_child() {
    let tree = Fixture::new("graceful");
    let running = tree.start(READY, STOP).unwrap();
    assert_eq!(running.address(), tree.address);
    drop(TcpStream::connect_timeout(&tree.address.into(), Duration::from_secs(1)).unwrap());
    assert_eq!(running.stop(), Ok(()));
    assert!(tree.profile.join("stop-witness").is_file());
    tree.assert_reclaimed();
}

#[test]
fn startup_timeout_and_eof_reclaim_owned_children() {
    for (scenario, expected) in [
        ("startup-timeout", ProcessError::StartupTimedOut),
        ("pipe-closed", ProcessError::ControlClosed),
    ] {
        let tree = Fixture::new(scenario);
        let (result, elapsed) = tree.start_timed(&tree.profile, Duration::from_millis(1200), STOP);
        assert_eq!(start_error(result), expected);
        assert!(elapsed < Duration::from_secs(8));
        tree.assert_reclaimed();
    }
}

#[test]
fn refuses_non_loopback_or_mismatched_ports_and_malformed_or_oversize_status() {
    for (scenario, expected) in [
        ("wrong-host", ProcessError::ReadinessMismatch),
        ("wrong-port", ProcessError::ReadinessMismatch),
        ("extra-field", ProcessError::InvalidFrame),
        ("duplicate-property", ProcessError::InvalidFrame),
        ("oversize", ProcessError::InvalidFrame),
        (
            "known-error",
            ProcessError::BridgeFailed(BridgeFailure::StartupFailed),
        ),
    ] {
        let tree = Fixture::new(scenario);
        let error = start_error(tree.start(READY, STOP));
        assert_eq!(error, expected, "fixture scenario {scenario}");
        assert!(!error.to_string().contains(SECRET));
        tree.assert_reclaimed();
    }
}

#[test]
fn refuses_duplicate_ready_and_stopped_frames() {
    let start = Fixture::new("duplicate-ready");
    match start.start(READY, STOP) {
        Ok(running) => assert_eq!(running.stop(), Err(ProcessError::UnexpectedFrame)),
        Err(error) => assert_eq!(error, ProcessError::UnexpectedFrame),
    }
    start.assert_reclaimed();

    let stop = Fixture::new("duplicate-stopped");
    let running = stop.start(READY, STOP).unwrap();
    assert_eq!(running.stop(), Err(ProcessError::UnexpectedFrame));
    stop.assert_reclaimed();
}

#[test]
fn a_stop_timeout_is_not_reported_as_a_clean_exit() {
    let tree = Fixture::new("stop-timeout");
    let running = tree.start(READY, Duration::from_millis(250)).unwrap();
    let began = Instant::now();
    assert_eq!(running.stop(), Err(ProcessError::ShutdownTimedOut));
    assert!(began.elapsed() < Duration::from_secs(7));
    assert!(tree.profile.join("stop-witness").is_file());
    tree.assert_reclaimed();
}

#[test]
fn refuses_unavailable_profiles_and_does_not_create_or_probe_them() {
    let tree = Fixture::new("graceful");
    let missing = tree.profile.join("nonexistent");
    assert_eq!(
        start_error(tree.start_with_profile(&missing, READY, STOP)),
        ProcessError::InvalidProfile
    );
    assert_eq!(
        start_error(tree.start_with_profile(&tree.root, READY, STOP)),
        ProcessError::InvalidProfile
    );
    assert_eq!(
        start_error(tree.start_with_profile(&tree.temp, READY, STOP)),
        ProcessError::InvalidProfile
    );
    fs::create_dir(tree.profile.join("auth.json")).unwrap();
    assert_eq!(
        start_error(tree.start(READY, STOP)),
        ProcessError::InvalidProfile
    );
    fs::remove_dir(tree.profile.join("auth.json")).unwrap();
    fs::write(tree.profile.join("data"), "wrong type").unwrap();
    assert_eq!(
        start_error(tree.start(READY, STOP)),
        ProcessError::InvalidProfile
    );
    assert!(!missing.exists());
    assert!(!tree.profile.join("start-witness").exists());
    assert!(matches!(
        DesktopApiSecret::new("invalid"),
        Err(ProcessError::InvalidSecret)
    ));
    assert!(matches!(
        DesktopApiSecret::new(&SECRET.to_uppercase()),
        Err(ProcessError::InvalidSecret)
    ));
}

#[cfg(unix)]
#[test]
fn refuses_a_bridge_redirected_outside_the_packaged_server() {
    let tree = Fixture::new("graceful");
    let inside = tree.root.join(BRIDGE);
    let outside = tree.temp.join("tauri-service-bridge.cjs");
    fs::rename(&inside, &outside).unwrap();
    std::os::unix::fs::symlink(outside, inside).unwrap();
    assert_eq!(
        start_error(tree.start(READY, STOP)),
        ProcessError::InvalidLayout
    );
    assert!(!tree.profile.join("start-witness").exists());
}

fn install_pinned_bridge(tree: &Fixture, term_behavior: &str) {
    let source = std::env::var_os("LH_TEST_BRIDGE").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../scripts/tauri-service-bridge.cjs"),
        PathBuf::from,
    );
    fs::copy(source, tree.root.join(BRIDGE))
        .expect("the checked-in Node bridge or its pinned fixture copy");
    fs::write(
        tree.root.join("server/standalone/server.js"),
        format!(
            "const termBehavior = {};\n{}",
            serde_json::to_string(term_behavior).unwrap(),
            include_str!("next_stub.cjs")
        ),
    )
    .unwrap();
}

#[test]
fn rust_uses_the_packaged_node_bridge_abi_with_a_real_child() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "normal");
    let running = tree.start(READY, STOP).unwrap();
    assert_eq!(running.address(), tree.address);
    assert!(tree.profile.join("start-witness").is_file());
    assert_eq!(running.stop(), Ok(()));
    tree.assert_reclaimed();
}

#[test]
fn inherits_only_the_supported_environment_in_a_fresh_test_process() {
    const CHILD: &str = "LH_TEST_CHILD_ENV_ALLOWLIST";
    if std::env::var_os(CHILD).is_some() {
        let direct = Fixture::new("environment");
        let running = direct.start(READY, STOP).unwrap();
        assert_eq!(running.stop(), Ok(()));
        direct.assert_reclaimed();

        let downstream = Fixture::new("graceful");
        install_pinned_bridge(&downstream, "environment");
        let running = downstream.start(READY, STOP).unwrap();
        assert_eq!(running.stop(), Ok(()));
        downstream.assert_reclaimed();
        return;
    }

    // Never mutate this process's env: the other real bridge tests run in parallel.
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "inherits_only_the_supported_environment_in_a_fresh_test_process",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("LANG", "C.UTF-8")
        .env("SYNTHETIC_UNRELATED_CREDENTIAL", "fixture-not-a-credential")
        .env("OPENROUTER_API_KEY", "fixture-not-a-credential")
        .env("OPENCODE_API_KEY", "fixture-not-a-credential")
        .env("HTTPS_PROXY", "http://127.0.0.1:9")
        .env("DSH_AGENTS_HOME", "fixture-unused-path")
        .env("LH_DESKTOP_API_SECRET", "fixture-not-the-configured-secret")
        .env(
            "NODE_OPTIONS",
            "--require=./fixture-module-must-not-load.cjs",
        )
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
#[test]
fn drop_past_250ms_lets_the_pinned_bridge_complete_graceful_eof_cleanup() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "delayed");
    let running = tree.start(READY, STOP).unwrap();
    let began = Instant::now();
    drop(running);
    assert!(began.elapsed() >= Duration::from_millis(900));
    assert!(tree.profile.join("stop-witness").is_file());
    tree.assert_reclaimed();
}

#[cfg(unix)]
#[test]
fn stop_waits_for_the_pinned_bridge_to_escalate_after_term_is_ignored() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "ignore");
    let running = tree.start(READY, STOP).unwrap();
    let began = Instant::now();
    assert_eq!(running.stop(), Ok(()));
    assert!(began.elapsed() >= Duration::from_millis(1900));
    assert!(tree.profile.join("term-witness").is_file());
    tree.assert_reclaimed();
}

fn spare_address(excluding: &[SocketAddrV4]) -> SocketAddrV4 {
    loop {
        let live = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap();
        let std::net::SocketAddr::V4(address) = live else {
            unreachable!()
        };
        if !excluding.contains(&address) {
            return address;
        }
    }
}

fn prepare_tree_leaf(tree: &Fixture) -> SocketAddrV4 {
    let address = spare_address(&[tree.address]);
    fs::write(
        tree.root.join("server/standalone/tree-leaf.cjs"),
        include_bytes!("tree_leaf.cjs"),
    )
    .unwrap();
    fs::write(tree.profile.join("leaf-port"), address.port().to_string()).unwrap();
    address
}

fn listener_is_open(address: SocketAddrV4) -> bool {
    TcpStream::connect_timeout(&address.into(), Duration::from_millis(150)).is_ok()
}

fn wait_for_listener(address: SocketAddrV4, open: bool) {
    let limit = Instant::now() + Duration::from_secs(2);
    while listener_is_open(address) != open {
        assert!(
            Instant::now() < limit,
            "fixture listener failed to change state"
        );
        std::thread::sleep(Duration::from_millis(15));
    }
}

struct UnrelatedChild(std::process::Child);

impl Drop for UnrelatedChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_unrelated(tree: &Fixture, own_leaf: SocketAddrV4) -> (UnrelatedChild, SocketAddrV4) {
    let address = spare_address(&[tree.address, own_leaf]);
    let witness = tree.temp.join("unrelated-witness");
    let mut command = std::process::Command::new(tree.root.join(NODE));
    command
        .arg(tree.root.join("server/standalone/tree-leaf.cjs"))
        .arg(address.port().to_string())
        .arg(&witness)
        .env_remove("NODE_OPTIONS")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let child = UnrelatedChild({
        let _guard = COPY_OR_LAUNCH.lock().unwrap();
        command.spawn().unwrap()
    });
    let limit = Instant::now() + Duration::from_secs(2);
    while !witness.is_file() || !listener_is_open(address) {
        assert!(Instant::now() < limit, "unrelated listener did not start");
        std::thread::sleep(Duration::from_millis(15));
    }
    (child, address)
}

#[test]
fn stop_reclaims_the_real_bridge_tree_without_touching_an_unrelated_process() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "leave-leaf");
    let leaf = prepare_tree_leaf(&tree);
    let (_unrelated, unrelated_address) = start_unrelated(&tree, leaf);
    let running = tree.start(READY, STOP).unwrap();
    assert!(listener_is_open(leaf));
    assert_eq!(running.stop(), Ok(()));
    wait_for_listener(leaf, false);
    tree.assert_reclaimed();
    assert!(listener_is_open(unrelated_address));
}

#[test]
fn a_dead_bridge_still_reclaims_its_tree_without_touching_an_unrelated_process() {
    let tree = Fixture::new("exit-with-leaf");
    let leaf = prepare_tree_leaf(&tree);
    let (_unrelated, unrelated_address) = start_unrelated(&tree, leaf);
    assert_eq!(
        start_error(tree.start(READY, STOP)),
        ProcessError::ControlClosed
    );
    assert!(tree.profile.join("leaf-witness").is_file());
    wait_for_listener(leaf, false);
    tree.assert_reclaimed();
    assert!(listener_is_open(unrelated_address));
}

#[test]
fn timeout_signals_the_live_owned_tree_without_touching_an_unrelated_process() {
    let tree = Fixture::new("stubborn-with-leaf");
    let leaf = prepare_tree_leaf(&tree);
    let (_unrelated, unrelated_address) = start_unrelated(&tree, leaf);
    let running = tree.start(READY, Duration::from_millis(250)).unwrap();
    assert!(listener_is_open(leaf));
    let began = Instant::now();
    assert_eq!(running.stop(), Err(ProcessError::ShutdownTimedOut));
    assert!(began.elapsed() < Duration::from_secs(7));
    assert!(tree.profile.join("stop-witness").is_file());
    wait_for_listener(leaf, false);
    tree.assert_reclaimed();
    assert!(listener_is_open(unrelated_address));
}

#[cfg(unix)]
#[test]
fn rejects_a_redirected_profile_or_linked_auth_file() {
    let tree = Fixture::new("graceful");
    let redirected = tree.temp.join("redirected-profile");
    std::os::unix::fs::symlink(&tree.profile, &redirected).unwrap();
    assert_eq!(
        start_error(tree.start_with_profile(&redirected, READY, STOP)),
        ProcessError::InvalidProfile
    );
    let outsider = tree.temp.join("synthetic-foreign-auth");
    fs::write(&outsider, b"fixture, not real authentication").unwrap();
    fs::hard_link(&outsider, tree.profile.join("auth.json")).unwrap();
    assert_eq!(
        start_error(tree.start(READY, STOP)),
        ProcessError::InvalidProfile
    );
    assert!(!tree.profile.join("start-witness").exists());
}

const DSHA: &str = "00000000000000000000000000000011";
const DSHB: &str = "00000000000000000000000000000022";
const DSHC: &str = "00000000000000000000000000000033";
// Buffer.alloc(32, 0xbd) in the fixture; not a production credential.
const FIXTURE_LAUNCH_TOKEN: &str = "vb29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb0";

fn dsh_error(result: Result<NativeDshEntry, ProcessError>) -> ProcessError {
    match result {
        Ok(_) => panic!("an unvalidated private handoff was accepted"),
        Err(error) => error,
    }
}

fn wait_for_revocation(entry: &NativeDshEntry) {
    let limit = Instant::now() + READY;
    while entry.is_live() {
        assert!(Instant::now() < limit, "the old handoff remained live");
        std::thread::sleep(Duration::from_millis(15));
    }
}

#[test]
fn native_menu_handoff_revokes_old_grants_and_reopens_on_the_packaged_bridge() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "dsh-menu");
    let mut running = tree.start(READY, STOP).unwrap();
    assert_eq!(
        dsh_error(running.request_native_dsh_entry("not-canonical", READY)),
        ProcessError::InvalidDshRequestId
    );
    let first = running.request_native_dsh_entry(DSHA, READY).unwrap();
    assert!(first.is_live());
    let second = running.request_native_dsh_entry(DSHB, READY).unwrap();
    assert!(!first.is_live());
    assert!(second.is_live());
    assert_eq!(
        dsh_error(running.request_native_dsh_entry(DSHA, READY)),
        ProcessError::DshEntryRefused(DshEntryRefusal::Duplicate)
    );

    fs::write(tree.profile.join("dsh-close"), "simulated host close").unwrap();
    wait_for_revocation(&second);
    let third = running.request_native_dsh_entry(DSHC, READY).unwrap();
    assert!(third.is_live());
    assert_eq!(running.stop(), Ok(()));
    assert!(!third.is_live());
    tree.assert_reclaimed();
}

#[test]
fn native_timeout_keeps_the_real_bridge_quarantined_until_its_late_receipt() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "dsh-timeout");
    let mut running = tree.start(READY, STOP).unwrap();
    assert_eq!(
        dsh_error(running.request_native_dsh_entry(DSHA, Duration::from_millis(200))),
        ProcessError::DshEntryTimedOut
    );
    assert_eq!(
        dsh_error(running.request_native_dsh_entry(DSHA, READY)),
        ProcessError::DshEntryRefused(DshEntryRefusal::Duplicate)
    );
    assert_eq!(
        dsh_error(running.request_native_dsh_entry(DSHB, READY)),
        ProcessError::DshEntryRefused(DshEntryRefusal::Busy)
    );
    fs::write(
        tree.profile.join("dsh-release"),
        "release the late fixture response",
    )
    .unwrap();

    let deadline = Instant::now() + READY;
    let active = loop {
        match running.request_native_dsh_entry(DSHB, READY) {
            Ok(entry) => break entry,
            Err(ProcessError::DshEntryRefused(DshEntryRefusal::Busy)) => {
                assert!(Instant::now() < deadline, "the old receiver never drained");
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(error) => panic!("unexpected native control outcome: {error}"),
        }
    };
    assert!(active.is_live());
    drop(running);
    assert!(!active.is_live());
    tree.assert_reclaimed();
}

#[test]
fn the_rust_reader_rejects_mismatches_without_echoing_capabilities() {
    for (scenario, expected) in [
        ("dsh-wrong-id", ProcessError::UnexpectedFrame),
        ("dsh-wrong-version", ProcessError::InvalidFrame),
        ("dsh-classroom-port", ProcessError::InvalidFrame),
        ("dsh-zero-port", ProcessError::InvalidFrame),
        ("dsh-default-http-port", ProcessError::InvalidFrame),
        ("dsh-noncanonical-token", ProcessError::InvalidFrame),
        ("dsh-extra-field", ProcessError::InvalidFrame),
        ("dsh-duplicate-port", ProcessError::InvalidFrame),
    ] {
        let tree = Fixture::new(scenario);
        let mut running = tree.start(READY, STOP).unwrap();
        let error = dsh_error(running.request_native_dsh_entry(DSHA, READY));
        assert_eq!(error, expected, "fixture scenario {scenario}");
        assert!(!error.to_string().contains(FIXTURE_LAUNCH_TOKEN));
        assert!(!format!("{error:?}").contains(FIXTURE_LAUNCH_TOKEN));
        assert!(!error.to_string().contains(SECRET));
        tree.assert_reclaimed();
    }
}

#[test]
fn a_well_formed_but_unrelated_close_does_not_revoke_the_live_handoff() {
    let tree = Fixture::new("dsh-foreign-closed");
    let mut running = tree.start(READY, STOP).unwrap();
    let active = running.request_native_dsh_entry(DSHA, READY).unwrap();
    // This refusal is behind the mismatched close on the same status pipe.
    assert_eq!(
        dsh_error(running.request_native_dsh_entry(DSHB, READY)),
        ProcessError::DshEntryRefused(DshEntryRefusal::Busy)
    );
    assert!(active.is_live());
    assert_eq!(running.stop(), Ok(()));
    assert!(!active.is_live());
    tree.assert_reclaimed();
}

#[test]
fn loss_of_the_owned_node_service_revokes_a_native_handoff_without_another_request() {
    let tree = Fixture::new("graceful");
    install_pinned_bridge(&tree, "dsh-exit");
    let mut running = tree.start(READY, STOP).unwrap();
    let active = running.request_native_dsh_entry(DSHA, READY).unwrap();
    fs::write(
        tree.profile.join("dsh-exit"),
        "exit the synthetic Node child",
    )
    .unwrap();
    wait_for_revocation(&active);
    drop(running);
    tree.assert_reclaimed();
}
