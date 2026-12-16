/* Compile locally with gcc, not a Windows test:
 * gcc -std=c11 -O2 -Wall -Wextra -Werror -Wpedantic -Wconversion \
 *   relative-markdown-proof.test.c -lcrypto -o /tmp/lh-markdown-proof-test
 * /tmp/lh-markdown-proof-test
 * OpenSSL is used only as the installed, real hash oracle in this fixture.
 * All fixture handles are represented by memory; no disk file is read.
 */
#include <assert.h>
#include <openssl/evp.h>
#include <stdio.h>
#include "relative-markdown-proof.c"

typedef struct { Kind kind; bool borrowed, active; } FixtureHandle;
typedef struct {
    FixtureHandle root, write_dirs[SCOPE_DEPTH], write_file, read_dirs[SCOPE_DEPTH], read_file;
    HeldInfo facts[MarkdownFile + 1];
    OwnedAcl acl[MarkdownFile + 1];
    HeldProductRoot anchor;
    CreatedObservation original;
    Citation cited;
    Receipt receipt;
    uint8_t contents[MD_MAX + 1];
    size_t length, opens, reads, closes;
    bool file_changed_after_read, workspace_changed_after_read, acl_changed_after_read, revoked_after_read;
    bool missing_target, broken_close, wrong_open_outcome, unexpected_positive_status;
    bool marker_lost_after_read;
} Fixture;
static Fixture *current_world;

static void put(Component *c, const char *s) {
    const size_t n = strlen(s);
    assert(n <= NAME_MAX_ASCII);
    memset(c, 0, sizeof *c);
    c->length = n;
    memcpy(c->text, s, n);
}

static bool is_name(const NativeName *n, const Component *expected) {
    assert(n && n->buffer && n->length == n->capacity);
    if (n->length != expected->length * sizeof(uint16_t)) return false;
    for (size_t i = 0; i < expected->length; ++i) if (n->buffer[i] != expected->text[i]) return false;
    return true;
}

static int32_t LH_MS_ABI mock_open(WinHandle *handle, uint32_t access,
        const NativeObjectAttributes *a, NativeIoStatus *io, const int64_t *allocation,
        uint32_t attrs, uint32_t share, uint32_t disposition, uint32_t options,
        const void *ea, uint32_t ea_length) {
    Fixture *f = current_world;
    assert(f && *handle == NULL && a->length == sizeof *a);
    assert(a->attributes == (OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE) &&
           a->descriptor == NULL && a->qos == NULL);
    assert(allocation == NULL && attrs == 0 && disposition == FILE_OPEN && ea == NULL && ea_length == 0);
    const uint32_t base = FILE_OPEN_REPARSE_POINT | FILE_OPEN_NO_RECALL | FILE_SYNCHRONOUS_IO_NONALERT;
    f->opens++;
    size_t depth = 0;
    if (a->root != &f->root) {
        while (depth < SCOPE_DEPTH && a->root != &f->read_dirs[depth]) ++depth;
        assert(depth < SCOPE_DEPTH);
        ++depth;
    }
    assert(f->root.active);
    for (size_t i = 0; i < depth; ++i) assert(f->read_dirs[i].active);
    if (depth < SCOPE_DEPTH) {
        const Component *name = depth == SCOPE_DEPTH - 1 ? &f->cited.course : &fixed_scope[depth];
        assert(is_name(a->name, name));
        assert(options == (base | FILE_DIRECTORY_FILE) && share == (FILE_SHARE_READ | FILE_SHARE_WRITE));
        assert(access == (READ_CONTROL | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE));
        assert(!f->read_dirs[depth].active);
        f->read_dirs[depth].active = true;
        *handle = &f->read_dirs[depth];
        io->information = FILE_OPENED;
        return 0;
    }
    assert(is_name(a->name, &f->cited.basename));
    assert(options == (base | FILE_NON_DIRECTORY_FILE) && share == FILE_SHARE_READ);
    assert(access == (READ_CONTROL | FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE));
    if (f->missing_target) return -1;
    assert(!f->read_file.active);
    f->read_file.active = true;
    *handle = &f->read_file;
    io->information = f->wrong_open_outcome ? FILE_CREATED : FILE_OPENED;
    return f->unexpected_positive_status ? 1 : 0;
}

static bool mock_info(void *context, WinHandle h, HeldInfo *out) {
    Fixture *f = context;
    FixtureHandle *file = h;
    assert(f == current_world && file->active);
    *out = f->facts[file->kind];
    if (file->kind == MarkdownFile && f->file_changed_after_read && f->reads) out->change_time += 1;
    if (file->kind == WorkspaceDirectory && f->workspace_changed_after_read && f->reads) out->identity.file_id[1] = 7;
    return true;
}

