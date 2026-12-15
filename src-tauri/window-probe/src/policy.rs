use std::net::Ipv4Addr;

pub(crate) const FIRST_PATH: &str = "/probe/first";
pub(crate) const NEXT_PATH: &str = "/probe/next";
pub(crate) const DENIED_PATH: &str = "/probe/denied";
pub(crate) const POPUP_URL: &str = "about:blank";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Route {
    First,
    Next,
    Denied,
    Other,
}

impl Route {
    pub(crate) fn allowed(self) -> bool {
        matches!(self, Self::First | Self::Next)
    }
}

#[derive(Clone)]
pub(crate) struct Scope {
    pub(crate) first: String,
    pub(crate) next: String,
    pub(crate) denied: String,
}

impl Scope {
    pub(crate) fn new(port: u16) -> Self {
        let origin = format!("http://{}:{port}", Ipv4Addr::LOCALHOST);
        Self {
            first: format!("{origin}{FIRST_PATH}"),
            next: format!("{origin}{NEXT_PATH}"),
            denied: format!("{origin}{DENIED_PATH}"),
        }
    }

    // Input is the native engine's canonical URL, not a string from page JS.
    pub(crate) fn route(&self, url: &str) -> Route {
        if url == self.first {
            Route::First
        } else if url == self.next {
            Route::Next
        } else if url == self.denied {
            Route::Denied
        } else {
            Route::Other
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_two_exact_synthetic_pages_are_allowed() {
        let scope = Scope::new(30307);
        assert!(scope.route(&scope.first).allowed());
        assert!(scope.route(&scope.next).allowed());
        assert_eq!(scope.route(&scope.denied), Route::Denied);
        for other in [
            scope.denied.clone(),
            format!("{}?extra=1", scope.next),
            format!("{}#other", scope.next),
            String::from(POPUP_URL),
        ] {
            assert!(!scope.route(&other).allowed());
        }
    }
}
