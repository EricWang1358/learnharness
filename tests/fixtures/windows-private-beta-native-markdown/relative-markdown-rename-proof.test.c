/*
 * Linux CPU/ABI exercise only, not an NTFS or Windows test:
 * cc -std=c11 -Wall -Wextra -Werror -Wpedantic -Wconversion -Wshadow \
 *   relative-markdown-rename-proof.test.c -lcrypto -o /tmp/lh-rename-test
 * /tmp/lh-rename-test
 */
#include <assert.h>
#include <openssl/evp.h>
#include <stdio.h>
#define LH_OFFLINE_RENAME_TEST
#include "relative-markdown-rename-proof.c"

typedef enum {
    Healthy, BadScope, WrongSession, RootRebound, BadLeaf, BadUtf8, Oversize, ZeroNonce,
    StageCollision, OpenedNotCreated, BorrowedSource, WrongVolume, StageReparse, StageExtraLink,
    StageAcl, StageNameUnknown, ShortWrite, FlushFailed, LeaseLostBeforeRename, BadStageBytes,
    TargetCollision, TargetCollisionAndDeleteFails, UncertainAfterPublication, SuccessNoRename,
    CollisionWithoutHeldStage, UnresolvedStatus, StagingStillVisible, WrongFinalEntry,
    ChangedFinalFileId, BadFinalBytes, LeaseLostAfterRename,
    CloseFailed
} Fault;
typedef struct {
    Fault fault;
    RenameScope scope;
    RenameIntent intent;
    uint8_t bindings[SCOPE_DEPTH + 2], security;
    uint8_t saved[MD_MAX];
    size_t size;
    bool alive, file_open, stage_exists, final_exists, delete_on_close, collided;
    unsigned creates, writes, flushes, renames, deletes, closes;
    const char *sentinel;
} World;

static World *active;

static void component(Component *out, const char *text) {
    size_t n = strlen(text);
    assert(n <= NAME_MAX_ASCII);
    *out = (Component){ 0 };
    out->length = n;
    memcpy(out->text, text, n);
}

static Identity fixture_id(size_t ordinal) {
    Identity id = { 37, { 0 } };
    assert(ordinal < 240);
    id.file_id[0] = (uint8_t)(ordinal + 1);
    id.file_id[15] = UINT8_C(0xe1);
    return id;
}

static bool exact_name(const uint16_t *buffer, const Component *expected) {
    for (size_t i = 0; i < expected->length; ++i)
        if (buffer[i] != expected->text[i]) return false;
    return true;
}

static WinHandle course(const World *f) { return (void *)&f->bindings[SCOPE_DEPTH]; }
static WinHandle source(const World *f) { return (void *)&f->bindings[SCOPE_DEPTH + 1]; }

static int32_t LH_MS_ABI fake_create(WinHandle *out, uint32_t access, const NativeObjectAttributes *attrs,
                                    NativeIoStatus *io, const int64_t *allocation, uint32_t attribute,
                                    uint32_t share, uint32_t disposition, uint32_t options,
                                    const void *ea, uint32_t ea_size) {
    World *f = active;
    const Component expected = stage_component(f->intent.owner_nonce);
    assert(f->alive && !f->creates && !f->file_open && out && io);
    assert(attrs->length == 48 && attrs->root == course(f) && attrs->descriptor == &f->security &&
           attrs->qos == NULL && attrs->attributes == (OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE));
    assert(attrs->name->length == 86 && attrs->name->capacity == 86 &&
           exact_name(attrs->name->buffer, &expected));
    assert(share == 0 && disposition == WRITE_FILE_CREATE && attribute == WRITE_ATTR_NORMAL &&
           !allocation && !ea && ea_size == 0);
    assert(access == (WRITE_GENERIC_WRITE | FILE_READ_DATA | WRITE_DELETE |
           FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE));
    assert(options == (FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT));
    ++f->creates;
    if (f->fault == StageCollision) return WRITE_NAME_COLLISION;
    if (f->fault == BorrowedSource) {
        *out = course(f);
        io->information = FILE_CREATED;
        return 0;
    }
    f->file_open = f->stage_exists = true;
    *out = source(f);
    io->information = f->fault == OpenedNotCreated ? FILE_OPENED : FILE_CREATED;
    return 0;
}

