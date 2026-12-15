//! Private lifetime ownership for the one fixed bridge launch.
//!
//! On Unix the shell must allow this object to reap its own child: no
//! independent waitpid(-1) reaper, SIGCHLD=SIG_IGN or SA_NOCLDWAIT. We keep the
//! unreaped leader as a PID anchor and never signal its group after reaping.

use crate::ProcessError;
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(any(target_os = "linux", target_os = "macos"))]
use rustix::{
    io::Errno,
    process::{kill_process_group, waitid, Pid, Signal, WaitId, WaitIdOptions},
};

const EXIT_POLL: Duration = Duration::from_millis(10);
pub(crate) const FORCE_REAP_WAIT: Duration = Duration::from_secs(1);

pub(crate) struct ProcessTree {
    child: Child,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    group: Option<Pid>,
    #[cfg(windows)]
    job: Option<win32job::Job>,
}

impl ProcessTree {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(crate) fn spawn(command: &mut Command) -> Result<Self, ProcessError> {
        use std::os::unix::process::CommandExt;
        // std creates the new group before executing the verified bridge.
        // A group leader can never have PID 0, and -1 would be a broadcast.
        let child = launch(command.process_group(0))?;
        let mut tree = Self { child, group: None };
        let group = i32::try_from(tree.child.id())
            .ok()
            .filter(|id| *id > 1)
            .and_then(Pid::from_raw);
        if let Some(group) = group {
            tree.group = Some(group);
            return Ok(tree);
        }
        Err(tree.reject_unstarted())
    }

    #[cfg(windows)]
    pub(crate) fn spawn(command: &mut Command) -> Result<Self, ProcessError> {
        use std::os::windows::{io::AsRawHandle, process::CommandExt};
        use win32job::{ExtendedLimitInfo, Job};

        let mut limits = ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        let job =
            Job::create_with_limit_info(&limits).map_err(|_| ProcessError::ContainmentFailed)?;
        let child = launch(command.creation_flags(0x0800_0000))?; // CREATE_NO_WINDOW
                                                                  // This anonymous job has one non-inheritable handle and no breakaway
                                                                  // limit. Assign the held handle, never OpenProcess by numeric PID.
                                                                  // The fixed bridge cannot spawn Next before its private START, which
                                                                  // is never sent until this assignment succeeds.
        if job.assign_process(child.as_raw_handle() as isize).is_err() {
            return Err(Self { child, job: None }.reject_unstarted());
        }
        Ok(Self {
            child,
            job: Some(job),
        })
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    pub(crate) fn spawn(_command: &mut Command) -> Result<Self, ProcessError> {
        Err(ProcessError::ContainmentFailed)
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    fn reject_unstarted(mut self) -> ProcessError {
        // No START, so there is no runtime descendant. Closing the unused
        // pipes and reclaiming this exact direct child is sufficient.
        drop(self.child.stdin.take());
        drop(self.child.stdout.take());
        let _ = self.child.kill();
        let limit = Instant::now() + FORCE_REAP_WAIT;
        if self
            .wait_for_exit(limit, ProcessError::CleanupFailed)
            .is_ok()
        {
            ProcessError::ContainmentFailed
        } else {
            self.reap_in_background();
            ProcessError::CleanupFailed
        }
    }

    pub(crate) fn take_pipes(&mut self) -> Result<(ChildStdin, ChildStdout), ProcessError> {
        let stdin = self
            .child
            .stdin
            .take()
            .ok_or(ProcessError::ControlSetupFailed)?;
        let stdout = self
            .child
            .stdout
            .take()
            .ok_or(ProcessError::ControlSetupFailed)?;
        Ok((stdin, stdout))
    }

    pub(crate) fn wait_for_exit(
        &mut self,
        limit: Instant,
        timeout: ProcessError,
    ) -> Result<ExitStatus, ProcessError> {
        loop {
            if let Some(status) = self.try_reap()? {
                return Ok(status);
            }
            let left = limit.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(timeout);
            }
            thread::sleep(left.min(EXIT_POLL));
        }
    }

    fn try_reap(&mut self) -> Result<Option<ExitStatus>, ProcessError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(group) = self.group {
            if !leader_exited(group)? {
                return Ok(None);
            }
            // The leader has already exited. Before consuming its wait
            // state, terminate any remaining processes in the owned group.
            self.kill_group(group, true)?;
        }
        let status = self
            .child
            .try_wait()
            .map_err(|_| ProcessError::CleanupFailed)?;
        #[cfg(windows)]
        if status.is_some() {
            drop(self.job.take());
        }
        Ok(status)
    }

    pub(crate) fn terminate(&mut self) -> Result<(), ProcessError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(group) = self.group {
            // An unsuccessful waitid (e.g. ECHILD) does *not* prove ownership.
            // In that case do not attempt any numeric process/group signal.
            let exited = leader_exited(group)?;
            self.kill_group(group, exited)?;
        }
        #[cfg(windows)]
        drop(self.job.take());
        Ok(())
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn kill_group(&mut self, group: Pid, leader_already_exited: bool) -> Result<(), ProcessError> {
        match kill_process_group(group, Signal::KILL) {
            Ok(()) => {}
            Err(Errno::SRCH) if leader_already_exited => {
                // The unreaped leader is still our identity anchor, but
                // some kernels no longer report its empty group to kill(2).
            }
            Err(_) => return Err(ProcessError::CleanupFailed),
        }
        self.group = None;
        Ok(())
    }

    pub(crate) fn reap_in_background(self) {
        // No further numeric group operations once we transfer the Child.
        // On Windows, closing our job also starts termination immediately.
        let Self { mut child, .. } = self;
        #[cfg(windows)]
        drop(self.job);
        let _ = thread::Builder::new().spawn(move || {
            let _ = child.wait();
        });
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn launch(command: &mut Command) -> Result<Child, ProcessError> {
    command.spawn().map_err(|error| ProcessError::LaunchFailed {
        os_code: error.raw_os_error(),
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn leader_exited(group: Pid) -> Result<bool, ProcessError> {
    // WNOWAIT keeps the exact PID allocated even if it is already a zombie.
    // This is the sole wait owner and never uses an OS-wide wait/scan.
    const OPTIONS: WaitIdOptions = WaitIdOptions::EXITED
        .union(WaitIdOptions::NOHANG)
        .union(WaitIdOptions::NOWAIT);
    waitid(WaitId::Pid(group), OPTIONS)
        .map(|status| status.is_some())
        .map_err(|_| ProcessError::CleanupFailed)
}
