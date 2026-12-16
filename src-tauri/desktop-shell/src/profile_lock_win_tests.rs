//! Opt-in synthetic acceptance test, not a production AppData/DACL check.

use crate::{
    profile_lock::{ProfileLease, LOCK_NAME},
    ShellError, APP_ID, LEARNING_PROFILE_DIR,
};
use learnharness_profile_lock_win32::{Basename, Directory};
use std::{
    fs,
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

type Check<T = ()> = Result<T, &'static str>;

const CHILD: &str = "profile_lock_tests::windows::lease_child";
const ROLE: &str = "LH_LEASE_SYNTHETIC_CHILD";
const PREFIX: &str = "lh-win-lease-";
const RANDOM_SUFFIX: usize = 16;
const HELD: &str = "LH_LEASE_HELD";
const BUSY: &str = "LH_LEASE_BUSY";
const START: u8 = b'L';
const WAIT: Duration = Duration::from_secs(15);
const ORIGINAL: &[u8] = b"synthetic existing lock bytes";
const ACL_SCRIPT: &str = include_str!("../fixtures/verify-windows-profile-lock.ps1");

#[derive(Clone, Copy)]
enum Slot {
    Primary,
    Independent,
}

impl Slot {
    fn name(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Independent => "independent",
        }
    }

    fn under(self, root: &Path) -> PathBuf {
        root.join(self.name()).join(APP_ID)
    }
}

#[test]
#[ignore = "private synthetic child; the native_fixture test starts it"]
fn lease_child() -> Check {
    let role = match std::env::var(ROLE).ok().as_deref() {
        Some("primary") => Slot::Primary,
        Some("independent") => Slot::Independent,
        None => return Ok(()),
        _ => return Err("child_role"),
    };
    // No ambient environment variable supplies a directory. The private
    // parent sets the cwd and opens a pipe before sending this protocol byte.
    let mut input = std::io::stdin().lock();
    let mut start = [0_u8; 1];
    if input.read_exact(&mut start).is_err() || start != [START] {
        return Err("child_handshake");
    }
    let root = std::env::current_dir().map_err(|_| "child_fixture_root")?;
    if !is_fixture_name(&root) {
        return Err("child_fixture_root");
    }
    let slot = role.under(&root);
    let lease = match ProfileLease::acquire(&slot) {
        Ok(lease) => lease,
        Err(ShellError::ProfileInUse) => {
            println!("{BUSY}");
            return Ok(());
        }
        Err(_) => return Err("child_lease_unavailable"),
    };
    if lease.existing_profile() != Ok(slot.join(LEARNING_PROFILE_DIR)) {
        return Err("child_business_slot_unavailable");
    }
    println!("{HELD}");
    std::io::stdout().flush().map_err(|_| "child_witness")?;
    let _ = input.read(&mut [0_u8; 1]);
    drop(lease);
    Ok(())
}

