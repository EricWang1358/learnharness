/*
 * Offline Windows x64 ABI/state probe. It includes the existing read proof
 * for its fixture types/validators only. No Windows DLL, live storage adapter,
 * renderer, command, scanner, product receipt, or later reader is wired here.
 * Use the private test translation unit, never a product target.
 */
#ifndef LH_OFFLINE_RENAME_TEST
#error offline-only fixture
#endif
#include "relative-markdown-proof.c"

enum {
    WRITE_FILE_CREATE = 2, WRITE_DELETE = 0x10000,
    WRITE_GENERIC_WRITE = 0x40000000, WRITE_ATTR_NORMAL = 0x80,
    WRITE_RENAME_CLASS = 10, WRITE_DISPOSITION_CLASS = 13,
};
#define WRITE_NAME_COLLISION (-INT32_C(1073741771))

typedef struct {
    union { uint8_t replace; uint32_t flags; } request;
    WinHandle root;
    uint32_t name_bytes;
    uint16_t name[1];
} NativeRenameHeader;
typedef struct {
    union { uint8_t replace; uint32_t flags; } request;
    WinHandle root;
    uint32_t name_bytes;
    uint16_t name[NAME_MAX_ASCII + 2];
} NativeRenameBuffer;
typedef struct { uint8_t delete_file; } NativeDisposition;

_Static_assert(sizeof(NativeRenameHeader) == 24 &&
               offsetof(NativeRenameHeader, root) == 8 &&
               offsetof(NativeRenameHeader, name_bytes) == 16 &&
               offsetof(NativeRenameHeader, name) == 20, "FILE_RENAME_INFORMATION x64");
_Static_assert(offsetof(NativeRenameBuffer, root) == 8 &&
               offsetof(NativeRenameBuffer, name_bytes) == 16 &&
               offsetof(NativeRenameBuffer, name) == 20 &&
               sizeof(NativeRenameBuffer) >= sizeof(NativeRenameHeader) + (NAME_MAX_ASCII * 2),
               "bounded, aligned counted UTF-16 FILE_RENAME_INFORMATION");
_Static_assert(sizeof(NativeDisposition) == 1, "FILE_DISPOSITION_INFORMATION");

typedef int32_t (LH_MS_ABI *NativeSet)(
    WinHandle, NativeIoStatus *, const void *, uint32_t, uint32_t);
typedef enum { EntryUnknown, EntryAbsent, EntryIsExactObject, EntryOther } Entry;

typedef struct {
    NativeOps base;
    NativeSet nt_set;
    bool (*write_at_zero)(void *, WinHandle, const uint8_t *, size_t, size_t *);
    bool (*flush)(void *, WinHandle);
    // Future binder: lookup one exact primary leaf, relative to the held
    // directory, without following any reparse point or opening data under
    // an unrelated name. Return Absent only for actual name-not-found.
    // This probe has no binder; the offline mock only inspects its state.
    Entry (*entry)(void *, WinHandle, const Component *, const Identity *);
} RenameOps;

typedef struct {
    HeldProductRoot product;
    WinHandle directories[SCOPE_DEPTH];
    Identity anchored[SCOPE_DEPTH];
    Component course, dsh_session;
    // Borrowed private, non-inheritable NT scope from the native owner.
    // Native adapter must hold the true chain from product to course,
    // establish its names and DACL before FILE_CREATE, and supply a valid
    // private file security descriptor rather than accept an IPC descriptor.
    const void *private_stage_descriptor;
    bool native_course_bound;
} RenameScope;

typedef struct {
    Component final_leaf;
    uint8_t owner_nonce[16]; // future owner supplies fresh OS randomness
    const uint8_t *body;
    size_t body_size;
} RenameIntent;

typedef struct {
    bool valid;
    uint64_t epoch;
    Identity file;
    size_t bytes;
    uint8_t hash[HASH_LEN];
} RenameWitness;

static bool rename_scope_current(const RenameOps *os, const RenameScope *scope) {
    Identity chain[SCOPE_DEPTH] = { 0 };
    return scope->native_course_bound && scope->private_stage_descriptor &&
           canonical_course(&scope->course) && same_component(&scope->course, &scope->dsh_session) &&
           proven_root(&os->base, &scope->product) &&
           snapshot_scope(&os->base, &scope->product, scope->directories, chain) &&
           same_scope(scope->anchored, chain);
}

