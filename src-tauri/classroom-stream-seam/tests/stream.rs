use learnharness_classroom_stream_seam::{
    Binding, ClassroomStreams, Delivery, End, Fault, InvalidProjection, Projected, ViewEvent,
    WindowSlot, CHUNK_BYTES, FRAME_BYTES, WINDOW_BACKLOG,
};
use std::io::{Cursor, Read};

const START: &[u8] = b"data: {\"type\":\"agent_start\"}\n\n";
const SNAPSHOT: &str = "data: {\"type\":\"message_update\",\"fixture\":\"例\"}\n\n";
const AUX: &[u8] = b"data: {\"type\":\"turn_start\"}\n\n";
const FINISH: &[u8] = b"data: {\"type\":\"agent_end\"}\n\n";
const SETTLED: &[u8] = b"data: {\"type\":\"turn-settled\"}\n\n";
const DONE: &[u8] = b"data: [DONE]\n\n";
const ERROR: &[u8] =
    b"data: {\"type\":\"error\",\"errorText\":\"fixture detail, not a view payload\"}\n\n";
const ABORTED: &[u8] = b"data: {\"type\":\"message_end\",\"fixtureStopReason\":\"aborted\"}\n\n";

// Exactly the invented fixtures, not a product JSON classifier. Even an
// intentionally secret-looking synthetic field has no place in ViewEvent.
fn fixture_projection(body: &str) -> Result<Projected, InvalidProjection> {
    match body {
        r#"{"type":"agent_start"}"# => Ok(Projected::AgentStart),
        r#"{"type":"message_update","fixture":"例"}"# => Ok(Projected::AssistantSnapshot),
        r#"{"type":"turn_start"}"# => Ok(Projected::Auxiliary),
        r#"{"type":"agent_end"}"# => Ok(Projected::AgentEnd),
        r#"{"type":"turn-settled"}"# => Ok(Projected::TurnSettled),
        r#"{"type":"error","errorText":"fixture detail, not a view payload"}"# => {
            Ok(Projected::ReportedError)
        }
        r#"{"type":"message_end","fixtureStopReason":"aborted"}"# => Ok(Projected::ReportedAbort),
        _ => Err(InvalidProjection),
    }
}

fn open(streams: &mut ClassroomStreams, slot: WindowSlot) -> Binding {
    streams.open(slot).unwrap().binding
}

fn push(streams: &mut ClassroomStreams, binding: Binding, bytes: &[u8]) {
    streams.feed(binding, bytes, fixture_projection).unwrap();
}

fn take(streams: &mut ClassroomStreams, binding: Binding, expected: ViewEvent) -> Delivery {
    let delivery = streams
        .take(binding)
        .unwrap()
        .expect("expected a notification");
    assert_eq!(delivery.event, expected);
    assert!(delivery.receipt.binding() == binding);
    assert!(streams.is_current_delivery(binding, delivery.receipt));
    delivery
}

fn drain_one(streams: &mut ClassroomStreams, binding: Binding, expected: ViewEvent) {
    let delivery = take(streams, binding, expected);
    assert!(streams.acknowledge(binding, delivery.receipt));
    assert!(!streams.acknowledge(binding, delivery.receipt));
}

#[test]
fn fragmented_utf8_frames_have_ordered_consumption_and_only_clean_end_means_refetch() {
    let mut streams = ClassroomStreams::new().unwrap();
    let primary = open(&mut streams, WindowSlot::Primary);
    let bytes = [START, AUX, SNAPSHOT.as_bytes(), FINISH, DONE].concat();
    let mut stream = Cursor::new(bytes);
    let mut chunk = [0; 7];
    loop {
        let size = stream.read(&mut chunk).unwrap();
        if size == 0 {
            break;
        }
        push(&mut streams, primary, &chunk[..size]);
    }

    let first = take(&mut streams, primary, ViewEvent::Began);
    assert_eq!(first.receipt.sequence().get(), 1);
    assert!(
        streams.take(primary).unwrap().is_none(),
        "send is not an ACK"
    );
    assert!(streams.acknowledge(primary, first.receipt));
    let second = take(&mut streams, primary, ViewEvent::SnapshotChanged);
    assert_eq!(second.receipt.sequence().get(), 2);
    assert!(!streams.acknowledge(primary, first.receipt));
    assert!(streams.acknowledge(primary, second.receipt));
    assert!(
        streams.take(primary).unwrap().is_none(),
        "[DONE] is not clean EOF"
    );

    streams.clean_eof(primary).unwrap();
    let final_frame = take(&mut streams, primary, ViewEvent::End(End::RefetchRequired));
    assert_eq!(final_frame.receipt.sequence().get(), 3);
    assert!(streams.acknowledge(primary, final_frame.receipt));
    assert!(matches!(streams.take(primary), Err(Fault::StaleBinding)));
}

