/* Shared fresh-course acquisition and held chain; not a launcher. */
enum { LHR_LEVELS = 4, LHR_WORKSPACE = 2, LHR_COURSE = 3, LHR_COURSE_MAX = 30 };
static const WCHAR *const lhr_parents[LHR_COURSE] = { L"data", L"dsh", L"workspace" };
static const USHORT lhr_parent_lengths[LHR_COURSE] = { 4, 3, 9 };

typedef struct {
    HANDLE product;
    FILE_ID_INFO product_id;
    ULONGLONG epoch;
    PVOID native_owner;
    // Actual owner must prove fixed local NTFS Known Folder/root identity,
    // bound epoch and its live no-delete guard. DOM/JS claims cannot feed it.
    BOOL (*known_root_lease_live)(PVOID, HANDLE, const FILE_ID_INFO *, ULONGLONG);
    // Check the protected product marker on this same held root, not by path.
    BOOL (*held_marker_current)(PVOID, HANDLE, ULONGLONG);
} LhrTrustedProduct;

typedef enum {
    LhrFixtureVerified, LhrRootDenied, LhrCourseDenied, LhrNestedFixtureUnconfirmed,
    LhrCloseUnconfirmed, LhrNativeQuarantined, LhrCourseHeld
} LhrOutcome;

typedef struct {
    LhFrame sdk;
    LhrTrustedProduct root;
    HANDLE opened[LHR_LEVELS];
    FILE_ID_INFO identity[LHR_LEVELS];
    WCHAR course_name[LHR_COURSE_MAX + 1];
    USHORT name_length;
    unsigned acquired, verified;
    BOOL leased;
} LhrFrame;

static BOOL lhr_canonical_id(const WCHAR *name, USHORT n) {
    if (!name || n < 15 || n > LHR_COURSE_MAX || memcmp(name, L"chat_", 5 * sizeof(WCHAR)) != 0)
        return FALSE;
    const USHORT split = (USHORT)(n - 9U);
    if (name[split] != L'_') return FALSE;
    for (USHORT i = 5; i < split; ++i)
        if (!(name[i] >= L'0' && name[i] <= L'9') && !(name[i] >= L'a' && name[i] <= L'z'))
            return FALSE;
    for (USHORT i = (USHORT)(split + 1U); i < n; ++i)
        if (!(name[i] >= L'0' && name[i] <= L'9') && !(name[i] >= L'a' && name[i] <= L'f'))
            return FALSE;
    return TRUE;
}

static BOOL lhr_protected(LhFrame *sdk, HANDLE h) {
    PACL acl = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    DWORD revision = 0;
    const BOOL ok = GetSecurityInfo(h, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL,
                                    &acl, NULL, &sd) == ERROR_SUCCESS &&
        sd && acl && GetSecurityDescriptorControl(sd, &control, &revision) &&
        (control & (SE_DACL_PRESENT | SE_DACL_PROTECTED)) == (SE_DACL_PRESENT | SE_DACL_PROTECTED);
    if (sd && LocalFree(sd) != NULL) sdk->cleanup_unconfirmed = TRUE;
    return ok && !sdk->cleanup_unconfirmed;
}

static BOOL lhr_directory(LhrFrame *f, HANDLE h, BOOL protect, FILE_ID_INFO *id) {
    FILE_STANDARD_INFO standard = { 0 };
    return lh_object(h, TRUE, id, &standard) && lh_private_acl(h, &f->sdk, TRUE) &&
           (!protect || lhr_protected(&f->sdk, h));
}

static BOOL lhr_root_live(LhrFrame *f) {
    const LhrTrustedProduct *root = &f->root;
    FILE_ID_INFO from_handle = { 0 };
    return !f->sdk.quarantined && !f->sdk.cleanup_unconfirmed && root->epoch != 0 &&
        root->known_root_lease_live && root->held_marker_current &&
        root->known_root_lease_live(root->native_owner, root->product, &root->product_id, root->epoch) &&
        lh_no_impersonation(&f->sdk) && lhr_directory(f, root->product, TRUE, &from_handle) &&
        lh_same_id(&from_handle, &root->product_id) &&
        root->held_marker_current(root->native_owner, root->product, root->epoch);
}

static BOOL lhr_live_chain(LhrFrame *f) {
    if (!lhr_root_live(f)) return FALSE;
    for (unsigned i = 0; i < f->verified; ++i) {
        FILE_ID_INFO actual = { 0 };
        if (!lhr_directory(f, f->opened[i], i == LHR_COURSE, &actual) ||
            !lh_same_id(&actual, &f->identity[i])) return FALSE;
    }
    return lhr_root_live(f);
}

