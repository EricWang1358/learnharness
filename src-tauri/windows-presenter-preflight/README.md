# Windows presenter preflight (veto only)

This private native library is not connected to the desktop shell and does not
create, show, or navigate a window. It has no renderer call, network endpoint,
origin allow-list, request logging, credential handling, or escape hatch.
Nothing here unlocks the existing presenter/first-run gate.

A future trusted native owner may give the Windows-only feature a handle to its
own hidden, isolated, inert WebViewWindow. The owner must already guarantee that
the window has never loaded application/remote content, that no script or
competing hook can race initialization or set a different response, and that no
other window uses the same browser context. This crate independently checks the
Tauri window is still hidden and its WebView2 top-level source equals the fixed
inert source `about:blank`, both on the UI STA before registration and before
reporting it. Null, empty, unknown, changed, or other sources do not pass. The
COM string is only compared with the fixed literal and immediately released;
it is not converted to text, retained, exposed, or logged. A blank source does
not prove that these ownership, history, isolation, or policy premises hold.

- Locked Tauri/Wry dispatches through `with_webview` to its UI thread. The
  adapter claims a single actual COM controller by IUnknown identity; a
  repeat installation cannot close a different owner’s controller.
- WebView2 must support `ICoreWebView2_22`; there is no older filter fallback.
  The native handler and process-failure observer are registered before the
  wildcard filter using the explicit all-resource-context and all-source-kinds
  values. Each observed matching request receives a fresh empty fixed 403 via
  `SetResponse`. Neither the request URL, request headers, body, nor any
  content data is read by a request callback.
- A successful UI dispatch is only pending. A five-second registration
  deadline, one-shot controller ownership, cancellation, and failure state
  are checked again at commit. The application must drive its UI event loop
  and poll; no timer on a separate thread or synchronous UI wait is created.
- `VetoInstalled` is borrowed, local, and revocable. It means only that the
  exact owned WebView2 accepted the native veto registration, not independent
  before-network evidence, authenticated routing, a current role generation,
  or permission to navigate. Nothing in this API accepts an allow callback or
  creates any presenter/allow proof.
- Fatal native errors permanently revoke evidence and return the fixed state
  `MustStopOwnedRuntime` to the future owner. The adapter attempts to close
  only the claimed controller on its UI STA and requests Tauri destruction
  without unhooking a live instance. Queued destruction is unconfirmed; only
  the actual Tauri destroyed event marks the window destroyed. Failed close or
  dispatch is sticky. If ownership or UI dispatch cannot be proved, there is
  no authorization and no claim that anything was shut down. No application
  exit, arbitrary window shutdown, or process-tree cleanup is attempted here.

Defensive API basis: [WebView2 UI STA](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/threading-model),
[modern request filter](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2_22),
[WebResourceRequested](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2#add_webresourcerequested),
and [controller close](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2controller#close).

From the repository root, using the already locked dependencies:

```sh
cargo test --manifest-path src-tauri/windows-presenter-preflight/Cargo.toml --locked --offline
cargo check --manifest-path src-tauri/windows-presenter-preflight/Cargo.toml --locked --offline --target x86_64-pc-windows-msvc --features native --tests
```

The first command tests only state, cancellation/timeout, identity claims,
bounded fixed comparison, and invalidation. The second compiles the actual
Windows APIs but does not link or execute the WebView. No real Windows runtime
or shell was used. Real coverage of document/iframe/subresource, worker,
redirect, streaming, and other browser-context cases, plus the prerequisite
owner and role-generation proof, remain separate release requirements.
