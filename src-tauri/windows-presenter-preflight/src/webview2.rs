use crate::{
    lifecycle::{matches_inert_source, Claims, Lifecycle, UiDispatch},
    Failure, VetoStatus,
};
use std::{
    cell::RefCell,
    marker::PhantomData,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{webview::PlatformWebview, WebviewWindow, WindowEvent, Wry};
use webview2_com::{
    CoTaskMemPWSTR,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Environment,
        ICoreWebView2WebResourceRequestedEventArgs, ICoreWebView2WebResourceResponse,
        ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    ProcessFailedEventHandler, WebResourceRequestedEventHandler,
};
use windows_core::{w, Error, IUnknown, Interface, HRESULT, PCWSTR, PWSTR};

const INSTALL_LIMIT: Duration = Duration::from_secs(5);

thread_local! {
    static CLAIMS: RefCell<Claims> = RefCell::new(Claims::default());
}

/// A native veto installation attempt, not permission to show or navigate a window.
///
/// Only a trusted application owner may supply its own not-yet-shown, isolated
/// window, with no preflight navigation, script, hooks overriding this veto, or
/// sensitive state. This adapter cannot prove that construction history. It
/// does not build or present a window, nor enable access after installation.
#[must_use = "retain the owner, poll from the application loop, and stop owned work on failure"]
pub struct WindowsRequestVeto {
    window: WebviewWindow<Wry>,
    lifecycle: Arc<Lifecycle>,
}

/// Live, nontransferable proof only that the specific WebView2 accepted the
/// default-deny registration. This cannot authorize navigation, an allow rule,
/// authentication, a policy generation, or engine coverage.
#[must_use]
pub struct VetoInstalled<'veto> {
    owner: &'veto WindowsRequestVeto,
    _not_send_or_sync: PhantomData<Rc<()>>,
}

impl WindowsRequestVeto {
    pub fn install_for_owned_hidden_window(window: WebviewWindow<Wry>) -> Self {
        let lifecycle = Arc::new(Lifecycle::new(Instant::now() + INSTALL_LIMIT));
        let destroyed = lifecycle.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                destroyed.window_destroyed();
            }
        });
        let dispatch = UiDispatch::new(lifecycle.clone());
        let ui_window = window.clone();
        if window
            .with_webview(move |native| install_on_ui(native, ui_window, dispatch.enter()))
            .is_err()
        {
            lifecycle.revoke(Failure::UiUnavailable);
        }
        Self { window, lifecycle }
    }

    /// Nonblocking. Dispatch success is not installation; callers must drive
    /// the application event loop and observe the terminal status.
    pub fn status(&self) -> VetoStatus {
        let (status, _) = self.lifecycle.observe(Instant::now());
        if matches!(status, VetoStatus::MustStopOwnedRuntime { .. }) {
            self.queue_close_if_owned();
            return self.lifecycle.observe(Instant::now()).0;
        }
        status
    }

    pub fn installed_veto(&self) -> Option<VetoInstalled<'_>> {
        (self.status() == VetoStatus::DefaultDenyInstalled).then_some(VetoInstalled {
            owner: self,
            _not_send_or_sync: PhantomData,
        })
    }

    pub fn cancel(&self) {
        self.lifecycle.revoke(Failure::Cancelled);
        self.queue_close_if_owned();
    }

    fn queue_close_if_owned(&self) {
        if !self.lifecycle.try_queue_close() {
            return;
        }
        let lifecycle = self.lifecycle.clone();
        let ui_window = self.window.clone();
        if self
            .window
            .with_webview(move |native| {
                if lifecycle.is_destroyed() {
                    return;
                }
                let controller = native.controller();
                let proven_owner = controller.cast::<IUnknown>().ok().is_some_and(|identity| {
                    let key = Interface::as_raw(&identity) as usize;
                    CLAIMS
                        .try_with(|claims| {
                            claims
                                .try_borrow()
                                .ok()
                                .is_some_and(|claims| claims.owns(key, &lifecycle))
                        })
                        .unwrap_or(false)
                });
                if proven_owner {
                    close_on_ui(&controller, &ui_window, &lifecycle);
                } else {
                    lifecycle.close_dispatch_failed();
                }
            })
            .is_err()
        {
            self.lifecycle.close_dispatch_failed();
        }
    }
}