static BOOL lhr_directory_sd(LhFrame *sdk) {
    PACL acl = (PACL)sdk->acl.bytes;
    DWORD length = (DWORD)sizeof sdk->relative_sd.bytes;
    const DWORD inheritance = CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE;
    return InitializeSecurityDescriptor(&sdk->security, SECURITY_DESCRIPTOR_REVISION) &&
           InitializeAcl(acl, (DWORD)sizeof sdk->acl.bytes, ACL_REVISION) &&
           AddAccessAllowedAceEx(acl, ACL_REVISION, inheritance, FILE_ALL_ACCESS, sdk->user.bytes) &&
           AddAccessAllowedAceEx(acl, ACL_REVISION, inheritance, FILE_ALL_ACCESS, sdk->system.bytes) &&
           AddAccessAllowedAceEx(acl, ACL_REVISION, inheritance, FILE_ALL_ACCESS, sdk->admins.bytes) &&
           SetSecurityDescriptorOwner(&sdk->security, sdk->user.bytes, FALSE) &&
           SetSecurityDescriptorDacl(&sdk->security, TRUE, acl, FALSE) &&
           SetSecurityDescriptorControl(&sdk->security, SE_DACL_PROTECTED, SE_DACL_PROTECTED) &&
           MakeSelfRelativeSD(&sdk->security, (PSECURITY_DESCRIPTOR)sdk->relative_sd.bytes, &length);
}

/* A separate metadata handle exists only for one exact directory entry
 * comparison. No alternate spelling, short alias, enumeration or path reopen.
 */
