use learnharness_runtime_resources::{EntryKind, FirstRunResourceError as Error, RuntimeResources};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

const NODE: &str = if cfg!(windows) {
    "server/dsh/node.exe"
} else {
    "server/dsh/node"
};
const ENTRY: &str = "server/first-run/control.mjs";
const LOCK: &str = "server/first-run/first-run.lock.json";
const ROLE: &str = "server/first-run";
const FILES: &[&str] = &[
    ENTRY,
    LOCK,
    "server/first-run/LICENSE",
    "server/first-run/package.json",
    "server/first-run/src/server/legacy-first-run-control.ts",
    "server/first-run/src/server/legacy-first-run-flow.ts",
    "server/first-run/src/server/legacy-first-run-import.ts",
    "server/first-run/node_modules/zod/LICENSE",
    "server/first-run/node_modules/zod/package.json",
    "server/first-run/node_modules/zod/index.js",
    "server/first-run/node_modules/zod/v4/classic/external.js",
    "server/first-run/node_modules/typebox/license",
    "server/first-run/node_modules/typebox/package.json",
    "server/first-run/node_modules/typebox/build/index.mjs",
    "server/first-run/node_modules/typebox/build/typebox.mjs",
    "server/first-run/node_modules/typebox/build/format/index.mjs",
    "server/first-run/node_modules/typebox/build/system/index.mjs",
    "server/first-run/node_modules/typebox/build/compile/index.mjs",
    "server/first-run/node_modules/typebox/build/value/index.mjs",
];
const DIRECTORIES: &[&str] = &[
    "server/first-run/src/core/contracts",
    "server/first-run/node_modules/zod/v4/locales",
    "server/first-run/node_modules/zod/v4/core",
    "server/first-run/node_modules/typebox/build/type",
];
static SEQ: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    temp: PathBuf,
    root: PathBuf,
}

impl Fixture {
    fn create() -> Self {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let base = fs::canonicalize(std::env::temp_dir()).unwrap();
        let temp = base.join(format!(
            "lh-readonly-first-run-{}-{now}-{seq}",
            std::process::id()
        ));
        fs::create_dir(&temp).unwrap();
        let root = temp.join("Synthetic Resources 课");
        Self::populate(&root);
        Self { temp, root }
    }

    fn populate(root: &Path) {
        for entry in [
            "server/standalone/server.js",
            "server/dsh/worker.ts",
            "server/dsh/LICENSE-node",
            NODE,
        ]
        .into_iter()
        .chain(FILES.iter().copied())
        {
            let file = root.join(entry);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, b"synthetic fixture; do not execute").unwrap();
        }
        for directory in DIRECTORIES
            .iter()
            .copied()
            .chain(["server/dsh/node_modules"])
        {
            fs::create_dir_all(root.join(directory)).unwrap();
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.temp);
    }
}

#[test]
fn first_run_resolves_only_fixed_roles_from_the_same_installed_root() {
    let tree = Fixture::create();
    // A manifest is not authority to choose the entry or its executable.
    // This test never interprets or runs the package or the version text.
    let opaque = br#"{"entry":"unselected.mjs","version":99}"#;
    fs::write(tree.root.join(LOCK), opaque).unwrap();
    let legacy = RuntimeResources::resolve(&tree.root).unwrap();
    let first = RuntimeResources::resolve_first_run(&tree.root).unwrap();
    let checked = first.checked_paths().unwrap();
    assert_eq!(checked.node(), legacy.node());
    for (actual, relative) in [
        (checked.role_dir(), ROLE),
        (checked.entry(), ENTRY),
        (checked.lock_manifest(), LOCK),
        (checked.node(), NODE),
    ] {
        assert_eq!(actual, fs::canonicalize(tree.root.join(relative)).unwrap());
    }
    assert_eq!(fs::read(checked.lock_manifest()).unwrap(), opaque);
    assert!(!format!("{first:?}").contains(tree.root.to_str().unwrap()));
}

#[test]
fn absent_first_run_role_does_not_change_r1_resolution() {
    let tree = Fixture::create();
    fs::remove_dir_all(tree.root.join(ROLE)).unwrap();
    assert!(RuntimeResources::resolve(&tree.root).is_ok());
    assert_eq!(
        RuntimeResources::resolve_first_run(&tree.root).unwrap_err(),
        Error::Unavailable {
            entry: ROLE,
            kind: ErrorKind::NotFound
        }
    );
    assert_eq!(
        RuntimeResources::resolve_first_run(Path::new("relative-resources")).unwrap_err(),
        Error::InvalidRoot
    );
}

