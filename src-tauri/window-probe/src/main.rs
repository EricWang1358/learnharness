#![forbid(unsafe_code)]

mod fixture;
mod policy;

use fixture::{Fixture, Witness, FIRST_TITLE, NEXT_TITLE};
use policy::{Route, Scope, POPUP_URL};
use std::{
    process::ExitCode,
    sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const LABEL: &str = "synthetic-window";
const ID: &str = "io.github.ericwang1358.learnharness.window-probe";
const INITIAL_LOAD: Duration = Duration::from_secs(10);
const NEXT_LOAD: Duration = Duration::from_secs(6);
const REJECTION: Duration = Duration::from_secs(6);
const SETTLE: Duration = Duration::from_millis(450);

// This call requests a harmless empty window and has no data or result
// channel. A native on_new_window callback, not this script, is the witness.
const REQUEST_EMPTY_POPUP: &str = "void window.open('about:blank', '_blank');";

type Outcome = Result<(), &'static str>;

#[derive(Default)]
struct NativeWitness {
    first_finished: AtomicBool,
    next_finished: AtomicBool,
    first_title: AtomicBool,
    next_title: AtomicBool,
    navigation_armed: AtomicBool,
    navigation_denied: AtomicBool,
    popup_armed: AtomicBool,
    popup_denied: AtomicBool,
    closed: AtomicBool,
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => {
            println!("window_probe=pass first_loaded=true next_loaded=true navigation_denied=true denied_route_unrequested=true popup_denied=true one_tracked_window=true");
            ExitCode::SUCCESS
        }
        Err(reason) => {
            eprintln!("window_probe=fail reason={reason}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Outcome {
    // The fixture does not accept ambient browser flags or a caller's data
    // directory. Do not unset required platform security or force a proxy.
    for name in [
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
    ] {
        if std::env::var_os(name).is_some() {
            return Err("platform_override");
        }
    }
    let context = tauri::generate_context!();
    let cfg = context.config();
    if cfg.identifier != ID
        || !cfg.app.windows.is_empty()
        || cfg.app.with_global_tauri
        || !cfg.app.security.capabilities.is_empty()
        || cfg.bundle.active
    {
        return Err("fixture_configuration");
    }

    let profile = tempfile::Builder::new()
        .prefix("learnharness-synthetic-window-")
        .tempdir()
        .map_err(|_| "temporary_profile")?;
    let fixture = Fixture::start().map_err(|_| "loopback_setup")?;
    let scope = Scope::new(fixture.port());
    let profile_path = profile.path().to_owned();
    let network = fixture.witness();
    let setup_network = Arc::clone(&network);
    let native = Arc::new(NativeWitness::default());
    let setup_native = Arc::clone(&native);
    let (result, receive) = mpsc::sync_channel(1);
    let app = tauri::Builder::default()
        .setup(move |app| {
            let initial = Url::parse(&scope.first)?;
            let navigation_scope = scope.clone();
            let finished_scope = scope.clone();
            let navigation = Arc::clone(&setup_native);
            let titles = Arc::clone(&setup_native);
            let pages = Arc::clone(&setup_native);
            let popup = Arc::clone(&setup_native);
            let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(initial))
                .title("LearnHarness synthetic window diagnostic")
                .inner_size(560.0, 320.0)
                .devtools(false)
                .incognito(true)
                .data_directory(profile_path.clone())
                .on_navigation(move |url| {
                    if url.as_str() == navigation_scope.denied.as_str()
                        && navigation.navigation_armed.load(SeqCst)
                    {
                        navigation.navigation_denied.store(true, SeqCst);
                    }
                    navigation_scope.route(url.as_str()).allowed()
                })
                .on_new_window(move |url, _features| {
                    if url.as_str() == POPUP_URL && popup.popup_armed.load(SeqCst) {
                        popup.popup_denied.store(true, SeqCst);
                    }
                    NewWindowResponse::Deny
                })
                .on_document_title_changed(move |_window, title| match title.as_str() {
                    FIRST_TITLE => titles.first_title.store(true, SeqCst),
                    NEXT_TITLE => titles.next_title.store(true, SeqCst),
                    _ => {}
                })
                .on_page_load(move |_window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        match finished_scope.route(payload.url().as_str()) {
                            Route::First => pages.first_finished.store(true, SeqCst),
                            Route::Next => pages.next_finished.store(true, SeqCst),
                            _ => {}
                        }
                    }
                });
            // Wry's default custom argument list disables SmartScreen. An
            // explicit empty list uses WebView2's original security defaults.
            #[cfg(target_os = "windows")]
            let builder = builder.additional_browser_args("");
            let window = builder.build()?;
            let app = app.handle().clone();
            let scope = scope.clone();
            let native = Arc::clone(&setup_native);
            let network = Arc::clone(&setup_network);
            let result = result.clone();
            thread::Builder::new()
                .name(String::from("synthetic-window-checks"))
                .spawn(move || {
                    let outcome = check(&app, &window, &scope, &native, &network);
                    let exit = i32::from(outcome.is_err());
                    let _ = result.send(outcome);
                    app.exit(exit);
                })?;
            Ok(())
        })
        .build(context)
        .map_err(|_| "native_setup")?;
    app.run_return(|_, _event| {});
    native.closed.store(true, SeqCst);
    match receive.try_recv() {
        Ok(Ok(())) if network.denied_seen.load(SeqCst) => Err("denied_route_requested"),
        Ok(outcome) => outcome,
        Err(_) => Err("window_closed_before_witness"),
    }
}