impl Drop for WindowsRequestVeto {
    fn drop(&mut self) {
        self.cancel();
    }
}

impl VetoInstalled<'_> {
    pub fn is_current(&self) -> bool {
        self.owner.status() == VetoStatus::DefaultDenyInstalled
    }
}

fn install_on_ui(native: PlatformWebview, window: WebviewWindow<Wry>, lifecycle: Arc<Lifecycle>) {
    let controller = native.controller();
    // QueryInterface obtains the canonical identity of this controller without
    // using labels, renderer values, or an HWND that could be recycled.
    let identity: IUnknown = match controller.cast() {
        Ok(identity) => identity,
        Err(_) => {
            lifecycle.revoke(Failure::ControllerUnavailable);
            // The window is not proven ours to destroy. The owner receives
            // MustStopOwnedRuntime with unconfirmed teardown instead.
            return;
        }
    };
    let key = Interface::as_raw(&identity) as usize;
    let claim = CLAIMS.try_with(|claims| {
        claims
            .try_borrow_mut()
            .ok()
            .map(|mut claims| claims.claim(key, &lifecycle))
    });
    match claim {
        Ok(Some(true)) => {}
        Ok(Some(false)) => {
            lifecycle.revoke(Failure::DuplicateController);
            return;
        }
        _ => {
            lifecycle.revoke(Failure::StateUnavailable);
            return;
        }
    }
    if !lifecycle.begin(Instant::now()) {
        close_on_ui(&controller, &window, &lifecycle);
        return;
    }
    if !matches!(window.is_visible(), Ok(false)) {
        fail_on_ui(Failure::WindowNotHidden, &controller, &window, &lifecycle);
        return;
    }
    // SAFETY: these owned COM pointers come from Tauri's with_webview on the
    // controller's STA; no pointer crosses a dispatcher or leaves this thread.
    let Ok(webview) = (unsafe { controller.CoreWebView2() }) else {
        fail_on_ui(
            Failure::ControllerUnavailable,
            &controller,
            &window,
            &lifecycle,
        );
        return;
    };
    if !is_exact_blank(&webview) {
        fail_on_ui(Failure::WindowNotBlank, &controller, &window, &lifecycle);
        return;
    }
    if let Err(reason) = register(
        &webview,
        &native.environment(),
        &controller,
        &window,
        &lifecycle,
    ) {
        fail_on_ui(reason, &controller, &window, &lifecycle);
        return;
    }
    // Even the installed veto is not reported for a now-visible or nonblank
    // window. This cannot prove the complete history or replace native ownership.
    if !matches!(window.is_visible(), Ok(false)) {
        fail_on_ui(Failure::WindowNotHidden, &controller, &window, &lifecycle);
        return;
    }
    if !is_exact_blank(&webview) {
        fail_on_ui(Failure::WindowNotBlank, &controller, &window, &lifecycle);
        return;
    }
    // Cancellation or an expired UI dispatch may win while COM registers.
    if !lifecycle.commit_registration(Instant::now()) {
        close_on_ui(&controller, &window, &lifecycle);
    }
}

fn is_exact_blank(webview: &ICoreWebView2) -> bool {
    let mut result = PWSTR::null();
    // SAFETY: the STA-bound WebView is owned on this thread; the out parameter
    // is initialized writable storage. On success WebView2 returns a
    // NUL-terminated COM string whose allocation belongs to this caller.
    if unsafe { webview.Source(&mut result) }.is_err() {
        return false;
    }
    let source = CoTaskMemPWSTR::from(result);
    let borrowed = source.as_ref();
    let ptr = borrowed.as_pcwstr().as_ptr();
    if ptr.is_null() {
        return false;
    }
    matches_inert_source(|index| {
        // SAFETY: the fixed predicate reads at most its literal plus its
        // terminator. All prior code units matched nonzero characters, so it
        // never walks past the first NUL. The borrowed COM string is still live.
        unsafe { ptr.add(index).read() }
    })
}

