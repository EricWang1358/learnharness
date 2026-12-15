//! Private v1 DSH handoff state. The sole bridge reader goes through this
//! broker, not through the ordinary Ready/Stopped status receiver.

use super::{ProcessError, VERSION};
use serde::{de, Deserialize, Deserializer};
use std::num::NonZeroU16;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

const OPEN_LIMIT: usize = 256;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DshEntryRefusal {
    NotReady,
    Busy,
    Duplicate,
    Quota,
    Timeout,
    InvalidEntry,
    Unavailable,
    Closed,
}

/// Revocable authority for an owned DSH host. No generic URL or credential
/// accessor, serialization, Clone, Debug or Display. The future trusted
/// native bootstrap implementation must consume the private grant here,
/// without crossing into a renderer API. Dropping the handle revokes it.
pub struct NativeDshEntry {
    grant: Arc<Mutex<Option<Grant>>>,
}

impl NativeDshEntry {
    /// Liveness is advisory and can change when the DSH child closes. This
    /// is not an authenticated HTTP session or permission to navigate.
    pub fn is_live(&self) -> bool {
        self.grant.lock().is_ok_and(|grant| grant.is_some())
    }
}

impl Drop for NativeDshEntry {
    fn drop(&mut self) {
        lock(&self.grant).take();
    }
}

struct Grant {
    _port: NonZeroU16,
    _launch_token: LaunchToken,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct RequestId([u8; 32]);

impl RequestId {
    pub(super) fn parse(id: &str) -> Result<Self, ProcessError> {
        let bytes: [u8; 32] = id
            .as_bytes()
            .try_into()
            .map_err(|_| ProcessError::InvalidDshRequestId)?;
        if !bytes
            .iter()
            .copied()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(ProcessError::InvalidDshRequestId);
        }
        Ok(Self(bytes))
    }
}

impl<'de> Deserialize<'de> for RequestId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = <&str>::deserialize(deserializer)?;
        Self::parse(value).map_err(|_| de::Error::custom("invalid native request id"))
    }
}

/// Locked DSH's 32 random bytes, sent in unpadded canonical base64url.
/// The capability is reusable for this host lifetime, not a one-time ticket.
pub(super) struct LaunchToken([u8; 32]);

impl<'de> Deserialize<'de> for LaunchToken {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = <&str>::deserialize(deserializer)?;
        let invalid = || de::Error::custom("invalid native launch capability");
        if value.len() != 43 {
            return Err(invalid());
        }
        let mut decoded = Self([0; 32]);
        let mut offset = 0;
        let mut remainder = 0u16;
        let mut bits = 0;
        for byte in value.bytes() {
            let digit = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'-' => 62,
                b'_' => 63,
                _ => return Err(invalid()),
            };
            remainder = (remainder << 6) | u16::from(digit);
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                decoded.0[offset] = (remainder >> bits) as u8;
                offset += 1;
                remainder &= (1 << bits) - 1;
            }
        }
        if offset != decoded.0.len() || bits != 2 || remainder != 0 {
            return Err(invalid());
        }
        Ok(decoded)
    }
}

impl Drop for LaunchToken {
    fn drop(&mut self) {
        // Best-effort clearing of this copy, not a secure-erasure guarantee.
        self.0.fill(0);
    }
}

type Reply = Result<NativeDshEntry, ProcessError>;

struct Pending {
    id: RequestId,
    deadline: Instant,
    reply: Option<SyncSender<Reply>>,
}

struct Active {
    id: RequestId,
    grant: Arc<Mutex<Option<Grant>>>,
}

#[derive(Default)]
struct State {
    classroom_port: Option<NonZeroU16>,
    failure: Option<ProcessError>,
    stopping: bool,
    used_ids: Vec<RequestId>,
    pending: Option<Pending>,
    active: Option<Active>,
}

impl State {
    fn expected_port(&self, version: u8) -> Result<NonZeroU16, ProcessError> {
        if let Some(error) = self.failure {
            return Err(error);
        }
        if version != VERSION {
            return Err(ProcessError::InvalidFrame);
        }
        self.classroom_port.ok_or(ProcessError::UnexpectedFrame)
    }

    fn take_reply(&mut self, id: RequestId) -> Result<Option<SyncSender<Reply>>, ProcessError> {
        if self.pending.as_ref().map(|pending| pending.id) != Some(id) {
            return Err(ProcessError::UnexpectedFrame);
        }
        let pending = self.pending.take().ok_or(ProcessError::UnexpectedFrame)?;
        if Instant::now() >= pending.deadline {
            if let Some(reply) = pending.reply {
                let _ = reply.try_send(Err(ProcessError::DshEntryTimedOut));
            }
            return Ok(None);
        }
        Ok(pending.reply)
    }

