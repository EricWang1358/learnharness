/*
 * Non-shipping Windows x64 Markdown evidence prototype. No application,
 * renderer, CLI, subprocess, path-based open, or Windows library binding is
 * installed here. All callers and raw OS adapters are trusted native code.
 * The offline test supplies inert adapters; its booleans are not OS evidence.
 *
 * A future native owner must supply the held fixed-NTFS product Known Folder
 * and same-handle product marker proof, an independently verified journal
 * citation, and a writer-only observation from the original FILE_CREATED
 * operation. Do not expose these structs or their constructors over IPC.
 * Stock DSH write uses staged link publication; its log's operation=create
 * is NOT a FILE_CREATED result or original HANDLE/ID proof. It cannot feed
 * this prototype until a separate audited storage adapter can attest the
 * same operation. A historical read must never reconstruct that evidence.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#if !defined(__x86_64__) && !defined(_M_X64)
#error Windows x64 proof layout only
#endif
#if defined(__GNUC__) || defined(__clang__)
#define LH_MS_ABI __attribute__((ms_abi))
#else
#define LH_MS_ABI
#endif

enum {
    MD_MAX = 32768, NAME_MAX_ASCII = 63, HASH_LEN = 32, SCOPE_DEPTH = 4,
    FILE_OPEN = 1, FILE_OPENED = 1, FILE_CREATED = 2,
    OBJ_CASE_INSENSITIVE = 0x40, OBJ_DONT_REPARSE = 0x1000,
    FILE_DIRECTORY_FILE = 0x1, FILE_NON_DIRECTORY_FILE = 0x40,
    FILE_SYNCHRONOUS_IO_NONALERT = 0x20,
    FILE_OPEN_REPARSE_POINT = 0x00200000, FILE_OPEN_NO_RECALL = 0x00400000,
    FILE_SHARE_READ = 0x1, FILE_SHARE_WRITE = 0x2,
    FILE_READ_DATA = 0x1, FILE_TRAVERSE = 0x20, FILE_READ_ATTRIBUTES = 0x80,
    READ_CONTROL = 0x20000, SYNCHRONIZE = 0x100000,
    ATTR_DIRECTORY = 0x10, ATTR_DEVICE = 0x40, ATTR_REPARSE = 0x400,
    ATTR_OFFLINE = 0x1000, ATTR_RECALL_ON_DATA_ACCESS = 0x00400000,
    ACL_FULL_CONTROL = 0x1f01ff, ACL_OI_CI = 3, ACL_INHERITED = 16,
};

typedef void *WinHandle;

typedef struct {
    uint16_t length;
    uint16_t capacity;
    uint16_t *buffer;
} NativeName;

typedef struct {
    uint32_t length;
    WinHandle root;
    const NativeName *name;
    uint32_t attributes;
    const void *descriptor;
    const void *qos;
} NativeObjectAttributes;

typedef struct {
    union { int32_t status; void *pointer; } result;
    uintptr_t information;
} NativeIoStatus;

_Static_assert(sizeof(void *) == 8, "Windows x64 pointers");
_Static_assert(sizeof(NativeName) == 16 && offsetof(NativeName, buffer) == 8,
               "UNICODE_STRING layout");
_Static_assert(sizeof(NativeObjectAttributes) == 48 &&
               offsetof(NativeObjectAttributes, root) == 8 &&
               offsetof(NativeObjectAttributes, name) == 16 &&
               offsetof(NativeObjectAttributes, attributes) == 24 &&
               offsetof(NativeObjectAttributes, descriptor) == 32 &&
               offsetof(NativeObjectAttributes, qos) == 40,
               "OBJECT_ATTRIBUTES layout");
_Static_assert(sizeof(NativeIoStatus) == 16 && offsetof(NativeIoStatus, information) == 8,
               "IO_STATUS_BLOCK layout");

typedef int32_t (LH_MS_ABI *NativeOpen)(
    WinHandle *, uint32_t, const NativeObjectAttributes *, NativeIoStatus *,
    const int64_t *, uint32_t, uint32_t, uint32_t, uint32_t, const void *, uint32_t);

typedef enum { OwnerSid, SystemSid, AdministratorsSid, OtherSid } Principal;
typedef struct { Principal principal; uint32_t mask; uint8_t flags; bool plain_allow; } Ace;
typedef struct {
    bool owner_is_current, present, nonnull, protected_acl;
    uint32_t count;
    Ace entries[3];
} OwnedAcl;

typedef struct { uint64_t volume; uint8_t file_id[16]; } Identity;
typedef struct {
    Identity identity;
    uint64_t length, write_time, change_time;
    uint32_t attributes, links;
    bool fixed_ntfs_disk, delete_pending;
} HeldInfo;

typedef struct {
    void *ctx;
    NativeOpen nt_open;
    // Future OS adapters must query FileId/Standard/Basic/AttributeTag
    // info and GetSecurityInfo(OWNER|DACL) on exactly the supplied HANDLE.
    // No pathname Get-Acl, raw SID output, null ACL normalization, or
    // test configuration may act as either observation.
    bool (*info)(void *, WinHandle, HeldInfo *);
    bool (*owner_dacl)(void *, WinHandle, OwnedAcl *);
    bool (*read_at)(void *, WinHandle, uint64_t, uint8_t *, size_t, size_t *);
    bool (*sha256)(void *, const uint8_t *, size_t, uint8_t[HASH_LEN]);
    bool (*owner_is_live)(void *, uint64_t);
    // Recheck the exact product marker through this held root. This hook
    // cannot take a path, directory listing, or renderer-supplied proof.
    bool (*marker_is_current)(void *, WinHandle, uint64_t);
    bool (*close)(void *, WinHandle);
} NativeOps;

typedef struct { size_t length; uint8_t text[NAME_MAX_ASCII]; } Component;
typedef struct {
    WinHandle directory;
    Identity native_identity;
    uint64_t owner_epoch;
    bool product_known_folder_marker_proved;
} HeldProductRoot;

typedef struct {
    Component course, dsh_session, basename;
    uint8_t occurrence[HASH_LEN], durable_sha256[HASH_LEN];
    size_t durable_size;
    bool one_committed_same_course_write;
} Citation;

typedef struct {
    WinHandle directories[SCOPE_DEPTH], held_file;
    uintptr_t native_create_information;
    uint64_t epoch;
    // Only the future sealed writer can attest this chain and the actual
    // FILE_CREATED handle after the committed write, before releasing it.
    bool same_attested_native_writer;
} CreatedObservation;

typedef struct {
    bool valid;
    uint64_t epoch;
    Identity root, directories[SCOPE_DEPTH];
    HeldInfo file;
    Citation citation;
} Receipt;

typedef struct { size_t size; uint8_t bytes[MD_MAX]; } Bytes;

static bool complete_ops(const NativeOps *os) {
    return os && os->nt_open && os->info && os->owner_dacl && os->read_at &&
           os->sha256 && os->owner_is_live && os->marker_is_current && os->close;
}

static bool valid_handle(WinHandle h) {
    return h != NULL && (uintptr_t)h != UINTPTR_MAX;
}

static bool nonzero(const uint8_t *value, size_t length) {
    for (size_t i = 0; i < length; ++i) if (value[i] != 0) return true;
    return false;
}

static bool same_id(const Identity *a, const Identity *b) {
    return a->volume != 0 && a->volume == b->volume &&
           nonzero(a->file_id, sizeof a->file_id) &&
           memcmp(a->file_id, b->file_id, sizeof a->file_id) == 0;
}

static bool same_file_version(const HeldInfo *a, const HeldInfo *b) {
    return same_id(&a->identity, &b->identity) && a->length == b->length &&
           a->write_time == b->write_time && a->change_time == b->change_time &&
           a->attributes == b->attributes;
}

static bool digit(uint8_t c) { return c >= '0' && c <= '9'; }
static bool lower(uint8_t c) { return c >= 'a' && c <= 'z'; }
static bool upper(uint8_t c) { return c >= 'A' && c <= 'Z'; }
static uint8_t folded(uint8_t c) { return upper(c) ? (uint8_t)(c + ('a' - 'A')) : c; }
static bool alpha_number(uint8_t c) { return digit(c) || lower(c) || upper(c); }

static bool canonical_course(const Component *c) {
    if (c->length < 15 || c->length > 30 || memcmp(c->text, "chat_", 5) != 0) return false;
    const size_t split = c->length - 9;
    if (c->text[split] != '_') return false;
    for (size_t i = 5; i < split; ++i) if (!digit(c->text[i]) && !lower(c->text[i])) return false;
    for (size_t i = split + 1; i < c->length; ++i)
        if (!digit(c->text[i]) && !(c->text[i] >= 'a' && c->text[i] <= 'f')) return false;
    return true;
}

static bool qualified_markdown(const Component *n) {
    if (n->length < 4 || n->length > NAME_MAX_ASCII || !alpha_number(n->text[0])) return false;
    const size_t stem = n->length - 3;
    if (memcmp(n->text + stem, ".md", 3) != 0) return false;
    for (size_t i = 0; i < stem; ++i)
        if (!alpha_number(n->text[i]) && n->text[i] != '_' && n->text[i] != '-') return false;
    if (stem == 3 || stem == 4) {
        uint8_t s[4] = { 0 };
        for (size_t i = 0; i < stem; ++i) s[i] = folded(n->text[i]);
        if (stem == 3 && (memcmp(s, "con", 3) == 0 || memcmp(s, "prn", 3) == 0 ||
                          memcmp(s, "aux", 3) == 0 || memcmp(s, "nul", 3) == 0)) return false;
        if (stem == 4 && digit(s[3]) && (memcmp(s, "com", 3) == 0 || memcmp(s, "lpt", 3) == 0)) return false;
    }
    return true;
}

static bool same_component(const Component *a, const Component *b) {
    return a->length <= NAME_MAX_ASCII && a->length == b->length &&
           memcmp(a->text, b->text, a->length) == 0;
}

static bool valid_citation(const Citation *c) {
    return c->one_committed_same_course_write && canonical_course(&c->course) &&
           same_component(&c->course, &c->dsh_session) && qualified_markdown(&c->basename) && c->durable_size > 0 && c->durable_size <= MD_MAX &&
           nonzero(c->occurrence, HASH_LEN) && nonzero(c->durable_sha256, HASH_LEN);
}

static bool same_citation(const Citation *a, const Citation *b) {
    return same_component(&a->course, &b->course) && same_component(&a->dsh_session, &b->dsh_session) &&
           same_component(&a->basename, &b->basename) && a->durable_size == b->durable_size && memcmp(a->occurrence, b->occurrence, HASH_LEN) == 0 &&
           memcmp(a->durable_sha256, b->durable_sha256, HASH_LEN) == 0;
}

typedef enum { ProductRoot, DataDirectory, DshDirectory, WorkspaceDirectory, CourseDirectory, MarkdownFile } Kind;
static const Kind scope_roles[SCOPE_DEPTH] = { DataDirectory, DshDirectory, WorkspaceDirectory, CourseDirectory };
static const Component fixed_scope[SCOPE_DEPTH - 1] = { { 4, "data" }, { 3, "dsh" }, { 9, "workspace" } };

static bool permitted_name(Kind kind, const Component *name) {
    switch (kind) {
        case DataDirectory: return same_component(name, &fixed_scope[0]);
        case DshDirectory: return same_component(name, &fixed_scope[1]);
        case WorkspaceDirectory: return same_component(name, &fixed_scope[2]);
        case CourseDirectory: return canonical_course(name);
        case MarkdownFile: return qualified_markdown(name);
        default: return false;
    }
}

static bool restricted_acl(const OwnedAcl *acl, Kind kind) {
    if (!acl->owner_is_current || !acl->present || !acl->nonnull || acl->count != 3 ||
        (kind == ProductRoot && !acl->protected_acl)) return false;
    const uint8_t flags = (uint8_t)((kind == MarkdownFile ? 0 : ACL_OI_CI) |
                                  (acl->protected_acl ? 0 : ACL_INHERITED));
    unsigned principals = 0;
    for (size_t i = 0; i < 3; ++i) {
        const Ace *ace = &acl->entries[i];
        if (!ace->plain_allow || ace->mask != ACL_FULL_CONTROL || ace->flags != flags) return false;
        switch (ace->principal) {
            case OwnerSid: principals |= 1; break;
            case SystemSid: principals |= 2; break;
            case AdministratorsSid: principals |= 4; break;
            default: return false;
        }
    }
    return principals == 7;
}

static bool checked_handle(const NativeOps *os, WinHandle handle, Kind kind, HeldInfo *out) {
    OwnedAcl acl = { 0 };
    const uint32_t disallowed = ATTR_REPARSE | ATTR_DEVICE | ATTR_OFFLINE | ATTR_RECALL_ON_DATA_ACCESS;
    return valid_handle(handle) && os->info(os->ctx, handle, out) &&
           out->fixed_ntfs_disk && !out->delete_pending &&
           (out->attributes & disallowed) == 0 && same_id(&out->identity, &out->identity) &&
           ((out->attributes & ATTR_DIRECTORY) != 0) == (kind != MarkdownFile) &&
           (kind != MarkdownFile || (out->links == 1 && out->length > 0 && out->length <= MD_MAX &&
                                     out->write_time != 0 && out->change_time != 0)) &&
           os->owner_dacl(os->ctx, handle, &acl) && restricted_acl(&acl, kind);
}

static bool proven_root(const NativeOps *os, const HeldProductRoot *root) {
    HeldInfo actual = { 0 };
    return root->product_known_folder_marker_proved && root->owner_epoch != 0 &&
           os->owner_is_live(os->ctx, root->owner_epoch) &&
           checked_handle(os, root->directory, ProductRoot, &actual) &&
           same_id(&actual.identity, &root->native_identity) &&
           os->marker_is_current(os->ctx, root->directory, root->owner_epoch);
}

static WinHandle open_relative(const NativeOps *os, WinHandle parent, const Component *name, Kind kind) {
    if (!valid_handle(parent) || !permitted_name(kind, name)) return NULL;
    uint16_t text[NAME_MAX_ASCII] = { 0 };
    for (size_t i = 0; i < name->length; ++i) text[i] = name->text[i];
    const uint16_t byte_count = (uint16_t)(name->length * sizeof text[0]);
    const NativeName object_name = { byte_count, byte_count, text };
    const NativeObjectAttributes object = {
        sizeof object, parent, &object_name, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE, NULL, NULL,
    };
    NativeIoStatus io = { 0 };
    WinHandle opened = NULL;
    const bool directory = kind != MarkdownFile;
    const uint32_t access = READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE |
                            (directory ? FILE_TRAVERSE : FILE_READ_DATA);
    const uint32_t share = directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_READ;
    const uint32_t options = (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE) |
                             FILE_OPEN_REPARSE_POINT | FILE_OPEN_NO_RECALL | FILE_SYNCHRONOUS_IO_NONALERT;
    const int32_t status = os->nt_open(&opened, access, &object, &io, NULL, 0, share, FILE_OPEN, options, NULL, 0);
    if (status < 0 || !valid_handle(opened)) return NULL;
    if (status == 0 && io.information == FILE_OPENED) return opened;
    (void)os->close(os->ctx, opened);
    return NULL;
}

static bool utf8(const uint8_t *p, size_t size) {
    size_t i = 0;
    while (i < size) {
        const uint8_t first = p[i++];
        if (first <= 0x7f) continue;
        size_t trailing;
        uint8_t minimum = 0x80, maximum = 0xbf;
        if (first >= 0xc2 && first <= 0xdf) trailing = 1;
        else if (first >= 0xe0 && first <= 0xef) {
            trailing = 2;
            if (first == 0xe0) minimum = 0xa0;
            if (first == 0xed) maximum = 0x9f;
        } else if (first >= 0xf0 && first <= 0xf4) {
            trailing = 3;
            if (first == 0xf0) minimum = 0x90;
            if (first == 0xf4) maximum = 0x8f;
        } else return false;
        if (trailing > size - i || p[i] < minimum || p[i] > maximum) return false;
        ++i;
        for (size_t k = 1; k < trailing; ++k, ++i) if ((p[i] & 0xc0) != 0x80) return false;
    }
    return true;
}

static bool verified_bytes(const NativeOps *os, WinHandle handle, const Citation *citation, uint8_t *bytes) {
    size_t offset = 0;
    while (offset < citation->durable_size) {
        size_t got = 0;
        const size_t rest = citation->durable_size - offset;
        if (!os->read_at(os->ctx, handle, offset, bytes + offset, rest, &got) || got == 0 || got > rest) return false;
        offset += got;
    }
    uint8_t extra = 0, digest[HASH_LEN] = { 0 };
    size_t tail = 0;
    return os->read_at(os->ctx, handle, offset, &extra, 1, &tail) && tail == 0 &&
           utf8(bytes, offset) && os->sha256(os->ctx, bytes, offset, digest) &&
           memcmp(digest, citation->durable_sha256, HASH_LEN) == 0;
}

static bool snapshot_scope(const NativeOps *os, const HeldProductRoot *root,
                           const WinHandle *directories, Identity out[SCOPE_DEPTH]) {
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) {
        HeldInfo current = { 0 };
        if (!checked_handle(os, directories[i], scope_roles[i], &current) ||
            current.identity.volume != root->native_identity.volume ||
            same_id(&current.identity, &root->native_identity)) return false;
        for (size_t j = 0; j < i; ++j) if (same_id(&current.identity, &out[j])) return false;
        out[i] = current.identity;
    }
    return true;
}

static bool same_scope(const Identity a[SCOPE_DEPTH], const Identity b[SCOPE_DEPTH]) {
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) if (!same_id(&a[i], &b[i])) return false;
    return true;
}

/* No open by name is allowed during capture. Borrow the already held
 * FILE_CREATED handles from a trusted and serialized writer on this root.
 * The application still does not have a writer/receipt seam. */