static Component stage_component(const uint8_t nonce[16]) {
    static const uint8_t hex[] = "0123456789abcdef";
    Component result = { 43, ".lh-md-" };
    for (size_t i = 0; i < 16; ++i) {
        result.text[7 + i * 2] = hex[nonce[i] >> 4];
        result.text[8 + i * 2] = hex[nonce[i] & 15];
    }
    memcpy(result.text + 39, ".tmp", 4);
    return result;
}

static bool borrowed_handle(const RenameScope *scope, WinHandle h) {
    if (h == scope->product.directory) return true;
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) if (h == scope->directories[i]) return true;
    return false;
}

static bool owned_file(const RenameOps *os, const RenameScope *scope, WinHandle h, HeldInfo *info) {
    OwnedAcl acl = { 0 };
    const uint32_t disallowed = ATTR_DIRECTORY | ATTR_REPARSE | ATTR_DEVICE |
                                ATTR_OFFLINE | ATTR_RECALL_ON_DATA_ACCESS;
    return valid_handle(h) && os->base.info(os->base.ctx, h, info) && info->fixed_ntfs_disk &&
           !info->delete_pending && (info->attributes & disallowed) == 0 && info->links == 1 &&
           info->length <= MD_MAX && same_id(&info->identity, &info->identity) &&
           info->identity.volume == scope->product.native_identity.volume &&
           os->base.owner_dacl(os->base.ctx, h, &acl) && restricted_acl(&acl, MarkdownFile);
}

static bool retain_same_bytes(const RenameOps *os, WinHandle h, size_t size,
                              const uint8_t digest[HASH_LEN]) {
    uint8_t data[MD_MAX], extra = 0, verified[HASH_LEN];
    size_t actual = 0, tail = 0;
    return os->base.read_at(os->base.ctx, h, 0, data, size, &actual) && actual == size &&
           os->base.read_at(os->base.ctx, h, size, &extra, 1, &tail) && tail == 0 &&
           os->base.sha256(os->base.ctx, data, size, verified) &&
           memcmp(verified, digest, HASH_LEN) == 0;
}

static bool stage_still_owned(const RenameOps *os, const RenameScope *scope, WinHandle h,
                             const Component *stage, const Identity *id) {
    HeldInfo info = { 0 };
    return rename_scope_current(os, scope) && owned_file(os, scope, h, &info) &&
           same_id(&info.identity, id) &&
           os->entry(os->base.ctx, scope->directories[SCOPE_DEPTH - 1], stage, id) == EntryIsExactObject;
}

/* This witness attests neither DSH journal durability nor future reopening.
 * Writing can update timestamps on close; don't turn it into the old reader
 * Receipt. This prototype's imported calls always finish synchronously:
 * a future real binder must retain buffers until actual completion, and
 * never treat STATUS_PENDING or any other positive non-success as proof.
 */
