use learnharness_runtime_resources::{EntryKind, ResourceError, RuntimeResources};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::symlink as symlink_directory;
#[cfg(windows)]
use std::os::windows::fs::symlink_dir as symlink_directory;

const NODE: &str = if cfg!(windows) {
    "server/dsh/node.exe"
} else {
    "server/dsh/node"
};
const OTHER_NODE: &str = if cfg!(windows) {
    "server/dsh/node"
} else {
    "server/dsh/node.exe"
};
const FILES: [&str; 4] = [
    "server/standalone/server.js",
    NODE,
    "server/dsh/worker.ts",
    "server/dsh/LICENSE-node",
];
const MODULES: &str = "server/dsh/node_modules";
static SEQUENCE: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    temp: PathBuf,
    install: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp = std::env::temp_dir().join(format!(
            "lh-runtime-resources-{}-{stamp}-{sequence}",
            std::process::id()
        ));
        fs::create_dir(&temp).unwrap();
        let tree = Self {
            install: temp.join("Resources with spaces 课"),
            temp,
        };
        for entry in FILES {
            let path = tree.install.join(entry);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"test fixture; do not execute").unwrap();
        }
        fs::create_dir(tree.install.join(MODULES)).unwrap();
        tree
    }

    fn canonical(&self, relative: &str) -> PathBuf {
        fs::canonicalize(self.install.join(relative)).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.temp);
    }
}

#[test]
fn resolves_the_fixed_layout_without_using_the_working_directory() {
    let tree = Fixture::new();
    let runtime = RuntimeResources::resolve(&tree.install).unwrap();
    for (actual, relative) in [
        (runtime.resource_root(), ""),
        (runtime.standalone_dir(), "server/standalone"),
        (runtime.server_entry(), "server/standalone/server.js"),
        (runtime.dsh_dir(), "server/dsh"),
        (runtime.node(), NODE),
        (runtime.worker(), "server/dsh/worker.ts"),
        (runtime.node_license(), "server/dsh/LICENSE-node"),
        (runtime.node_modules(), MODULES),
    ] {
        assert_eq!(actual, tree.canonical(relative));
        assert!(actual.is_absolute());
    }
}

#[test]
fn rejects_relative_missing_and_non_directory_roots() {
    assert!(matches!(
        RuntimeResources::resolve(Path::new("Resources")),
        Err(ResourceError::RootNotAbsolute)
    ));
    let tree = Fixture::new();
    let missing = tree.temp.join("missing");
    assert!(matches!(
        RuntimeResources::resolve(&missing),
        Err(ResourceError::Unavailable { entry: "resource root", source })
            if source.kind() == ErrorKind::NotFound
    ));
    assert!(matches!(
        RuntimeResources::resolve(&tree.install.join(NODE)),
        Err(ResourceError::WrongKind {
            entry: "resource root",
            expected: EntryKind::Directory,
        })
    ));
}

#[test]
fn requires_every_packaged_file_and_dependency_directory() {
    for entry in FILES.into_iter().chain([MODULES]) {
        let tree = Fixture::new();
        let path = tree.install.join(entry);
        if entry == MODULES {
            fs::remove_dir(path).unwrap();
        } else {
            fs::remove_file(path).unwrap();
        }
        assert!(matches!(
            RuntimeResources::resolve(&tree.install),
            Err(ResourceError::Unavailable { entry: actual, source })
                if actual == entry && source.kind() == ErrorKind::NotFound
        ));
    }
}

#[test]
fn rejects_wrong_layout_entry_types() {
    for entry in FILES {
        let tree = Fixture::new();
        let path = tree.install.join(entry);
        fs::remove_file(&path).unwrap();
        fs::create_dir(path).unwrap();
        assert!(matches!(
            RuntimeResources::resolve(&tree.install),
            Err(ResourceError::WrongKind { entry: actual, expected: EntryKind::File })
                if actual == entry
        ));
    }
    for entry in ["server", "server/standalone", "server/dsh", MODULES] {
        let tree = Fixture::new();
        let path = tree.install.join(entry);
        fs::remove_dir_all(&path).unwrap();
        fs::write(path, b"not a directory").unwrap();
        assert!(matches!(
            RuntimeResources::resolve(&tree.install),
            Err(ResourceError::WrongKind { entry: actual, expected: EntryKind::Directory })
                if actual == entry
        ));
    }
}

#[test]
fn does_not_fall_back_to_another_platforms_node_filename() {
    let tree = Fixture::new();
    fs::rename(tree.install.join(NODE), tree.install.join(OTHER_NODE)).unwrap();
    assert!(matches!(
        RuntimeResources::resolve(&tree.install),
        Err(ResourceError::Unavailable { entry: NODE, source })
            if source.kind() == ErrorKind::NotFound
    ));
}

#[cfg(any(unix, windows))]
#[test]
fn rejects_directory_redirects_to_a_sibling_with_the_same_path_prefix() {
    for entry in ["server", MODULES] {
        let tree = Fixture::new();
        let outside = tree
            .install
            .with_file_name("Resources with spaces 课-elsewhere");
        let link = tree.install.join(entry);
        fs::rename(&link, &outside).unwrap();
        if let Err(error) = symlink_directory(&outside, &link) {
            if cfg!(windows) && error.raw_os_error() == Some(1314) {
                eprintln!("skipped the redirect fixture: Windows refused symlink creation (1314)");
                return;
            }
            panic!("cannot create the disposable redirect fixture: {error}");
        }
        let error = RuntimeResources::resolve(&tree.install).unwrap_err();
        assert!(matches!(error, ResourceError::OutsideRoot { entry: actual } if actual == entry));
        assert!(!error.to_string().contains(&*outside.to_string_lossy()));
    }
}