#[test]
fn max_backlog_counts_in_flight_and_closes_only_the_slow_window() {
    let mut streams = ClassroomStreams::new().unwrap();
    let slow = open(&mut streams, WindowSlot::Primary);
    let other = open(&mut streams, WindowSlot::Secondary);
    push(&mut streams, slow, START);
    let unacknowledged = take(&mut streams, slow, ViewEvent::Began);
    for _ in 1..WINDOW_BACKLOG {
        push(&mut streams, slow, SNAPSHOT.as_bytes());
    }

    push(&mut streams, other, START);
    push(&mut streams, other, SNAPSHOT.as_bytes());
    let working = take(&mut streams, other, ViewEvent::Began);
    assert!(streams.take(other).unwrap().is_none());
    assert!(streams.take(slow).unwrap().is_none());

    assert_eq!(
        streams.feed(slow, SNAPSHOT.as_bytes(), fixture_projection),
        Err(Fault::Backlog)
    );
    assert!(matches!(streams.take(slow), Err(Fault::StaleBinding)));
    assert!(!streams.is_current_delivery(slow, unacknowledged.receipt));
    assert!(!streams.acknowledge(slow, unacknowledged.receipt));
    assert!(!streams.expire_ack(unacknowledged.receipt));

    assert!(streams.is_current_delivery(other, working.receipt));
    assert!(!streams.acknowledge(slow, working.receipt));
    assert!(streams.acknowledge(other, working.receipt));
    drain_one(&mut streams, other, ViewEvent::SnapshotChanged);
    push(&mut streams, other, FINISH);
    push(&mut streams, other, DONE);
    streams.clean_eof(other).unwrap();
    drain_one(&mut streams, other, ViewEvent::End(End::RefetchRequired));
}

#[test]
fn reopen_detaches_only_its_epoch_and_never_reuses_delivery_acknowledgements() {
    let mut streams = ClassroomStreams::new().unwrap();
    let old = open(&mut streams, WindowSlot::Primary);
    let secondary = open(&mut streams, WindowSlot::Secondary);
    push(&mut streams, old, START);
    let old_delivery = take(&mut streams, old, ViewEvent::Began);
    // Incomplete native bytes must not poison the successor's fresh framing.
    push(&mut streams, old, b"data: {\"type\":");
    push(&mut streams, secondary, START);
    let valid_secondary = take(&mut streams, secondary, ViewEvent::Began);

    let reopened = streams.open(WindowSlot::Primary).unwrap();
    assert!(reopened.retired == Some(old));
    let new = reopened.binding;
    let stale = streams.feed(old, SNAPSHOT.as_bytes(), |_| {
        panic!("stale input reached classifier")
    });
    assert_eq!(stale, Err(Fault::StaleBinding));
    assert_eq!(streams.clean_eof(old), Err(Fault::StaleBinding));
    assert!(!streams.detach(old));

    push(&mut streams, new, START);
    let new_delivery = take(&mut streams, new, ViewEvent::Began);
    assert_eq!(
        old_delivery.receipt.sequence(),
        new_delivery.receipt.sequence()
    );
    assert!(!streams.is_current_delivery(old, old_delivery.receipt));
    assert!(!streams.acknowledge(old, old_delivery.receipt));
    assert!(!streams.acknowledge(old, new_delivery.receipt));
    assert!(!streams.acknowledge(secondary, new_delivery.receipt));
    assert!(!streams.expire_ack(old_delivery.receipt));
    assert!(streams.is_current_delivery(new, new_delivery.receipt));
    assert!(streams.is_current_delivery(secondary, valid_secondary.receipt));

    assert!(streams.acknowledge(new, new_delivery.receipt));
    push(&mut streams, new, SNAPSHOT.as_bytes());
    let snapshot = take(&mut streams, new, ViewEvent::SnapshotChanged);
    assert!(
        !streams.expire_ack(new_delivery.receipt),
        "an older timer must not detach"
    );
    assert!(streams.expire_ack(snapshot.receipt));
    assert!(!streams.expire_ack(snapshot.receipt));
    assert!(streams.acknowledge(secondary, valid_secondary.receipt));
}

