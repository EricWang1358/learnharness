#![forbid(unsafe_code)]

//! Desktop-shell client for the installed Node service bridge's private v1 pipes.
//!
//! The trusted shell supplies an already chosen private fork profile and secret.
//! This crate never selects or copies a profile, accepts user argv, or manages
//! application windows. The fixed bridge launches in a Windows Job Object or
//! a private Unix process group (Linux/macOS) managed only by this caller.
//! Unix groups cover descendants which stay in the group, not processes that
//! change groups or an abrupt death of the Rust owner itself.

mod native_entry;
mod process_tree;

use learnharness_runtime_resources::RuntimeResources;
pub use native_entry::{DshEntryRefusal, NativeDshEntry};
use native_entry::{LaunchToken, NativeEntryBroker, RequestId};
use process_tree::{ProcessTree, FORCE_REAP_WAIT};
use serde::{Deserialize, Serialize};
use std::error::Error;
use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::num::NonZeroU16;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TryRecvError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const VERSION: u8 = 1;
const FRAME_LIMIT: usize = 8192;
const STOP: &[u8] = b"{\"version\":1,\"op\":\"stop\"}\n";
/// Cooperative STOP/EOF budget: the packaged bridge allows 2s after TERM
/// and 2s after KILL to observe Next's exit. Keep a small margin for frame
/// delivery and bridge self-exit before forcibly reaping the direct child.
pub const BRIDGE_SHUTDOWN_GRACE: Duration = Duration::from_millis(4_500);

/// An already generated secret, supplied only by the trusted desktop shell.
/// Deliberately not Debug or Display. Only the start frame carries the value.
pub struct DesktopApiSecret<'a>(&'a str);

impl<'a> DesktopApiSecret<'a> {
    pub fn new(value: &'a str) -> Result<Self, ProcessError> {
        if value.len() != 64
            || !value
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(ProcessError::InvalidSecret);
        }
        Ok(Self(value))
    }
}

pub struct StartConfig<'a> {
    pub profile_dir: &'a Path,
    pub desktop_api_secret: DesktopApiSecret<'a>,
    pub port: NonZeroU16,
    pub readiness_timeout: Duration,
    /// Deadline to receive a clean STOP. The normal desktop caller should use
    /// at least `BRIDGE_SHUTDOWN_GRACE`; a shorter deadline returns an error
    /// but does not shorten the subsequent bounded cleanup.
    pub shutdown_timeout: Duration,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BridgeFailure {
    InvalidFrame,
    InvalidLayout,
    StartupFailed,
    StartupTimeout,
    ReadinessMismatch,
    ServiceLost,
    CleanupFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProcessError {
    InvalidSecret,
    InvalidProfile,
    InvalidLayout,
    InvalidTimeout,
    LaunchFailed { os_code: Option<i32> },
    ContainmentFailed,
    ControlSetupFailed,
    ControlReadFailed,
    ControlWriteFailed,
    ControlClosed,
    InvalidFrame,
    UnexpectedFrame,
    ReadinessMismatch,
    StartupTimedOut,
    InvalidDshRequestId,
    DshEntryTimedOut,
    DshEntryRefused(DshEntryRefusal),
    ShutdownTimedOut,
    UncleanExit,
    CleanupFailed,
    BridgeFailed(BridgeFailure),
}

impl fmt::Display for ProcessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::InvalidSecret => "invalid desktop service secret",
            Self::InvalidProfile => "the private desktop profile is unavailable",
            Self::InvalidLayout => "the packaged desktop bridge is unavailable",
            Self::InvalidTimeout => "invalid desktop bridge timeout",
            Self::LaunchFailed {
                os_code: Some(code),
            } => {
                return write!(
                    f,
                    "could not start the packaged desktop bridge (OS error {code})"
                )
            }
            Self::LaunchFailed { os_code: None } => "could not start the packaged desktop bridge",
            Self::ContainmentFailed => "could not isolate the packaged desktop bridge process tree",
            Self::ControlSetupFailed => "could not open the desktop bridge control pipes",
            Self::ControlReadFailed => "could not read the desktop bridge status",
            Self::ControlWriteFailed => "could not send the desktop bridge command",
            Self::ControlClosed => "the desktop bridge control pipe closed",
            Self::InvalidFrame => "invalid desktop bridge control frame",
            Self::UnexpectedFrame => "unexpected desktop bridge control frame",
            Self::ReadinessMismatch => "the desktop bridge reported different loopback readiness",
            Self::StartupTimedOut => "the desktop bridge did not become ready in time",
            Self::InvalidDshRequestId => "invalid native DSH request identifier",
            Self::DshEntryTimedOut => "the native DSH handoff did not arrive in time",
            Self::DshEntryRefused(code) => {
                return write!(f, "native DSH handoff refused: {code:?}")
            }
            Self::ShutdownTimedOut => "the desktop bridge did not stop cleanly in time",
            Self::UncleanExit => "the desktop bridge exited unsuccessfully",
            Self::CleanupFailed => "could not confirm cleanup of the owned desktop bridge",
            Self::BridgeFailed(code) => return write!(f, "desktop bridge failed: {code:?}"),
        };
        f.write_str(message)
    }
}