fn check(
    app: &AppHandle,
    window: &WebviewWindow,
    scope: &Scope,
    native: &NativeWitness,
    network: &Witness,
) -> Outcome {
    observe(
        native,
        network,
        INITIAL_LOAD,
        "first_load_unobserved",
        || {
            native.first_finished.load(SeqCst)
                && native.first_title.load(SeqCst)
                && network.first_served.load(SeqCst)
        },
    )?;
    navigate(window, &scope.next)?;
    observe(native, network, NEXT_LOAD, "next_load_unobserved", || {
        native.next_finished.load(SeqCst)
            && native.next_title.load(SeqCst)
            && network.next_served.load(SeqCst)
    })?;

    native.navigation_armed.store(true, SeqCst);
    navigate(window, &scope.denied)?;
    observe(
        native,
        network,
        REJECTION,
        "navigation_callback_unobserved",
        || native.navigation_denied.load(SeqCst),
    )?;

    native.popup_armed.store(true, SeqCst);
    window
        .eval(REQUEST_EMPTY_POPUP)
        .map_err(|_| "popup_dispatch")?;
    observe(
        native,
        network,
        REJECTION,
        "popup_callback_unobserved",
        || native.popup_denied.load(SeqCst),
    )?;

    let until = Instant::now() + SETTLE;
    observe(
        native,
        network,
        SETTLE + Duration::from_secs(1),
        "settle_timeout",
        || Instant::now() >= until,
    )?;
    let windows = app.webview_windows();
    if windows.len() != 1 || !windows.contains_key(LABEL) {
        return Err("unexpected_tracked_window");
    }
    Ok(())
}

fn navigate(window: &WebviewWindow, url: &str) -> Outcome {
    let url = Url::parse(url).map_err(|_| "fixture_url")?;
    window.navigate(url).map_err(|_| "navigation_dispatch")
}

fn observe(
    native: &NativeWitness,
    network: &Witness,
    budget: Duration,
    timeout: &'static str,
    ready: impl Fn() -> bool,
) -> Outcome {
    let until = Instant::now() + budget;
    loop {
        if native.closed.load(SeqCst) {
            return Err("window_closed_before_witness");
        }
        if network.failed.load(SeqCst) {
            return Err("listener_failed");
        }
        if network.denied_seen.load(SeqCst) {
            return Err("denied_route_requested");
        }
        if ready() {
            return Ok(());
        }
        if Instant::now() >= until {
            return Err(timeout);
        }
        thread::sleep(Duration::from_millis(15));
    }
}
