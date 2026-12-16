use crate::{Failure, Teardown, VetoStatus};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::Instant,
};

#[derive(Clone, Copy, Eq, PartialEq)]
enum Phase {
    WaitingForUi,
    Installing,
    VetoOnly,
    Revoked(Failure),
}

struct Inner {
    phase: Phase,
    claimed: bool,
    close_queued: bool,
    close_started: bool,
    destroyed: bool,
    shutdown_failed: bool,
}

impl Inner {
    fn may_close(&self) -> bool {
        self.claimed
            && !self.close_started
            && !self.destroyed
            && matches!(self.phase, Phase::Revoked(_))
    }

    fn revoke(&mut self, reason: Failure) {
        if !matches!(self.phase, Phase::Revoked(_)) {
            self.phase = Phase::Revoked(reason);
        }
    }

    fn status(&self) -> VetoStatus {
        match self.phase {
            Phase::WaitingForUi | Phase::Installing => VetoStatus::Pending,
            Phase::VetoOnly => VetoStatus::DefaultDenyInstalled,
            Phase::Revoked(reason) => VetoStatus::MustStopOwnedRuntime {
                reason,
                teardown: if self.shutdown_failed {
                    Teardown::ShutdownFailed
                } else if self.destroyed {
                    Teardown::WindowDestroyed
                } else {
                    Teardown::Unconfirmed
                },
            },
        }
    }
}

pub(super) struct Lifecycle {
    deadline: Instant,
    inner: Mutex<Inner>,
}

impl Lifecycle {
    pub(super) fn new(deadline: Instant) -> Self {
        Self {
            deadline,
            inner: Mutex::new(Inner {
                phase: Phase::WaitingForUi,
                claimed: false,
                close_queued: false,
                close_started: false,
                destroyed: false,
                shutdown_failed: false,
            }),
        }
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poison| {
            let mut inner = poison.into_inner();
            inner.revoke(Failure::StateUnavailable);
            inner.shutdown_failed = true;
            inner
        })
    }

    fn expire(&self, inner: &mut Inner, now: Instant) -> bool {
        if matches!(inner.phase, Phase::Installing | Phase::WaitingForUi) && now >= self.deadline {
            inner.revoke(Failure::InstallTimedOut);
            return true;
        }
        false
    }

    pub(super) fn observe(&self, now: Instant) -> (VetoStatus, bool) {
        let mut inner = self.inner();
        let expired = self.expire(&mut inner, now);
        (inner.status(), expired)
    }

    pub(super) fn claim_on_ui(&self) {
        self.inner().claimed = true;
    }

    #[cfg(test)]
    fn owns_controller(&self) -> bool {
        self.inner().claimed
    }

    pub(super) fn try_queue_close(&self) -> bool {
        let mut inner = self.inner();
        if !inner.may_close() || inner.close_queued {
            return false;
        }
        inner.close_queued = true;
        true
    }

    pub(super) fn begin(&self, now: Instant) -> bool {
        let mut inner = self.inner();
        self.expire(&mut inner, now);
        if inner.claimed && inner.phase == Phase::WaitingForUi {
            inner.phase = Phase::Installing;
            return true;
        }
        false
    }

    pub(super) fn commit_registration(&self, now: Instant) -> bool {
        let mut inner = self.inner();
        self.expire(&mut inner, now);
        if inner.claimed && inner.phase == Phase::Installing {
            inner.phase = Phase::VetoOnly;
            return true;
        }
        false
    }

    pub(super) fn revoke(&self, reason: Failure) {
        self.inner().revoke(reason);
    }

    pub(super) fn hook_released(&self) {
        let mut inner = self.inner();
        if inner.phase == Phase::VetoOnly {
            inner.revoke(Failure::NativeHookLost);
        }
    }

    pub(super) fn window_destroyed(&self) {
        let mut inner = self.inner();
        inner.revoke(Failure::WindowDestroyed);
        inner.destroyed = true;
    }

    pub(super) fn is_destroyed(&self) -> bool {
        self.inner().destroyed
    }

    pub(super) fn start_close_on_ui(&self) -> bool {
        let mut inner = self.inner();
        if !inner.may_close() {
            return false;
        }
        inner.close_started = true;
        true
    }

    pub(super) fn close_dispatch_failed(&self) {
        self.inner().shutdown_failed = true;
    }
}

