# Native presenter request policy (sealed)

This dependency-free crate checks the shape of a possible native-window
request. It is not connected to desktop-shell, the browser renderer, or a
runtime service. Its public decision is a veto, even when every request fact
and window stamp match. Neither a synthesized observation nor a real veto
installation receipt can create a permit or a desktop readiness proof.

A native owner would allocate a scope using the two separately verified
loopback bindings and a fixed role. A callback captures that window's
opaque current stamp outside renderer code. Closing a scope revokes it;
advancing its generation does not silently renew a callback. Future
adapters must apply decisions inside the same native ownership boundary.
An observed canonical authority means the original authority had the exact
literal host and explicit decimal port, not merely that URL normalization
produced that address. The crate accepts no URL strings, credential fields,
headers, serializer, or callback that can substitute its own decision.

## Product inventory, not an allowlist

- The Next classroom clean root renders the home. Individual chat pages
  and the guarded chat POST and thread stream have different methods and
  state. Next/RSC assets, settings, plugins, imports, provider actions,
  and API/SSE requests are not admitted by a matching origin.
- Native DSH's clean root has a separate role and port, after its own
  private bootstrap. The process broker's native entry is a revocable,
  opaque handle, not an authenticated browser session. Bootstrap,
  redirects, native DSH assets, API/stream traffic and other routes
  are outside this policy. No launcher capability enters it.

The two clean root shapes are only future eligibility information.
Distinct ports are **not** cookie isolation. Separate native browser stores,
a scoped native authentication channel, and exact route/method coverage
must be proven independently ([RFC 6265, section 8.5](https://www.rfc-editor.org/rfc/rfc6265#section-8.5)).
Do not infer a real sender from renderer metadata or a user-gesture flag.

## Platform gates still required

- **Windows / WebView2.** The modern [all-source filter](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2_22#addwebresourcerequestedfilterwithrequestsourcekinds)
  is installed before main navigation. Its registration only establishes
  that a hook exists, not that trusted-source and redirect attribution,
  worker/subresource coverage and default veto on failure all work under
  the pinned runtime. Navigation cancellation alone is not a network
  veto ([Microsoft's cancellation remarks](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2navigationstartingeventargs#get_cancel)).
- **macOS / WKWebView.** [Navigation delegates](https://developer.apple.com/documentation/webkit/wknavigationdelegate)
  are not a general HTTP(S) request veto, and a
  [custom scheme handler](https://developer.apple.com/documentation/webkit/wkwebviewconfiguration/seturlschemehandler%28_%3Aforurlscheme%3A%29?language=objc)
  cannot replace a scheme that WebKit handles natively.
  [Content-rule lists](https://developer.apple.com/documentation/webkit/wkcontentrulelist)
  do not by themselves establish owner, generation, auth, or measured
  full request coverage. There is no verified adapter here.
- **Linux / WebKitGTK.** The UI's
  [decide-policy](https://webkitgtk.org/reference/webkit2gtk/stable/signal.WebView.decide-policy.html)
  has navigation/new-window/download decisions, not a general pre-request
  veto. A web-process extension's
  [send-request](https://webkitgtk.org/reference/webkitgtk-web-process-extension/stable/signal.WebPage.send-request.html)
  can cancel covered requests and receives redirects. The pinned product
  still needs to prove early extension setup, correct window and generation,
  coverage of every relevant request class and fail-closed process lifecycle.

Before enabling any real presenter, require separately scoped synth-only
native evidence for blocking before send, redirect and wrong-window
denial, stale callback revocation, runtime loss, and independent storage.
Validate the exact product route/method inventory and readiness separately;
no rule or release gate changes are part of this crate.

    cargo test --locked --offline --manifest-path src-tauri/native-presenter-policy/Cargo.toml

These tests use typed, static synthetic facts only. They make no network
connection and do not exercise an actual WebView, runtime, or checkout.
