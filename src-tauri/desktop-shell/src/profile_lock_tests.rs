#[cfg(windows)]
#[path = "profile_lock_win_tests.rs"]
mod windows;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
#[test]
fn unsupported_platform_does_not_create_any_lock_or_profile() {
    use crate::{profile_lock::ProfileLease, ShellError, APP_ID};

    let root = tempfile::tempdir().unwrap();
    let candidate = root.path().join(APP_ID);
    std::fs::create_dir(&candidate).unwrap();
    assert!(matches!(
        ProfileLease::acquire(&candidate),
        Err(ShellError::ProfileLockUnavailable)
    ));
    assert_eq!(std::fs::read_dir(candidate).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod local {
    use crate::{
        owner::RuntimeOwner,
        profile_lock::{ProfileLease, LOCK_NAME},
        ShellError, APP_ID, LEARNING_PROFILE_DIR,
    };
    use std::{
        fs,
        io::{BufRead, BufReader, Read, Write},
        net::{Ipv4Addr, TcpListener, TcpStream},
        os::unix::{fs::MetadataExt, fs::PermissionsExt},
        path::Path,
        process::{Child, Command, Stdio},
        sync::mpsc,
        thread,
        time::Duration,
    };

    const CHILD_TEST: &str = "profile_lock_tests::local::lease_subprocess_entry";
    const CHILD_APP_DATA: &str = "LH_SYNTHETIC_LOCK_TEST_APP_DATA";
    const CHILD_MODE: &str = "LH_SYNTHETIC_LOCK_TEST_MODE";
    const HELD: &str = "LH_SYNTHETIC_LOCK_HELD";
    const BUSY: &str = "LH_SYNTHETIC_LOCK_BUSY";
    const BYTES: &[u8] = b"existing fixture bytes must not be replaced";

    #[test]
    fn only_the_exact_existing_app_directories_are_used() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app_data = root.join(APP_ID);
        let business = app_data.join(LEARNING_PROFILE_DIR);
        let upstream = root.join("other-application");
        fs::create_dir_all(upstream.join(LEARNING_PROFILE_DIR)).unwrap();
        for bad in [&upstream, &app_data] {
            assert!(matches!(
                ProfileLease::acquire(bad),
                Err(ShellError::IndependentProfileUnavailable)
            ));
        }
        assert!(!app_data.exists());
        assert!(!upstream.join(LOCK_NAME).exists());

        let cache = app_data.join("framework-cache-fixture");
        fs::create_dir_all(&cache).unwrap();
        let lease = ProfileLease::acquire(&app_data).unwrap();
        assert_eq!(
            lease.existing_profile(),
            Err(ShellError::IndependentProfileUnavailable)
        );
        assert!(!business.exists());
        fs::create_dir(&business).unwrap();
        assert_eq!(lease.existing_profile(), Ok(business.clone()));
        assert_eq!(fs::read_dir(&business).unwrap().count(), 0);
        assert!(cache.is_dir());
        drop(lease);
        assert_eq!(
            fs::metadata(app_data.join(LOCK_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        assert_eq!(fs::read(app_data.join(LOCK_NAME)).unwrap(), b"");
    }

    #[test]
    fn redirected_ancestors_and_business_directories_are_never_selected() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let outside = root.join("outside");
        let outside_profile = outside.join(APP_ID).join(LEARNING_PROFILE_DIR);
        fs::create_dir_all(&outside_profile).unwrap();
        let alias = root.join("redirected-parent");
        std::os::unix::fs::symlink(&outside, &alias).unwrap();
        assert!(matches!(
            ProfileLease::acquire(&alias.join(APP_ID)),
            Err(ShellError::IndependentProfileUnavailable)
        ));
        assert!(!outside.join(APP_ID).join(LOCK_NAME).exists());

        let own_app_data = root.join(APP_ID);
        fs::create_dir(&own_app_data).unwrap();
        std::os::unix::fs::symlink(&outside_profile, own_app_data.join(LEARNING_PROFILE_DIR))
            .unwrap();
        let lease = ProfileLease::acquire(&own_app_data).unwrap();
        assert_eq!(
            lease.existing_profile(),
            Err(ShellError::IndependentProfileUnavailable)
        );
        assert_eq!(fs::read_dir(outside_profile).unwrap().count(), 0);
    }

    #[test]
    fn directory_and_symlink_lock_entries_are_not_replaced_or_followed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let dir_case = root.join("dir").join(APP_ID);
        let link_case = root.join("link").join(APP_ID);
        let dangling_case = root.join("dangling").join(APP_ID);
        let target = root.join("unrelated");
        fs::write(&target, BYTES).unwrap();

        fs::create_dir_all(dir_case.join(LOCK_NAME)).unwrap();
        fs::create_dir_all(&link_case).unwrap();
        fs::create_dir_all(&dangling_case).unwrap();
        std::os::unix::fs::symlink(&target, link_case.join(LOCK_NAME)).unwrap();
        let missing = root.join("absent-target");
        std::os::unix::fs::symlink(&missing, dangling_case.join(LOCK_NAME)).unwrap();

        for wrong_type in [&dir_case, &link_case, &dangling_case] {
            assert!(matches!(
                ProfileLease::acquire(wrong_type),
                Err(ShellError::ProfileLockUnavailable)
            ));
        }
        assert!(dir_case.join(LOCK_NAME).is_dir());
        assert_eq!(fs::read_link(link_case.join(LOCK_NAME)).unwrap(), target);
        assert_eq!(
            fs::read_link(dangling_case.join(LOCK_NAME)).unwrap(),
            missing
        );
        assert_eq!(fs::read(target).unwrap(), BYTES);
        assert!(!missing.exists());
    }

    #[test]
    fn hard_links_and_nonowner_writable_roots_or_files_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let hard = root.join("hard").join(APP_ID);
        let shared = root.join("shared").join(APP_ID);
        let loose = root.join("loose").join(APP_ID);
        let target = root.join("unrelated");
        for app in [&hard, &shared, &loose] {
            fs::create_dir_all(app).unwrap();
        }
        fs::write(&target, BYTES).unwrap();
        fs::hard_link(&target, hard.join(LOCK_NAME)).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o775)).unwrap();
        let loosely_writable = loose.join(LOCK_NAME);
        fs::write(&loosely_writable, BYTES).unwrap();
        fs::set_permissions(&loosely_writable, fs::Permissions::from_mode(0o664)).unwrap();

        assert!(matches!(
            ProfileLease::acquire(&hard),
            Err(ShellError::ProfileLockUnavailable)
        ));
        assert!(matches!(
            ProfileLease::acquire(&shared),
            Err(ShellError::IndependentProfileUnavailable)
        ));
        assert!(matches!(
            ProfileLease::acquire(&loose),
            Err(ShellError::ProfileLockUnavailable)
        ));
        assert_eq!(fs::read(target).unwrap(), BYTES);
        assert_eq!(fs::metadata(hard.join(LOCK_NAME)).unwrap().nlink(), 2);
        assert!(!shared.join(LOCK_NAME).exists());
        assert_eq!(fs::read(loosely_writable).unwrap(), BYTES);
    }

    #[test]
    fn lease_subprocess_entry() {
        let Some(app_data) = std::env::var_os(CHILD_APP_DATA) else {
            return;
        };
        let app_data = Path::new(&app_data);
        let lease = match ProfileLease::acquire(app_data) {
            Ok(lease) => lease,
            Err(ShellError::ProfileInUse) => {
                println!("{BUSY}");
                return;
            }
            Err(other) => panic!("synthetic lease failed: {other}"),
        };
        let lease = if std::env::var_os(CHILD_MODE).as_deref() == Some("quarantine".as_ref()) {
            let mut owned = RuntimeOwner::default();
            owned.test_record_unconfirmed_cleanup(lease);
            assert_eq!(owned.stop(), Err(ShellError::ProfileCleanupUnconfirmed));
            assert_eq!(
                owned.start(
                    &app_data.join("unread-when-cleanup-is-unconfirmed"),
                    app_data
                ),
                Err(ShellError::ProfileCleanupUnconfirmed)
            );
            drop(owned);
            None
        } else {
            Some(lease)
        };
        println!("{HELD}");
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read(&mut [0_u8; 1]);
        drop(lease);
    }

    struct LockSubprocess(Child);

    impl LockSubprocess {
        fn start(app_data: &Path, mode: &str, witness: &str) -> Self {
            let mut process = Self(
                Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", CHILD_TEST, "--nocapture"])
                    .env_clear()
                    .env(CHILD_APP_DATA, app_data)
                    .env(CHILD_MODE, mode)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            );
            let output = process.0.stdout.take().unwrap();
            let (send, received) = mpsc::channel();
            thread::spawn(move || {
                let mut witness = Some(send);
                for line in BufReader::new(output)
                    .take(4096)
                    .lines()
                    .map_while(Result::ok)
                {
                    if line.ends_with(HELD) || line.ends_with(BUSY) {
                        if let Some(send) = witness.take() {
                            let _ = send.send(line);
                        }
                    }
                    // Drain the test harness's trailing status so it can
                    // report a real clean exit after the held lock is closed.
                }
            });
            assert!(
                received
                    .recv_timeout(Duration::from_secs(5))
                    .is_ok_and(|line| line.ends_with(witness)),
                "expected the owned subprocess witness {witness}"
            );
            process
        }

        fn finish(mut self) {
            drop(self.0.stdin.take());
            assert!(self.0.wait().unwrap().success());
        }

        fn force_exit(mut self) {
            self.0.kill().unwrap();
            assert!(!self.0.wait().unwrap().success());
        }
    }

    impl Drop for LockSubprocess {
        fn drop(&mut self) {
            if !matches!(self.0.try_wait(), Ok(Some(_))) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
    }

    #[test]
    fn processes_contend_without_mutating_the_file_and_resume_when_released() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join(APP_ID);
        let lock = app.join(LOCK_NAME);
        fs::create_dir_all(app.join(LEARNING_PROFILE_DIR)).unwrap();
        fs::write(&lock, BYTES).unwrap();
        let inode = fs::metadata(&lock).unwrap().ino();

        let owner = LockSubprocess::start(&app, "hold", HELD);
        LockSubprocess::start(&app, "contend", BUSY).finish();
        assert_eq!(fs::read(&lock).unwrap(), BYTES);
        assert_eq!(fs::metadata(&lock).unwrap().ino(), inode);
        assert_eq!(
            fs::read_dir(app.join(LEARNING_PROFILE_DIR))
                .unwrap()
                .count(),
            0
        );
        owner.finish();
        LockSubprocess::start(&app, "retry", HELD).finish();

        assert_eq!(fs::read(&lock).unwrap(), BYTES);
        assert_eq!(fs::metadata(&lock).unwrap().ino(), inode);
    }

    #[test]
    fn force_exit_reclaims_only_the_owner_lock_and_spares_other_profiles_and_listener() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let first = root.join("first").join(APP_ID);
        let second = root.join("second").join(APP_ID);
        for app in [&first, &second] {
            fs::create_dir_all(app).unwrap();
        }
        let sentinel = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let sentinel_addr = sentinel.local_addr().unwrap();

        let doomed = LockSubprocess::start(&first, "hold", HELD);
        let unaffected = LockSubprocess::start(&second, "hold", HELD);
        LockSubprocess::start(&first, "contend", BUSY).finish();
        doomed.force_exit();

        LockSubprocess::start(&first, "retry", HELD).finish();
        LockSubprocess::start(&second, "contend", BUSY).finish();
        assert!(TcpStream::connect_timeout(&sentinel_addr, Duration::from_secs(1)).is_ok());
        assert!(first.join(LOCK_NAME).is_file());
        unaffected.finish();
    }

    #[test]
    fn uncertain_cleanup_holds_lock_after_owner_drop_until_process_exit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join(APP_ID);
        fs::create_dir(&app).unwrap();
        let owner = LockSubprocess::start(&app, "quarantine", HELD);
        LockSubprocess::start(&app, "contend", BUSY).finish();
        owner.finish();
        LockSubprocess::start(&app, "retry", HELD).finish();
    }
}