impl Error for ProcessError {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartFrame<'a> {
    version: u8,
    op: &'static str,
    port: u16,
    profile_dir: &'a str,
    desktop_api_secret: &'a str,
}

#[derive(Serialize)]
struct DshOpenFrame<'a> {
    version: u8,
    op: &'static str,
    id: &'a str,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Frame {
    Ready {
        version: u8,
        host: String,
        port: u16,
    },
    Stopped {
        version: u8,
    },
    Error {
        version: u8,
        code: BridgeFailure,
    },
    #[serde(rename = "dsh-entry")]
    DshEntry {
        version: u8,
        id: RequestId,
        port: NonZeroU16,
        #[serde(rename = "launchToken")]
        launch_token: LaunchToken,
    },
    #[serde(rename = "dsh-error")]
    DshError {
        version: u8,
        id: RequestId,
        code: DshEntryRefusal,
    },
    #[serde(rename = "dsh-closed")]
    DshClosed {
        version: u8,
        id: RequestId,
    },
}

pub struct RuntimeProcess {
    bridge: Bridge,
    address: SocketAddrV4,
    shutdown_timeout: Duration,
}

impl RuntimeProcess {
    pub fn start(
        resources: &RuntimeResources,
        config: StartConfig<'_>,
    ) -> Result<Self, ProcessError> {
        let resources = RuntimeResources::resolve(resources.resource_root())
            .map_err(|_| ProcessError::InvalidLayout)?;
        let bridge_path = packaged_bridge_path(&resources)?;
        let profile = private_profile(config.profile_dir, resources.resource_root())?;
        let profile = profile.to_str().ok_or(ProcessError::InvalidProfile)?;
        let mut frame = serde_json::to_vec(&StartFrame {
            version: VERSION,
            op: "start",
            port: config.port.get(),
            profile_dir: profile,
            desktop_api_secret: config.desktop_api_secret.0,
        })
        .map_err(|_| ProcessError::InvalidFrame)?;
        if frame.len() > FRAME_LIMIT {
            return Err(ProcessError::InvalidFrame);
        }
        frame.push(b'\n');

        deadline(config.shutdown_timeout)?;
        let ready_deadline = deadline(config.readiness_timeout)?;
        let mut bridge = Bridge::spawn(&resources, &bridge_path)?;
        let address = match bridge.start(frame, config.port, ready_deadline) {
            Ok(address) => address,
            Err(error) => return Err(bridge.cleanup_error(error)),
        };
        if let Err(error) = bridge.native_entry.enable(config.port) {
            return Err(bridge.cleanup_error(error));
        }
        Ok(Self {
            bridge,
            address,
            shutdown_timeout: config.shutdown_timeout,
        })
    }