#[test]
fn different_broker_instances_cannot_accept_the_same_local_window_and_sequence() {
    let mut former = ClassroomStreams::new().unwrap();
    let old = open(&mut former, WindowSlot::Primary);
    push(&mut former, old, START);
    let old_delivery = take(&mut former, old, ViewEvent::Began);
    drop(former);

    let mut current = ClassroomStreams::new().unwrap();
    let new = open(&mut current, WindowSlot::Primary);
    push(&mut current, new, START);
    let delivery = take(&mut current, new, ViewEvent::Began);

    assert_eq!(old_delivery.receipt.sequence(), delivery.receipt.sequence());
    assert!(!current.acknowledge(new, old_delivery.receipt));
    assert!(!current.detach(old));
    assert!(current.acknowledge(new, delivery.receipt));
}

#[test]
fn retained_and_late_upstream_errors_never_become_success_or_expose_error_text() {
    for frames in [
        [ERROR, SETTLED, DONE].concat(),
        [START, FINISH, ERROR, DONE].concat(),
    ] {
        let had_start = frames.starts_with(START);
        let mut streams = ClassroomStreams::new().unwrap();
        let primary = open(&mut streams, WindowSlot::Primary);
        push(&mut streams, primary, &frames);
        if had_start {
            drain_one(&mut streams, primary, ViewEvent::Began);
        }
        assert!(streams.take(primary).unwrap().is_none());
        streams.clean_eof(primary).unwrap();
        let event = take(&mut streams, primary, ViewEvent::End(End::UpstreamProblem));
        assert_eq!(format!("{:?}", event.event), "End(UpstreamProblem)");
    }
}

#[test]
fn done_alone_after_begin_is_not_a_semantic_end_or_abort_acknowledgement() {
    let mut streams = ClassroomStreams::new().unwrap();
    let a = open(&mut streams, WindowSlot::Primary);
    push(&mut streams, a, START);
    assert_eq!(
        streams.feed(a, DONE, fixture_projection),
        Err(Fault::MissingSemanticEnd)
    );
    assert!(matches!(streams.take(a), Err(Fault::StaleBinding)));

    let b = open(&mut streams, WindowSlot::Primary);
    push(&mut streams, b, &[START, ABORTED, FINISH, DONE].concat());
    streams.clean_eof(b).unwrap();
    drain_one(&mut streams, b, ViewEvent::Began);
    drain_one(&mut streams, b, ViewEvent::End(End::UpstreamAborted));
}

#[test]
fn detach_before_eof_retires_only_the_view_and_emits_no_remote_abort_or_success() {
    let mut streams = ClassroomStreams::new().unwrap();
    let closing = open(&mut streams, WindowSlot::Primary);
    let other = open(&mut streams, WindowSlot::Secondary);
    push(&mut streams, closing, &[START, FINISH, DONE].concat());
    push(&mut streams, other, START);
    let receipt = take(&mut streams, closing, ViewEvent::Began).receipt;
    assert!(streams.detach(closing));
    assert!(!streams.is_current_delivery(closing, receipt));
    assert_eq!(streams.clean_eof(closing), Err(Fault::StaleBinding));
    drain_one(&mut streams, other, ViewEvent::Began);
}