    fn revoke_active(&mut self) {
        if let Some(active) = self.active.take() {
            lock(&active.grant).take();
        }
    }

    fn fail(&mut self, error: ProcessError) {
        let reason = *self.failure.get_or_insert(error);
        self.revoke_active();
        if let Some(sender) = self.pending.take().and_then(|pending| pending.reply) {
            let _ = sender.try_send(Err(reason));
        }
    }
}

#[derive(Default)]
pub(super) struct NativeEntryBroker(Mutex<State>);

impl NativeEntryBroker {
    pub(super) fn enable(&self, port: NonZeroU16) -> Result<(), ProcessError> {
        let mut state = lock(&self.0);
        if let Some(error) = state.failure {
            return Err(error);
        }
        state.classroom_port = Some(port);
        Ok(())
    }

    pub(super) fn begin(
        &self,
        id: RequestId,
        deadline: Instant,
    ) -> Result<Receiver<Reply>, ProcessError> {
        let mut state = lock(&self.0);
        state.expected_port(VERSION)?;
        if state.used_ids.contains(&id) {
            return Err(ProcessError::DshEntryRefused(DshEntryRefusal::Duplicate));
        }
        if state.pending.is_some() {
            return Err(ProcessError::DshEntryRefused(DshEntryRefusal::Busy));
        }
        if state.used_ids.len() >= OPEN_LIMIT {
            return Err(ProcessError::DshEntryRefused(DshEntryRefusal::Quota));
        }
        if Instant::now() >= deadline {
            return Err(ProcessError::DshEntryTimedOut);
        }
        let (reply, response) = mpsc::sync_channel(1);
        state.used_ids.push(id);
        state.pending = Some(Pending {
            id,
            deadline,
            reply: Some(reply),
        });
        Ok(response)
    }

    pub(super) fn accept(
        &self,
        version: u8,
        id: RequestId,
        port: NonZeroU16,
        launch_token: LaunchToken,
    ) -> Result<(), ProcessError> {
        let mut state = lock(&self.0);
        if state.stopping {
            return Ok(());
        }
        let classroom = state.expected_port(version)?;
        if port == classroom || port.get() == 80 {
            return Err(ProcessError::InvalidFrame);
        }
        let Some(reply) = state.take_reply(id)? else {
            // The owner's deadline already passed. Retire the in-flight
            // command but never turn its late receipt into a new authority.
            return Ok(());
        };
        state.revoke_active();
        let grant = Arc::new(Mutex::new(Some(Grant {
            _port: port,
            _launch_token: launch_token,
        })));
        state.active = Some(Active {
            id,
            grant: Arc::clone(&grant),
        });
        if reply.try_send(Ok(NativeDshEntry { grant })).is_err() {
            state.revoke_active();
        }
        Ok(())
    }

    pub(super) fn refuse(
        &self,
        version: u8,
        id: RequestId,
        code: DshEntryRefusal,
    ) -> Result<(), ProcessError> {
        let mut state = lock(&self.0);
        if state.stopping {
            return Ok(());
        }
        state.expected_port(version)?;
        if let Some(reply) = state.take_reply(id)? {
            let _ = reply.try_send(Err(ProcessError::DshEntryRefused(code)));
        }
        Ok(())
    }

    pub(super) fn host_closed(&self, version: u8, id: RequestId) -> Result<(), ProcessError> {
        let mut state = lock(&self.0);
        if state.stopping {
            return Ok(());
        }
        state.expected_port(version)?;
        // An old closure never revokes a newer handoff, nor completes an
        // unrelated pending request. Node supplies a matched dsh-error for
        // such an open when needed.
        if state.active.as_ref().map(|active| active.id) == Some(id) {
            state.revoke_active();
        }
        Ok(())
    }

    pub(super) fn abandon(&self, id: RequestId) {
        let mut state = lock(&self.0);
        if let Some(pending) = state.pending.as_mut().filter(|pending| pending.id == id) {
            // Hold the slot until the sole reader observes its terminal
            // receipt. The caller cannot reuse this ID or overlap commands.
            pending.reply.take();
        }
        if state.active.as_ref().map(|active| active.id) == Some(id) {
            state.revoke_active();
        }
    }

    pub(super) fn fail(&self, error: ProcessError) {
        lock(&self.0).fail(error);
    }

    pub(super) fn stop(&self) {
        let mut state = lock(&self.0);
        state.stopping = true;
        state.fail(ProcessError::ControlClosed);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // No user code runs under these locks. Even if a panic poisoned one,
    // allow cleanup to remove the capability rather than needing it live.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
