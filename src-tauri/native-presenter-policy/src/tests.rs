use super::*;
use std::net::{Ipv6Addr, SocketAddrV6};

const NEXT: SocketAddr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 49_601));
const DSH: SocketAddr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 49_602));

fn fixture_pair() -> EndpointPair {
    EndpointPair::new(NEXT, DSH).unwrap()
}

fn fixture_facts(authority: SocketAddr, route: Route) -> RequestFacts {
    RequestFacts {
        observation: Observation::BeforeNetwork,
        directness: Directness::Direct,
        source: RequestSource::HostTopLevel,
        scheme: Scheme::Http,
        authority: Authority::ExactLiteral(authority),
        method: Method::Get,
        route,
    }
}

#[test]
fn only_distinct_explicit_ipv4_loopback_ports_can_be_owned() {
    assert!(EndpointPair::new(NEXT, DSH).is_ok());
    assert_eq!(
        EndpointPair::new(NEXT, NEXT).err(),
        Some(BindingError::SharedPort)
    );
    for port in [0, 80] {
        let bad = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
        assert_eq!(
            EndpointPair::new(NEXT, bad).err(),
            Some(BindingError::InvalidPort)
        );
        assert_eq!(
            EndpointPair::new(bad, DSH).err(),
            Some(BindingError::InvalidPort)
        );
    }
    for bad in [
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 49_601)),
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 255), 49_601)),
        SocketAddr::V6(SocketAddrV6::new(Ipv6Addr::LOCALHOST, 49_601, 0, 0)),
        SocketAddr::V6(SocketAddrV6::new(
            Ipv4Addr::LOCALHOST.to_ipv6_mapped(),
            49_601,
            0,
            0,
        )),
    ] {
        assert_eq!(
            EndpointPair::new(NEXT, bad).err(),
            Some(BindingError::NotExactLoopback)
        );
        assert_eq!(
            EndpointPair::new(bad, DSH).err(),
            Some(BindingError::NotExactLoopback)
        );
    }
}

#[test]
fn each_exact_root_matches_shape_but_neither_has_any_network_permission() {
    for (role, endpoint, route) in [
        (WindowRole::Classroom, NEXT, Route::ClassroomHome),
        (WindowRole::NativeDsh, DSH, Route::NativeDshHome),
    ] {
        let scope = WindowScope::new(role, fixture_pair());
        let stamp = scope.stamp().unwrap();
        let facts = fixture_facts(endpoint, route);
        assert_eq!(scope.check_shape(Some(&stamp), &facts), Ok(()));
        assert_eq!(
            scope.decide(Some(&stamp), &facts),
            Decision::Deny(DenyReason::UnverifiedPlatform)
        );
    }
}

#[test]
fn a_clean_root_name_or_matching_port_cannot_cross_roles() {
    for (role, own, other, own_route, other_route) in [
        (
            WindowRole::Classroom,
            NEXT,
            DSH,
            Route::ClassroomHome,
            Route::NativeDshHome,
        ),
        (
            WindowRole::NativeDsh,
            DSH,
            NEXT,
            Route::NativeDshHome,
            Route::ClassroomHome,
        ),
    ] {
        let scope = WindowScope::new(role, fixture_pair());
        let stamp = scope.stamp().unwrap();
        assert_eq!(
            scope.decide(Some(&stamp), &fixture_facts(other, own_route)),
            Decision::Deny(DenyReason::WrongEndpoint)
        );
        assert_eq!(
            scope.decide(Some(&stamp), &fixture_facts(own, other_route)),
            Decision::Deny(DenyReason::UnknownOrCrossRoleRoute)
        );
        assert_eq!(
            scope.decide(Some(&stamp), &fixture_facts(own, Route::Unknown)),
            Decision::Deny(DenyReason::UnknownOrCrossRoleRoute)
        );
    }
}