    pub fn address(&self) -> SocketAddrV4 {
        self.address
    }

    /// Request one native handoff on this running bridge. The trusted caller
    /// supplies a fresh cryptographically random 128-bit identifier encoded
    /// as 32 lowercase hex digits. Never expose this method to a webview
    /// command. No HTTP, browser login or navigation is performed here.
    pub fn request_native_dsh_entry(
        &mut self,
        request_id: &str,
        timeout: Duration,
    ) -> Result<NativeDshEntry, ProcessError> {
        let id = RequestId::parse(request_id)?;
        let limit = deadline(timeout)?;
        match self.bridge.open_dsh(id, request_id, limit) {
            Err(
                error @ (ProcessError::ControlClosed
                | ProcessError::ControlReadFailed
                | ProcessError::ControlWriteFailed
                | ProcessError::InvalidFrame
                | ProcessError::UnexpectedFrame
                | ProcessError::BridgeFailed(_)),
            ) => Err(self.bridge.cleanup_error(error)),
            result => result,
        }
    }

    /// Confirm both the STOP acknowledgment and the bridge's successful
    /// exit. Cleanup is limited to the scope of this one bridge launch.
    pub fn stop(mut self) -> Result<(), ProcessError> {
        let limit = deadline(self.shutdown_timeout)?;
        match self.bridge.stop(limit) {
            Ok(()) => Ok(()),
            Err(error) => Err(self.bridge.cleanup_error(error)),
        }
    }
}

