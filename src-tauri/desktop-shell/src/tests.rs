use crate::{
    gate::{preflight, ShellConfiguration},
    owner::{test_reservation, FreshSecret, RuntimeOwner},
    ShellError, APP_ID, LEARNING_PROFILE_DIR, PRODUCT_NAME,
};
use std::{cell::Cell, fs, net::Ipv4Addr};

fn config() -> ShellConfiguration<'static> {
    ShellConfiguration {
        identifier: APP_ID,
        product_name: Some(PRODUCT_NAME),
        has_windows: false,
        with_global_api: false,
        has_capabilities: false,
        bundles: false,
    }
}

#[test]
fn sealed_presenter_blocks_before_any_resource_or_profile_lookup() {
    let reached = Cell::new(false);
    let status = preflight(config()).and_then(|_| {
        reached.set(true);
        Ok(())
    });
    assert_eq!(status, Err(ShellError::PresenterNotVerified));
    assert!(!reached.get());
}

#[test]
fn the_identity_and_windowless_config_are_fixed() {
    let raw: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(raw["identifier"], APP_ID);
    assert_eq!(raw["productName"], PRODUCT_NAME);
    assert_eq!(raw["app"]["windows"], serde_json::json!([]));
    assert_eq!(
        raw["app"]["security"]["capabilities"],
        serde_json::json!([])
    );
    assert_eq!(raw["app"]["withGlobalTauri"], false);
    assert_eq!(raw["bundle"]["active"], false);
    assert!(raw.get("plugins").is_none());
    for changed in [
        ShellConfiguration {
            identifier: "org.learnharness.app",
            ..config()
        },
        ShellConfiguration {
            product_name: None,
            ..config()
        },
        ShellConfiguration {
            has_windows: true,
            ..config()
        },
        ShellConfiguration {
            with_global_api: true,
            ..config()
        },
        ShellConfiguration {
            has_capabilities: true,
            ..config()
        },
        ShellConfiguration {
            bundles: true,
            ..config()
        },
    ] {
        assert!(matches!(
            preflight(changed),
            Err(ShellError::UnsafeConfiguration)
        ));
    }
}