static bool mock_acl(void *context, WinHandle h, OwnedAcl *out) {
    Fixture *f = context;
    FixtureHandle *file = h;
    assert(f == current_world && file->active);
    *out = f->acl[file->kind];
    if (file->kind == MarkdownFile && f->acl_changed_after_read && f->reads) out->owner_is_current = false;
    return true;
}

static bool mock_read(void *context, WinHandle h, uint64_t offset, uint8_t *buffer, size_t wanted, size_t *got) {
    Fixture *f = context;
    assert(f == current_world && f->root.active);
    assert((h == &f->write_file && f->write_file.active) || (h == &f->read_file && f->read_file.active));
    for (size_t i = 0; i < SCOPE_DEPTH; ++i)
        assert((h == &f->write_file ? f->write_dirs[i] : f->read_dirs[i]).active);
    assert(offset <= MD_MAX && wanted && wanted <= MD_MAX && offset + wanted <= MD_MAX + 1);
    f->reads++;
    const size_t start = (size_t)offset;
    if (start >= f->length) { *got = 0; return true; }
    size_t n = f->length - start;
    if (n > 5) n = 5; /* Intentionally exercise partial reads and the final EOF. */
    if (n > wanted) n = wanted;
    memcpy(buffer, f->contents + start, n);
    *got = n;
    return true;
}

static bool real_hash(void *context, const uint8_t *input, size_t n, uint8_t out[HASH_LEN]) {
    (void)context;
    unsigned int length = 0;
    return EVP_Digest(input, n, out, &length, EVP_sha256(), NULL) == 1 && length == HASH_LEN;
}

static bool mock_live(void *context, uint64_t epoch) {
    const Fixture *f = context;
    return epoch == 9 && !(f->revoked_after_read && f->reads);
}

static bool mock_marker(void *context, WinHandle held_root, uint64_t epoch) {
    const Fixture *f = context;
    assert(held_root == &f->root && f->root.active && epoch == 9);
    return !(f->marker_lost_after_read && f->reads);
}

static bool mock_close(void *context, WinHandle h) {
    Fixture *f = context;
    FixtureHandle *file = h;
    assert(f == current_world && !file->borrowed && file->active && f->root.active);
    if (h == &f->read_file) {
        for (size_t i = 0; i < SCOPE_DEPTH; ++i) assert(f->read_dirs[i].active);
    } else {
        size_t depth = 0;
        while (depth < SCOPE_DEPTH && h != &f->read_dirs[depth]) ++depth;
        assert(depth < SCOPE_DEPTH && !f->read_file.active);
        for (size_t i = 0; i < depth; ++i) assert(f->read_dirs[i].active);
        for (size_t i = depth + 1; i < SCOPE_DEPTH; ++i) assert(!f->read_dirs[i].active);
    }
    f->closes++;
    file->active = false;
    return !(f->broken_close && h == &f->read_file);
}

static NativeOps prepare(Fixture *f) {
    memset(f, 0, sizeof *f);
    current_world = f;
    f->root = (FixtureHandle){ ProductRoot, true, true };
    f->write_file = (FixtureHandle){ MarkdownFile, true, true };
    f->read_file = (FixtureHandle){ MarkdownFile, false, false };
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) {
        f->write_dirs[i] = (FixtureHandle){ scope_roles[i], true, true };
        f->read_dirs[i] = (FixtureHandle){ scope_roles[i], false, false };
        f->original.directories[i] = &f->write_dirs[i];
    }
    const uint8_t content[] = "# Fixture Markdown\n" "\xe4\xb8\xad" "\xf0\x9f\x93\x84" "\n";
    f->length = sizeof content - 1;
    memcpy(f->contents, content, f->length);
    for (unsigned i = 0; i <= MarkdownFile; ++i) {
        f->facts[i] = (HeldInfo){
            { 77, { (uint8_t)(i + 1) } }, f->length, 91, 92,
            i == MarkdownFile ? 0 : ATTR_DIRECTORY, 1, true, false,
        };
        const uint8_t flags = (uint8_t)(i == ProductRoot ? ACL_OI_CI :
            i != MarkdownFile ? ACL_OI_CI | ACL_INHERITED : ACL_INHERITED);
        f->acl[i] = (OwnedAcl){ true, true, true, i == ProductRoot, 3, {
            { OwnerSid, ACL_FULL_CONTROL, flags, true },
            { SystemSid, ACL_FULL_CONTROL, flags, true },
            { AdministratorsSid, ACL_FULL_CONTROL, flags, true },
        } };
    }
    f->anchor = (HeldProductRoot){ &f->root, f->facts[ProductRoot].identity, 9, true };
    f->original.held_file = &f->write_file;
    f->original.native_create_information = FILE_CREATED;
    f->original.epoch = 9;
    f->original.same_attested_native_writer = true;
    f->cited.one_committed_same_course_write = true;
    f->cited.durable_size = f->length;
    f->cited.occurrence[0] = 22;
    put(&f->cited.course, "chat_1a_12ab34cd");
    f->cited.dsh_session = f->cited.course;
    put(&f->cited.basename, "counting-note.md");
    assert(real_hash(f, f->contents, f->length, f->cited.durable_sha256));
    return (NativeOps){ f, mock_open, mock_info, mock_acl, mock_read, real_hash, mock_live, mock_marker, mock_close };
}