static bool capture_created(const NativeOps *os, const HeldProductRoot *root, const Citation *citation,
                            const CreatedObservation *created, Receipt *receipt) {
    if (!receipt) return false;
    *receipt = (Receipt){ 0 };
    if (!complete_ops(os) || !root || !citation || !created || !created->same_attested_native_writer || created->native_create_information != FILE_CREATED ||
        created->epoch != root->owner_epoch || !valid_citation(citation) || !proven_root(os, root)) return false;
    Identity chain[SCOPE_DEPTH] = { 0 }, chain_after[SCOPE_DEPTH] = { 0 };
    HeldInfo file = { 0 }, after = { 0 };
    uint8_t bytes[MD_MAX] = { 0 };
    if (!snapshot_scope(os, root, created->directories, chain) ||
        !checked_handle(os, created->held_file, MarkdownFile, &file) || file.identity.volume != root->native_identity.volume ||
        file.length != citation->durable_size || !verified_bytes(os, created->held_file, citation, bytes) ||
        !checked_handle(os, created->held_file, MarkdownFile, &after) || !same_file_version(&file, &after) ||
        !snapshot_scope(os, root, created->directories, chain_after) || !same_scope(chain, chain_after) ||
        !proven_root(os, root)) return false;
    receipt->epoch = root->owner_epoch;
    receipt->root = root->native_identity;
    memcpy(receipt->directories, chain, sizeof chain);
    receipt->file = file;
    receipt->citation = *citation;
    receipt->valid = true;
    return true;
}

