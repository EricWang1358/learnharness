use super::{PendingHandoff, SyntheticReceipt};
use crate::{
    first_run_control::synthetic_skip_handoff, owner::RuntimeOwner, profile_lock::ProfileLease,
    ShellError, APP_ID, LEARNING_PROFILE_DIR,
};
use learnharness_runtime_process::{BridgeFailure, ProcessError};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddrV4, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

const PREFIX: &str = "lh-synthetic-lease-handoff-";
const PROBE: &str = "lease_handoff::tests::other_process";
const MODE: &str = "LH_TEST_HANDOFF_COMPETITOR";
const BUSY: &str = "LH_HANDOFF_BUSY";
const AVAILABLE: &str = "LH_HANDOFF_AVAILABLE";
const WATCHING: &str = "LH_HANDOFF_WATCHING";
const NO_GAP: &str = "LH_HANDOFF_NO_OBSERVED_GAP";
const PINNED: &str = "LH_HANDOFF_PINNED";
const WAIT: Duration = Duration::from_secs(8);
const CHOICE: &[u8] = b"{\"kind\":\"skipped\",\"version\":1}\n";

const SERVICE: &str = r#"
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const profile = path.dirname(process.env.LH_DATA_DIR ?? "");
const marker = path.join(profile, "legacy-archive");
if (process.env.HOSTNAME !== "127.0.0.1" ||
    process.env.LH_TAURI_SERVICE_BRIDGE !== "1" ||
    !process.send || !path.isAbsolute(profile) ||
    fs.readFileSync(marker, "utf8") !== '{"kind":"skipped","version":1}\n') {
    process.exit(9);
}

const server = http.createServer((request, reply) => {
    if (request.method !== "GET" || request.url !== "/synthetic-lease") {
        reply.writeHead(404).end();
        return;
    }
    const body = "synthetic lease bridge";
    reply.writeHead(200, {"Connection": "close", "Content-Length": Buffer.byteLength(body)}).end(body);
});
let stopping = false;
function close() {
    if (stopping) return;
    stopping = true;
    if (wrongReady) {
        server.close(() => process.exit(0));
        return;
    }
    fs.writeFileSync(path.join(profile, "stop-in-progress"), "");
    const deadline = Date.now() + 4000;
    const timer = setInterval(() => {
        if (fs.existsSync(path.join(profile, "allow-stop"))) {
            clearInterval(timer);
            server.close(() => {
                fs.writeFileSync(path.join(profile, "stop-finished"), "");
                process.exit(0);
            });
        } else if (Date.now() > deadline) {
            clearInterval(timer);
            server.close(() => process.exit(2));
        }
    }, 8);
}
process.on("SIGTERM", close);
process.on("disconnect", close);
server.listen(Number(process.env.PORT), "127.0.0.1", () => {
    fs.writeFileSync(path.join(profile, "ready-port"), process.env.PORT);
    process.send({
        channel: "lh:tauri-service",
        version: 1,
        op: "ready",
        host: wrongReady ? "127.0.0.2" : "127.0.0.1",
        port: Number(process.env.PORT),
    });
});
"#;