static bool fake_info(void *ctx, WinHandle h, HeldInfo *out) {
    World *f = ctx;
    for (size_t i = 0; i <= SCOPE_DEPTH + 1; ++i) {
        if (h != &f->bindings[i]) continue;
        *out = (HeldInfo){ .identity = fixture_id(i), .fixed_ntfs_disk = true };
        if (i <= SCOPE_DEPTH) {
            out->attributes = ATTR_DIRECTORY;
            return true;
        }
        assert(f->file_open);
        out->links = f->fault == StageExtraLink ? 2U : 1U;
        out->length = f->size;
        if (f->fault == StageReparse) out->attributes = ATTR_REPARSE;
        if (f->fault == WrongVolume) out->identity.volume++;
        if (f->fault == ChangedFinalFileId && f->final_exists) out->identity.file_id[15]++;
        return true;
    }
    return false;
}

static bool fake_acl(void *ctx, WinHandle h, OwnedAcl *out) {
    World *f = ctx;
    const bool file = h == source(f), root = h == &f->bindings[0];
    const uint8_t flags = (uint8_t)((file ? 0 : ACL_OI_CI) | (root ? 0 : ACL_INHERITED));
    *out = (OwnedAcl){
        .owner_is_current = true, .present = true, .nonnull = true, .protected_acl = root, .count = 3,
        .entries = {{OwnerSid, ACL_FULL_CONTROL, flags, true}, {SystemSid, ACL_FULL_CONTROL, flags, true},
                    {AdministratorsSid, ACL_FULL_CONTROL, flags, true}}
    };
    if (file && f->fault == StageAcl) out->entries[2].principal = OtherSid;
    return true;
}

static bool live(void *ctx, uint64_t epoch) {
    const World *f = ctx;
    return f->alive && epoch == f->scope.product.owner_epoch;
}
static bool marker(void *ctx, WinHandle h, uint64_t epoch) {
    const World *f = ctx;
    return live(ctx, epoch) && h == f->scope.product.directory;
}

static bool fake_read(void *ctx, WinHandle h, uint64_t offset, uint8_t *bytes, size_t size, size_t *got) {
    const World *f = ctx;
    assert(f->alive && f->file_open && h == source(f) && offset <= f->size && f->flushes == 1);
    const size_t tail = f->size - (size_t)offset;
    *got = tail < size ? tail : size;
    memcpy(bytes, f->saved + offset, *got);
    if (*got && (f->fault == BadStageBytes || (f->fault == BadFinalBytes && f->final_exists))) bytes[0] ^= 1;
    return true;
}

static bool hash_sha256(void *ctx, const uint8_t *data, size_t size, uint8_t hash[HASH_LEN]) {
    (void)ctx;
    size_t length = 0;
    return EVP_Q_digest(NULL, "SHA256", NULL, data, size, hash, &length) == 1 && length == HASH_LEN;
}

static bool fake_write(void *ctx, WinHandle h, const uint8_t *data, size_t size, size_t *written) {
    World *f = ctx;
    assert(f->alive && f->file_open && h == source(f) && f->stage_exists && !f->writes && size <= MD_MAX);
    ++f->writes;
    f->size = f->fault == ShortWrite ? size - 1 : size;
    memcpy(f->saved, data, f->size);
    *written = f->size;
    return true;
}

static bool fake_flush(void *ctx, WinHandle h) {
    World *f = ctx;
    assert(f->file_open && h == source(f) && f->stage_exists && f->writes == 1 && f->flushes == 0);
    ++f->flushes;
    if (f->fault == LeaseLostBeforeRename) f->alive = false;
    return f->fault != FlushFailed;
}

static Entry fake_entry(void *ctx, WinHandle parent, const Component *target, const Identity *id) {
    World *f = ctx;
    const Component expected_stage = stage_component(f->intent.owner_nonce);
    const Identity expect_file = fixture_id(SCOPE_DEPTH + 1);
    assert(parent == course(f) && f->alive && same_id(id, &expect_file));
    if (same_component(target, &expected_stage)) {
        if (f->fault == StageNameUnknown) return EntryUnknown;
        if (f->fault == StagingStillVisible && f->final_exists) return EntryOther;
        return f->stage_exists ? EntryIsExactObject : EntryAbsent;
    }
    assert(same_component(target, &f->intent.final_leaf) && f->renames == 1);
    if (f->fault == WrongFinalEntry) return EntryOther;
    return f->final_exists ? EntryIsExactObject : EntryAbsent;
}

