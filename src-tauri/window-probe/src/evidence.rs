//! Windows first-load evidence, limited to fixed Boolean facts. The last
//! sampled decision is retained so timeout output never resamples callbacks.

use std::{cell::Cell, fmt};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FirstLoadEvidence {
    pub(crate) finished: bool,
    pub(crate) title: bool,
    pub(crate) served: bool,
    pub(crate) pre_request: bool,
    pub(crate) policy_allowed: bool,
    pub(crate) get_seen: bool,
}

impl FirstLoadEvidence {
    fn ready(self) -> bool {
        self.finished && self.title && self.served && self.pre_request
    }
}

impl fmt::Display for FirstLoadEvidence {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "window_probe_windows_first_timeout first_finished={} first_title={} first_served={} first_pre_request={} first_policy_allowed={} first_get_seen={}",
            self.finished, self.title, self.served, self.pre_request, self.policy_allowed, self.get_seen,
        )
    }
}

#[derive(Default)]
pub(crate) struct FirstLoadPoll(Cell<Option<FirstLoadEvidence>>);

impl FirstLoadPoll {
    pub(crate) fn sample(&self, evidence: FirstLoadEvidence) -> bool {
        self.0.set(Some(evidence));
        evidence.ready()
    }

    pub(crate) fn last_unmet(&self) -> Option<FirstLoadEvidence> {
        self.0.get().filter(|evidence| !evidence.ready())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_four_original_witnesses_are_required_for_every_pass() {
        for bits in 0_u8..64 {
            let evidence = FirstLoadEvidence {
                finished: bits & 1 != 0,
                title: bits & 2 != 0,
                served: bits & 4 != 0,
                pre_request: bits & 8 != 0,
                policy_allowed: bits & 16 != 0,
                get_seen: bits & 32 != 0,
            };
            let poll = FirstLoadPoll::default();
            let all_required = bits & 0b1111 == 0b1111;
            assert_eq!(poll.sample(evidence), all_required);
            assert_eq!(poll.last_unmet(), (!all_required).then_some(evidence));
        }
    }

    #[test]
    fn timeout_keeps_the_exact_failed_sample_and_fixed_fields() {
        let poll = FirstLoadPoll::default();
        assert_eq!(poll.last_unmet(), None);
        let failed = FirstLoadEvidence {
            finished: true,
            title: true,
            served: true,
            pre_request: false,
            policy_allowed: true,
            get_seen: true,
        };
        assert!(!poll.sample(failed));
        let mut current = failed;
        current.pre_request = true; // A later callback, not the failed poll.
        assert!(current.ready());
        assert_eq!(
            poll.last_unmet().unwrap().to_string(),
            "window_probe_windows_first_timeout first_finished=true first_title=true first_served=true first_pre_request=false first_policy_allowed=true first_get_seen=true"
        );
        assert!(poll.sample(current));
        assert_eq!(poll.last_unmet(), None);
    }
}