struct Fixture {
    _root: tempfile::TempDir,
    app_data: PathBuf,
    profile: PathBuf,
    installed: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::Builder::new().prefix(PREFIX).tempdir().unwrap();
        let parent = root.path().canonicalize().unwrap();
        let app_data = parent.join(APP_ID);
        let profile = app_data.join(LEARNING_PROFILE_DIR);
        fs::create_dir_all(&profile).unwrap();
        Self {
            _root: root,
            app_data,
            profile,
            installed: parent.join("synthetic installed resources"),
        }
    }

    fn pending(&self) -> PendingHandoff {
        let lease = ProfileLease::acquire(&self.app_data).unwrap();
        PendingHandoff::prepare(lease)
            .unwrap_or_else(|(error, _lease)| panic!("fixture preparation: {error}"))
    }

    fn install(&self, node: &Path, wrong_ready: bool) {
        let server = self.installed.join("server");
        fs::create_dir_all(server.join("standalone")).unwrap();
        fs::create_dir_all(server.join("dsh/node_modules")).unwrap();
        for leaf in ["dsh/worker.ts", "dsh/LICENSE-node"] {
            fs::write(server.join(leaf), "synthetic; never executed").unwrap();
        }
        let packaged_node = server.join("dsh/node");
        if fs::hard_link(node, &packaged_node).is_err() {
            fs::copy(node, packaged_node).unwrap();
        }
        fs::write(
            server.join("tauri-service-bridge.cjs"),
            include_bytes!("../../../scripts/tauri-service-bridge.cjs"),
        )
        .unwrap();
        fs::write(
            server.join("standalone/server.js"),
            format!("const wrongReady = {wrong_ready};\n{SERVICE}"),
        )
        .unwrap();
    }

    fn busy(&self) {
        one_probe(&self.app_data, "busy", BUSY);
    }

    fn available(&self) {
        one_probe(&self.app_data, "available", AVAILABLE);
    }

    fn verify_service(&self, address: SocketAddrV4) {
        let mut stream = TcpStream::connect_timeout(&address.into(), WAIT).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        stream.set_write_timeout(Some(WAIT)).unwrap();
        stream
            .write_all(
                b"GET /synthetic-lease HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        assert!(reply.starts_with("HTTP/1.1 200"));
        assert!(reply.ends_with("synthetic lease bridge"));
    }
}

fn trusted_node() -> PathBuf {
    let path = PathBuf::from(std::env::var_os("LH_TEST_NODE").expect("use installed fixture Node"));
    assert!(path.is_absolute());
    let path = path.canonicalize().unwrap();
    assert!(path.is_file());
    path
}

#[test]
#[ignore = "requires installed Node and cached locked JS packages, runs only synthetic resources"]
fn one_live_lease_spans_real_first_run_receipt_bridge_start_and_clean_stop() {
    let node = trusted_node();
    let fixture = Fixture::new();
    fixture.install(&node, false);
    let mut pending = fixture.pending();
    let continuous = probe(&fixture.app_data, "watch", WATCHING);
    let mut before_and_after_commit = 0;
    let mut confirmed = synthetic_skip_handoff(&mut pending, &node, |step| {
        if step == 3 || step == 4 {
            fixture.busy();
            before_and_after_commit += 1;
        }
        true
    })
    .unwrap();
    assert_eq!(before_and_after_commit, 2);
    assert_eq!(
        fs::read(fixture.profile.join("legacy-archive")).unwrap(),
        CHOICE
    );
    fixture.busy();
    drop(pending); // the emptied first-run side cannot release the moved lock

    let mut runtime = RuntimeOwner::default();
    assert_eq!(
        runtime.start_with_handoff(&fixture.installed.join("missing"), &mut confirmed),
        Err(ShellError::InstalledResourcesUnavailable)
    );
    assert!(runtime.test_address().is_none());
    fixture.busy();
    runtime
        .test_start_handoff_at_checkpoint(&fixture.installed, &mut confirmed, || fixture.busy())
        .unwrap();
    assert_eq!(
        confirmed.checked_profile(),
        Err(ShellError::ProfileLockUnavailable)
    );
    drop(confirmed); // the runtime now holds the only real lease
    let address = runtime.test_address().unwrap();
    fixture.verify_service(address);
    fixture.busy();
    continuous.witness(NO_GAP, true);

    let app_data = fixture.app_data.clone();
    let profile = fixture.profile.clone();
    let during_cleanup = thread::spawn(move || {
        let until = Instant::now() + WAIT;
        while !profile.join("stop-in-progress").is_file() {
            assert!(Instant::now() < until, "owned bridge did not enter STOP");
            thread::sleep(Duration::from_millis(10));
        }
        one_probe(&app_data, "busy", BUSY);
        fs::write(profile.join("allow-stop"), "").unwrap();
    });
    assert_eq!(runtime.stop(), Ok(()));
    during_cleanup.join().unwrap();
    assert!(fixture.profile.join("stop-finished").is_file());
    assert!(TcpStream::connect_timeout(&address.into(), Duration::from_millis(150)).is_err());
    fixture.available();
}

