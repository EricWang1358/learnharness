use crate::{
    lease_handoff::{BoundLease, ConfirmedHandoff},
    profile_lock::ProfileLease,
    ShellError,
};
use learnharness_runtime_process::{
    BridgeFailure, DesktopApiSecret, ProcessError, RuntimeProcess, StartConfig,
    BRIDGE_SHUTDOWN_GRACE,
};
use learnharness_runtime_resources::RuntimeResources;
use std::{
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener},
    num::NonZeroU16,
    path::Path,
    sync::Mutex,
    time::Duration,
};

// The private Node bridge already bounds readiness to 30s. The extra budget
// covers process creation and delivery of its terminal control frame.
const READINESS_TIMEOUT: Duration = Duration::from_secs(32);
const LOOPBACK: Ipv4Addr = Ipv4Addr::LOCALHOST;

// A per-launch credential; intentionally no Debug/Display/Clone or IPC handle.
pub(super) struct FreshSecret(String);

impl FreshSecret {
    pub(super) fn from_os() -> Result<Self, ShellError> {
        let mut bytes = [0_u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| ShellError::SecureRandomUnavailable)?;
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut value = String::with_capacity(64);
        for byte in bytes {
            value.push(HEX[(byte >> 4) as usize] as char);
            value.push(HEX[(byte & 0x0f) as usize] as char);
        }
        Ok(Self(value))
    }

    fn for_bridge(&self) -> Result<DesktopApiSecret<'_>, ShellError> {
        DesktopApiSecret::new(&self.0).map_err(ShellError::RuntimeStart)
    }

    #[cfg(test)]
    pub(super) fn test_value(&self) -> &str {
        &self.0
    }
}

// Rust does not drop statics at shutdown. Keep an uncertain cleanup lease
// pinned until the OS closes this process's handles, even if the native
// event loop drops its RuntimeOwner while returning an error.
static UNCONFIRMED_PROFILE_LEASES: Mutex<Vec<RuntimeLease>> = Mutex::new(Vec::new());

enum RuntimeLease {
    Direct { _lease: ProfileLease },
    HandedOff(BoundLease),
}

struct Running {
    runtime: RuntimeProcess,
    lease: RuntimeLease,
}

struct FailedLaunch {
    error: ShellError,
    reusable: Option<RuntimeLease>,
}

/// One owned bridge inside this native event loop, holding the OS profile
/// lock against other cooperating instances until its cleanup is confirmed.
#[derive(Default)]
pub(super) struct RuntimeOwner {
    running: Option<Running>,
    unconfirmed: Option<RuntimeLease>,
}

impl RuntimeOwner {
    pub(super) fn start(
        &mut self,
        installed_root: &Path,
        app_data: &Path,
    ) -> Result<(), ShellError> {
        self.start_bound(installed_root, app_data, reserve_loopback)
    }

    fn start_bound(
        &mut self,
        installed_root: &Path,
        app_data: &Path,
        reserve: impl FnOnce() -> Result<(SocketAddrV4, NonZeroU16), ShellError>,
    ) -> Result<(), ShellError> {
        self.require_idle()?;
        let installed = resolve_resources(installed_root)?;
        let lease = ProfileLease::acquire(app_data)?;
        let profile = lease.existing_profile()?;
        let secret = FreshSecret::from_os()?;
        let (address, port) = reserve()?;
        self.launch(
            &installed,
            StartConfig {
                profile_dir: &profile,
                desktop_api_secret: secret.for_bridge()?,
                port,
                readiness_timeout: READINESS_TIMEOUT,
                shutdown_timeout: BRIDGE_SHUTDOWN_GRACE,
            },
            address,
            RuntimeLease::Direct { _lease: lease },
        )
        // Direct startup still drops the lease on verified failures, as
        // before. Only a handed-off caller already owns a retryable lease.
        .map_err(|failed| failed.error)
    }

    // No native caller is connected while the presenter and first-run
    // admission remain sealed. This accepts no profile path or raw receipt.
    #[allow(dead_code)]
    pub(super) fn start_with_handoff(
        &mut self,
        installed_root: &Path,
        handed_off: &mut ConfirmedHandoff,
    ) -> Result<(), ShellError> {
        self.start_handoff_bound(installed_root, handed_off, reserve_loopback)
    }

    fn start_handoff_bound(
        &mut self,
        installed_root: &Path,
        handed_off: &mut ConfirmedHandoff,
        reserve: impl FnOnce() -> Result<(SocketAddrV4, NonZeroU16), ShellError>,
    ) -> Result<(), ShellError> {
        self.require_idle()?;
        let installed = resolve_resources(installed_root)?;
        let profile = handed_off.checked_profile()?;
        let secret = FreshSecret::from_os()?;
        let (address, port) = reserve()?;
        let config = StartConfig {
            profile_dir: &profile,
            desktop_api_secret: secret.for_bridge()?,
            port,
            readiness_timeout: READINESS_TIMEOUT,
            shutdown_timeout: BRIDGE_SHUTDOWN_GRACE,
        };
        // Inert failures above keep the original handle with the handoff.
        // Revalidate just before moving it; never reacquire from a pathname.
        let bound = handed_off.take_checked(&profile)?;
        match self.launch(&installed, config, address, RuntimeLease::HandedOff(bound)) {
            Ok(()) => Ok(()),
            Err(failed) => {
                if let Some(RuntimeLease::HandedOff(bound)) = failed.reusable {
                    handed_off.return_after_confirmed_cleanup(bound);
                }
                Err(failed.error)
            }
        }
    }