fn register(
    webview: &ICoreWebView2,
    environment: &ICoreWebView2Environment,
    controller: &ICoreWebView2Controller,
    window: &WebviewWindow<Wry>,
    lifecycle: &Arc<Lifecycle>,
) -> Result<(), Failure> {
    let modern = webview
        .cast::<ICoreWebView2_22>()
        .map_err(|_| Failure::ModernFilterUnavailable)?;
    // Probe construction of the exact response at installation, and create a
    // fresh response for each callback so nothing request-owned is reused.
    deny_response(environment).map_err(|_| Failure::NativeRegistrationFailed)?;
    let fatal_state = lifecycle.clone();
    let fatal_controller = controller.clone();
    let fatal_window = window.clone();
    let process_failure = ProcessFailedEventHandler::create(Box::new(move |_, _| {
        fail_on_ui(
            Failure::NativeProcessFailed,
            &fatal_controller,
            &fatal_window,
            &fatal_state,
        );
        Ok(())
    }));

    let veto = NativeVeto {
        environment: environment.clone(),
        controller: controller.clone(),
        window: window.clone(),
        lifecycle: lifecycle.clone(),
    };
    let request =
        WebResourceRequestedEventHandler::create(Box::new(move |_, args| veto.respond(args)));
    // SAFETY: the WebView2 COM objects and synchronous event callbacks are
    // confined to the same UI STA. Event tokens point to initialized stack
    // locals for these calls; the native WebView owns the registered handler
    // references. We never remove a filter/handler from a live controller.
    unsafe {
        let mut process_token = 0;
        let mut request_token = 0;
        webview
            .add_ProcessFailed(&process_failure, &mut process_token)
            .and_then(|()| webview.add_WebResourceRequested(&request, &mut request_token))
            .and_then(|()| {
                modern.AddWebResourceRequestedFilterWithRequestSourceKinds(
                    w!("*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )
            })
            .map_err(|_| Failure::NativeRegistrationFailed)
    }
}

struct NativeVeto {
    environment: ICoreWebView2Environment,
    controller: ICoreWebView2Controller,
    window: WebviewWindow<Wry>,
    lifecycle: Arc<Lifecycle>,
}

impl NativeVeto {
    fn respond(
        &self,
        args: Option<ICoreWebView2WebResourceRequestedEventArgs>,
    ) -> windows_core::Result<()> {
        if let Some(args) = args {
            if let Ok(response) = deny_response(&self.environment) {
                // SAFETY: WebView2 invokes this callback on its STA. The fresh
                // response and COM args are alive during this synchronous call.
                if unsafe { args.SetResponse(&response) }.is_ok() {
                    return Ok(());
                }
            }
        }
        // Do not return success without a fixed response. The close request is
        // made on this same UI thread before returning; a failed close does
        // not assert the request was rejected or that the window was removed.
        fail_on_ui(
            Failure::NativeVetoFailed,
            &self.controller,
            &self.window,
            &self.lifecycle,
        );
        Err(Error::from_hresult(HRESULT(0x80004005_u32 as i32)))
    }
}

impl Drop for NativeVeto {
    fn drop(&mut self) {
        self.lifecycle.hook_released();
    }
}

fn deny_response(
    environment: &ICoreWebView2Environment,
) -> windows_core::Result<ICoreWebView2WebResourceResponse> {
    // SAFETY: this is called only on the environment's UI STA, with a null
    // content stream, fixed reason phrase from a static wide string, and null
    // headers as permitted by the COM API. No request data is read.
    unsafe { environment.CreateWebResourceResponse(None, 403, w!("Forbidden"), PCWSTR::null()) }
}

fn fail_on_ui(
    reason: Failure,
    controller: &ICoreWebView2Controller,
    window: &WebviewWindow<Wry>,
    lifecycle: &Lifecycle,
) {
    lifecycle.revoke(reason);
    close_on_ui(controller, window, lifecycle);
}

fn close_on_ui(
    controller: &ICoreWebView2Controller,
    window: &WebviewWindow<Wry>,
    lifecycle: &Lifecycle,
) {
    if !lifecycle.start_close_on_ui() {
        return;
    }
    // SAFETY: the controller is the same claimed, STA-bound object borrowed
    // via with_webview or a native callback. Close stops this controller only;
    // Wry also closes it on its own teardown. No other process is targeted.
    let controller_closed = unsafe { controller.Close() }.is_ok();
    // Tauri queues this on its event loop. This is not a destroy receipt.
    let destroy_queued = window.destroy().is_ok();
    if !controller_closed || !destroy_queued {
        lifecycle.close_dispatch_failed();
    }
}
