//! Dormant Unix native-to-Node seam. An installed launch is limited to the
//! fixed staged role. This does not register a launcher, mint a sealed
//! first-run proof, or provide a path through the production gate.

use crate::profile_lock::ProfileLease;
use learnharness_runtime_resources::OwnedFirstRunResources;
use rustix::fs::{fcntl_getfl, fcntl_setfl, open, Mode, OFlags};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    net::Shutdown,
    os::{
        fd::AsFd,
        unix::{fs::MetadataExt, net::UnixStream},
    },
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

const VERSION: u8 = 1;
const PROFILE_LIMIT: usize = 4096;
const REPLY_LIMIT: usize = 128;
const ROUND: Duration = Duration::from_secs(12);
const CLEANUP: Duration = Duration::from_secs(2);
#[cfg(test)]
const NODE_FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/fixtures/first-run-control.mjs"
);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Intent {
    Inspect,
    ExplicitSkip,
}

impl Intent {
    fn request(self) -> &'static [u8] {
        match self {
            Self::Inspect => b"{\"version\":1,\"op\":\"inspect\"}\n",
            Self::ExplicitSkip => b"{\"version\":1,\"op\":\"skip\"}\n",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Receipt {
    Undecided,
    Imported,
    Skipped,
    SkipCommitted,
    SkipAlreadySaved,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Failure {
    ProfileUnverified,
    ProfileResourceOverlap,
    StagedResourcesUnverified,
    WorkerUnavailable,
    WorkerFailed,
    ControlInvalid,
    Deadline,
    NoReceipt,
    InspectRequired,
    LeaseDenied,
    ChoiceConflict,
    StateUnavailable,
    CleanupUnconfirmed,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Observation {
    Continue,
    DenyGrant,
    #[cfg(test)]
    CloseOwnerChannel,
}

struct AnchoredProfile {
    named: PathBuf,
    // Holding the opened directory prevents inode reuse while the same
    // lexical path is examined by multiple callbacks.
    _directory: File,
    identity: (u64, u64),
}

fn identity(metadata: &fs::Metadata) -> (u64, u64) {
    (metadata.dev(), metadata.ino())
}

impl AnchoredProfile {
    fn capture(lease: &ProfileLease) -> Result<Self, Failure> {
        let named = lease
            .existing_profile()
            .map_err(|_| Failure::ProfileUnverified)?;
        if named.canonicalize().ok().as_ref() != Some(&named) {
            return Err(Failure::ProfileUnverified);
        }
        let dir = open(
            &named,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map(File::from)
        .map_err(|_| Failure::ProfileUnverified)?;
        let anchor = Self {
            named,
            identity: identity(&dir.metadata().map_err(|_| Failure::ProfileUnverified)?),
            _directory: dir,
        };
        if !anchor.still_bound(lease) || anchor.encoded().is_none() {
            return Err(Failure::ProfileUnverified);
        }
        Ok(anchor)
    }

    fn still_bound(&self, lease: &ProfileLease) -> bool {
        lease
            .existing_profile()
            .is_ok_and(|path| path == self.named)
            && fs::symlink_metadata(&self.named)
                .is_ok_and(|entry| entry.is_dir() && identity(&entry) == self.identity)
    }

    fn encoded(&self) -> Option<&[u8]> {
        let bytes = self.named.to_str()?.as_bytes();
        (0 < bytes.len() && bytes.len() <= PROFILE_LIMIT).then_some(bytes)
    }
}

enum WorkerSource<'a> {
    Installed(&'a OwnedFirstRunResources),
    #[cfg(test)]
    Fixture(&'a Path),
}

impl WorkerSource<'_> {
    fn command(&self, profile: &Path) -> Result<Command, Failure> {
        match self {
            Self::Installed(resources) => {
                let paths = resources
                    .checked_paths()
                    .map_err(|_| Failure::StagedResourcesUnverified)?;
                if paths.resource_root().starts_with(profile)
                    || profile.starts_with(paths.resource_root())
                {
                    return Err(Failure::ProfileResourceOverlap);
                }
                let mut command = Command::new(paths.node());
                command.arg(paths.worker()).current_dir(paths.role_dir());
                Ok(command)
            }
            #[cfg(test)]
            Self::Fixture(node) if node.is_absolute() => {
                let mut command = Command::new(node);
                command.arg(NODE_FIXTURE);
                Ok(command)
            }
            #[cfg(test)]
            Self::Fixture(_) => Err(Failure::WorkerUnavailable),
        }
    }

    fn revalidate(&self) -> Result<(), Failure> {
        match self {
            Self::Installed(resources) => resources
                .revalidate()
                .map_err(|_| Failure::StagedResourcesUnverified),
            #[cfg(test)]
            Self::Fixture(_) => Ok(()),
        }
    }
}

/// Installed worker owner, with no public producer of a trusted choice.
/// Binding it does not run anything; the production-visible operation only
/// inspects, and the installed shell has no caller while preflight is sealed.
pub(super) struct StagedFirstRunOwner {
    installed: OwnedFirstRunResources,
    transport: FirstRunOwner,
}

impl StagedFirstRunOwner {
    pub(super) fn bind(
        lease: ProfileLease,
        installed: OwnedFirstRunResources,
    ) -> Result<Self, (Failure, ProfileLease)> {
        let profile = match AnchoredProfile::capture(&lease) {
            Ok(profile) => profile,
            Err(error) => return Err((error, lease)),
        };
        // Recheck before accepting the lease; this creates no process.
        if let Err(error) = WorkerSource::Installed(&installed).command(&profile.named) {
            return Err((error, lease));
        }
        Ok(Self {
            installed,
            transport: FirstRunOwner::with_profile(lease, profile),
        })
    }

    pub(super) fn inspect(&mut self) -> Result<Receipt, Failure> {
        self.transport.perform_round(
            WorkerSource::Installed(&self.installed),
            Intent::Inspect,
            |_| Observation::Continue,
        )
    }
}

/// Holds one real, move-only kernel lock through every worker and recovery
/// inspection. A fresh owner is never minted by this protocol.
struct FirstRunOwner {
    lease: Option<ProfileLease>,
    profile: AnchoredProfile,
    inspected: bool,
    inspect_only: bool,
    cleanup_unconfirmed: bool,
}

impl FirstRunOwner {
    #[cfg(test)]
    fn new(lease: ProfileLease) -> Result<Self, Failure> {
        let profile = AnchoredProfile::capture(&lease)?;
        Ok(Self::with_profile(lease, profile))
    }

    fn with_profile(lease: ProfileLease, profile: AnchoredProfile) -> Self {
        Self {
            lease: Some(lease),
            profile,
            inspected: false,
            inspect_only: false,
            cleanup_unconfirmed: false,
        }
    }

    #[cfg(test)]
    fn round(
        &mut self,
        trusted_test_node: &Path,
        intent: Intent,
        observe: impl FnMut(u8) -> Observation,
    ) -> Result<Receipt, Failure> {
        self.perform_round(WorkerSource::Fixture(trusted_test_node), intent, observe)
    }

    fn perform_round(
        &mut self,
        source: WorkerSource<'_>,
        intent: Intent,
        observe: impl FnMut(u8) -> Observation,
    ) -> Result<Receipt, Failure> {
        if self.cleanup_unconfirmed {
            return Err(Failure::CleanupUnconfirmed);
        }
        if intent == Intent::ExplicitSkip && (!self.inspected || self.inspect_only) {
            return Err(Failure::InspectRequired);
        }
        let result = self.run_owned(source, intent, observe);
        if self.cleanup_unconfirmed {
            return Err(Failure::CleanupUnconfirmed);
        }
        if intent == Intent::Inspect && result.is_ok() {
            self.inspected = true;
        }
        if intent == Intent::ExplicitSkip && result.is_err() {
            // Any missed or untrusted skip acknowledgement is not authority
            // to retry. This owner can only inspect from now on.
            self.inspect_only = true;
        }
        result
    }

    fn run_owned(
        &mut self,
        source: WorkerSource<'_>,
        intent: Intent,
        mut observe: impl FnMut(u8) -> Observation,
    ) -> Result<Receipt, Failure> {
        let lease = self.lease.as_ref().ok_or(Failure::CleanupUnconfirmed)?;
        if !self.profile.still_bound(lease) {
            return Err(Failure::ProfileUnverified);
        }
        let mut command = source.command(&self.profile.named)?;
        let (mut owner, worker) = UnixStream::pair().map_err(|_| Failure::WorkerUnavailable)?;
        // The command is assembled only from the validated fixed stage (or
        // the original compile-time test fixture). No inherited Node loader,
        // user argv or environment, or profile path in argv or stdin.
        let created = command
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(File::from(std::os::fd::OwnedFd::from(worker))))
            .spawn()
            .map_err(|_| Failure::WorkerUnavailable)?;
        // Command retains the Stdio configuration after spawn. In
        // particular, drop the parent's copy of the worker's socket end
        // immediately or the private peer cannot reach physical EOF.
        drop(command);
        let mut child = OwnedChild {
            child: created,
            confirmed: false,
            cleanup_unconfirmed: &mut self.cleanup_unconfirmed,
        };
        let deadline = Instant::now() + ROUND;
        let mut invalid_staged_resource = false;
        let relay = (|| {
            let mut input = child.child.stdin.take().ok_or(Failure::WorkerUnavailable)?;
            input
                .write_all(intent.request())
                .map_err(|_| Failure::WorkerFailed)?;
            drop(input); // Physical EOF; the owner channel stays independent.
            serve_checks(
                &mut owner,
                lease,
                &self.profile,
                deadline,
                &mut |checkpoint| {
                    let observation = observe(checkpoint);
                    // Revalidate before granting the profile path or a later
                    // commit checkpoint. Send a denial, rather than killing the
                    // worker, so its bounded rollback remains cooperative.
                    invalid_staged_resource |= source.revalidate().is_err();
                    if invalid_staged_resource {
                        Observation::DenyGrant
                    } else {
                        observation
                    }
                },
            )
        })();
        let _ = owner.shutdown(Shutdown::Both);
        drop(owner);

        if relay.is_err() {
            let _ = child.child.kill();
        }
        let status = child.wait(deadline)?;
        // Child reaping does not prove stdout has no other writer. Require
        // bounded, physical EOF even after abort, or quarantine this lease.
        let reply = child
            .child
            .stdout
            .take()
            .ok_or(Failure::WorkerUnavailable)
            .and_then(|stdout| read_reply(stdout, deadline));
        if reply.is_err() {
            *child.cleanup_unconfirmed = true;
        }
        let bytes = reply?;
        let checks = relay?;
        if !status.success() {
            return Err(Failure::WorkerFailed);
        }
        if invalid_staged_resource {
            return Err(Failure::StagedResourcesUnverified);
        }
        let result = decode_reply(intent, checks, &bytes)?;
        if !self.profile.still_bound(lease) {
            return Err(Failure::ProfileUnverified);
        }
        source.revalidate()?;
        Ok(result)
    }
}

// The real isolated Node fixture may hand off only a verified explicit
// synthetic skip. This adapter is never part of the installed launcher.
#[cfg(test)]
pub(super) fn synthetic_skip_handoff(
    pending: &mut super::lease_handoff::PendingHandoff,
    node: &Path,
    mut checkpoint: impl FnMut(u8) -> bool,
) -> Result<super::lease_handoff::ConfirmedHandoff, crate::ShellError> {
    use super::{lease_handoff::SyntheticReceipt, ShellError};
    let lease = pending.move_to_fixture_worker()?;
    let profile = match AnchoredProfile::capture(&lease) {
        Ok(profile) => profile,
        Err(_) => {
            pending.returned_by_fixture_worker(lease, false);
            return Err(ShellError::IndependentProfileUnavailable);
        }
    };
    if !pending.same_fixture_worker_profile(&lease, &profile.named, profile.identity) {
        pending.returned_by_fixture_worker(lease, false);
        return Err(ShellError::IndependentProfileUnavailable);
    }
    let mut owner = FirstRunOwner {
        lease: Some(lease),
        profile,
        inspected: false,
        inspect_only: false,
        cleanup_unconfirmed: false,
    };
    let receipt = match owner.round(node, Intent::Inspect, |_| Observation::Continue) {
        Ok(Receipt::Undecided) => owner.round(node, Intent::ExplicitSkip, |sequence| {
            if checkpoint(sequence) {
                Observation::Continue
            } else {
                Observation::CloseOwnerChannel
            }
        }),
        _ => Err(Failure::InspectRequired),
    };
    let Some(lease) = owner.lease.take() else {
        return Err(ShellError::ProfileCleanupUnconfirmed);
    };
    pending.returned_by_fixture_worker(lease, owner.cleanup_unconfirmed);
    pending.accept_synthetic_receipt(match receipt {
        Ok(Receipt::SkipCommitted) => SyntheticReceipt::VerifiedSkip,
        _ => SyntheticReceipt::MissingOrInvalid,
    })
}

impl Drop for FirstRunOwner {
    fn drop(&mut self) {
        if self.cleanup_unconfirmed {
            // No release to a competing owner until the OS closes this
            // process. The installed-runtime cleanup policy is separate.
            if let Some(lease) = self.lease.take() {
                std::mem::forget(lease);
            }
        }
    }
}

struct OwnedChild<'a> {
    child: Child,
    confirmed: bool,
    cleanup_unconfirmed: &'a mut bool,
}

impl OwnedChild<'_> {
    fn wait(&mut self, deadline: Instant) -> Result<ExitStatus, Failure> {
        let status = wait_until(&mut self.child, deadline)?;
        self.confirmed = true;
        Ok(status)
    }
}

impl Drop for OwnedChild<'_> {
    fn drop(&mut self) {
        // Includes unwinding from an assertion in the test observer. Never
        // drop the owning lease while the direct child may still be live.
        if !self.confirmed {
            let _ = self.child.kill();
            if self.wait(Instant::now() + CLEANUP).is_err() {
                *self.cleanup_unconfirmed = true;
            }
        }
    }
}

#[derive(Default)]
struct Checks {
    count: u8,
    denied: bool,
    finished: bool,
}

fn serve_checks(
    stream: &mut UnixStream,
    lease: &ProfileLease,
    profile: &AnchoredProfile,
    deadline: Instant,
    observe: &mut impl FnMut(u8) -> Observation,
) -> Result<Checks, Failure> {
    let mut checks = Checks::default();
    loop {
        let Some(version) = read_byte(stream, deadline)? else {
            return Ok(checks);
        };
        let number = read_byte(stream, deadline)?.ok_or(Failure::ControlInvalid)?;
        if version != VERSION {
            return Err(Failure::ControlInvalid);
        }
        if number == 0 {
            // The explicit terminal releases the peer's inherited fd;
            // half-close and require EOF so trailing diagnostics/frames
            // cannot hide behind an otherwise valid terminal prefix.
            stream.shutdown(Shutdown::Write).map_err(io_failure)?;
            if read_byte(stream, deadline)?.is_some() {
                return Err(Failure::ControlInvalid);
            }
            checks.finished = true;
            return Ok(checks);
        }
        if number != checks.count + 1 || number > 4 {
            return Err(Failure::ControlInvalid);
        }
        checks.count = number;
        let observation = observe(number);
        #[cfg(test)]
        if observation == Observation::CloseOwnerChannel {
            // The caller closes the independent owner channel, still
            // holding the real lock while waiting for the Node child.
            return Ok(Checks {
                denied: true,
                ..checks
            });
        }
        checks.denied |= observation == Observation::DenyGrant || !profile.still_bound(lease);
        let path = if number == 1 && !checks.denied {
            profile.encoded().ok_or(Failure::ProfileUnverified)?
        } else {
            &[]
        };
        let length = (path.len() as u16).to_be_bytes();
        send(
            stream,
            &[
                VERSION,
                number,
                u8::from(!checks.denied),
                length[0],
                length[1],
            ],
            deadline,
        )?;
        send(stream, path, deadline)?;
    }
}

fn io_failure(error: io::Error) -> Failure {
    match error.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => Failure::Deadline,
        _ => Failure::ControlInvalid,
    }
}

