# Private native first-run adapter (not mounted)

`servePrivateFirstRunControl` is a Node module, not a runnable helper, route,
or a default bridge command. It does not start Next or a WebView. A future
native launcher supplies a raw private request stream and authority for
its current OS lease. The adapter never takes a path from the request, opens
a legacy source, imports, creates a profile, or makes a choice automatically.

Send exactly one of the following lines, including the final LF, then close
the request writer normally. The reader waits for clean EOF before any
operation. The entire request is bounded to 64 bytes and eight seconds.
Unknown fields, duplicates, alternate encodings, and trailing bytes fail.

```json
{"version":1,"op":"inspect"}
{"version":1,"op":"skip"}
```

`inspect` returns `{"version":1,"op":"state","state":"undecided"}`, with
`skipped` and `imported` also possible. A deliberate native skip returns
`{"version":1,"op":"skipped","changed":true}`, or `changed:false` without
replacing a prior skip. An error has `op:"error"` and one of
`invalid-request`, `lease-unavailable`, `choice-conflict`, or
`state-unavailable` in `code`. Replies are LF-terminated, with no path,
raw error, archive data, or credential. The native caller must send them
only on its private reply pipe. Cancellation, premature loss and deadline
expiry produce no reply. Request EOF is not lease revocation; a distinct
owner signal covers loss of authority.

The trusted owner revalidates the same existing canonical
`io.github.ericwang1358.learnharness.dsh/learning-profile` against the actual
held OS lock and directory. Its positive receipt includes a child-local
opaque epoch: a new lease over the same path must have a different
epoch. Neither path nor epoch is accepted in the operation frames. The
injected JS callback is not an OS lock or sealed native proof. It runs
before reading and is rechecked by the existing skip transaction before
publication. The owner keeps the same lease until the worker settles,
including cancellation and cleanup; a last positive check alone is not
a lifetime guarantee. If the outcome is ambiguous, only a new authorized
read-only inspect may resolve it. No automatic skip or import on reconnect.
Future runtime activation must transfer this lease without releasing it
and reacquiring it.

Only ordinary canonical local spelling is accepted. A Windows binder must
verify the canonical DOS path against its held directory handle; stripping
a UNC or extended-path prefix does not prove identity. Real Windows
startup, native bootstrap/lock coupling, resource bundling, GUI and
production activation are neither wired nor verified here.

```sh
node --import tsx --test tests/legacy-first-run-control.test.ts
```