static void closed_all_owned(Fixture *f) {
    assert(f->root.active && f->write_file.active && !f->read_file.active);
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) assert(f->write_dirs[i].active && !f->read_dirs[i].active);
}

static void seal(Fixture *f, const NativeOps *ops) {
    assert(capture_created(ops, &f->anchor, &f->cited, &f->original, &f->receipt));
    assert(f->receipt.valid && f->opens == 0 && f->reads > 1 && f->closes == 0);
    closed_all_owned(f);
    f->reads = 0;
}

static void positive(void) {
    Fixture f;
    const NativeOps ops = prepare(&f);
    seal(&f, &ops);
    Bytes out;
    assert(read_cited(&ops, &f.anchor, &f.cited, &f.receipt, &out));
    assert(f.opens == SCOPE_DEPTH + 1 && f.closes == SCOPE_DEPTH + 1 && f.reads > 1);
    assert(out.size == f.length && memcmp(out.bytes, f.contents, out.size) == 0);
    closed_all_owned(&f);
}

static void zero_bytes(const Bytes *out) {
    assert(out->size == 0 && !nonzero(out->bytes, sizeof out->bytes));
}

static void no_creation_from_read_or_wrong_anchor(void) {
    Fixture f;
    const NativeOps ops = prepare(&f);
    f.original.native_create_information = FILE_OPENED;
    assert(!capture_created(&ops, &f.anchor, &f.cited, &f.original, &f.receipt));
    assert(!f.receipt.valid && f.opens == 0 && f.reads == 0);
    f.original.native_create_information = FILE_CREATED;
    f.original.same_attested_native_writer = false;
    assert(!capture_created(&ops, &f.anchor, &f.cited, &f.original, &f.receipt));
    f.original.same_attested_native_writer = true;
    f.anchor.product_known_folder_marker_proved = false;
    assert(!capture_created(&ops, &f.anchor, &f.cited, &f.original, &f.receipt));
    assert(!f.receipt.valid && f.opens == 0 && f.reads == 0);
    closed_all_owned(&f);
}

typedef enum {
    RootNotFixed, RootReparse, WrongRootId, WrongEpoch, AlienOccurrence, WrongDshSession, InvalidCourse,
    AlternativeStream, DosDevice, OtherCourseDirectory, CourseShadowed, WorkspaceShadowed, MissingFile,
    FileReparse, CrossVolume, MultipleLinks, WrongOwner, NullDacl, UnknownAce, ConditionalAce,
    SameBytesDifferentId, LaterWrite, OverLimit, PendingDelete, UnexpectedNtResult, UnexpectedNtStatus,
    SameSizeWrongBytes, ExtraBytes, ReplacedAfterRead, WorkspaceAfterRead, AclAfterRead, MarkerAfterRead, RevokedAfterRead, CloseFailed,
} Negative;

static bool expected_earlier_than_content(Negative n) {
    return n < SameSizeWrongBytes;
}

