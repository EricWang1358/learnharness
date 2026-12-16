#![forbid(unsafe_code)]

//! Pure request-shape and native window ownership checks. Even a shape that
//! passes cannot open a presenter: this crate has no allow result, platform
//! attestation, authentication, or integration with the desktop launch gate.

use std::{
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::Arc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowRole {
    Classroom,
    NativeDsh,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BindingError {
    NotExactLoopback,
    InvalidPort,
    SharedPort,
}

/// Native-owned endpoint pair, not network, service identity, or cookie proof.
/// Fields stay private so callers cannot construct an invalid pair directly.
#[derive(Clone, Copy)]
pub struct EndpointPair {
    classroom: SocketAddrV4,
    native_dsh: SocketAddrV4,
}

impl EndpointPair {
    pub fn new(classroom: SocketAddr, native_dsh: SocketAddr) -> Result<Self, BindingError> {
        let classroom = exact_loopback(classroom)?;
        let native_dsh = exact_loopback(native_dsh)?;
        if classroom.port() == native_dsh.port() {
            return Err(BindingError::SharedPort);
        }
        Ok(Self {
            classroom,
            native_dsh,
        })
    }

    fn for_role(self, role: WindowRole) -> SocketAddrV4 {
        match role {
            WindowRole::Classroom => self.classroom,
            WindowRole::NativeDsh => self.native_dsh,
        }
    }
}

fn exact_loopback(address: SocketAddr) -> Result<SocketAddrV4, BindingError> {
    let SocketAddr::V4(address) = address else {
        return Err(BindingError::NotExactLoopback);
    };
    if *address.ip() != Ipv4Addr::LOCALHOST {
        return Err(BindingError::NotExactLoopback);
    }
    if matches!(address.port(), 0 | 80) {
        return Err(BindingError::InvalidPort);
    }
    Ok(address)
}

struct WindowIdentity;
struct Generation;

/// Opaque in-process observation handle. An adapter captures it for an
/// owned window/generation before installing a callback; it never comes
/// from a renderer, request metadata, a persisted marker, or a role name.
/// Cloning preserves the original owner and generation, not liveness.
///
/// ```compile_fail
/// use learnharness_native_presenter_policy::WindowStamp;
/// let _forged = WindowStamp {};
/// ```
#[derive(Clone)]
pub struct WindowStamp {
    owner: Arc<WindowIdentity>,
    generation: Arc<Generation>,
}

/// The native owner holds one scope per window and serializes updates with
/// its callbacks. Creating a new scope cannot revive or copy an old one.
pub struct WindowScope {
    role: WindowRole,
    endpoints: EndpointPair,
    owner: Arc<WindowIdentity>,
    active: Option<Arc<Generation>>,
}

impl WindowScope {
    pub fn new(role: WindowRole, endpoints: EndpointPair) -> Self {
        Self {
            role,
            endpoints,
            owner: Arc::new(WindowIdentity),
            active: Some(Arc::new(Generation)),
        }
    }

    pub fn stamp(&self) -> Option<WindowStamp> {
        Some(WindowStamp {
            owner: Arc::clone(&self.owner),
            generation: Arc::clone(self.active.as_ref()?),
        })
    }

    pub fn is_current(&self, stamp: &WindowStamp) -> bool {
        self.check_stamp(Some(stamp)).is_ok()
    }

    /// Advancing invalidates every old copy, including pending callbacks.
    /// An owner must never obtain a new stamp on behalf of an old callback.
    pub fn advance(&mut self) -> Option<WindowStamp> {
        self.active.as_ref()?;
        self.active = Some(Arc::new(Generation));
        self.stamp()
    }

    /// Returns whether a live scope was revoked. Closed scopes are terminal.
    pub fn close(&mut self) -> bool {
        self.active.take().is_some()
    }

    /// Evaluates denied reasons in a fixed order. Matching the shape only
    /// changes the reason to UnverifiedPlatform; there is no allow arm.
    pub fn decide(&self, stamp: Option<&WindowStamp>, facts: &RequestFacts) -> Decision {
        let why = match self.check_shape(stamp, facts) {
            Err(why) => why,
            Ok(()) => DenyReason::UnverifiedPlatform,
        };
        Decision::Deny(why)
    }

    fn check_stamp(&self, stamp: Option<&WindowStamp>) -> Result<(), DenyReason> {
        let active = self.active.as_ref().ok_or(DenyReason::ClosedWindow)?;
        let stamp = stamp.ok_or(DenyReason::MissingWindowStamp)?;
        if !Arc::ptr_eq(&self.owner, &stamp.owner) {
            return Err(DenyReason::ForeignWindow);
        }
        if !Arc::ptr_eq(active, &stamp.generation) {
            return Err(DenyReason::StaleGeneration);
        }
        Ok(())
    }

    fn check_shape(
        &self,
        stamp: Option<&WindowStamp>,
        facts: &RequestFacts,
    ) -> Result<(), DenyReason> {
        self.check_stamp(stamp)?;
        if facts.observation != Observation::BeforeNetwork {
            return Err(DenyReason::PreRequestUnproven);
        }
        if facts.directness != Directness::Direct {
            return Err(DenyReason::RedirectOrUnknown);
        }
        if facts.source != RequestSource::HostTopLevel {
            return Err(DenyReason::UntrustedSource);
        }
        if facts.scheme != Scheme::Http {
            return Err(DenyReason::UnsupportedScheme);
        }
        let Authority::ExactLiteral(address) = facts.authority else {
            return Err(DenyReason::NonCanonicalAuthority);
        };
        if exact_loopback(address).ok() != Some(self.endpoints.for_role(self.role)) {
            return Err(DenyReason::WrongEndpoint);
        }
        if facts.method != Method::Get {
            return Err(DenyReason::UnsupportedMethod);
        }
        match (self.role, facts.route) {
            (WindowRole::Classroom, Route::ClassroomHome)
            | (WindowRole::NativeDsh, Route::NativeDshHome) => Ok(()),
            _ => Err(DenyReason::UnknownOrCrossRoleRoute),
        }
    }
}

/// Observation labels only. Registration, navigation policy, and receipt
/// after dispatch do not prove a request was observed before networking.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Observation {
    #[default]
    Unknown,
    VetoInstalled,
    NavigationOnly,
    BeforeNetwork,
    AfterDispatch,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Directness {
    #[default]
    Unknown,
    Direct,
    Redirect,
}

/// HostTopLevel would require trusted native attribution to the owner's own
/// action. A user gesture, active origin, or renderer claim is not that proof.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RequestSource {
    #[default]
    Unknown,
    HostTopLevel,
    Renderer,
    Subframe,
    Worker,
    Popup,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Scheme {
    #[default]
    Unknown,
    Http,
    Other,
}

/// No string parser here. An adapter unable to prove the original
/// authority was the canonical literal address and explicit decimal port
/// without user info must not label a normalized address ExactLiteral.
/// Even this label confers no authority to proceed.
#[derive(Clone, Copy, Default)]
pub enum Authority {
    #[default]
    Unknown,
    NormalizedOnly,
    ExactLiteral(SocketAddr),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Method {
    #[default]
    Unknown,
    Get,
    Other,
}

/// Both known shapes are the clean root for the named role, with no query
/// or fragment. Assets, APIs, bootstrap requests and all unproven routes
/// must remain Unknown even on a matching endpoint.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Route {
    #[default]
    Unknown,
    ClassroomHome,
    NativeDshHome,
}

/// Native adapter facts, not security credentials. Default/missing is
/// unproven. No URL strings, auth material or renderer serialization.
#[derive(Clone, Copy, Default)]
pub struct RequestFacts {
    pub observation: Observation,
    pub directness: Directness,
    pub source: RequestSource,
    pub scheme: Scheme,
    pub authority: Authority,
    pub method: Method,
    pub route: Route,
}

/// Keep the adapter's default branch a veto. This version has no positive
/// decision or publicly constructible claim of platform verification.
///
/// ```compile_fail
/// use learnharness_native_presenter_policy::Decision;
/// let _permission = Decision::Allow;
/// ```
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Decision {
    Deny(DenyReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DenyReason {
    ClosedWindow,
    MissingWindowStamp,
    ForeignWindow,
    StaleGeneration,
    PreRequestUnproven,
    RedirectOrUnknown,
    UntrustedSource,
    UnsupportedScheme,
    NonCanonicalAuthority,
    WrongEndpoint,
    UnsupportedMethod,
    UnknownOrCrossRoleRoute,
    UnverifiedPlatform,
}

#[cfg(test)]
mod tests;