#[test]
fn incomplete_package_shells_and_key_module_directories_fail_closed() {
    for relative in FILES.iter().chain(DIRECTORIES) {
        let tree = Fixture::create();
        let missing = tree.root.join(relative);
        if missing.is_dir() {
            fs::remove_dir_all(missing).unwrap();
        } else {
            fs::remove_file(missing).unwrap();
        }
        assert_eq!(
            RuntimeResources::resolve_first_run(&tree.root).unwrap_err(),
            Error::Unavailable {
                entry: relative,
                kind: ErrorKind::NotFound
            }
        );
    }
}

#[test]
fn refuses_wrong_kinds_and_empty_or_oversized_manifest() {
    for (relative, kind) in [(ENTRY, EntryKind::File), (ROLE, EntryKind::Directory)] {
        let tree = Fixture::create();
        let path = tree.root.join(relative);
        if kind == EntryKind::File {
            fs::remove_file(&path).unwrap();
            fs::create_dir(path).unwrap();
        } else {
            fs::remove_dir_all(&path).unwrap();
            fs::write(path, b"not a directory").unwrap();
        }
        assert_eq!(
            RuntimeResources::resolve_first_run(&tree.root).unwrap_err(),
            Error::WrongKind {
                entry: relative,
                expected: kind
            }
        );
    }
    for bytes in [0, 1024 * 1024 + 1] {
        let tree = Fixture::create();
        fs::File::create(tree.root.join(LOCK))
            .unwrap()
            .set_len(bytes)
            .unwrap();
        assert_eq!(
            RuntimeResources::resolve_first_run(&tree.root).unwrap_err(),
            Error::InvalidSize { entry: LOCK }
        );
    }
}

#[cfg(unix)]
#[test]
fn refuses_links_within_the_same_root_and_to_a_sibling_installation() {
    use std::os::unix::fs::symlink;
    for (role, stays_within_root) in [
        (ENTRY, true),
        (ROLE, false),
        ("server/first-run/node_modules/typebox", false),
        (NODE, false),
    ] {
        let tree = Fixture::create();
        let asset = tree.root.join(role);
        let other = if stays_within_root {
            tree.root.join("non-role-ordinary-file")
        } else {
            tree.root.with_file_name("Synthetic Resources 课-outside")
        };
        fs::rename(&asset, &other).unwrap();
        symlink(&other, asset).unwrap();
        let error = RuntimeResources::resolve_first_run(&tree.root).unwrap_err();
        assert_eq!(error, Error::Redirected { entry: role });
        assert!(!error.to_string().contains(other.to_str().unwrap()));
    }
}

#[cfg(unix)]
#[test]
fn rejects_an_in_root_node_alias_accepted_by_the_legacy_resolver() {
    use std::os::unix::fs::symlink;
    let tree = Fixture::create();
    let fixed = tree.root.join(NODE);
    let alias_target = fixed.with_file_name("a-non-role-executable");
    fs::rename(&fixed, &alias_target).unwrap();
    symlink(&alias_target, fixed).unwrap();
    let legacy = RuntimeResources::resolve(&tree.root).unwrap();
    assert_eq!(legacy.node(), fs::canonicalize(alias_target).unwrap());
    assert_eq!(
        RuntimeResources::resolve_first_run(&tree.root).unwrap_err(),
        Error::Redirected { entry: NODE }
    );
}

#[cfg(unix)]
#[test]
fn is_stricter_than_r1_for_redirected_root_and_directory_ancestors() {
    use std::os::unix::fs::symlink;
    let tree = Fixture::create();
    let root_alias = tree.temp.join("old-alias");
    symlink(&tree.root, &root_alias).unwrap();
    assert!(RuntimeResources::resolve(&root_alias).is_ok());
    assert_eq!(
        RuntimeResources::resolve_first_run(&root_alias).unwrap_err(),
        Error::Redirected {
            entry: "resource root"
        }
    );
    let parent_alias = tree.temp.join("parent-alias");
    symlink(&tree.temp, &parent_alias).unwrap();
    assert_eq!(
        RuntimeResources::resolve_first_run(&parent_alias.join(tree.root.file_name().unwrap()))
            .unwrap_err(),
        Error::Redirected {
            entry: "resource root"
        }
    );
}

#[cfg(unix)]
#[test]
fn rejects_plain_rebinding_even_when_the_replacement_is_complete() {
    let cases = [
        ("", "resource root"),
        (
            "server/first-run/node_modules/typebox",
            "server/first-run/node_modules/typebox",
        ),
        (NODE, NODE),
    ];
    for (relative, label) in cases {
        let tree = Fixture::create();
        let first = RuntimeResources::resolve_first_run(&tree.root).unwrap();
        let replacement = tree.temp.join("complete-replacement");
        Fixture::populate(&replacement);
        let old = tree.root.join(relative);
        fs::rename(&old, tree.temp.join("original-object")).unwrap();
        fs::rename(replacement.join(relative), old).unwrap();
        assert_eq!(first.revalidate(), Err(Error::Changed { entry: label }));
        assert!(matches!(first.checked_paths(), Err(Error::Changed { entry }) if entry == label));
        assert!(RuntimeResources::resolve_first_run(&tree.root).is_ok());
    }
}