#[test]
#[ignore = "requires installed Node and cached locked JS packages"]
fn lost_real_receipt_does_not_unlock_or_yield_startup_eligibility() {
    let fixture = Fixture::new();
    let mut pending = fixture.pending();
    let result = synthetic_skip_handoff(&mut pending, &trusted_node(), |step| {
        if step == 4 {
            assert_eq!(
                fs::read(fixture.profile.join("legacy-archive")).unwrap(),
                CHOICE
            );
            fixture.busy();
            return false;
        }
        true
    });
    assert!(matches!(result, Err(ShellError::ProfileLockUnavailable)));
    assert_eq!(
        fs::read(fixture.profile.join("legacy-archive")).unwrap(),
        CHOICE
    );
    assert!(matches!(
        pending.accept_synthetic_receipt(SyntheticReceipt::MissingOrInvalid),
        Err(ShellError::ProfileLockUnavailable)
    ));
    assert!(matches!(
        synthetic_skip_handoff(&mut pending, &trusted_node(), |_| true),
        Err(ShellError::ProfileLockUnavailable)
    ));
    assert!(!fixture.profile.join("ready-port").exists());
    fixture.busy();
    drop(pending); // first-run worker really settled; this was a lost receipt
    fixture.available();
}

#[test]
#[ignore = "requires installed Node and cached locked JS packages"]
fn confirmed_handoff_rejects_new_inode_at_the_same_business_path() {
    let node = trusted_node();
    let fixture = Fixture::new();
    fixture.install(&node, false);
    let mut pending = fixture.pending();
    let mut confirmed = synthetic_skip_handoff(&mut pending, &node, |_| true).unwrap();
    let displaced = fixture.app_data.join("original-synthetic-business");
    let mut runtime = RuntimeOwner::default();
    assert_eq!(
        runtime.test_start_handoff_at_checkpoint(&fixture.installed, &mut confirmed, || {
            fs::rename(&fixture.profile, &displaced).unwrap();
            fs::create_dir(&fixture.profile).unwrap();
            fixture.busy();
        }),
        Err(ShellError::IndependentProfileUnavailable)
    );
    assert!(displaced.is_dir());
    assert!(runtime.test_address().is_none());
    assert!(!displaced.join("ready-port").exists() && !fixture.profile.join("ready-port").exists());
    fixture.busy();
    drop(confirmed);
    fixture.available();
}

#[test]
#[ignore = "requires installed Node and cached locked JS packages"]
fn a_verified_failed_bridge_launch_returns_the_owned_lease_not_a_new_one() {
    let node = trusted_node();
    let fixture = Fixture::new();
    fixture.install(&node, true);
    let mut pending = fixture.pending();
    let mut confirmed = synthetic_skip_handoff(&mut pending, &node, |_| true).unwrap();
    let mut runtime = RuntimeOwner::default();
    assert_eq!(
        runtime.start_with_handoff(&fixture.installed, &mut confirmed),
        Err(ShellError::RuntimeStart(ProcessError::BridgeFailed(
            BridgeFailure::ReadinessMismatch
        )))
    );
    assert!(runtime.test_address().is_none());
    assert_eq!(confirmed.checked_profile(), Ok(fixture.profile.clone()));
    fixture.busy();
    drop(confirmed);
    fixture.available();
}

#[test]
fn invalid_pending_binding_returns_the_original_lease() {
    let fixture = Fixture::new();
    let lease = ProfileLease::acquire(&fixture.app_data).unwrap();
    fs::remove_dir(&fixture.profile).unwrap();
    let Err((error, retained)) = PendingHandoff::prepare(lease) else {
        panic!("missing business path unexpectedly prepared");
    };
    assert_eq!(error, ShellError::IndependentProfileUnavailable);
    fixture.busy();
    drop(retained);
    fixture.available();
}

#[test]
fn reported_uncertain_worker_cleanup_pins_lease_until_owner_process_exits() {
    let fixture = Fixture::new();
    let owner = probe(&fixture.app_data, "quarantine", PINNED);
    fixture.busy();
    owner.finish();
    fixture.available();
}