#[test]
#[ignore = "run only in an authorized ordinary-user Windows NTFS test session"]
fn native_fixture() -> Check {
    let temp = std::env::temp_dir();
    let initial = hold_local_chain(&temp)?;
    let fixture = tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(RANDOM_SUFFIX)
        .tempdir_in(&temp)
        .map_err(|_| "fixture_directory_create")?;
    let fixture_root = fixture.path();
    if !is_fixture_name(fixture_root) {
        return Err("fixture_directory_name");
    }
    let anchored_fixture = hold_local_chain(fixture_root)?;
    if initial.len() + 1 != anchored_fixture.len() {
        return Err("fixture_temp_binding");
    }
    for (held, current) in initial.iter().zip(&anchored_fixture) {
        held.confirm_same_directory(current)
            .map_err(|_| "fixture_temp_binding")?;
    }
    // Strict native ambient-inheritance observation. No ACL seeding or
    // policy change is allowed to get past a failed permission gate.
    run_helper(fixture_root, "fresh")?;
    for role in [Slot::Primary, Slot::Independent] {
        fs::create_dir_all(role.under(fixture_root).join(LEARNING_PROFILE_DIR))
            .map_err(|_| "fixture_slot_create")?;
    }
    run_helper(fixture_root, "profiles")?;

    let primary = Slot::Primary.under(fixture_root);
    let independent = Slot::Independent.under(fixture_root);
    let sentinel = primary.join(LOCK_NAME);
    write_new(&sentinel, ORIGINAL)?;

    let normal = participant(fixture_root, Slot::Primary, HELD)?;
    participant(fixture_root, Slot::Primary, BUSY)?.release()?;
    if fs::rename(&sentinel, primary.join("unexpected-rename")).is_ok() {
        return Err("sentinel_renamed_during_lease");
    }
    normal.release()?;
    unchanged(&sentinel)?;

    // A write-sharing conflict is not evidence of a cooperating lock.
    let writer = fs::OpenOptions::new()
        .write(true)
        .open(&sentinel)
        .map_err(|_| "fixture_sharing_probe")?;
    if ProfileLease::acquire(&primary).err() != Some(ShellError::ProfileLockUnavailable) {
        return Err("sharing_error_not_distinct");
    }
    drop(writer);

    let forced = participant(fixture_root, Slot::Primary, HELD)?;
    let unaffected = participant(fixture_root, Slot::Independent, HELD)?;
    forced.force_exit()?;
    let until = Instant::now() + WAIT;
    let reacquired = loop {
        match ProfileLease::acquire(&primary) {
            Ok(lease) => break lease,
            Err(ShellError::ProfileInUse) if Instant::now() < until => {
                thread::sleep(Duration::from_millis(20));
            }
            _ => return Err("forced_exit_no_reacquire"),
        }
    };
    participant(fixture_root, Slot::Independent, BUSY)?.release()?;
    drop(reacquired);
    unaffected.release()?;
    unchanged(&sentinel)?;
    if fs::read(independent.join(LOCK_NAME)).map_err(|_| "fixture_sentinel_read")? != b"" {
        return Err("new_sentinel_not_empty");
    }

    missing_profile_stays_empty(fixture_root)?;
    refuse_links(fixture_root)?;
    drop(anchored_fixture);
    fixture.close().map_err(|_| "fixture_cleanup")?;
    println!("windows_profile_lock_fixture=pass ambient_owner=verified ambient_private_dacl=verified ambient_inheritance=verified");
    Ok(())
}

fn missing_profile_stays_empty(root: &Path) -> Check {
    let app = root.join("no-business").join(APP_ID);
    fs::create_dir_all(&app).map_err(|_| "fixture_slot_create")?;
    let lease = ProfileLease::acquire(&app).map_err(|_| "empty_slot_lease")?;
    if lease.existing_profile() != Err(ShellError::IndependentProfileUnavailable)
        || !absent(&app.join(LEARNING_PROFILE_DIR))
    {
        return Err("missing_business_dir_not_preserved");
    }
    Ok(())
}

fn refuse_links(fixture_root: &Path) -> Check {
    let mismatch = fixture_root.join("sentinel-is-dir").join(APP_ID);
    fs::create_dir_all(mismatch.join(LOCK_NAME)).map_err(|_| "fixture_wrong_type_create")?;
    if ProfileLease::acquire(&mismatch).err() != Some(ShellError::ProfileLockUnavailable) {
        return Err("directory_as_sentinel_not_refused");
    }

    let hard = fixture_root.join("hardlink-case").join(APP_ID);
    fs::create_dir_all(&hard).map_err(|_| "fixture_hardlink_parent")?;
    let outside = fixture_root.join("hardlink-source");
    write_new(&outside, ORIGINAL)?;
    fs::hard_link(&outside, hard.join(LOCK_NAME)).map_err(|_| "fixture_hardlink_create")?;
    let observed = fs::File::open(&outside).map_err(|_| "fixture_hardlink_observe")?;
    observed
        .try_lock()
        .map_err(|_| "fixture_hardlink_observe")?;
    if ProfileLease::acquire(&hard).err() != Some(ShellError::ProfileLockUnavailable) {
        return Err("hardlink_not_refused");
    }
    drop(observed);
    unchanged(&outside)?;

    let target = fixture_root.join("junction-target").join(APP_ID);
    fs::create_dir_all(&target).map_err(|_| "fixture_junction_target")?;
    run_helper(fixture_root, "junction")?;
    let alias = fixture_root.join("junction-entry");
    if ProfileLease::acquire(&alias.join(APP_ID)).err()
        != Some(ShellError::IndependentProfileUnavailable)
        || !absent(&target.join(LOCK_NAME))
    {
        return Err("junction_ancestor_not_refused");
    }

    // Reuse this single actual junction in both fixed leaf positions. All
    // destinations and the junction target belong to this fixture.
    let business_slot = fixture_root.join("junction-business-case").join(APP_ID);
    fs::create_dir_all(&business_slot).map_err(|_| "fixture_slot_create")?;
    let business_link = business_slot.join(LEARNING_PROFILE_DIR);
    fs::rename(alias, &business_link).map_err(|_| "fixture_junction_move")?;
    let lease = ProfileLease::acquire(&business_slot).map_err(|_| "junction_business_lease")?;
    if lease.existing_profile() != Err(ShellError::IndependentProfileUnavailable) {
        return Err("junction_business_not_refused");
    }
    drop(lease);

    let lock_slot = fixture_root.join("junction-sentinel-case").join(APP_ID);
    fs::create_dir_all(&lock_slot).map_err(|_| "fixture_slot_create")?;
    let lock_link = lock_slot.join(LOCK_NAME);
    fs::rename(business_link, &lock_link).map_err(|_| "fixture_junction_move")?;
    let refusal = ProfileLease::acquire(&lock_slot).err();
    // Remove exactly the fixture junction entry, not its contents.
    fs::remove_dir(lock_link).map_err(|_| "fixture_junction_cleanup")?;
    if refusal != Some(ShellError::ProfileLockUnavailable) || !absent(&target.join(LOCK_NAME)) {
        return Err("junction_sentinel_not_refused");
    }
    Ok(())
}

