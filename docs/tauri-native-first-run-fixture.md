# Linux native first-run seam (test only)

This test passes a **real**, move-only product `ProfileLease` to a Rust
owner using an empty synthetic `<fork-id>/learning-profile`. The owner starts
a fixed test-only Node worker that calls the existing inspect/explicit-skip
adapter. It supplies no import, authenticated service, installation
resources, or real user profile. The desktop preflight remains closed.
The worker and owner code are not part of a production entry or bundle.

The closure of the one-request stdin pipe completes the exact intent. A
separate anonymous Unix socketpair carries the lease checks and an explicit
terminal frame. In the worker, fd 2 is the private duplex endpoint, not
a log sink. An unexpected control byte or incomplete receipt cannot pass.
There is no socket bind, network listener, ambient environment, or command
dispatcher. Only the first positive check carries the anchored canonical
fixture path; subsequent positive checks apply to the same handle, named
directory identity, and worker-local opaque epoch. The Rust owner accepts
only the expected bounded outcome after the direct child exits. It retains
the lock through child cleanup, and cannot silently release it on
unconfirmed cleanup. This is not production process-tree assurance.

A new owner must read-only inspect before taking an explicit skip. If the
skip receipt is uncertain, this owner can only inspect again, never replay it.
The tests include a separate Rust process unable to obtain the same lock
before and after the Node publication, same-path directory replacement,
disconnect before publication, and disconnect after publication before a
reliable acknowledgement. The fixture does not use or verify a real legacy
source or any authentication material.

With the repo's locked Node dependencies already installed locally:

```sh
cargo test --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline first_run_control
LH_TEST_NODE="$(command -v node)" cargo test --manifest-path src-tauri/desktop-shell/Cargo.toml --locked --offline \
  first_run_control::tests::locked_round_ -- --ignored --test-threads=1
```

The worker path is fixed; the opt-in test harness selects the trusted Node
binary. Windows does not compile this Unix test module, and macOS runtime
behavior is not established here. A future packaged bootstrap, a real
first-run UI, and uninterrupted lease transfer into the eligible production
runtime still require separate implementation and verification.