    fn require_idle(&self) -> Result<(), ShellError> {
        if self.unconfirmed.is_some() {
            return Err(ShellError::ProfileCleanupUnconfirmed);
        }
        if self.running.is_some() {
            return Err(ShellError::AlreadyStarted);
        }
        Ok(())
    }

    fn launch(
        &mut self,
        installed: &RuntimeResources,
        config: StartConfig<'_>,
        address: SocketAddrV4,
        lease: RuntimeLease,
    ) -> Result<(), FailedLaunch> {
        let runtime = match RuntimeProcess::start(installed, config) {
            Ok(runtime) => runtime,
            Err(error) => {
                return Err(FailedLaunch {
                    error: ShellError::RuntimeStart(error),
                    reusable: self.finish_lease(lease, error),
                });
            }
        };
        if runtime.address() != address {
            return Err(match runtime.stop() {
                Ok(()) => FailedLaunch {
                    error: ShellError::RuntimeAddressMismatch,
                    reusable: Some(lease),
                },
                Err(error) => FailedLaunch {
                    error: ShellError::RuntimeStop(error),
                    reusable: self.finish_lease(lease, error),
                },
            });
        }
        self.running = Some(Running { runtime, lease });
        Ok(())
    }

    fn finish_lease(&mut self, lease: RuntimeLease, error: ProcessError) -> Option<RuntimeLease> {
        if matches!(
            error,
            ProcessError::CleanupFailed | ProcessError::BridgeFailed(BridgeFailure::CleanupFailed)
        ) {
            self.unconfirmed = Some(lease);
            None
        } else {
            Some(lease)
        }
    }

    fn stop_owned(&mut self, running: Running) -> Result<(), ShellError> {
        let Running { runtime, lease } = running;
        if let Err(error) = runtime.stop() {
            drop(self.finish_lease(lease, error));
            return Err(ShellError::RuntimeStop(error));
        }
        Ok(())
    }

    pub(super) fn stop(&mut self) -> Result<(), ShellError> {
        if let Some(running) = self.running.take() {
            self.stop_owned(running)
        } else if self.unconfirmed.is_some() {
            Err(ShellError::ProfileCleanupUnconfirmed)
        } else {
            Ok(())
        }
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(super) fn test_start_at_reserved_address(
        &mut self,
        installed_root: &Path,
        app_data: &Path,
        address: SocketAddrV4,
    ) -> Result<(), ShellError> {
        self.start_bound(installed_root, app_data, || {
            if address.ip() != &LOOPBACK {
                return Err(ShellError::LoopbackUnavailable);
            }
            let port = NonZeroU16::new(address.port()).ok_or(ShellError::LoopbackUnavailable)?;
            Ok((address, port))
        })
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(super) fn test_record_unconfirmed_cleanup(&mut self, lease: ProfileLease) {
        drop(self.finish_lease(
            RuntimeLease::Direct { _lease: lease },
            ProcessError::CleanupFailed,
        ));
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    pub(super) fn test_start_handoff_at_checkpoint(
        &mut self,
        installed_root: &Path,
        handed_off: &mut ConfirmedHandoff,
        checkpoint: impl FnOnce(),
    ) -> Result<(), ShellError> {
        self.start_handoff_bound(installed_root, handed_off, || {
            checkpoint();
            reserve_loopback()
        })
    }

    #[cfg(test)]
    pub(super) fn test_address(&self) -> Option<SocketAddrV4> {
        self.running
            .as_ref()
            .map(|running| running.runtime.address())
    }
}

impl Drop for RuntimeOwner {
    fn drop(&mut self) {
        let _ = self.stop();
        if let Some(lease) = self.unconfirmed.take() {
            UNCONFIRMED_PROFILE_LEASES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(lease);
        }
    }
}

fn resolve_resources(installed_root: &Path) -> Result<RuntimeResources, ShellError> {
    RuntimeResources::resolve(installed_root).map_err(|_| ShellError::InstalledResourcesUnavailable)
}

fn reserve_loopback() -> Result<(SocketAddrV4, NonZeroU16), ShellError> {
    let reservation =
        TcpListener::bind((LOOPBACK, 0)).map_err(|_| ShellError::LoopbackUnavailable)?;
    let Ok(SocketAddr::V4(address)) = reservation.local_addr() else {
        return Err(ShellError::LoopbackUnavailable);
    };
    if address.ip() != &LOOPBACK {
        return Err(ShellError::LoopbackUnavailable);
    }
    let port = NonZeroU16::new(address.port()).ok_or(ShellError::LoopbackUnavailable)?;
    // v1 requires the bridge to bind this numeric port itself. If somebody
    // binds it first, the child's private ready/port contract must fail.
    // This shell does not trust an HTTP reply or retry another listener.
    drop(reservation);
    Ok((address, port))
}

#[cfg(test)]
pub(super) fn test_reservation() -> Result<(SocketAddrV4, NonZeroU16), ShellError> {
    reserve_loopback()
}