/// Sole UI-thread registry of live COM controller identities. An ended/racing
/// second installation cannot take ownership or destroy the first controller.
#[derive(Default)]
pub(super) struct Claims(BTreeMap<usize, Weak<Lifecycle>>);

impl Claims {
    pub(super) fn owns(&self, identity: usize, lifecycle: &Arc<Lifecycle>) -> bool {
        self.0
            .get(&identity)
            .and_then(Weak::upgrade)
            .is_some_and(|owner| Arc::ptr_eq(&owner, lifecycle) && !owner.is_destroyed())
    }

    pub(super) fn claim(&mut self, identity: usize, lifecycle: &Arc<Lifecycle>) -> bool {
        self.0
            .retain(|_, old| old.upgrade().is_some_and(|old| !old.is_destroyed()));
        if self.0.contains_key(&identity) {
            return false;
        }
        self.0.insert(identity, Arc::downgrade(lifecycle));
        lifecycle.claim_on_ui();
        true
    }
}

/// A queued Tauri dispatch is not proof the exact WebView still exists. Tauri
/// may drop this closure without invoking it (e.g. the window disappeared).
pub(super) struct UiDispatch {
    lifecycle: Arc<Lifecycle>,
    entered: bool,
}

impl UiDispatch {
    pub(super) fn new(lifecycle: Arc<Lifecycle>) -> Self {
        Self {
            lifecycle,
            entered: false,
        }
    }

    pub(super) fn enter(mut self) -> Arc<Lifecycle> {
        self.entered = true;
        self.lifecycle.clone()
    }
}

impl Drop for UiDispatch {
    fn drop(&mut self) {
        if !self.entered {
            self.lifecycle.revoke(Failure::UiUnavailable);
        }
    }
}