#[test]
fn fresh_os_secret_and_kernel_selected_loopback_have_the_bridge_shape() {
    let a = FreshSecret::from_os().unwrap();
    let b = FreshSecret::from_os().unwrap();
    for value in [a.test_value(), b.test_value()] {
        assert_eq!(value.len(), 64);
        assert!(value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
    }
    assert!(
        a.test_value() != b.test_value(),
        "two fresh secrets unexpectedly matched"
    );
    let (address, port) = test_reservation().unwrap();
    assert_eq!(address.ip(), &Ipv4Addr::LOCALHOST);
    assert_eq!(address.port(), port.get());
}

#[test]
fn invalid_install_does_not_start_a_process_or_change_the_fresh_profile() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let app_data = root.join(APP_ID);
    let profile = app_data.join(LEARNING_PROFILE_DIR);
    fs::create_dir_all(&profile).unwrap();
    let mut state = RuntimeOwner::default();
    assert_eq!(
        state.start(&root.join("absent-package"), &app_data),
        Err(ShellError::InstalledResourcesUnavailable)
    );
    assert!(state.test_address().is_none());
    assert_eq!(state.stop(), Ok(()));
    assert_eq!(fs::read_dir(profile).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
use crate::profile_lock::ProfileLease;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use learnharness_runtime_process::{BridgeFailure, ProcessError};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::{
    io::{Read, Write},
    net::{SocketAddr, SocketAddrV4, TcpListener, TcpStream},
    path::PathBuf,
    time::{Duration, Instant},
};

#[cfg(any(target_os = "linux", target_os = "macos"))]
struct Fixture {
    _temp: tempfile::TempDir,
    installed: PathBuf,
    app_data: PathBuf,
    profile: PathBuf,
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
impl Fixture {
    fn install(mode: &str) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let temp_root = temp.path().canonicalize().unwrap();
        let installed = temp_root.join("synthetic installation resources");
        let app_data = temp_root.join(APP_ID);
        let profile = app_data.join(LEARNING_PROFILE_DIR);
        fs::create_dir_all(&profile).unwrap();
        fs::create_dir_all(installed.join("server/standalone")).unwrap();
        fs::create_dir_all(installed.join("server/dsh/node_modules")).unwrap();
        for relative in ["server/dsh/worker.ts", "server/dsh/LICENSE-node"] {
            fs::write(
                installed.join(relative),
                "synthetic layout fixture; never executed",
            )
            .unwrap();
        }
        let node = PathBuf::from(
            std::env::var_os("LH_TEST_NODE")
                .expect("set LH_TEST_NODE to the already installed Node binary"),
        );
        assert!(node.is_absolute() && node.is_file());
        let packed = installed.join(if cfg!(windows) {
            "server/dsh/node.exe"
        } else {
            "server/dsh/node"
        });
        if fs::hard_link(&node, &packed).is_err() {
            fs::copy(node, packed).unwrap();
        }
        fs::write(
            installed.join("server/tauri-service-bridge.cjs"),
            include_bytes!("../../../scripts/tauri-service-bridge.cjs"),
        )
        .unwrap();
        let mode = serde_json::to_string(mode).unwrap();
        fs::write(
            installed.join("server/standalone/server.js"),
            format!(
                "const fixtureMode = {mode};\n{}",
                include_str!("../fixtures/next-entry.cjs")
            ),
        )
        .unwrap();
        Self {
            _temp: temp,
            installed,
            app_data,
            profile,
        }
    }

    fn witnessed_address(&self) -> SocketAddrV4 {
        let port = fs::read_to_string(self.profile.join("ready-port"))
            .unwrap()
            .parse()
            .unwrap();
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn assert_actual_service(address: SocketAddrV4) {
    let mut stream = TcpStream::connect_timeout(&address.into(), Duration::from_secs(2)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    write!(
        stream,
        "GET /shell-fixture HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut body = String::new();
    stream.read_to_string(&mut body).unwrap();
    assert!(body.starts_with("HTTP/1.1 200"));
    assert_eq!(
        body.split_once("\r\n\r\n").unwrap().1,
        "synthetic-shell-ready"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn assert_socket_closed(address: SocketAddrV4) {
    let limit = Instant::now() + Duration::from_secs(2);
    while TcpStream::connect_timeout(&address.into(), Duration::from_millis(100)).is_ok() {
        assert!(Instant::now() < limit, "the owned fixture still listens");
        std::thread::sleep(Duration::from_millis(15));
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "requires an existing Node executable via LH_TEST_NODE; starts only a synthetic resource tree"]
fn headless_owner_confirms_start_rejects_duplicate_and_stops_its_real_bridge() {
    let fixture = Fixture::install("normal");
    let mut owner = RuntimeOwner::default();
    assert_eq!(owner.start(&fixture.installed, &fixture.app_data), Ok(()));
    let address = owner.test_address().unwrap();
    assert_eq!(address, fixture.witnessed_address());
    assert!(matches!(
        ProfileLease::acquire(&fixture.app_data),
        Err(ShellError::ProfileInUse)
    ));
    assert_actual_service(address);
    assert_eq!(
        owner.start(&fixture.installed.join("not-used"), &fixture.app_data),
        Err(ShellError::AlreadyStarted)
    );
    assert_eq!(owner.test_address(), Some(address));
    assert_eq!(owner.stop(), Ok(()));
    assert_socket_closed(address);
    assert!(ProfileLease::acquire(&fixture.app_data).is_ok());
    assert!(owner.test_address().is_none());
    assert_eq!(owner.stop(), Ok(()));
    #[cfg(unix)]
    assert!(fixture.profile.join("stop-witness").is_file());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "requires an existing Node executable via LH_TEST_NODE; starts only a synthetic resource tree"]
fn headless_owner_rejects_mismatched_readiness_and_cleans_up_the_failed_service() {
    let fixture = Fixture::install("mismatched-ready");
    let mut owner = RuntimeOwner::default();
    assert_eq!(
        owner.start(&fixture.installed, &fixture.app_data),
        Err(ShellError::RuntimeStart(ProcessError::BridgeFailed(
            BridgeFailure::ReadinessMismatch
        )))
    );
    assert_socket_closed(fixture.witnessed_address());
    assert!(ProfileLease::acquire(&fixture.app_data).is_ok());
    assert!(owner.test_address().is_none());
    assert_eq!(owner.stop(), Ok(()));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "requires an existing Node executable via LH_TEST_NODE; starts only a synthetic resource tree"]
fn headless_owner_drop_stops_the_owned_bridge_after_a_real_listen() {
    let fixture = Fixture::install("normal");
    let mut owner = RuntimeOwner::default();
    owner.start(&fixture.installed, &fixture.app_data).unwrap();
    let address = fixture.witnessed_address();
    assert_actual_service(address);
    drop(owner);
    assert_socket_closed(address);
    #[cfg(unix)]
    assert!(fixture.profile.join("stop-witness").is_file());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "requires an existing Node executable via LH_TEST_NODE; starts only a synthetic resource tree"]
fn headless_owner_does_not_claim_a_failed_service_stopped_cleanly() {
    let fixture = Fixture::install("service-lost");
    let mut owner = RuntimeOwner::default();
    owner.start(&fixture.installed, &fixture.app_data).unwrap();
    let address = fixture.witnessed_address();
    assert_actual_service(address);
    assert_socket_closed(address);
    assert!(matches!(owner.stop(), Err(ShellError::RuntimeStop(_))));
    assert!(owner.test_address().is_none());
    assert_eq!(owner.stop(), Ok(()));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
#[ignore = "requires an existing Node executable via LH_TEST_NODE; starts only a synthetic resource tree"]
fn headless_owner_cannot_take_an_occupied_loopback_port_as_ready() {
    let fixture = Fixture::install("normal");
    let other_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let SocketAddr::V4(occupied) = other_listener.local_addr().unwrap() else {
        panic!("test requires an IPv4 listener");
    };
    let mut owner = RuntimeOwner::default();
    assert!(matches!(
        owner.test_start_at_reserved_address(&fixture.installed, &fixture.app_data, occupied),
        Err(ShellError::RuntimeStart(_))
    ));
    assert!(owner.test_address().is_none());
    assert!(!fixture.profile.join("ready-port").exists());
    assert!(TcpStream::connect_timeout(&occupied.into(), Duration::from_secs(1)).is_ok());
    assert_eq!(owner.stop(), Ok(()));
}