static BOOL lhr_exact_child(LhrFrame *f, HANDLE parent, const FILE_ID_INFO *parent_id,
                            const FILE_ID_INFO *child, const WCHAR *leaf, USHORT n) {
    LhFrame *sdk = &f->sdk;
    FILE_ID_INFO queried_parent = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    if (!lhr_root_live(f)) return FALSE;
    if (!lh_query_directory(sdk, parent)) return FALSE;
    BOOL match = FALSE;
    if (lh_object(sdk->directory, TRUE, &queried_parent, &standard) && lh_same_id(parent_id, &queried_parent)) {
        lh_filter(sdk, leaf, n);
        ZeroMemory(&sdk->io, sizeof sdk->io);
        ZeroMemory(&sdk->answer, sizeof sdk->answer);
        const NTSTATUS status = sdk->os.directory(sdk->directory, NULL, NULL, NULL, &sdk->io, &sdk->answer,
            (ULONG)sizeof sdk->answer, LH_EXTENDED_DIRECTORY, TRUE, &sdk->name, TRUE);
        const FILE_ID_EXTD_DIR_INFO *entry = &sdk->answer.entry;
        const size_t head = offsetof(FILE_ID_EXTD_DIR_INFO, FileName);
        const ULONG bytes = (ULONG)(n * sizeof(WCHAR));
        match = lh_exact_status(sdk, status) && sdk->io.Information >= head &&
            sdk->io.Information <= sizeof sdk->answer && entry->NextEntryOffset == 0 &&
            entry->FileNameLength == bytes && bytes <= sdk->io.Information - head &&
            (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
            (entry->FileAttributes & LH_DISALLOWED_ATTRIBUTES) == 0 &&
            queried_parent.VolumeSerialNumber == child->VolumeSerialNumber &&
            memcmp(&entry->FileId, &child->FileId, sizeof child->FileId) == 0 &&
            memcmp(entry->FileName, leaf, bytes) == 0;
    }
    if (sdk->quarantined) return FALSE;
    if (!CloseHandle(sdk->directory)) { sdk->cleanup_unconfirmed = TRUE; return FALSE; }
    sdk->directory = NULL;
    return match && lhr_root_live(f);
}

static BOOL lhr_open_next(LhrFrame *f, unsigned i) {
    LhFrame *sdk = &f->sdk;
    if (i >= LHR_LEVELS || i != f->verified || i != f->acquired || !lhr_live_chain(f)) return FALSE;
    const BOOL create = i == LHR_COURSE;
    const WCHAR *leaf = create ? f->course_name : lhr_parents[i];
    const USHORT n = create ? f->name_length : lhr_parent_lengths[i];
    const HANDLE parent = i ? f->opened[i - 1U] : f->root.product;
    const FILE_ID_INFO *parent_id = i ? &f->identity[i - 1U] : &f->root.product_id;
    const ACCESS_MASK access = READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE |
        (i == LHR_WORKSPACE ? FILE_ADD_SUBDIRECTORY : 0) | (create ? FILE_ADD_FILE : 0);
    lh_filter(sdk, leaf, n);
    InitializeObjectAttributes(&sdk->attributes, &sdk->name, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        parent, create ? sdk->relative_sd.bytes : NULL);
    ZeroMemory(&sdk->io, sizeof sdk->io);
    // A new directory must not exist. For existing parents, require
    // no-recall, no-reparse and a directory on the returned handle. There
    // is exactly one relative open, including on NTSTATUS failure.
    const NTSTATUS status = sdk->os.create(&f->opened[i], access, &sdk->attributes, &sdk->io, NULL,
        create ? FILE_ATTRIBUTE_NORMAL : 0, FILE_SHARE_READ | FILE_SHARE_WRITE,
        create ? FILE_CREATE : FILE_OPEN, FILE_SYNCHRONOUS_IO_NONALERT |
            (create ? FILE_DIRECTORY_FILE : FILE_OPEN_NO_RECALL | FILE_OPEN_REPARSE_POINT),
        NULL, 0);
    if (!lh_exact_status(sdk, status)) {
        if (lh_valid_handle(f->opened[i])) sdk->quarantined = TRUE;
        return FALSE;
    }
    if (!lh_valid_handle(f->opened[i]) || f->opened[i] == f->root.product) {
        sdk->quarantined = TRUE;
        return FALSE;
    }
    for (unsigned j = 0; j < i; ++j)
        if (f->opened[i] == f->opened[j]) { sdk->quarantined = TRUE; return FALSE; }
    ++f->acquired; // record ownership even if information or metadata later refuses
    if (sdk->io.Information != (create ? FILE_CREATED : FILE_OPENED) ||
        !lhr_directory(f, f->opened[i], create, &f->identity[i]) ||
        f->identity[i].VolumeSerialNumber != f->root.product_id.VolumeSerialNumber ||
        lh_same_id(&f->identity[i], &f->root.product_id)) return FALSE;
    for (unsigned j = 0; j < i; ++j) if (lh_same_id(&f->identity[i], &f->identity[j])) return FALSE;
    if (!lhr_exact_child(f, parent, parent_id, &f->identity[i], leaf, n)) return FALSE;
    ++f->verified;
    return lhr_live_chain(f);
}

static BOOL lhr_course_lease(PVOID opaque, ULONGLONG epoch) {
    LhrFrame *f = opaque;
    // Each relative directory was opened without delete sharing. Recheck the
    // live root/marker and pinned identity, type and ACL of every held level.
    return f->leased && f->verified == LHR_LEVELS && epoch == f->root.epoch &&
           lhr_live_chain(f);
}

static LhrOutcome lhr_release(LhrFrame *f, LhrOutcome result) {
    f->leased = FALSE;
    if (f->sdk.quarantined || result == LhrNativeQuarantined) return LhrNativeQuarantined;
    if (f->sdk.cleanup_unconfirmed || result == LhrCloseUnconfirmed) return LhrCloseUnconfirmed;
    while (f->acquired) {
        if (!CloseHandle(f->opened[f->acquired - 1U])) return LhrCloseUnconfirmed;
        --f->acquired;
    }
    if (f->sdk.os.module && !FreeLibrary(f->sdk.os.module)) return LhrCloseUnconfirmed;
    SecureZeroMemory(f, sizeof *f);
    return HeapFree(GetProcessHeap(), 0, f) ? result : LhrCloseUnconfirmed;
}

static LhrOutcome lhr_acquire(LhrFrame *f, const LhrTrustedProduct *already_owned_product,
                              const WCHAR *canonical_course_id, USHORT n) {
    if (!already_owned_product || !lhr_canonical_id(canonical_course_id, n)) return LhrRootDenied;
    f->root = *already_owned_product;
    f->name_length = n;
    memcpy(f->course_name, canonical_course_id, (size_t)n * sizeof(WCHAR));
    const LhHeldCourse volume = { .held_course = f->root.product, .course_id = f->root.product_id };
    if (!lh_bind(&f->sdk.os) || !lh_principals(&f->sdk) || !lhr_root_live(f) ||
        !lh_local_ntfs(&f->sdk, &volume) || !lhr_directory_sd(&f->sdk)) return LhrRootDenied;

    for (unsigned i = 0; i < LHR_LEVELS; ++i) if (!lhr_open_next(f, i)) return LhrCourseDenied;
    f->leased = TRUE;
    return LhrCourseHeld;
}