#[cfg(windows)]
#[test]
fn pins_fixed_directories_and_same_platform_node_until_the_view_is_dropped() {
    let tree = Fixture::create();
    let view = RuntimeResources::resolve_first_run(&tree.root).unwrap();
    for role in [ROLE, NODE] {
        let retired = tree.temp.join("retired");
        assert!(fs::rename(tree.root.join(role), &retired).is_err());
        assert!(view.revalidate().is_ok());
    }
    drop(view);
    fs::rename(tree.root.join(ROLE), tree.temp.join("retired")).unwrap();
}

const OWNED_WORKER: &str = "server/first-run/owned-worker.mjs";

#[test]
fn private_worker_is_opt_in_and_uses_the_same_fixed_node_and_role() {
    let tree = Fixture::create();
    assert!(RuntimeResources::resolve(&tree.root).is_ok());
    assert!(RuntimeResources::resolve_first_run(&tree.root).is_ok());
    assert_eq!(
        RuntimeResources::resolve_owned_first_run(&tree.root).unwrap_err(),
        Error::Unavailable {
            entry: OWNED_WORKER,
            kind: ErrorKind::NotFound
        },
    );

    let worker = tree.root.join(OWNED_WORKER);
    fs::write(&worker, "synthetic locator input only").unwrap();
    fs::write(tree.root.join(LOCK), br#"{"worker":"not-a-loader.mjs"}"#).unwrap();
    let resolved = RuntimeResources::resolve_owned_first_run(&tree.root).unwrap();
    let paths = resolved.checked_paths().unwrap();
    let legacy = RuntimeResources::resolve(&tree.root).unwrap();
    assert_eq!(paths.node(), legacy.node());
    assert_eq!(paths.resource_root(), legacy.resource_root());
    assert_eq!(
        paths.role_dir(),
        worker.parent().unwrap().canonicalize().unwrap()
    );
    assert_eq!(paths.worker(), worker.canonicalize().unwrap());
}

#[test]
fn owned_worker_has_a_separate_type_and_size_check() {
    let tree = Fixture::create();
    let worker = tree.root.join(OWNED_WORKER);
    fs::create_dir(&worker).unwrap();
    assert_eq!(
        RuntimeResources::resolve_owned_first_run(&tree.root).unwrap_err(),
        Error::WrongKind {
            entry: OWNED_WORKER,
            expected: EntryKind::File
        },
    );
    fs::remove_dir(&worker).unwrap();
    for size in [0, 8 * 1024 * 1024 + 1] {
        fs::File::create(&worker).unwrap().set_len(size).unwrap();
        assert_eq!(
            RuntimeResources::resolve_owned_first_run(&tree.root).unwrap_err(),
            Error::InvalidSize {
                entry: OWNED_WORKER
            },
        );
    }
}

#[cfg(unix)]
#[test]
fn owned_worker_refuses_aliases_and_late_worker_rebinding() {
    use std::os::unix::fs::symlink;
    let tree = Fixture::create();
    let foreign = tree.temp.join("other-worker");
    let worker = tree.root.join(OWNED_WORKER);
    fs::write(&foreign, "synthetic non-role input").unwrap();
    symlink(&foreign, &worker).unwrap();
    assert_eq!(
        RuntimeResources::resolve_owned_first_run(&tree.root).unwrap_err(),
        Error::Redirected {
            entry: OWNED_WORKER
        },
    );
    fs::remove_file(&worker).unwrap();
    fs::hard_link(&foreign, &worker).unwrap();
    assert_eq!(
        RuntimeResources::resolve_owned_first_run(&tree.root).unwrap_err(),
        Error::Redirected {
            entry: OWNED_WORKER
        },
    );
    fs::remove_file(&worker).unwrap();

    fs::write(&worker, "initial fixture content").unwrap();
    let resolved = RuntimeResources::resolve_owned_first_run(&tree.root).unwrap();
    let original = tree.temp.join("retired-worker");
    fs::rename(&worker, &original).unwrap();
    fs::write(&worker, "replacement fixture content").unwrap();
    assert_eq!(
        resolved.revalidate(),
        Err(Error::Changed {
            entry: OWNED_WORKER
        })
    );
    assert!(matches!(
        resolved.checked_paths(),
        Err(Error::Changed {
            entry: OWNED_WORKER
        })
    ));
    assert!(RuntimeResources::resolve_first_run(&tree.root).is_ok());
}