static void negative(Negative n) {
    Fixture f;
    NativeOps ops = prepare(&f);
    seal(&f, &ops);
    switch (n) {
        case RootNotFixed: f.facts[ProductRoot].fixed_ntfs_disk = false; break;
        case RootReparse: f.facts[ProductRoot].attributes |= ATTR_REPARSE; break;
        case WrongRootId: f.facts[ProductRoot].identity.file_id[1] = 6; break;
        case WrongEpoch: f.anchor.owner_epoch++; break;
        case AlienOccurrence: f.cited.occurrence[0]++; break;
        case WrongDshSession: put(&f.cited.dsh_session, "chat_2_12ab34cd"); break;
        case InvalidCourse: put(&f.cited.course, "chat_../subfolder"); break;
        case AlternativeStream: put(&f.cited.basename, "note.md:other"); break;
        case DosDevice: put(&f.cited.basename, "NUL.md"); break;
        case OtherCourseDirectory: f.facts[CourseDirectory].identity.file_id[0] = 17; break;
        case CourseShadowed: f.facts[CourseDirectory].attributes |= ATTR_REPARSE; break;
        case WorkspaceShadowed: f.facts[WorkspaceDirectory].attributes |= ATTR_REPARSE; break;
        case MissingFile: f.missing_target = true; break;
        case FileReparse: f.facts[MarkdownFile].attributes |= ATTR_REPARSE; break;
        case CrossVolume: f.facts[MarkdownFile].identity.volume++; break;
        case MultipleLinks: f.facts[MarkdownFile].links = 2; break;
        case WrongOwner: f.acl[MarkdownFile].owner_is_current = false; break;
        case NullDacl: f.acl[MarkdownFile].nonnull = false; break;
        case UnknownAce: f.acl[MarkdownFile].entries[1].principal = OtherSid; break;
        case ConditionalAce: f.acl[MarkdownFile].entries[1].plain_allow = false; break;
        case SameBytesDifferentId: f.facts[MarkdownFile].identity.file_id[0]++; break;
        case LaterWrite: f.facts[MarkdownFile].change_time++; break;
        case OverLimit: f.facts[MarkdownFile].length = MD_MAX + 1u; break;
        case PendingDelete: f.facts[MarkdownFile].delete_pending = true; break;
        case UnexpectedNtResult: f.wrong_open_outcome = true; break;
        case UnexpectedNtStatus: f.unexpected_positive_status = true; break;
        case SameSizeWrongBytes: f.contents[3] ^= 1; break;
        case ExtraBytes: f.contents[f.length++] = '#'; break;
        case ReplacedAfterRead: f.file_changed_after_read = true; break;
        case WorkspaceAfterRead: f.workspace_changed_after_read = true; break;
        case AclAfterRead: f.acl_changed_after_read = true; break;
        case MarkerAfterRead: f.marker_lost_after_read = true; break;
        case RevokedAfterRead: f.revoked_after_read = true; break;
        case CloseFailed: f.broken_close = true; break;
    }
    Bytes out;
    memset(&out, 0xa5, sizeof out);
    assert(!read_cited(&ops, &f.anchor, &f.cited, &f.receipt, &out));
    zero_bytes(&out);
    if (expected_earlier_than_content(n)) assert(f.reads == 0);
    else assert(f.reads > 0);
    closed_all_owned(&f);
}

static void byte_limits_and_utf8(void) {
    Fixture f;
    NativeOps ops = prepare(&f);
    f.contents[0] = 0xc0; /* Overlong sequence, with the exact hash of these invalid bytes. */
    f.contents[1] = 0xaf;
    assert(real_hash(&f, f.contents, f.length, f.cited.durable_sha256));
    assert(!capture_created(&ops, &f.anchor, &f.cited, &f.original, &f.receipt));
    assert(!f.receipt.valid && f.opens == 0 && f.reads > 0);
    static const uint8_t surrogate[] = { 0xed, 0xa0, 0x80 };
    static const uint8_t out_of_range[] = { 0xf4, 0x90, 0x80, 0x80 };
    static const uint8_t incomplete[] = { 0xe4, 0xb8 };
    assert(!utf8(surrogate, sizeof surrogate) && !utf8(out_of_range, sizeof out_of_range) && !utf8(incomplete, sizeof incomplete));

    ops = prepare(&f);
    memset(f.contents, 'a', MD_MAX);
    f.length = MD_MAX;
    f.cited.durable_size = MD_MAX;
    f.facts[MarkdownFile].length = MD_MAX;
    assert(real_hash(&f, f.contents, f.length, f.cited.durable_sha256));
    seal(&f, &ops);
    Bytes out;
    assert(read_cited(&ops, &f.anchor, &f.cited, &f.receipt, &out));
    assert(out.size == MD_MAX && memcmp(out.bytes, f.contents, MD_MAX) == 0);
    closed_all_owned(&f);
}

int main(void) {
    positive();
    no_creation_from_read_or_wrong_anchor();
    for (int n = RootNotFixed; n <= CloseFailed; ++n) negative((Negative)n);
    byte_limits_and_utf8();
    printf("PASS: %d refusal contrasts, writer-only witness, exact UTF-8/32 KiB; synthetic ABI only.\n", CloseFailed + 1);
    return 0;
}
