//! WebView2 request gate for this synthetic fixture only. The COM interfaces
//! below are the typed bindings used by the locked Wry version. Keep every
//! call in the WebView's UI apartment; the worker receives only an outcome.

use crate::{
    policy::{Route, Scope},
    Outcome,
};
use std::sync::{
    atomic::{AtomicBool, Ordering::SeqCst},
    mpsc, Arc, OnceLock,
};
use tauri::{webview::PlatformWebview, WebviewWindow};
use webview2_com::{
    CoTaskMemPWSTR,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2WebResourceRequestedEventArgs, ICoreWebView2_22,
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    WebResourceRequestedEventHandler,
};
use windows_core::{w, Interface, PWSTR};

#[derive(Default)]
pub(crate) struct RequestWitness {
    installed: AtomicBool,
    first_seen: AtomicBool,
    next_seen: AtomicBool,
    denied_403_seen: AtomicBool,
    failure: OnceLock<&'static str>,
}

impl RequestWitness {
    pub(crate) fn ready(&self) -> bool {
        self.installed.load(SeqCst) && self.failure().is_none()
    }

    pub(crate) fn failure(&self) -> Option<&'static str> {
        self.failure.get().copied()
    }

    pub(crate) fn denied_403_seen(&self) -> bool {
        self.denied_403_seen.load(SeqCst)
    }

    pub(crate) fn seen(&self, route: Route) -> bool {
        match route {
            Route::First => self.first_seen.load(SeqCst),
            Route::Next => self.next_seen.load(SeqCst),
            _ => false,
        }
    }

    fn record(&self, route: Route) -> bool {
        if !self.ready() {
            return false;
        }
        // These marks can come only from an admitted native pre-request,
        // not the URL policy, page-load callback, renderer, or test server.
        match route {
            Route::First => self.first_seen.store(true, SeqCst),
            Route::Next => self.next_seen.store(true, SeqCst),
            _ => return false,
        }
        true
    }
}

pub(crate) fn attach(
    window: &WebviewWindow,
    scope: Scope,
    witness: Arc<RequestWitness>,
) -> Result<mpsc::Receiver<Outcome>, &'static str> {
    let (send, receive) = mpsc::sync_channel(1);
    window
        .with_webview(move |view| {
            let _ = send.send(install(view, scope, witness));
        })
        .map_err(|_| "pre_request_dispatch")?;
    Ok(receive)
}

#[allow(unsafe_code)]
fn install(view: PlatformWebview, scope: Scope, witness: Arc<RequestWitness>) -> Outcome {
    let controller = view.controller();
    // SAFETY: Tauri calls this on the existing WebView2 UI apartment while
    // its typed controller and environment are live.
    let webview = unsafe { controller.CoreWebView2() }.map_err(|_| "pre_request_core")?;
    let modern = webview
        .cast::<ICoreWebView2_22>()
        .map_err(|_| "pre_request_api_unavailable")?;
    // A fixed in-engine response with no body, path, or request metadata.
    let blocked = unsafe {
        view.environment().CreateWebResourceResponse(
            None,
            403,
            w!("Forbidden"),
            w!("Content-Length: 0\r\nCache-Control: no-store\r\n"),
        )
    }
    .map_err(|_| "pre_request_response_unavailable")?;

    let state = Arc::clone(&witness);
    let handler_controller = controller.clone();
    let handler = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else {
            fail_closed(
                &handler_controller,
                None,
                &state,
                "pre_request_event_unavailable",
            );
            return Ok(());
        };
        let route = if state.ready() {
            let Some(route) = request_route(&args, &scope) else {
                fail_closed(
                    &handler_controller,
                    Some(&args),
                    &state,
                    "pre_request_metadata_unavailable",
                );
                return Ok(());
            };
            route
        } else {
            Route::Other
        };
        if state.record(route) {
            return Ok(()); // only the existing fixture's two exact document GETs
        }
        // SAFETY: the event args and response belong to this same UI
        // apartment. Successfully setting the response bypasses the network.
        if unsafe { args.SetResponse(&blocked) }.is_err() {
            fail_closed(
                &handler_controller,
                Some(&args),
                &state,
                "pre_request_response_failed",
            );
        } else if route == Route::Denied {
            state.denied_403_seen.store(true, SeqCst);
        }
        Ok(())
    }));

    let mut token = 0;
    unsafe { webview.add_WebResourceRequested(&handler, &mut token) }
        .map_err(|_| "pre_request_handler_unavailable")?;
    // No legacy two-parameter fallback: it does not cover all frame and
    // worker sources. Install the wildcard before any HTTP navigation.
    if unsafe {
        modern.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )
    }
    .is_err()
    {
        let _ = unsafe { webview.remove_WebResourceRequested(token) };
        return Err("pre_request_filter_unavailable");
    }
    witness.installed.store(true, SeqCst);
    Ok(())
}

#[allow(unsafe_code)]
fn request_route(
    args: &ICoreWebView2WebResourceRequestedEventArgs,
    scope: &Scope,
) -> Option<Route> {
    let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
    // SAFETY: all getters use typed out parameters in the originating event
    // callback. The binding frees returned COM strings; nothing is logged.
    unsafe { args.ResourceContext(&mut context) }.ok()?;
    if context != COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
        return Some(Route::Other);
    }
    let request = unsafe { args.Request() }.ok()?;
    let mut method = PWSTR::null();
    let read_method = unsafe { request.Method(&mut method) };
    let method = native_text(method, read_method)?;
    if method != "GET" {
        return Some(Route::Other);
    }
    let mut uri = PWSTR::null();
    let read_uri = unsafe { request.Uri(&mut uri) };
    let uri = native_text(uri, read_uri)?;
    Some(scope.request_route(&method, &uri))
}

#[allow(unsafe_code)]
fn native_text(value: PWSTR, status: windows_core::Result<()>) -> Option<String> {
    // Take ownership even before checking HRESULT. Read only a successful,
    // non-null, nonempty UTF-16 result while the RAII holder remains live.
    let _memory = CoTaskMemPWSTR::from(value);
    status.ok()?;
    if value.is_null() {
        return None;
    }
    // SAFETY: the supplied typed getter succeeded and the caller owns its
    // NUL-terminated COM buffer above for the lifetime of this conversion.
    let text = unsafe { value.to_string() }.ok()?;
    (!text.is_empty()).then_some(text)
}

#[allow(unsafe_code)]
fn fail_closed(
    controller: &ICoreWebView2Controller,
    args: Option<&ICoreWebView2WebResourceRequestedEventArgs>,
    witness: &RequestWitness,
    reason: &'static str,
) {
    let _ = witness.failure.set(reason);
    // Do not rely on a callback HRESULT to cancel the request. Keep a
    // deferral uncompleted when available, and synchronously close this
    // WebView rather than letting a denied request proceed.
    // SAFETY: still inside the originating UI-apartment event callback.
    let _deferral = args.and_then(|args| unsafe { args.GetDeferral().ok() });
    if unsafe { controller.Close() }.is_err() {
        // Diagnostic only: no continuation after the engine cannot confirm
        // denial or shutdown. Never include the request or COM error.
        eprintln!("window_probe=fail reason=pre_request_shutdown_unconfirmed");
        std::process::exit(1);
    }
}