/// Private exact predicate. The native reader reads one COM code unit at a
/// time; on the first nonmatching code unit it is never called again.
pub(super) fn matches_inert_source(mut read: impl FnMut(usize) -> u16) -> bool {
    b"about:blank\0"
        .iter()
        .enumerate()
        .all(|(index, &expected)| read(index) == u16::from(expected))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn now_and_slot() -> (Instant, Arc<Lifecycle>, Claims) {
        let now = Instant::now();
        (
            now,
            Arc::new(Lifecycle::new(now + Duration::from_secs(5))),
            Claims::default(),
        )
    }

    fn stopped(reason: Failure, teardown: Teardown) -> VetoStatus {
        VetoStatus::MustStopOwnedRuntime { reason, teardown }
    }

    #[test]
    fn exact_blank_predicate_never_reads_beyond_fixed_literal_or_input_nul() {
        for (source, expected) in [
            ("about:blank", true),
            ("", false),
            ("about", false),
            ("about:Blank", false),
            ("about:blank#later", false),
            ("about:blank-extra-filler", false),
        ] {
            let units: Vec<_> = source.encode_utf16().chain([0]).collect();
            assert_eq!(matches_inert_source(|index| units[index]), expected);
        }
    }

    #[test]
    fn dispatch_and_partial_installation_are_not_evidence() {
        let (now, s, mut claims) = now_and_slot();
        assert_eq!(s.observe(now).0, VetoStatus::Pending);
        assert!(!s.owns_controller());
        assert!(!s.commit_registration(now));
        let dispatch = UiDispatch::new(s.clone());
        assert!(Arc::ptr_eq(&s, &dispatch.enter()));
        assert!(claims.claim(1, &s) && s.owns_controller());
        assert!(s.begin(now));
        assert_eq!(s.observe(now).0, VetoStatus::Pending);
        assert!(s.commit_registration(now));
        assert_eq!(s.observe(now).0, VetoStatus::DefaultDenyInstalled);
        assert!(!s.begin(now));
        assert!(!s.commit_registration(now));
    }

    #[test]
    fn dropped_dispatch_has_no_veto_or_controller_ownership() {
        let (now, s, _) = now_and_slot();
        drop(UiDispatch::new(s.clone()));
        assert!(!s.begin(now));
        assert!(!s.start_close_on_ui());
        assert!(!s.try_queue_close());
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::UiUnavailable, Teardown::Unconfirmed)
        );
    }

    #[test]
    fn late_dispatch_and_in_flight_timeout_cannot_install() {
        let (now, s, mut claims) = now_and_slot();
        assert!(claims.claim(1, &s));
        assert!(s.begin(now));
        let deadline = now + Duration::from_secs(5);
        assert_eq!(
            s.observe(deadline),
            (
                stopped(Failure::InstallTimedOut, Teardown::Unconfirmed),
                true
            )
        );
        assert!(!s.commit_registration(deadline));
        assert!(s.start_close_on_ui());
        assert!(!s.start_close_on_ui());

        let (now, s, mut claims) = now_and_slot();
        let deadline = now + Duration::from_secs(5);
        assert!(claims.claim(1, &s));
        assert!(!s.begin(deadline));
        assert!(s.start_close_on_ui());
        assert_eq!(
            s.observe(deadline).0,
            stopped(Failure::InstallTimedOut, Teardown::Unconfirmed)
        );
    }

    #[test]
    fn cancellation_before_or_during_installation_cannot_resurrect() {
        let (now, s, mut claims) = now_and_slot();
        s.revoke(Failure::Cancelled);
        assert!(!s.start_close_on_ui());
        assert!(claims.claim(1, &s));
        assert!(!s.begin(now));
        assert!(s.start_close_on_ui());

        let (now, s, mut claims) = now_and_slot();
        assert!(claims.claim(1, &s));
        assert!(s.begin(now));
        s.revoke(Failure::Cancelled);
        assert!(!s.commit_registration(now));
        assert!(s.start_close_on_ui());
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::Cancelled, Teardown::Unconfirmed)
        );
    }

    #[test]
    fn duplicate_cannot_touch_original_and_fresh_registration_is_distinct() {
        let (now, s, mut claims) = now_and_slot();
        let duplicate = Arc::new(Lifecycle::new(s.deadline));
        let other = Arc::new(Lifecycle::new(s.deadline));
        assert!(claims.claim(1, &s) && s.begin(now) && s.commit_registration(now));
        assert!(!claims.claim(1, &duplicate));
        assert!(claims.owns(1, &s));
        assert!(!claims.owns(1, &duplicate));
        duplicate.revoke(Failure::DuplicateController);
        assert!(!duplicate.start_close_on_ui());
        assert_eq!(s.observe(now).0, VetoStatus::DefaultDenyInstalled);
        assert!(claims.claim(2, &other));
        s.window_destroyed();
        let successor = Arc::new(Lifecycle::new(s.deadline));
        assert!(claims.claim(1, &successor));
        assert!(!claims.owns(1, &s) && claims.owns(1, &successor));
        assert_eq!(successor.observe(now).0, VetoStatus::Pending);
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::WindowDestroyed, Teardown::WindowDestroyed)
        );
        assert!(!s.commit_registration(now));
    }

    #[test]
    fn fatal_reasons_revoke_immediately_and_shutdown_failure_is_sticky() {
        let (now, s, mut claims) = now_and_slot();
        assert!(claims.claim(1, &s) && s.begin(now) && s.commit_registration(now));
        s.revoke(Failure::NativeVetoFailed);
        assert!(s.try_queue_close());
        assert!(!s.try_queue_close());
        assert!(s.start_close_on_ui());
        assert!(!s.try_queue_close());
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::NativeVetoFailed, Teardown::Unconfirmed)
        );
        s.close_dispatch_failed();
        s.window_destroyed();
        assert!(!s.commit_registration(now));
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::NativeVetoFailed, Teardown::ShutdownFailed)
        );
    }

    #[test]
    fn hook_release_never_leaves_positive_evidence() {
        let (now, s, mut claims) = now_and_slot();
        assert!(claims.claim(1, &s) && s.begin(now) && s.commit_registration(now));
        s.hook_released();
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::NativeHookLost, Teardown::Unconfirmed)
        );
        assert!(!s.commit_registration(now));
    }

    #[test]
    fn completed_installation_does_not_expire_into_an_implicit_permit() {
        let (now, s, mut claims) = now_and_slot();
        assert!(claims.claim(1, &s) && s.begin(now) && s.commit_registration(now));
        assert_eq!(
            s.observe(now + Duration::from_secs(30)),
            (VetoStatus::DefaultDenyInstalled, false)
        );
        s.revoke(Failure::NativeProcessFailed);
        assert_eq!(
            s.observe(now).0,
            stopped(Failure::NativeProcessFailed, Teardown::Unconfirmed)
        );
    }
}