/* Bytes only. The fixed path is data/dsh/workspace/<course> under the
 * borrowed root. Every opened directory and the file are retained through
 * EOF, digest/ACL/state rechecks and the final product lease check. */
static bool read_cited(const NativeOps *os, const HeldProductRoot *root, const Citation *current,
                       const Receipt *receipt, Bytes *out) {
    if (!out) return false;
    *out = (Bytes){ 0 };
    if (!complete_ops(os) || !root || !current || !receipt || !receipt->valid || receipt->epoch != root->owner_epoch || !valid_citation(current) ||
        !same_citation(&receipt->citation, current) || !same_id(&receipt->root, &root->native_identity) ||
        !proven_root(os, root)) return false;
    WinHandle directories[SCOPE_DEPTH] = { 0 }, file = NULL;
    WinHandle parent = root->directory;
    Identity chain_after[SCOPE_DEPTH] = { 0 };
    HeldInfo before = { 0 }, after = { 0 };
    uint8_t buffer[MD_MAX] = { 0 };
    size_t held = 0;
    bool ok = false, complete = true;
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) {
        const Component *name = i == SCOPE_DEPTH - 1 ? &current->course : &fixed_scope[i];
        HeldInfo part = { 0 };
        WinHandle dir = open_relative(os, parent, name, scope_roles[i]);
        if (!valid_handle(dir)) { complete = false; break; }
        directories[held++] = dir;
        if (!checked_handle(os, dir, scope_roles[i], &part) || part.identity.volume != receipt->root.volume ||
            !same_id(&receipt->directories[i], &part.identity)) { complete = false; break; }
        parent = dir;
    }
    if (complete) {
        file = open_relative(os, parent, &current->basename, MarkdownFile);
        ok = valid_handle(file) && checked_handle(os, file, MarkdownFile, &before) &&
             before.identity.volume == receipt->root.volume && same_file_version(&receipt->file, &before) &&
             before.length == current->durable_size && verified_bytes(os, file, current, buffer) &&
             checked_handle(os, file, MarkdownFile, &after) && same_file_version(&before, &after) &&
             snapshot_scope(os, root, directories, chain_after) && same_scope(receipt->directories, chain_after) &&
             proven_root(os, root);
    }
    if (valid_handle(file) && !os->close(os->ctx, file)) ok = false;
    while (held > 0) if (!os->close(os->ctx, directories[--held])) ok = false;
    if (!ok || !os->owner_is_live(os->ctx, root->owner_epoch)) return false;
    memcpy(out->bytes, buffer, current->durable_size);
    out->size = current->durable_size;
    return true;
}