fn absent(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|error| error.kind() == ErrorKind::NotFound)
}

fn hold_local_chain(path: &Path) -> Check<Vec<Directory>> {
    // Do this before creating anything; not even a test file should land in
    // a network share, a reparse target, the drive root, or a relative cwd.
    let wide: Vec<u16> = path.as_os_str().encode_wide().take(32_768).collect();
    if wide.len() >= 32_768 {
        return Err("fixture_temp_not_local");
    }
    let wide = wide.strip_prefix(&[92, 92, 63, 92]).unwrap_or(&wide);
    let [letter, 58, 92, tail @ ..] = wide else {
        return Err("fixture_temp_not_local");
    };
    let tail = tail.strip_suffix(&[92]).unwrap_or(tail);
    let letter = u8::try_from(*letter)
        .ok()
        .filter(u8::is_ascii_alphabetic)
        .ok_or("fixture_temp_not_local")?;
    let names: Vec<_> = tail
        .split(|&u| u == 92)
        .map(Basename::new)
        .collect::<Result<_, _>>()
        .map_err(|_| "fixture_temp_not_local")?;
    let mut held = vec![Directory::open_local_drive(letter).map_err(|_| "fixture_temp_not_local")?];
    for name in &names {
        let parent = held.last().ok_or("fixture_temp_not_local")?;
        held.push(
            parent
                .open_child(name)
                .map_err(|_| "fixture_temp_not_local")?,
        );
    }
    Ok(held)
}

fn is_fixture_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix(PREFIX))
        .is_some_and(|tail| {
            tail.len() == RANDOM_SUFFIX && tail.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

fn write_new(path: &Path, bytes: &[u8]) -> Check {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "fixture_sentinel_create")?;
    file.write_all(bytes).map_err(|_| "fixture_sentinel_write")
}

fn unchanged(path: &Path) -> Check {
    if fs::read(path).map_err(|_| "fixture_sentinel_read")? != ORIGINAL {
        return Err("existing_sentinel_changed");
    }
    Ok(())
}

fn run_helper(root: &Path, phase: &'static str) -> Check {
    let system = PathBuf::from(std::env::var_os("SystemRoot").ok_or("powershell_unavailable")?);
    let tools = system.join(r"System32\WindowsPowerShell\v1.0");
    let modules = tools.join("Modules");
    let _system_tools = hold_local_chain(&modules).map_err(|_| "powershell_unavailable")?;
    let binary = tools.join("powershell.exe");
    let info = fs::symlink_metadata(&binary).map_err(|_| "powershell_unavailable")?;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    if !info.is_file() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("powershell_unavailable");
    }
    let root = root.to_str().ok_or("fixture_directory_name")?;
    let root = root.strip_prefix(r"\\?\").unwrap_or(root);
    let mut process = OwnedChild(
        Command::new(binary)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                ACL_SCRIPT,
            ])
            .current_dir(root)
            .env_clear()
            .env("SystemRoot", system)
            .env("PSModulePath", modules)
            .env("TEMP", root)
            .env("TMP", root)
            .env("LH_LEASE_FIXTURE_ROOT", root)
            .env("LH_LEASE_FIXTURE_PHASE", phase)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "powershell_unavailable")?,
    );
    match process.wait()?.code() {
        Some(0) => Ok(()),
        Some(10) => Err("fixture_not_fixed_ntfs"),
        Some(11) => Err("ambient_owner_unverified"),
        Some(12) => Err("ambient_dacl_unverified"),
        Some(13) => Err("ambient_inheritance_unverified"),
        Some(14) => Err("fixture_not_empty"),
        Some(15) => Err("fixture_junction_create"),
        _ => Err("fixture_helper_failed"),
    }
}