static bool simulate_held_rename(const RenameOps *os, const RenameScope *scope,
                                 const RenameIntent *intent, RenameWitness *out) {
    if (!out) return false;
    *out = (RenameWitness){ 0 };
    if (!os || !complete_ops(&os->base) || !os->nt_set || !os->write_at_zero ||
        !os->flush || !os->entry || !scope || !intent || !qualified_markdown(&intent->final_leaf) ||
        !intent->body || intent->body_size == 0 || intent->body_size > MD_MAX ||
        !utf8(intent->body, intent->body_size) || !nonzero(intent->owner_nonce, 16) ||
        !rename_scope_current(os, scope)) return false;

    void *ctx = os->base.ctx;
    uint8_t digest[HASH_LEN] = { 0 };
    if (!os->base.sha256(ctx, intent->body, intent->body_size, digest)) return false;
    Component stage = stage_component(intent->owner_nonce);
    uint16_t stage_name[NAME_MAX_ASCII] = { 0 };
    for (size_t i = 0; i < stage.length; ++i) stage_name[i] = stage.text[i];
    const uint16_t stage_length = (uint16_t)(stage.length * sizeof stage_name[0]);
    const NativeName name = { stage_length, stage_length, stage_name };
    const WinHandle parent = scope->directories[SCOPE_DEPTH - 1];
    const NativeObjectAttributes attrs = {
        sizeof attrs, parent, &name, OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE,
        scope->private_stage_descriptor, NULL
    };
    NativeIoStatus io = { 0 };
    WinHandle h = NULL;
    // Use the narrow fixed course namespace before the first mutation.
    // No OPEN_IF, overwrite, backup intent, delete-on-close or path retries.
    const uint32_t access = WRITE_GENERIC_WRITE | FILE_READ_DATA | WRITE_DELETE |
                            FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE;
    const uint32_t options = FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT |
                             FILE_OPEN_REPARSE_POINT;
    if (!rename_scope_current(os, scope)) return false;
    const int32_t opened = os->base.nt_open(&h, access, &attrs, &io, NULL, WRITE_ATTR_NORMAL,
                                            0, WRITE_FILE_CREATE, options, NULL, 0);
    if (opened != 0 || !valid_handle(h) || borrowed_handle(scope, h)) return false;

    HeldInfo initial = { 0 }, current = { 0 };
    bool may_clean_stage = false, witnessed = false;
    if (io.information != FILE_CREATED || !owned_file(os, scope, h, &initial) ||
        initial.length != 0 || !stage_still_owned(os, scope, h, &stage, &initial.identity)) goto done;
    may_clean_stage = true;
    size_t actual = 0;
    if (!os->write_at_zero(ctx, h, intent->body, intent->body_size, &actual) ||
        actual != intent->body_size || !os->flush(ctx, h) ||
        !stage_still_owned(os, scope, h, &stage, &initial.identity) ||
        !retain_same_bytes(os, h, intent->body_size, digest) ||
        !stage_still_owned(os, scope, h, &stage, &initial.identity)) goto done;

    // WDK same-directory form: NULL RootDirectory + single FileName.
    // The kernel takes the original open's parent; no parent pathname or
    // nonempty relative path is passed into FileRenameInformation.
    NativeRenameBuffer rename;
    memset(&rename, 0, sizeof rename);
    rename.name_bytes = (uint32_t)(intent->final_leaf.length * sizeof rename.name[0]);
    for (size_t i = 0; i < intent->final_leaf.length; ++i)
        rename.name[i] = intent->final_leaf.text[i];
    may_clean_stage = false; // uncertainty from this point cannot authorize deletion
    io = (NativeIoStatus){ 0 };
    const int32_t result = os->nt_set(h, &io, &rename,
        (uint32_t)sizeof(NativeRenameHeader) + rename.name_bytes, WRITE_RENAME_CLASS);
    if (result != 0) {
        // In the documented no-replace collision case the source was not
        // published. Even then re-prove the original attachment before delete.
        may_clean_stage = result == WRITE_NAME_COLLISION;
        goto done;
    }
    witnessed = rename_scope_current(os, scope) && owned_file(os, scope, h, &current) &&
        same_id(&initial.identity, &current.identity) && current.length == intent->body_size &&
        os->entry(ctx, parent, &intent->final_leaf, &initial.identity) == EntryIsExactObject &&
        os->entry(ctx, parent, &stage, &initial.identity) == EntryAbsent &&
        retain_same_bytes(os, h, intent->body_size, digest) &&
        rename_scope_current(os, scope) && owned_file(os, scope, h, &current) &&
        same_id(&initial.identity, &current.identity) && current.length == intent->body_size &&
        os->entry(ctx, parent, &intent->final_leaf, &initial.identity) == EntryIsExactObject &&
        os->entry(ctx, parent, &stage, &initial.identity) == EntryAbsent;

done:
    if (may_clean_stage && stage_still_owned(os, scope, h, &stage, &initial.identity)) {
        const NativeDisposition disposition = { 1 };
        io = (NativeIoStatus){ 0 };
        (void)os->nt_set(h, &io, &disposition, sizeof disposition, WRITE_DISPOSITION_CLASS);
    }
    if (!os->base.close(ctx, h) || !witnessed || !rename_scope_current(os, scope)) return false;
    out->epoch = scope->product.owner_epoch;
    out->file = initial.identity;
    out->bytes = intent->body_size;
    memcpy(out->hash, digest, HASH_LEN);
    out->valid = true;
    return true;
}
