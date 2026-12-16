#ifndef LH_WINDOWS_PRIVATE_BETA_NOTE_CARRIER_H
#define LH_WINDOWS_PRIVATE_BETA_NOTE_CARRIER_H

#include <stddef.h>
#include <stdint.h>

/*
 * Private same-process native ABI. Not a DLL export, N-API/FFI surface, IPC
 * protocol, loader, path authority or grant. Link to an independently admitted
 * native owner only. Never put the structs or opaque pointer into JS, renderer,
 * model, server messages, environment variables or serialized storage.
 *
 * Use one dedicated native thread, with one zero-initialized unique owner slot.
 * Serialize operations; no callback may re-enter, block for this thread or
 * release the owner. The borrowed native contexts must remain valid through
 * their calls. Keep the admission, its lock and its actual process alive
 * until stop is confirmed or that same dedicated process has exited.
 */
enum { LH_NOTE_BYTE_LIMIT = 32768, LH_NOTE_VOLUME_CHARS = 16, LH_NOTE_FILE_ID_CHARS = 32,
       LH_NOTE_SHA256_CHARS = 64 };

typedef enum {
    LH_NOTE_REFUSED = 0,
    LH_NOTE_OK,
    LH_NOTE_BUSY,
    LH_NOTE_QUARANTINED,
    LH_NOTE_CLOSE_UNCONFIRMED
} LhNoteStatus;

typedef struct LhNoteCarrier LhNoteCarrier;

typedef struct {
    char volume[LH_NOTE_VOLUME_CHARS + 1];
    char file_id[LH_NOTE_FILE_ID_CHARS + 1];
} LhNoteIdentity;

typedef struct {
    LhNoteIdentity identity;
    size_t size;
    char sha256[LH_NOTE_SHA256_CHARS + 1];
} LhNoteMetadata;

typedef struct {
    LhNoteMetadata note;
    uint8_t bytes[LH_NOTE_BYTE_LIMIT];
} LhNoteReadback;

typedef struct {
    void *context;
    uint64_t epoch;
    /* Only 1 means true. Check actual pre-existing lock + product lifetime. */
    int (*instance_is_current)(void *context, uint64_t epoch);
    /* Compare to both independently pinned native identities from admission.
     * These borrowed (no path) observations may never mint or update that
     * admission. Real handle/volume verification is still performed in C. */
    int (*same_bound_product)(void *context, uint64_t epoch,
                              const LhNoteIdentity *root, const LhNoteIdentity *marker);
} LhNoteNativeAdmission;

typedef struct {
    void *context;
    /* Native caller's active course/grant/reader state and cancellation latch.
     * Mode is fixed by the called function, never inferred from a path.
     * Only 1 means true. The callback cannot preempt synchronous Windows I/O. */
    int (*is_current)(void *context, uint64_t epoch);
} LhNoteNativeRequest;

/* Take the already independently admitted product, never bootstrap it. */
LhNoteStatus lh_note_open(const LhNoteNativeAdmission *admitted, LhNoteCarrier **owner);
/* Exactly one attempt at an exclusive new canonical course; no existing-tree adopt. */
LhNoteStatus lh_note_create_course(LhNoteCarrier *owner, const LhNoteNativeRequest *request,
                                  const char *course, size_t length);
/* Check the currently held hierarchy and publication (if any); never opens
 * a substitute note. Duplicate creates/writes do not change that identity. */
LhNoteStatus lh_note_check(LhNoteCarrier *owner, const LhNoteNativeRequest *request);
/* One exclusive write. Metadata is not permission to read or a journal cut.
 * Inputs are stable counted nonaliasing buffers; outputs are zero on failure. */
LhNoteStatus lh_note_publish(LhNoteCarrier *owner, const LhNoteNativeRequest *request,
                             const char *note, size_t length, const uint8_t *bytes, size_t size,
                             LhNoteMetadata *out);
/* Only after the adapter has certified the same completed journal occurrence.
 * No filename, output code from a client, or path fallback is accepted. */
LhNoteStatus lh_note_read(LhNoteCarrier *owner, const LhNoteNativeRequest *request,
                          LhNoteReadback *out);
/* Revoke first, then release the original file, course, and profile in order.
 * OK nulls the slot. A busy re-entrant stop revokes but does not close; the
 * caller must let the in-flight call return before asking for confirmation.
 * For QUARANTINED/CLOSE_UNCONFIRMED, no retry/path cleanup/reuse: retain the
 * lifetime and context until process teardown, and do not emit success. */
LhNoteStatus lh_note_stop(LhNoteCarrier **owner);

#endif