#[test]
fn unsupported_record_dialect_bad_utf8_or_unvalidated_projection_fails_closed() {
    for raw in [
        b"event: classroom\ndata: {\"type\":\"agent_start\"}\n\n".as_slice(),
        b": ping\n\n",
        b"data: {\"type\":\"agent_start\"}\r\n\n",
        b"data: {\ndata: }\n\n",
        b"data: {\xff}\n\n",
        b"data: false\n\n",
    ] {
        let mut streams = ClassroomStreams::new().unwrap();
        let primary = open(&mut streams, WindowSlot::Primary);
        assert_eq!(
            streams.feed(primary, raw, fixture_projection),
            Err(Fault::MalformedRecord)
        );
        assert!(matches!(streams.take(primary), Err(Fault::StaleBinding)));
    }

    let mut streams = ClassroomStreams::new().unwrap();
    let unknown = open(&mut streams, WindowSlot::Primary);
    assert_eq!(
        streams.feed(
            unknown,
            b"data: {\"type\":\"not-a-projected-fixture\"}\n\n",
            fixture_projection
        ),
        Err(Fault::RejectedProjection)
    );
    let wrong_order = open(&mut streams, WindowSlot::Primary);
    assert_eq!(
        streams.feed(wrong_order, SNAPSHOT.as_bytes(), fixture_projection),
        Err(Fault::UnexpectedOrder)
    );
}

#[test]
fn partial_eof_or_extra_bytes_after_done_cannot_be_promoted_to_a_terminal_notification() {
    for suffix in [b"data: [DONE]\n".as_slice(), b"", b"data: {"] {
        let mut streams = ClassroomStreams::new().unwrap();
        let primary = open(&mut streams, WindowSlot::Primary);
        push(&mut streams, primary, &[START, FINISH, suffix].concat());
        assert_eq!(streams.clean_eof(primary), Err(Fault::Truncated));
        assert!(matches!(streams.take(primary), Err(Fault::StaleBinding)));
    }
    let mut streams = ClassroomStreams::new().unwrap();
    let trailing = open(&mut streams, WindowSlot::Primary);
    let malformed = [START, FINISH, DONE, b"x"].concat();
    assert_eq!(
        streams.feed(trailing, &malformed, fixture_projection),
        Err(Fault::UnexpectedOrder)
    );
    assert!(matches!(streams.take(trailing), Err(Fault::StaleBinding)));
}

#[test]
fn raw_chunk_and_accumulated_frame_have_independent_limits() {
    let mut streams = ClassroomStreams::new().unwrap();
    let chunk = open(&mut streams, WindowSlot::Primary);
    assert_eq!(
        streams.feed(chunk, &vec![b'x'; CHUNK_BYTES + 1], fixture_projection),
        Err(Fault::Oversize)
    );

    let frame = open(&mut streams, WindowSlot::Primary);
    let mut partial = b"data: {".to_vec();
    partial.resize(FRAME_BYTES, b'x');
    for bytes in partial.chunks(1024) {
        push(&mut streams, frame, bytes);
    }
    assert_eq!(
        streams.feed(frame, b"}", fixture_projection),
        Err(Fault::Oversize)
    );
    assert!(matches!(streams.take(frame), Err(Fault::StaleBinding)));
}

#[test]
fn a_no_running_turn_has_no_began_notification_and_proposes_only_a_refetch_after_eof() {
    let mut streams = ClassroomStreams::new().unwrap();
    let primary = open(&mut streams, WindowSlot::Primary);
    push(&mut streams, primary, SETTLED);
    assert!(streams.take(primary).unwrap().is_none());
    push(&mut streams, primary, DONE);
    assert!(streams.take(primary).unwrap().is_none());
    streams.clean_eof(primary).unwrap();
    drain_one(&mut streams, primary, ViewEvent::End(End::RefetchRequired));
    assert!(matches!(streams.take(primary), Err(Fault::StaleBinding)));
}