fn remaining(until: Instant) -> Result<Duration, Failure> {
    let time = until.saturating_duration_since(Instant::now());
    if time.is_zero() {
        Err(Failure::Deadline)
    } else {
        Ok(time)
    }
}

fn read_byte(stream: &mut UnixStream, until: Instant) -> Result<Option<u8>, Failure> {
    loop {
        let mut byte = [0_u8];
        stream
            .set_read_timeout(Some(remaining(until)?))
            .map_err(io_failure)?;
        match stream.read(&mut byte) {
            Ok(0) => return Ok(None),
            Ok(_) => return Ok(Some(byte[0])),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(io_failure(error)),
        }
    }
}

fn send(stream: &mut UnixStream, mut bytes: &[u8], until: Instant) -> Result<(), Failure> {
    while !bytes.is_empty() {
        stream
            .set_write_timeout(Some(remaining(until)?))
            .map_err(io_failure)?;
        match stream.write(bytes) {
            Ok(0) => return Err(Failure::ControlInvalid),
            Ok(n) => bytes = &bytes[n..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(io_failure(error)),
        }
    }
    Ok(())
}

fn read_reply(mut pipe: impl Read + AsFd, deadline: Instant) -> Result<Vec<u8>, Failure> {
    let flags = fcntl_getfl(&pipe).map_err(|_| Failure::WorkerFailed)?;
    fcntl_setfl(&pipe, flags | OFlags::NONBLOCK).map_err(|_| Failure::WorkerFailed)?;
    let mut bytes = [0; REPLY_LIMIT + 1];
    let mut filled = 0;
    loop {
        let time_left = remaining(deadline)?;
        match pipe.read(&mut bytes[filled..]) {
            Ok(0) => return Ok(bytes[..filled].to_vec()),
            Ok(n) => {
                filled += n;
                if filled == bytes.len() {
                    // Without observing EOF, never assume this malformed
                    // response also proves cleanup.
                    return Err(Failure::ControlInvalid);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(time_left.min(Duration::from_millis(5)));
            }
            Err(_) => return Err(Failure::WorkerFailed),
        }
    }
}

fn wait_until(child: &mut Child, deadline: Instant) -> Result<ExitStatus, Failure> {
    loop {
        if let Some(status) = child.try_wait().map_err(|_| Failure::WorkerFailed)? {
            return Ok(status);
        }
        thread::sleep(remaining(deadline)?.min(Duration::from_millis(5)));
    }
}

fn decode_reply(intent: Intent, checks: Checks, reply: &[u8]) -> Result<Receipt, Failure> {
    if reply.is_empty() {
        return Err(Failure::NoReceipt);
    }
    if !checks.finished {
        return Err(Failure::ControlInvalid);
    }
    match reply {
        b"{\"version\":1,\"op\":\"error\",\"code\":\"lease-unavailable\"}\n" if checks.denied => {
            return Err(Failure::LeaseDenied)
        }
        b"{\"version\":1,\"op\":\"error\",\"code\":\"choice-conflict\"}\n"
            if !checks.denied && checks.count == 3 && intent == Intent::ExplicitSkip =>
        {
            return Err(Failure::ChoiceConflict)
        }
        b"{\"version\":1,\"op\":\"error\",\"code\":\"state-unavailable\"}\n" => {
            return Err(Failure::StateUnavailable)
        }
        _ => {}
    }
    if checks.denied {
        return Err(Failure::ControlInvalid);
    }
    match (intent, checks.count, reply) {
        (Intent::Inspect, 2, b"{\"version\":1,\"op\":\"state\",\"state\":\"undecided\"}\n") => {
            Ok(Receipt::Undecided)
        }
        (Intent::Inspect, 2, b"{\"version\":1,\"op\":\"state\",\"state\":\"imported\"}\n") => {
            Ok(Receipt::Imported)
        }
        (Intent::Inspect, 2, b"{\"version\":1,\"op\":\"state\",\"state\":\"skipped\"}\n") => {
            Ok(Receipt::Skipped)
        }
        (Intent::ExplicitSkip, 4, b"{\"version\":1,\"op\":\"skipped\",\"changed\":true}\n") => {
            Ok(Receipt::SkipCommitted)
        }
        (Intent::ExplicitSkip, 3, b"{\"version\":1,\"op\":\"skipped\",\"changed\":false}\n") => {
            Ok(Receipt::SkipAlreadySaved)
        }
        _ => Err(Failure::ControlInvalid),
    }
}

#[cfg(test)]
#[path = "owned_first_run_tests.rs"]
mod owned_tests;
#[cfg(test)]
#[path = "first_run_control_tests.rs"]
mod tests;