static int32_t LH_MS_ABI fake_set(WinHandle h, NativeIoStatus *io, const void *buffer, uint32_t length, uint32_t klass) {
    World *f = active;
    assert(f->alive && f->file_open && h == source(f) && io);
    if (klass == WRITE_DISPOSITION_CLASS) {
        const NativeDisposition *drop = buffer;
        assert(length == 1 && drop->delete_file == 1 && f->stage_exists && !f->final_exists &&
               (!f->renames || f->collided) && f->deletes == 0);
        ++f->deletes;
        if (f->fault == TargetCollisionAndDeleteFails) return -1;
        f->delete_on_close = true;
        return 0;
    }
    assert(klass == WRITE_RENAME_CLASS && f->stage_exists && !f->renames && !f->deletes && f->flushes == 1);
    const NativeRenameBuffer *rename = buffer;
    const unsigned bytes = (unsigned)f->intent.final_leaf.length * 2U;
    assert(rename->request.flags == 0 && rename->root == NULL && rename->name_bytes == bytes &&
           length == 24U + bytes && exact_name(rename->name, &f->intent.final_leaf) &&
           rename->name[f->intent.final_leaf.length] == 0);
    ++f->renames;
    if (f->sentinel != NULL) { f->collided = true; return WRITE_NAME_COLLISION; }
    if (f->fault == SuccessNoRename) return 0;
    f->stage_exists = false;
    f->final_exists = true;
    if (f->fault == LeaseLostAfterRename) f->alive = false;
    if (f->fault == CollisionWithoutHeldStage) return WRITE_NAME_COLLISION;
    if (f->fault == UnresolvedStatus) return 0x103; // synthetic STATUS_PENDING, no outstanding real work
    return f->fault == UncertainAfterPublication ? -1 : 0;
}

static bool fake_close(void *ctx, WinHandle h) {
    World *f = ctx;
    assert(f->file_open && h == source(f) && f->closes == 0);
    ++f->closes;
    f->file_open = false;
    if (f->delete_on_close) f->stage_exists = false;
    return f->fault != CloseFailed;
}

static RenameOps world(World *f, Fault fault) {
    static const uint8_t data[] = "# 树高\n两条边。\n";
    static const uint8_t bad[] = { 0xc0, 0xa0 };
    *f = (World){ .fault = fault, .alive = true };
    f->scope.product = (HeldProductRoot){ &f->bindings[0], fixture_id(0), 7, true };
    f->scope.native_course_bound = fault != BadScope;
    f->scope.private_stage_descriptor = &f->security;
    component(&f->scope.course, "chat_a_0123abcd");
    component(&f->scope.dsh_session, fault == WrongSession ? "chat_b_0123abcd" : "chat_a_0123abcd");
    for (size_t i = 0; i < SCOPE_DEPTH; ++i) {
        f->scope.directories[i] = &f->bindings[i + 1];
        f->scope.anchored[i] = fixture_id(i + 1);
    }
    if (fault == RootRebound) f->scope.anchored[SCOPE_DEPTH - 1] = fixture_id(40);
    component(&f->intent.final_leaf, fault == BadLeaf ? "folder/notes.md" : "binary-tree-notes.md");
    if (fault != ZeroNonce) f->intent.owner_nonce[0] = UINT8_C(0x79);
    f->intent.body = fault == BadUtf8 ? bad : data;
    f->intent.body_size = fault == BadUtf8 ? sizeof bad : sizeof data - 1;
    if (fault == Oversize) f->intent.body_size = MD_MAX + 1;
    if (fault == TargetCollision || fault == TargetCollisionAndDeleteFails) f->sentinel = "original bytes";
    active = f;
    return (RenameOps){
        .base = { f, fake_create, fake_info, fake_acl, fake_read, hash_sha256, live, marker, fake_close },
        .nt_set = fake_set, .write_at_zero = fake_write, .flush = fake_flush, .entry = fake_entry
    };
}

