# Windows x64 owner of one isolated lesson note

Only the private **product** builder compiles `product-owner.c` and
`desktop-family.c` into the Node-API v8 addon `lesson-owner.node`. The
worker loads it from its own runtime before arming the JSONL writer.
Neither the first-hop QA build nor the ordinary desktop stages the addon.
Production translation units never include a proof, test host, trace or
test data. The build receipt identifies the compiler, Node import library
and resulting module by SHA-256.

## Native owner and worker contract

- The native owner on the dedicated worker's JS thread calls `lh_note_open`
  only once it independently holds the product lock, the fixed local NTFS
  Roaming AppData product root and its marker, and an unreusable live epoch
  whose matching 128-bit IDs and volume were captured during that admission.
  The carrier separately proves the currently held chain and marker, opens
  with no-delete sharing, and compares against *both* existing identities
  through the native owner. It creates neither root nor marker. The current
  Electron pathname receipt, Node dev/ino, a process ID, a marker or a
  document/worker IPC message alone is not this admission.
- `lh_note_create_course` maps to the one trusted course object: exact
  canonical `sessionId`, parent `data/dsh/workspace` already present, exclusive
  fresh leaf (`FILE_CREATE` + `FILE_CREATED`), same pinned product, private
  compatible DACL and matched primary directory entry. Neither a caller path
  nor an existing-course adopt is supported. `cwd` on the worker adapter is
  derived independently from that fixed admitted workspace and ID, **not**
  passed to C as authority. Don't precreate the new course with JS `mkdir`;
  don't open a second course or reopen the first at diagnostic/teacher handoff.
- `createAndHold({name, bytes, signal})` maps to `lh_note_publish` on that
  same course after the explicit bound learner grant is independently
  verified. The native request's `is_current` check is the exact effect scope
  when each operation is allowed, including journal/turn lifetime as
  applicable. `lh_note_publish` accepts a single bounded Markdown basename
  and nonempty UTF-8 (no embedded NUL, at most 32 KiB). It writes and flushes
  an exclusive staging file, then renames no-replace in that directory.
  It returns only metadata, after rechecking the original file ID, byte
  length, SHA-256, flags, links, name and authority. No path is returned and
  native addresses/HANDLEs never cross the ABI adapter.
- Hold the same native object through the one teacher turn's **durable
  same-writer cut** and presentation. The journal/DSH layer independently
  verifies the occurrence; this C code does not mint a tool result, grant,
  journal cut, DSH message, or right to read. Note `identity` is the 16-digit
  lowercase unsigned volume serial and 32 lowercase hex digits for the raw
  FileID bytes in OS order. The adapter can freeze and rename `file_id` to
  `fileId` without reinterpreting it. SHA-256 is 64 lowercase hex digits.
- `held.read(signal)` maps to `lh_note_read` only with that still-current
  certified occurrence. Readback starts at byte zero of the **same retained
  HANDLE**, reads exact bounded bytes and EOF, compares original digest and
  identity on the held lease, and returns a short bounded copy. No new
  filename lookup opens the note; no file viewer, text cache, snapshot,
  or fallback read is used. `lh_note_check` maps to course/held currentness.
- `stop()` revokes before closing the native original, then the course chain,
  then the profile chain. Only a positively stopped status nulls the native
  slot. The adapter must serialize all calls to this single native thread;
  on a lost or aborted request, discard all bytes, stop the owner and
  confirm quiescence before reporting success. A later successful API return
  cannot revive a lost lease. There is no claim to preempt an in-flight
  synchronous call; a timeout/promise race is not confirmed cancellation.
  A path that gets physically created just before revocation need not be
  absent: never retry the write or delete after an uncertain outcome.
  On quarantine or uncertain close, the host must retain the existing lock,
  admission and request arena pending teardown of the exact dedicated native
  process and verify exit separately. No retry, fallback, or cleanup by path.
  The isolated runner should never give the owner the user's normal profile.

## Build and validation boundaries

`scripts/build-windows-lesson-owner.mjs` accepts an absolute Windows x64
MSVC `cl.exe` or LLVM-MinGW `clang.exe` and a Node SDK with
`include/node/node_api.h` and `x64/node.lib`. Both builds use C17 and
warnings as errors. Only the product builder places the resulting module
in the new portable tree. It checks the module digest after packaging.

`tests/windows-private-beta-native-owner.test.ts` uses temporary NTFS
directories. Its separate `isolated-owner.c` substitutes the Roaming selector
and external process family. The real lock, identity, ACL, exclusive create,
retained handle, readback and teardown calls remain in place. An ordinary
Node process must fail admission with the production module. Linux checks of
the shared gate and ABI models do not exercise Win32.

On a separately authorized, disposable Windows x64 machine with current
desktop Windows SDK/MSVC, first **compile only**, without turning on the product:

    cl /nologo /std:c17 /W4 /WX /c /DLH_BUILD_WIN64_PRODUCT_NOTE_CARRIER carrier-win64.c

Do not also compile the included primitives separately. The private
native host links `Shell32.lib Ole32.lib Uuid.lib Advapi32.lib Bcrypt.lib`.
Separately compile the existing proof TU as directed in
`tests/fixtures/windows-private-beta-native-markdown/held-product-known-folder-win64.proof.c`.
Neither TU is an executable, an Electron addon or a native admission provider.

Before desktop acceptance, test on real local NTFS with the independent product
owner, deliberately isolated account and authentic lease. In particular verify
the exact relative `NtCreateFile` no-recall/directory open combinations rather
than assuming all Windows versions accept them or retrying weaker flags.
Confirm root/marker/volume and exact primary names, DACLs, no reparse and
one link, exclusive publish without replacing a collision, read through
the held file (same ID/digest), rejection after lease loss, zero output on
failure, uncertain-completion teardown, and stop before releasing the lock.
Then verify the bound owner and adapter with the **actual packaged** UI
lesson, including the DSH durable cut and physical note readback, separately.
A successful SDK compile or proof runner alone is not a Windows beta pass.

Useful Windows contracts:
[NT create options](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile),
[ReOpenFile flags](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-reopenfile),
[extended-directory entry](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_extd_dir_info).