#[test]
fn window_stamps_never_authorize_a_different_owner_or_outlive_the_generation() {
    let mut scope = WindowScope::new(WindowRole::Classroom, fixture_pair());
    let same_role = WindowScope::new(WindowRole::Classroom, fixture_pair());
    let other_role = WindowScope::new(WindowRole::NativeDsh, fixture_pair());
    let original = scope.stamp().unwrap();
    let late = original.clone();
    let facts = fixture_facts(NEXT, Route::ClassroomHome);
    assert!(scope.is_current(&original));
    for other in [&same_role, &other_role] {
        assert!(!other.is_current(&original));
        assert_eq!(
            other.decide(Some(&original), &facts),
            Decision::Deny(DenyReason::ForeignWindow)
        );
    }
    assert_eq!(
        scope.decide(None, &facts),
        Decision::Deny(DenyReason::MissingWindowStamp)
    );
    let current = scope.advance().unwrap();
    assert!(scope.is_current(&current));
    for old in [&original, &late] {
        assert!(!scope.is_current(old));
        assert_eq!(
            scope.decide(Some(old), &facts),
            Decision::Deny(DenyReason::StaleGeneration)
        );
    }
    assert!(scope.close());
    assert!(!scope.close());
    assert!(scope.advance().is_none());
    assert!(scope.stamp().is_none());
    assert!(!scope.is_current(&current));
    assert_eq!(
        scope.decide(Some(&current), &facts),
        Decision::Deny(DenyReason::ClosedWindow)
    );
}

#[test]
fn registration_or_a_late_observation_is_not_pre_request_evidence() {
    let scope = WindowScope::new(WindowRole::Classroom, fixture_pair());
    let stamp = scope.stamp().unwrap();
    let facts = fixture_facts(NEXT, Route::ClassroomHome);
    for observation in [
        Observation::Unknown,
        Observation::VetoInstalled,
        Observation::NavigationOnly,
        Observation::AfterDispatch,
    ] {
        assert_eq!(
            scope.decide(
                Some(&stamp),
                &RequestFacts {
                    observation,
                    ..facts
                }
            ),
            Decision::Deny(DenyReason::PreRequestUnproven)
        );
    }
    assert_eq!(
        scope.decide(Some(&stamp), &RequestFacts::default()),
        Decision::Deny(DenyReason::PreRequestUnproven)
    );
}

#[test]
fn untrusted_sources_unproven_redirects_and_unsupported_methods_are_denied() {
    let scope = WindowScope::new(WindowRole::Classroom, fixture_pair());
    let stamp = scope.stamp().unwrap();
    let facts = fixture_facts(NEXT, Route::ClassroomHome);
    for source in [
        RequestSource::Unknown,
        RequestSource::Renderer,
        RequestSource::Subframe,
        RequestSource::Worker,
        RequestSource::Popup,
    ] {
        assert_eq!(
            scope.decide(Some(&stamp), &RequestFacts { source, ..facts }),
            Decision::Deny(DenyReason::UntrustedSource)
        );
    }
    for directness in [Directness::Unknown, Directness::Redirect] {
        assert_eq!(
            scope.decide(
                Some(&stamp),
                &RequestFacts {
                    directness,
                    ..facts
                }
            ),
            Decision::Deny(DenyReason::RedirectOrUnknown)
        );
    }
    for method in [Method::Unknown, Method::Other] {
        assert_eq!(
            scope.decide(Some(&stamp), &RequestFacts { method, ..facts }),
            Decision::Deny(DenyReason::UnsupportedMethod)
        );
    }
    for scheme in [Scheme::Unknown, Scheme::Other] {
        assert_eq!(
            scope.decide(Some(&stamp), &RequestFacts { scheme, ..facts }),
            Decision::Deny(DenyReason::UnsupportedScheme)
        );
    }
}

#[test]
fn normalization_ipv6_and_unowned_ports_do_not_turn_into_a_trusted_authority() {
    let scope = WindowScope::new(WindowRole::Classroom, fixture_pair());
    let stamp = scope.stamp().unwrap();
    let facts = fixture_facts(NEXT, Route::ClassroomHome);
    for authority in [Authority::Unknown, Authority::NormalizedOnly] {
        assert_eq!(
            scope.decide(Some(&stamp), &RequestFacts { authority, ..facts }),
            Decision::Deny(DenyReason::NonCanonicalAuthority)
        );
    }
    for address in [
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 49_603)),
        SocketAddr::V4(SocketAddrV4::new(
            Ipv4Addr::new(127, 0, 0, 255),
            NEXT.port(),
        )),
        SocketAddr::V6(SocketAddrV6::new(
            Ipv4Addr::LOCALHOST.to_ipv6_mapped(),
            NEXT.port(),
            0,
            0,
        )),
    ] {
        let authority = Authority::ExactLiteral(address);
        assert_eq!(
            scope.decide(Some(&stamp), &RequestFacts { authority, ..facts }),
            Decision::Deny(DenyReason::WrongEndpoint)
        );
    }
}
