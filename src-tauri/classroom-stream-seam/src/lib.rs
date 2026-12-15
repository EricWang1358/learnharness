#![forbid(unsafe_code)]

//! Unmounted classroom turn framing and per-window delivery policy, not a
//! network client or desktop command. Raw frames stay on the trusted side.
//! An eventual authenticated native adapter must classify the JSON before
//! an event can become one of the fixed, content-free view notifications.

use std::{
    collections::VecDeque,
    num::NonZeroU64,
    sync::atomic::{AtomicU64, Ordering},
};

pub const FRAME_BYTES: usize = 64 * 1024; // Includes data prefix and blank delimiter.
pub const CHUNK_BYTES: usize = 64 * 1024;
pub const WINDOW_BACKLOG: usize = 8; // Including the single unacknowledged delivery.

static LAST_OWNER: AtomicU64 = AtomicU64::new(0);

/// Fixed synthetic slots, assigned by the native owner, not a renderer label.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WindowSlot {
    Primary,
    Secondary,
}

impl WindowSlot {
    fn index(self) -> usize {
        match self {
            Self::Primary => 0,
            Self::Secondary => 1,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Binding {
    owner: NonZeroU64,
    slot: WindowSlot,
    epoch: NonZeroU64,
}

#[derive(Clone, Copy)]
pub struct Opened {
    pub binding: Binding,
    /// If present, close only that generation's previously bound transport.
    pub retired: Option<Binding>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    StaleBinding,
    CounterExhausted,
    Oversize,
    MalformedRecord,
    RejectedProjection,
    UnexpectedOrder,
    MissingSemanticEnd,
    Truncated,
    Backlog,
}

/// The trusted adapter must validate a single turn JSON event in full and
/// map only known, role-appropriate structures. It cannot choose the
/// target window or pass payload fields into the outbound event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Projected {
    AgentStart,
    AssistantSnapshot,
    Auxiliary, // Known, validated event that must remain native-only.
    AgentEnd,
    TurnSettled,
    ReportedError,
    ReportedAbort,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidProjection;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    RefetchRequired,
    UpstreamProblem,
    UpstreamAborted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewEvent {
    Began,
    SnapshotChanged,
    End(End),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Receipt {
    binding: Binding,
    sequence: NonZeroU64,
}

impl Receipt {
    /// Native adapter can bind the resulting callback to the exact current
    /// outlet. This is not a session ID, credential, or server ACK.
    pub fn binding(self) -> Binding {
        self.binding
    }

    pub fn sequence(self) -> NonZeroU64 {
        self.sequence
    }
}

#[derive(Clone, Copy)]
pub struct Delivery {
    pub receipt: Receipt,
    pub event: ViewEvent,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Awaiting,
    Running,
    Ended,
    Settled,
}

struct Lane {
    binding: Binding,
    frame: Vec<u8>,
    phase: Phase,
    issue: Option<End>,
    framed_end: Option<End>,
    eof: bool,
    queued: VecDeque<ViewEvent>,
    in_flight: Option<Delivery>,
    sequence: u64,
}

impl Lane {
    fn new(binding: Binding) -> Self {
        Self {
            binding,
            frame: Vec::with_capacity(FRAME_BYTES),
            phase: Phase::Awaiting,
            issue: None,
            framed_end: None,
            eof: false,
            queued: VecDeque::with_capacity(WINDOW_BACKLOG),
            in_flight: None,
            sequence: 0,
        }
    }

    fn queue(&mut self, event: ViewEvent) -> Result<(), Fault> {
        if self.queued.len() + usize::from(self.in_flight.is_some()) >= WINDOW_BACKLOG {
            return Err(Fault::Backlog);
        }
        self.queued.push_back(event);
        Ok(())
    }

    fn project(&mut self, kind: Projected) -> Result<(), Fault> {
        match kind {
            Projected::AgentStart if self.phase == Phase::Awaiting && self.issue.is_none() => {
                self.phase = Phase::Running;
                self.queue(ViewEvent::Began)?;
            }
            Projected::AssistantSnapshot
                if self.phase == Phase::Running && self.issue.is_none() =>
            {
                self.queue(ViewEvent::SnapshotChanged)?;
            }
            Projected::Auxiliary if self.phase == Phase::Running => {}
            Projected::AgentEnd if self.phase == Phase::Running => self.phase = Phase::Ended,
            Projected::TurnSettled if self.phase == Phase::Awaiting => self.phase = Phase::Settled,
            Projected::ReportedError => self.issue = Some(End::UpstreamProblem),
            Projected::ReportedAbort => {
                if self.issue.is_none() {
                    self.issue = Some(End::UpstreamAborted);
                }
            }
            _ => return Err(Fault::UnexpectedOrder),
        }
        Ok(())
    }

    fn feed(
        &mut self,
        raw: &[u8],
        mut project: impl FnMut(&str) -> Result<Projected, InvalidProjection>,
    ) -> Result<(), Fault> {
        if raw.len() > CHUNK_BYTES {
            return Err(Fault::Oversize);
        }
        for &byte in raw {
            // No second stream or trailing record on the same subscription.
            if self.framed_end.is_some() || self.eof {
                return Err(Fault::UnexpectedOrder);
            }
            if self.frame.len() >= FRAME_BYTES {
                return Err(Fault::Oversize);
            }
            self.frame.push(byte);
            if !self.frame.ends_with(b"\n\n") {
                continue;
            }
            let record = self
                .frame
                .strip_prefix(b"data: ")
                .and_then(|frame| frame.strip_suffix(b"\n\n"))
                .ok_or(Fault::MalformedRecord)?;
            let text = std::str::from_utf8(record).map_err(|_| Fault::MalformedRecord)?;
            if record.iter().any(u8::is_ascii_control) {
                return Err(Fault::MalformedRecord);
            }
            if text == "[DONE]" {
                let terminal = match (self.phase, self.issue) {
                    (_, Some(issue)) => issue,
                    (Phase::Ended | Phase::Settled, None) => End::RefetchRequired,
                    _ => return Err(Fault::MissingSemanticEnd),
                };
                self.framed_end = Some(terminal);
                self.discard_frame();
                continue;
            }
            if !text.starts_with('{') || !text.ends_with('}') {
                return Err(Fault::MalformedRecord);
            }
            // The classifier sees one borrowed native frame, never headers,
            // and can return only a content-free tag. This is not JSON validation.
            let kind = project(text).map_err(|_| Fault::RejectedProjection)?;
            self.discard_frame();
            self.project(kind)?;
        }
        Ok(())
    }

    fn discard_frame(&mut self) {
        // Do not logically retain a processed raw payload between records.
        self.frame.fill(0);
        self.frame.clear();
    }

    fn eof(&mut self) -> Result<(), Fault> {
        if self.eof {
            return Err(Fault::UnexpectedOrder);
        }
        if !self.frame.is_empty() {
            return Err(Fault::Truncated);
        }
        let reason = self.framed_end.ok_or(Fault::Truncated)?;
        self.queue(ViewEvent::End(reason))?;
        self.eof = true;
        Ok(())
    }

    fn take_delivery(&mut self) -> Result<Option<Delivery>, Fault> {
        if self.in_flight.is_some() || self.queued.is_empty() {
            return Ok(None);
        }
        let sequence = next(&mut self.sequence)?;
        let Some(event) = self.queued.pop_front() else {
            return Ok(None);
        };
        let delivery = Delivery {
            receipt: Receipt {
                binding: self.binding,
                sequence,
            },
            event,
        };
        self.in_flight = Some(delivery);
        Ok(Some(delivery))
    }
}

impl Drop for Lane {
    fn drop(&mut self) {
        self.discard_frame();
    }
}

fn next(sequence: &mut u64) -> Result<NonZeroU64, Fault> {
    *sequence = sequence.checked_add(1).ok_or(Fault::CounterExhausted)?;
    NonZeroU64::new(*sequence).ok_or(Fault::CounterExhausted)
}

fn new_owner_id() -> Result<NonZeroU64, Fault> {
    let mut previous = LAST_OWNER.load(Ordering::Relaxed);
    loop {
        let mut incremented = previous;
        let owner = next(&mut incremented)?;
        match LAST_OWNER.compare_exchange_weak(
            previous,
            owner.get(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return Ok(owner),
            Err(observed) => previous = observed,
        }
    }
}

/// Threading and a real per-WebView ACK/delivery check belong to the owner.
/// This synchronous abstraction never trusts a transport's successful send
/// as evidence the selected consumer has processed the notification.
pub struct ClassroomStreams {
    owner: NonZeroU64,
    epoch: u64,
    lanes: [Option<Lane>; 2],
}

impl ClassroomStreams {
    pub fn new() -> Result<Self, Fault> {
        Ok(Self {
            owner: new_owner_id()?,
            epoch: 0,
            lanes: [None, None],
        })
    }

    pub fn open(&mut self, slot: WindowSlot) -> Result<Opened, Fault> {
        let binding = Binding {
            owner: self.owner,
            epoch: next(&mut self.epoch)?,
            slot,
        };
        let retired = self.lanes[slot.index()]
            .replace(Lane::new(binding))
            .map(|lane| lane.binding);
        Ok(Opened { binding, retired })
    }

    fn lane(&self, binding: Binding) -> Option<&Lane> {
        self.lanes[binding.slot.index()]
            .as_ref()
            .filter(|lane| lane.binding == binding)
    }

    fn change<R>(
        &mut self,
        binding: Binding,
        change: impl FnOnce(&mut Lane) -> Result<R, Fault>,
    ) -> Result<R, Fault> {
        let slot = &mut self.lanes[binding.slot.index()];
        let lane = slot
            .as_mut()
            .filter(|lane| lane.binding == binding)
            .ok_or(Fault::StaleBinding)?;
        let result = change(lane);
        if result.is_err() {
            // Discard only this window's private frame, queued and pending
            // events. The native caller must detach its transport and fence
            // already scheduled delivery callbacks with their receipts.
            *slot = None;
        }
        result
    }

    /// Bytes from the already verified turn subscriber only. After a fault,
    /// retire that subscriber, never the underlying background turn.
    pub fn feed(
        &mut self,
        binding: Binding,
        bytes: &[u8],
        project: impl FnMut(&str) -> Result<Projected, InvalidProjection>,
    ) -> Result<(), Fault> {
        self.change(binding, |lane| lane.feed(bytes, project))
    }

    /// A genuine clean EOF from the bound native transport, not a view close,
    /// broken read, HTTP status failure, or a [DONE] prefix on its own.
    pub fn clean_eof(&mut self, binding: Binding) -> Result<(), Fault> {
        self.change(binding, Lane::eof)
    }

    /// At most one notification in flight, even if the transport is happy to
    /// buffer more. Do not ACK when enqueuing or merely when HTTP is read.
    pub fn take(&mut self, binding: Binding) -> Result<Option<Delivery>, Fault> {
        self.change(binding, Lane::take_delivery)
    }

    /// The binding must come from the intended native target, not from the
    /// queued receipt alone (for example, after a window label is reused).
    pub fn is_current_delivery(&self, destination: Binding, receipt: Receipt) -> bool {
        destination == receipt.binding
            && self
                .lane(destination)
                .and_then(|lane| lane.in_flight)
                .is_some_and(|item| item.receipt == receipt)
    }

    /// Exact ACK from this verified, still attached source of the callback.
    /// The source is checked separately. Duplicates, a different window or
    /// ACKs from earlier epochs never advance a queue.
    pub fn acknowledge(&mut self, source: Binding, receipt: Receipt) -> bool {
        if !self.is_current_delivery(source, receipt) {
            return false;
        }
        let slot = &mut self.lanes[receipt.binding.slot.index()];
        if slot
            .as_mut()
            .and_then(|lane| lane.in_flight.take())
            .is_some_and(|item| matches!(item.event, ViewEvent::End(_)))
        {
            *slot = None;
        }
        true
    }

    /// Owner-supplied deadline for this one pending delivery, not a timer or
    /// a blanket disconnect. A stale timer cannot close a newer notification.
    pub fn expire_ack(&mut self, receipt: Receipt) -> bool {
        self.is_current_delivery(receipt.binding, receipt) && self.detach(receipt.binding)
    }

    /// View close/broken read: detach only this subscription, without an
    /// automatic reconnect, turn abort, or success notification.
    pub fn detach(&mut self, binding: Binding) -> bool {
        if self.lane(binding).is_none() {
            return false;
        }
        self.lanes[binding.slot.index()] = None;
        true
    }
}
