use crate::{
    gate::{preflight, DesktopReadiness, ShellConfiguration},
    owner::RuntimeOwner,
    ShellError, APP_ID,
};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Context, Manager, RunEvent, Wry};

pub fn run() -> Result<i32, ShellError> {
    let context = tauri::generate_context!();
    let config = context.config();
    let expected = ShellConfiguration {
        identifier: &config.identifier,
        product_name: config.product_name.as_deref(),
        has_windows: !config.app.windows.is_empty(),
        with_global_api: config.app.with_global_tauri,
        has_capabilities: !config.app.security.capabilities.is_empty(),
        bundles: config.bundle.active,
    };

    // Borrow only the embedded configuration before taking the gate. In the
    // current release this never creates a Builder, event loop, AppData root,
    // WebView, child process, or handle to an existing profile.
    let readiness = preflight(expected)?;
    run_tauri(context, readiness)
}

fn start_owned(app: &AppHandle, owner: &Arc<Mutex<RuntimeOwner>>) -> Result<(), ShellError> {
    if app.config().identifier != APP_ID {
        return Err(ShellError::UnsafeConfiguration);
    }
    let resource_root = app
        .path()
        .resource_dir()
        .map_err(|_| ShellError::InstalledResourcesUnavailable)?;
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|_| ShellError::IndependentProfileUnavailable)?;
    owner
        .lock()
        .map_err(|_| ShellError::RuntimeOwnerUnavailable)?
        .start(&resource_root, &app_data)
}

fn run_tauri(context: Context<Wry>, _readiness: DesktopReadiness) -> Result<i32, ShellError> {
    let owner = Arc::new(Mutex::new(RuntimeOwner::default()));
    let setup_owner = Arc::clone(&owner);
    let app = tauri::Builder::default()
        .setup(move |app| {
            if let Err(error) = start_owned(app.handle(), &setup_owner) {
                eprintln!("{error}");
                app.handle().exit(2);
            }
            Ok(())
        })
        .build(context)
        .map_err(|_| ShellError::NativeSetupUnavailable)?;
    let shutdown = Arc::new(Mutex::new(Ok(())));
    let observed_shutdown = Arc::clone(&shutdown);
    let code = app.run_return(move |_, event| {
        if matches!(event, RunEvent::Exit) {
            let result = owner
                .lock()
                .map_err(|_| ShellError::RuntimeOwnerUnavailable)
                .and_then(|mut runtime| runtime.stop());
            if let Ok(mut observed) = observed_shutdown.lock() {
                *observed = result;
            }
        }
    });
    let result = *shutdown
        .lock()
        .map_err(|_| ShellError::RuntimeOwnerUnavailable)?;
    result.map(|()| code)
}
