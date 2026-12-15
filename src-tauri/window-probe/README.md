# Synthetic native-window diagnostic

This is an independent, unpublished test executable. It does not build an
installer, start LearnHarness or DSH, visit an external site, or open an
existing browser or AppData profile. It has no IPC commands, renderer
capabilities, global Tauri object, updater, or login. The native window uses
an ephemeral browser context and a newly created temporary directory where
the engine supports one. Run it only in a dedicated test session, not
against a user installation.

One IPv4 loopback listener serves exactly two fixed synthetic documents.
The native page-load and document-title callbacks must witness both pages;
a corresponding GET must also have been served. After that, the application
asks the same actual WebView to navigate to an unapproved route on the same
listener. The native policy must deny it and the listener must not observe
its GET. An attempted about:blank popup has no network target. Its native
new-window callback must return denial; no second Tauri WebView window may
be registered. Neither a renderer script nor the HTTP fixture can declare
that a callback happened.

The server examines only the exact method, fixed route and version on the
first request line, one byte at a time. It does not read request headers or
bodies, record individual request content, or accept a caller-supplied
target. It sends a restrictive CSP with no external resources. The only
script invoked by Rust asks for the empty diagnostic popup. Browser
security is not relaxed to make that attempt reach the native callback.

## Local commands

No display is used by the policy and HTTP fixture tests:

    cargo test --locked --manifest-path src-tauri/window-probe/Cargo.toml

Build the diagnostic with a supported Rust toolchain and the
[Tauri desktop prerequisites](https://v2.tauri.app/start/prerequisites/):

    cargo build --locked --manifest-path src-tauri/window-probe/Cargo.toml --features native --bin learnharness-window-probe

In a dedicated graphical test session (WebView2 on Windows, WKWebView on
macOS, or WebKitGTK on Linux):

    cargo run --locked --manifest-path src-tauri/window-probe/Cargo.toml --features native --bin learnharness-window-probe

On Linux the invocation can run under a local dbus-run-session and
xvfb-run with a unique display and the X server option -nolisten tcp,
when the runner supports them without changing browser or system sandbox
settings. Give the native executable a separate hard timeout (for example,
45 seconds after the build). The probe's own callback waits are bounded;
native toolkit initialization can still require a runner timeout.

A platform that suppresses the popup before Tauri can observe its callback
reports popup_callback_unobserved, not a pass. The fixed reply does not
expose ports, paths, request data, OS environment, or profile details. A
pass demonstrates only these controlled native-window behaviors; it does
not verify production authentication, storage isolation against other
applications, streaming, or release readiness.