fn participant(root: &Path, slot: Slot, expect: &'static str) -> Check<OwnedChild> {
    let system = std::env::var_os("SystemRoot").ok_or("child_start")?;
    let mut child = OwnedChild(
        Command::new(std::env::current_exe().map_err(|_| "child_start")?)
            .current_dir(root)
            .env_clear()
            .env("SystemRoot", system)
            .env(ROLE, slot.name())
            .args(["--exact", CHILD, "--ignored", "--nocapture"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "child_start")?,
    );
    child
        .0
        .stdin
        .as_mut()
        .ok_or("child_handshake")?
        .write_all(&[START])
        .map_err(|_| "child_handshake")?;
    let pipe = child.0.stdout.take().ok_or("child_witness_pipe")?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut tx = Some(tx);
        for line in BufReader::new(pipe)
            .take(8192)
            .lines()
            .map_while(Result::ok)
        {
            if let Some(witness) = [HELD, BUSY].into_iter().find(|s| line.ends_with(s)) {
                if let Some(tx) = tx.take() {
                    let _ = tx.send(witness);
                }
            }
        }
    });
    if rx.recv_timeout(WAIT) != Ok(expect) {
        return Err(if expect == BUSY {
            "conflicting_instance_not_busy"
        } else {
            "synthetic_owner_not_held"
        });
    }
    Ok(child)
}

struct OwnedChild(Child);
impl OwnedChild {
    fn wait(&mut self) -> Check<ExitStatus> {
        let until = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.0.try_wait().map_err(|_| "fixture_child_wait")? {
                return Ok(status);
            }
            if Instant::now() >= until {
                return Err("fixture_child_timeout");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn release(mut self) -> Check {
        drop(self.0.stdin.take());
        if !self.wait()?.success() {
            return Err("normal_child_exit_failed");
        }
        Ok(())
    }

    fn force_exit(mut self) -> Check {
        self.0.kill().map_err(|_| "fixture_child_kill")?;
        if self.wait()?.success() {
            return Err("forced_child_exit_not_observed");
        }
        Ok(())
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) && self.0.kill().is_ok() {
            let _ = self.0.wait();
        }
    }
}

#[test]
fn windows_refuses_drive_relative_unc_device_and_ambiguous_paths() {
    for candidate in [
        format!(r"C:{APP_ID}"),
        format!(r"\{APP_ID}"),
        format!(r"\\not-contacted.invalid\share\{APP_ID}"),
        format!(r"\\?\UNC\not-contacted.invalid\share\{APP_ID}"),
        format!(r"\\.\C:\{APP_ID}"),
        format!(r"\\?\GLOBALROOT\Device\HarddiskVolume1\{APP_ID}"),
        format!(r"C:\something\\{APP_ID}"),
        format!(r"C:\something\.\{APP_ID}"),
        format!(r"C:\something\..\{APP_ID}"),
        format!(r"C:\something:stream\{APP_ID}"),
        format!(r"C:\LPT¹.log\{APP_ID}"),
        format!(r"C:\something.\{APP_ID}"),
        format!(r"C:\something\{APP_ID}."),
    ] {
        assert_eq!(
            ProfileLease::acquire(Path::new(&candidate)).err(),
            Some(ShellError::IndependentProfileUnavailable)
        );
    }
}