static void positive(bool at_max) {
    static uint8_t filled[MD_MAX];
    World f;
    const RenameOps os = world(&f, Healthy);
    if (at_max) {
        memset(filled, 'x', sizeof filled);
        f.intent.body = filled;
        f.intent.body_size = sizeof filled;
    }
    RenameWitness witness = { 0 };
    uint8_t hash[HASH_LEN];
    const Identity id = fixture_id(SCOPE_DEPTH + 1);
    assert(hash_sha256(&f, f.intent.body, f.intent.body_size, hash));
    assert(simulate_held_rename(&os, &f.scope, &f.intent, &witness));
    assert(witness.valid && witness.epoch == f.scope.product.owner_epoch &&
           witness.bytes == f.intent.body_size && same_id(&witness.file, &id) &&
           memcmp(witness.hash, hash, HASH_LEN) == 0 &&
           memcmp(f.saved, f.intent.body, f.intent.body_size) == 0);
    assert(f.creates == 1 && f.writes == 1 && f.flushes == 1 && f.renames == 1 &&
           !f.deletes && f.closes == 1 && f.final_exists && !f.stage_exists && !f.file_open);
}

typedef struct {
    Fault fault;
    unsigned creates, writes, renames, deletes, closes;
    bool final_exists, stage_exists;
} Contrast;

static void negative(Contrast c) {
    World f;
    const RenameOps os = world(&f, c.fault);
    RenameWitness witness;
    memset(&witness, 0xfe, sizeof witness);
    assert(!simulate_held_rename(&os, &f.scope, &f.intent, &witness));
    assert(!witness.valid && !witness.epoch && !witness.file.volume &&
           !witness.bytes && !nonzero(witness.hash, sizeof witness.hash));
    assert(f.creates == c.creates && f.writes == c.writes && f.renames == c.renames &&
           f.deletes == c.deletes && f.closes == c.closes && !f.file_open);
    assert(f.final_exists == c.final_exists && f.stage_exists == c.stage_exists);
    if (f.collided) assert(f.sentinel != NULL && strcmp(f.sentinel, "original bytes") == 0);
}

int main(void) {
    Receipt old_receipt;
    Bytes old_bytes;
    // Different witness domain. The preserved legacy fixture still cannot
    // mint/read a legacy FILE_CREATED proof without its own sealed inputs.
    assert(!capture_created(NULL, NULL, NULL, NULL, &old_receipt));
    assert(!read_cited(NULL, NULL, NULL, NULL, &old_bytes));
    positive(false);
    positive(true);
    const Contrast all[] = {
        {BadScope, 0,0,0,0,0, false,false}, {WrongSession, 0,0,0,0,0, false,false},
        {RootRebound, 0,0,0,0,0, false,false}, {BadLeaf, 0,0,0,0,0, false,false},
        {BadUtf8, 0,0,0,0,0, false,false}, {Oversize, 0,0,0,0,0, false,false},
        {ZeroNonce, 0,0,0,0,0, false,false}, {StageCollision, 1,0,0,0,0, false,false},
        {OpenedNotCreated, 1,0,0,0,1, false,true}, {BorrowedSource, 1,0,0,0,0, false,false},
        {WrongVolume, 1,0,0,0,1, false,true}, {StageReparse, 1,0,0,0,1, false,true},
        {StageExtraLink, 1,0,0,0,1, false,true}, {StageAcl, 1,0,0,0,1, false,true},
        {StageNameUnknown, 1,0,0,0,1, false,true}, {ShortWrite, 1,1,0,1,1, false,false},
        {FlushFailed, 1,1,0,1,1, false,false}, {LeaseLostBeforeRename, 1,1,0,0,1, false,true},
        {BadStageBytes, 1,1,0,1,1, false,false}, {TargetCollision, 1,1,1,1,1, false,false},
        {TargetCollisionAndDeleteFails, 1,1,1,1,1, false,true},
        {UncertainAfterPublication, 1,1,1,0,1, true,false}, {SuccessNoRename, 1,1,1,0,1, false,true},
        {CollisionWithoutHeldStage, 1,1,1,0,1, true,false}, {UnresolvedStatus, 1,1,1,0,1, true,false},
        {StagingStillVisible, 1,1,1,0,1, true,false}, {WrongFinalEntry, 1,1,1,0,1, true,false},
        {ChangedFinalFileId, 1,1,1,0,1, true,false}, {BadFinalBytes, 1,1,1,0,1, true,false},
        {LeaseLostAfterRename, 1,1,1,0,1, true,false}, {CloseFailed, 1,1,1,0,1, true,false},
    };
    for (size_t i = 0; i < sizeof all / sizeof all[0]; ++i) negative(all[i]);
    printf("PASS: 2 positive and %zu negative cases; offline Windows x64 ABI model, not NTFS\n",
           sizeof all / sizeof all[0]);
    return 0;
}