#[test]
#[ignore = "private synthetic ownership witness, started only by the fixture"]
fn other_process() {
    let Ok(mode) = std::env::var(MODE) else {
        return;
    };
    let path = std::env::current_dir().unwrap();
    assert_eq!(
        path.file_name().and_then(|name| name.to_str()),
        Some(APP_ID)
    );
    assert!(path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(PREFIX)));
    match mode.as_str() {
        "busy" => {
            assert!(matches!(
                ProfileLease::acquire(&path),
                Err(ShellError::ProfileInUse)
            ));
            witness(BUSY);
        }
        "available" => {
            let _held = ProfileLease::acquire(&path).unwrap();
            witness(AVAILABLE);
        }
        "quarantine" => {
            let raw = ProfileLease::acquire(&path).unwrap();
            let mut pending = PendingHandoff::prepare(raw)
                .unwrap_or_else(|(error, _lease)| panic!("fixture preparation: {error}"));
            let raw = pending.move_to_fixture_worker().unwrap();
            // Injection of the *already classified* error, not a claim that
            // the kernel failed to reap a real worker on this machine.
            pending.returned_by_fixture_worker(raw, true);
            assert!(matches!(
                pending.accept_synthetic_receipt(SyntheticReceipt::VerifiedSkip),
                Err(ShellError::ProfileCleanupUnconfirmed)
            ));
            drop(pending);
            assert!(matches!(
                ProfileLease::acquire(&path),
                Err(ShellError::ProfileInUse)
            ));
            witness(PINNED);
            let _ = std::io::stdin().read(&mut [0_u8; 1]);
        }
        "watch" => {
            let ended = Arc::new(AtomicBool::new(false));
            let signal = Arc::clone(&ended);
            thread::spawn(move || {
                let _ = std::io::stdin().read(&mut [0_u8; 1]);
                signal.store(true, Ordering::SeqCst);
            });
            let deadline = Instant::now() + Duration::from_secs(42);
            let mut sampled = 0;
            loop {
                assert!(matches!(
                    ProfileLease::acquire(&path),
                    Err(ShellError::ProfileInUse)
                ));
                sampled += 1;
                if sampled == 1 {
                    witness(WATCHING);
                }
                if ended.load(Ordering::SeqCst) {
                    assert!(sampled > 1);
                    witness(NO_GAP);
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "owned fixture monitor not stopped"
                );
                thread::sleep(Duration::from_millis(1));
            }
        }
        _ => panic!("unrecognized synthetic child mode"),
    }
}

fn witness(marker: &str) {
    println!("{marker}");
    std::io::stdout().flush().unwrap();
}

struct Observer {
    child: Child,
    signals: mpsc::Receiver<&'static str>,
}

fn probe(path: &Path, mode: &str, expected: &str) -> Observer {
    let child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", PROBE, "--ignored", "--nocapture"])
        .current_dir(path)
        .env_clear()
        .env(MODE, mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let (send, signals) = mpsc::channel();
    let mut observer = Observer { child, signals };
    let pipe = observer.child.stdout.take().unwrap();
    thread::spawn(move || {
        for line in BufReader::new(pipe)
            .take(4096)
            .lines()
            .map_while(Result::ok)
        {
            if let Some(mark) = [BUSY, AVAILABLE, WATCHING, NO_GAP, PINNED]
                .into_iter()
                .find(|known| line.ends_with(known))
            {
                let _ = send.send(mark);
            }
        }
    });
    assert_eq!(observer.signals.recv_timeout(WAIT).as_deref(), Ok(expected));
    observer
}

fn one_probe(path: &Path, mode: &str, expected: &str) {
    probe(path, mode, expected).finish();
}

impl Observer {
    fn witness(mut self, expected: &str, close: bool) {
        if close {
            drop(self.child.stdin.take());
        }
        assert_eq!(self.signals.recv_timeout(WAIT).as_deref(), Ok(expected));
        self.finish();
    }

    fn finish(mut self) {
        drop(self.child.stdin.take());
        let until = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(
                    status.success(),
                    "synthetic process did not confirm its outcome"
                );
                return;
            }
            assert!(
                Instant::now() < until,
                "synthetic witness process did not exit"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) && self.child.kill().is_ok() {
            let _ = self.child.wait();
        }
    }
}
