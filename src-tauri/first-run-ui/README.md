# Isolated native first-run presenter

This crate is not installed in the desktop shell. It registers no renderer
command, plugin, capability, HTTP route, environment switch, or command-line
path. It does not discover old profiles or read/write a profile itself.

- **导入旧资料一次** opens a single native directory picker. Only the selected
  directory reaches the trusted owner. Cancel, an invalid selection, or a
  missing/revoked source guard leaves the choice pending; none can fall back
  to Skip. There is no preferred or app-supplied starting path.
- **不导入，直接开始 DSH** is the only action that can commit Skip. It never
  opens the picker or verifies, opens, or discovers an old folder.
- **关闭，尚未选择** is the default. Closing, cancellation, and unrecognized
  responses leave the choice pending. An unacknowledged transaction is not
  permission to try either decision again: read the same slot on restart.

Linux uses GTK 3 bindings at the same version as the Tauri shell. macOS uses
[rfd 0.17.2](https://docs.rs/rfd/0.17.2/rfd/) directly, without adding a
Tauri plugin or an IPC surface. Both pickers request no directory creation.
They are not a filesystem sandbox. **Windows is unavailable before any
profile lookup, dialog, or commit.** The rfd Windows backend does not enforce
the no-create-directories option: even if the app itself never wrote to the
old data, the user could create a folder through that picker. Windows links
neither picker here. It must remain unavailable until an appropriate native
selector and real clicks/keyboard behavior have been verified.

## Trusted startup contract

The actual native startup owner must validate its application identity and
acquire the existing exclusive AppData lease. The fork's only business
directory is `AppHandle.path().app_data_dir()/learning-profile`. Inspect that
slot under the lease before any WebView or service starts. Opening or dismissing
the prompt does not initialize business data. The lease must remain held
through selection, private commit and receipt, and be handed to the runtime
owner without a release/reacquire gap.

A native directory selection comes from the user, but is not evidence of a
closed source. Before reading it, the native owner must have either positive
exclusion of the original writer **and its children** for the duration of the
transaction, or a held trusted read-only snapshot of the selected root.
One-time process or timestamp checks and Electron's singleton lock alone do
not establish this. The owner verifies the canonical root, its identity and
format, and refuses unresolved links and unsupported mounts.

Only then may the owner invoke the existing
`completeLegacyFirstRunChoice` in `src/server/legacy-first-run-flow.ts` through a
future private transaction entry. Keep the same fork lease and source hold
through all checkpoints and confirmation of the single atomic `legacy-archive`
slot write. Revalidate them at the transaction's existing checkpoints. A one-off
boolean, an environment variable, or an arbitrary directory string is not
proof. This crate does not supply that private transport, a concrete
quiescence/snapshot verifier, or either of the shell's sealed launch proofs.

The old `app/api/graph/import/route.ts` parses uploaded notes for in-memory
extraction. The `NotesSource` contract and `src/store/graph.ts` write
`data/graph/sources.json` bookkeeping, not a fixed notes-body store. The
archive shows notes metadata with body unavailable; it never follows older
file-path labels. Old files, live lessons, credentials and pending tool
state are not part of this native presentation.

## Verify

    cargo test --manifest-path src-tauri/first-run-ui/Cargo.toml --locked --offline
    cargo test --manifest-path src-tauri/first-run-ui/Cargo.toml --locked --offline --features native

GTK development files are required for the Linux native feature. Cross
checking Windows or macOS is not a native UI test. On an authorized desktop
runner with synthetic folders only, the manual no-storage preview can be
run under `cargo run --features native --example native_preview` in this crate.
It cannot introduce an archive, save Skip, start a service, or output a
selected path. Verify Import followed by cancel/selection, explicit Skip,
title-bar close, Escape, and default Return. Windows can only report
`DialogUnavailable`. Do not try this with a live old profile.