fn private_profile(profile: &Path, resources: &Path) -> Result<PathBuf, ProcessError> {
    if !profile.is_absolute()
        || !profile
            .to_str()
            .is_some_and(|p| !p.bytes().any(|b| b.is_ascii_control()))
    {
        return Err(ProcessError::InvalidProfile);
    }
    #[cfg(windows)]
    if windows_drive_path(profile).is_none() {
        return Err(ProcessError::InvalidProfile);
    }
    let path = fs::canonicalize(profile).map_err(|_| ProcessError::InvalidProfile)?;
    if !same_path(profile, &path)
        || !path.is_dir()
        || path.parent().is_none()
        || path.starts_with(resources)
        || resources.starts_with(&path)
        || profile.ancestors().any(|ancestor| {
            fs::symlink_metadata(ancestor).map_or(true, |metadata| is_redirect(&metadata))
        })
    {
        return Err(ProcessError::InvalidProfile);
    }
    for (name, directory) in [("data", true), ("auth.json", false)] {
        match fs::symlink_metadata(path.join(name)) {
            Ok(metadata) => {
                let expected = if directory {
                    metadata.is_dir()
                } else {
                    metadata.is_file()
                };
                if !expected || is_redirect(&metadata) || (!directory && linked_auth(&metadata)) {
                    return Err(ProcessError::InvalidProfile);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(ProcessError::InvalidProfile),
        }
    }
    Ok(path)
}

fn is_redirect(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    false
}

#[cfg(unix)]
fn linked_auth(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    metadata.nlink() > 1
}

#[cfg(not(unix))]
fn linked_auth(_metadata: &fs::Metadata) -> bool {
    // The Node bridge additionally rejects multi-link auth on Windows.
    false
}

#[cfg(windows)]
fn windows_drive_path(path: &Path) -> Option<&str> {
    let name = path.to_str()?;
    let name = name.strip_prefix(r"\\?\").unwrap_or(name);
    match name.as_bytes() {
        [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic() => Some(name),
        _ => None,
    }
}

fn same_path(expected: &Path, actual: &Path) -> bool {
    #[cfg(windows)]
    {
        windows_drive_path(expected)
            .zip(windows_drive_path(actual))
            .is_some_and(|(expected, actual)| expected.eq_ignore_ascii_case(actual))
    }
    #[cfg(not(windows))]
    {
        expected == actual
    }
}

fn packaged_bridge_path(resources: &RuntimeResources) -> Result<PathBuf, ProcessError> {
    let root = resources.resource_root();
    let expected = root.join("server/tauri-service-bridge.cjs");
    let server = expected.parent().ok_or(ProcessError::InvalidLayout)?;
    let canonical_server = fs::canonicalize(server).map_err(|_| ProcessError::InvalidLayout)?;
    let bridge = fs::canonicalize(&expected).map_err(|_| ProcessError::InvalidLayout)?;
    if !same_path(server, &canonical_server) || !same_path(&expected, &bridge) || !bridge.is_file()
    {
        return Err(ProcessError::InvalidLayout);
    }
    // This is an execution boundary: the data-only resolver also supports
    // in-root links, but a launch must agree with Node's fixed no-link layout.
    let node = if cfg!(windows) {
        "server/dsh/node.exe"
    } else {
        "server/dsh/node"
    };
    for (path, relative) in [
        (resources.standalone_dir(), "server/standalone"),
        (resources.server_entry(), "server/standalone/server.js"),
        (resources.dsh_dir(), "server/dsh"),
        (resources.node(), node),
        (resources.worker(), "server/dsh/worker.ts"),
        (resources.node_license(), "server/dsh/LICENSE-node"),
        (resources.node_modules(), "server/dsh/node_modules"),
    ] {
        if !same_path(&root.join(relative), path) {
            return Err(ProcessError::InvalidLayout);
        }
    }
    Ok(bridge)
}

fn configure_environment(command: &mut Command) {
    // Match the packaged bridge's necessary OS, locale and runtime paths,
    // not its optional provider, proxy or DSH configuration variables. A
    // future owner-authorized route can supply those explicitly if needed.
    const COMMON: &[&str] = &["PATH", "LANG", "TEMP", "TMP", "TMPDIR"];
    #[cfg(unix)]
    const PLATFORM: &[&str] = &["HOME"];
    #[cfg(windows)]
    const PLATFORM: &[&str] = &[
        "USERPROFILE",
        "SystemRoot",
        "WINDIR",
        "APPDATA",
        "LOCALAPPDATA",
    ];
    #[cfg(not(any(unix, windows)))]
    const PLATFORM: &[&str] = &[];

    command.env_clear();
    for name in COMMON.iter().chain(PLATFORM) {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
}

struct Bridge {
    tree: Option<ProcessTree>,
    commands: Option<SyncSender<Vec<u8>>>,
    events: Receiver<Result<Frame, ProcessError>>,
    native_entry: Arc<NativeEntryBroker>,
}

impl Bridge {
    fn spawn(resources: &RuntimeResources, path: &Path) -> Result<Self, ProcessError> {
        let mut command = Command::new(resources.node());
        command
            .arg(path)
            .current_dir(resources.resource_root())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        configure_environment(&mut command);
        let tree = ProcessTree::spawn(&mut command)?;
        let (commands, command_rx) = mpsc::sync_channel::<Vec<u8>>(1);
        let (event_tx, events) = mpsc::sync_channel(2);
        let mut bridge = Self {
            tree: Some(tree),
            commands: Some(commands),
            events,
            native_entry: Arc::new(NativeEntryBroker::default()),
        };
        let (mut stdin, stdout) = bridge
            .tree
            .as_mut()
            .ok_or(ProcessError::ControlSetupFailed)?
            .take_pipes()?;
        let write_errors = event_tx.clone();
        let native_writer = Arc::clone(&bridge.native_entry);
        thread::Builder::new()
            .spawn(move || {
                while let Ok(frame) = command_rx.recv() {
                    if stdin.write_all(&frame).is_err() {
                        native_writer.fail(ProcessError::ControlWriteFailed);
                        let _ = write_errors.try_send(Err(ProcessError::ControlWriteFailed));
                        break;
                    }
                }
            })
            .map_err(|_| ProcessError::ControlSetupFailed)?;
        let native_reader = Arc::clone(&bridge.native_entry);
        thread::Builder::new()
            .spawn(move || {
                let mut input = BufReader::new(stdout);
                let mut seen_ready = false;
                loop {
                    // The OS pipe has exactly one reader. Private receipts
                    // are dispatched here, never to the ordinary event queue.
                    let status = match read_frame(&mut input) {
                        Ok(Frame::DshEntry {
                            version,
                            id,
                            port,
                            launch_token,
                        }) => native_reader
                            .accept(version, id, port, launch_token)
                            .map(|()| None),
                        Ok(Frame::DshError { version, id, code }) => {
                            native_reader.refuse(version, id, code).map(|()| None)
                        }
                        Ok(Frame::DshClosed { version, id }) => {
                            native_reader.host_closed(version, id).map(|()| None)
                        }
                        Ok(Frame::Ready { .. }) if seen_ready => Err(ProcessError::UnexpectedFrame),
                        Ok(Frame::Error { version, .. }) if version != VERSION => {
                            Err(ProcessError::InvalidFrame)
                        }
                        Ok(frame) => Ok(Some(frame)),
                        Err(error) => Err(error),
                    };
                    match status {
                        Ok(None) => continue,
                        Ok(Some(frame)) => {
                            match &frame {
                                Frame::Ready { .. } => seen_ready = true,
                                Frame::Stopped { .. } => {
                                    native_reader.fail(ProcessError::ControlClosed)
                                }
                                Frame::Error { code, .. } => {
                                    native_reader.fail(ProcessError::BridgeFailed(*code))
                                }
                                _ => {}
                            }
                            if event_tx.send(Ok(frame)).is_err() {
                                native_reader.fail(ProcessError::ControlClosed);
                                break;
                            }
                        }
                        Err(error) => {
                            native_reader.fail(error);
                            let _ = event_tx.send(Err(error));
                            break;
                        }
                    }
                }
            })
            .map_err(|_| ProcessError::ControlSetupFailed)?;
        Ok(bridge)
    }

    fn send(&self, frame: Vec<u8>) -> Result<(), ProcessError> {
        self.commands
            .as_ref()
            .ok_or(ProcessError::ControlClosed)?
            .try_send(frame)
            .map_err(|_| ProcessError::ControlWriteFailed)
    }

    fn receive(&self, limit: Instant, timeout: ProcessError) -> Result<Frame, ProcessError> {
        match self
            .events
            .recv_timeout(limit.saturating_duration_since(Instant::now()))
        {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => Err(timeout),
            Err(RecvTimeoutError::Disconnected) => Err(ProcessError::ControlClosed),
        }
    }

    fn start(
        &self,
        frame: Vec<u8>,
        requested: NonZeroU16,
        limit: Instant,
    ) -> Result<SocketAddrV4, ProcessError> {
        self.send(frame)?;
        match self.receive(limit, ProcessError::StartupTimedOut)? {
            Frame::Ready {
                version: VERSION,
                host,
                port,
            } => {
                if host != "127.0.0.1" || port != requested.get() {
                    return Err(ProcessError::ReadinessMismatch);
                }
                match self.events.try_recv() {
                    Err(TryRecvError::Empty) => Ok(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)),
                    Ok(Err(error)) => Err(error),
                    Ok(Ok(_)) => Err(ProcessError::UnexpectedFrame),
                    Err(TryRecvError::Disconnected) => Err(ProcessError::ControlClosed),
                }
            }
            Frame::Error {
                version: VERSION,
                code,
            } => Err(ProcessError::BridgeFailed(code)),
            _ => Err(ProcessError::UnexpectedFrame),
        }
    }

    fn open_dsh(
        &self,
        id: RequestId,
        id_text: &str,
        limit: Instant,
    ) -> Result<NativeDshEntry, ProcessError> {
        let mut command = serde_json::to_vec(&DshOpenFrame {
            version: VERSION,
            op: "dsh-open",
            id: id_text,
        })
        .map_err(|_| ProcessError::InvalidFrame)?;
        command.push(b'\n');
        let response = self.native_entry.begin(id, limit)?;
        if let Err(error) = self.send(command) {
            self.native_entry.fail(error);
            return Err(error);
        }
        let result = response.recv_timeout(limit.saturating_duration_since(Instant::now()));
        if Instant::now() >= limit || matches!(result, Err(RecvTimeoutError::Timeout)) {
            self.native_entry.abandon(id);
            return Err(ProcessError::DshEntryTimedOut);
        }
        let entry = result.map_err(|_| ProcessError::ControlClosed)??;
        if !entry.is_live() {
            return Err(ProcessError::DshEntryRefused(DshEntryRefusal::Closed));
        }
        Ok(entry)
    }

    fn stop(&mut self, limit: Instant) -> Result<(), ProcessError> {
        self.native_entry.stop();
        self.send(STOP.to_vec())?;
        match self.receive(limit, ProcessError::ShutdownTimedOut)? {
            Frame::Stopped { version: VERSION } => {}
            Frame::Error {
                version: VERSION,
                code,
            } => return Err(ProcessError::BridgeFailed(code)),
            _ => return Err(ProcessError::UnexpectedFrame),
        }
        // The EOF after STOPPED proves there is no additional control frame.
        match self.receive(limit, ProcessError::ShutdownTimedOut) {
            Err(ProcessError::ControlClosed) => {}
            Err(error) => return Err(error),
            Ok(_) => return Err(ProcessError::UnexpectedFrame),
        }
        let tree = self.tree.as_mut().ok_or(ProcessError::ControlClosed)?;
        let status = tree.wait_for_exit(limit, ProcessError::ShutdownTimedOut)?;
        self.tree.take();
        if !status.success() {
            return Err(ProcessError::UncleanExit);
        }
        Ok(())
    }

    fn cleanup_error(&mut self, cause: ProcessError) -> ProcessError {
        if self.reclaim_tree() {
            cause
        } else {
            ProcessError::CleanupFailed
        }
    }

    fn reclaim_tree(&mut self) -> bool {
        self.native_entry.stop();
        self.commands.take();
        let Some(mut tree) = self.tree.take() else {
            return true;
        };
        // Closing the sender closes the private stdin once the writer drains.
        // Allow a cooperative bridge to clean up before signaling its scope.
        if tree
            .wait_for_exit(
                Instant::now() + BRIDGE_SHUTDOWN_GRACE,
                ProcessError::CleanupFailed,
            )
            .is_ok()
        {
            return true;
        }
        if tree.terminate().is_ok()
            && tree
                .wait_for_exit(
                    Instant::now() + FORCE_REAP_WAIT,
                    ProcessError::CleanupFailed,
                )
                .is_ok()
        {
            return true;
        }
        tree.reap_in_background();
        false
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.reclaim_tree();
    }
}

fn read_frame(input: &mut impl BufRead) -> Result<Frame, ProcessError> {
    let mut bytes = Vec::new();
    let read = input
        .take((FRAME_LIMIT + 2) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| ProcessError::ControlReadFailed)?;
    if read == 0 {
        return Err(ProcessError::ControlClosed);
    }
    if bytes.pop() != Some(b'\n') || bytes.len() > FRAME_LIMIT || bytes.last() == Some(&b'\r') {
        return Err(ProcessError::InvalidFrame);
    }
    let frame = serde_json::from_slice(&bytes).map_err(|_| ProcessError::InvalidFrame);
    bytes.fill(0);
    frame
}

fn deadline(timeout: Duration) -> Result<Instant, ProcessError> {
    if timeout.is_zero() {
        return Err(ProcessError::InvalidTimeout);
    }
    Instant::now()
        .checked_add(timeout)
        .ok_or(ProcessError::InvalidTimeout)
}
