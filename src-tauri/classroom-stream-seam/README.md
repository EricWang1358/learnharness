# Classroom turn stream seam (unmounted)

This dependency-free Rust library is a headless contract, not a Tauri window,
service, or command. It handles only a turn subscriber already selected and
verified by its future native owner. It never accepts a URL, cookie, request
headers, session token, raw response object, user record, tool job, or model
configuration. Nothing here is registered for use by a renderer.

## Observed product contracts

- [The DSH turn](../../src/server/dsh-chat.ts) emits full assistant
  **snapshots** and agent/control events using
  [the shared turn SSE](../../src/server/pi/ui-stream.ts).
  [The reattach handler](../../app/api/chats/%5Bid%5D/stream/route.ts)
  subscribes to replay plus live progress. This narrowly uses one
  `data: <JSON>\n\n` line per event and the literal `data: [DONE]\n\n`.
  It is not [the notification bus](../../src/server/events-stream.ts),
  which also uses named events and heartbeats.
- A full `[DONE]` is framing, not a semantic success. For example, the
  DSH path closes its subscriber in `finally` even when a cancel or worker
  disconnect did not deliver `agent_end`. The no-running
  [reattach response](../../src/server/turn-runs.ts) emits `turn-settled`,
  possibly preceded by a retained error. Also consider upstream errors
  reported inside assistant messages; never relay verbatim error text.
- Cancelling a view **only detaches** it. Remotely aborting a running turn
  is [a separate, authorized operation](../../app/api/activity/abort/route.ts),
  never inferred from a closed view, slow consumer, or missing frame.

## Contract and limits

The framer accepts only the product's single-line LF records, with a fixed
64 KiB limit on both an input chunk and a whole frame. A future native JSON
classifier must validate a full record, role, and intended authority and
map it to one of the fixed `Projected` tags, including explicit reported
error/abort. The library does **not** parse or validate JSON itself. The
classifier sees one bounded borrowed payload on the trusted side. Nothing
identifying its contents (message bodies, arbitrary fields, error text,
tokens or headers) becomes an outbound notification. The synthetic
projection in the tests is not that production classifier.

The two slots stand for independent trusted windows. Each open binds a
fresh, owner-scoped epoch, with up to eight content-free notifications
queued **including** at most one in flight. Only the verified recipient's
exact **consumption** acknowledgement with its independently bound window
and current epoch frees that in-flight slot. Any
backlog or protocol fault purges and retires this lane only. An explicit
deadline for a particular outstanding receipt can retire just that lane;
old ACKs, bytes and timers cannot consume or close the next generation.
A native consumer must retire the bound transport and recheck the receipt
at actual delivery; this is not a promise to undo something already seen,
nor does it assume that Tauri Channel buffering provides backpressure.

Emit a sanitized terminal only after a known semantic end or explicit
reported upstream issue, the full `[DONE]` frame, and a real clean EOF.
A normal completion or already-settled result only requests a refetch; it
does not authorize one, confirm durable state, or report teaching success.
A partial record, clean EOF without framing, unvalidated JSON classification,
extra trailing bytes and a bare `[DONE]` without semantic evidence fail
closed. An interrupted transport or view simply detaches this subscription.

The tests exercise the contract over invented split byte streams and exact
synthetic classifications. Production HTTP/JSON authentication and limits,
renderer-side typed presentation and confirmed ACK handling, any actual
Tauri/WebView operation, native DSH window logs, and three-platform behavior
remain unverified.

```sh
cargo test --manifest-path src-tauri/classroom-stream-seam/Cargo.toml --locked --offline
```
