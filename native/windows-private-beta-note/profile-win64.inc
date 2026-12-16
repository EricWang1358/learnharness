/* Shared product Known Folder and fixed marker checks; no bootstrap. */
#include <objbase.h>
#include <shlobj.h>
#include <knownfolders.h>

enum { LHP_DOS = 248, LHP_NODES = 128, LHP_GUID = 49, LHP_DEVICE = 512, LHP_ACL = 8192 };
static const WCHAR lhp_product[] = L"LearnHarness DSH Private Beta";
static const WCHAR lhp_marker[] = L".learnharness-dsh-private-beta-product-profile-v1";
static const BYTE lhp_body[] = "learnharness-dsh-private-beta-product-profile-v1\n";
_Static_assert(ARRAYSIZE(lhp_body) == 50 && ARRAYSIZE(lhp_marker) == 50,
               "fixed product marker and exact ASCII bytes");

typedef struct {
    PVOID native_context;
    ULONGLONG epoch;
    /* Private same-process native contract. True requires a currently held
     * real single-instance lock and independently admitted product instance.
     * Neither the marker nor this function grants either. */
    BOOL (*owns_isolated_instance)(PVOID, ULONGLONG);
    /* Compare both 128-bit FileIDs + volumes against the already bound
     * native product instance whose original product admission already
     * passed, not a pathname, marker text, or JS receipt. IDs are borrowed
     * only during this call. Never look in a previous profile here. */
    BOOL (*is_bound_product)(PVOID, ULONGLONG, const FILE_ID_INFO *, const FILE_ID_INFO *);
} LhpNativeProductOwner;

typedef enum {
    LhpProductDenied, LhpCourseDenied, LhpFixtureVerified, LhpCloseUnconfirmed, LhpNativeQuarantined, LhpProductHeld
} LhpOutcome;
typedef enum { LhpParentAcl, LhpProductAcl, LhpMarkerAcl } LhpAclRole;
typedef struct { WCHAR guid[LHP_GUID + 1], device[LHP_DEVICE]; } LhpBinding;
typedef struct {
    HANDLE handle;
    FILE_ID_INFO id;
    USHORT first, end; /* one counted component in the transient selector */
} LhpNode;
typedef struct {
    LhFrame sdk;
    LhpNativeProductOwner owner;
    LhpBinding binding;
    LhpNode node[LHP_NODES];
    WCHAR selector[LHP_DOS + 1];
    WCHAR drive;
    USHORT known_end;
    unsigned planned, opened;
    BYTE parent_acl[LHP_ACL];
    DWORD acl_used;
    SECURITY_DESCRIPTOR_CONTROL parent_control;
    BOOL revoked, checking;
} LhpFrame;

static size_t lhp_length(const WCHAR *s, size_t cap) {
    size_t n = 0;
    while (n < cap && s[n] != 0) ++n;
    return n;
}
static BOOL lhp_equal_fold(const WCHAR *a, size_t n, const WCHAR *b, size_t m) {
    return n && n == m && CompareStringOrdinal(a, (int)n, b, (int)m, TRUE) == CSTR_EQUAL;
}
static WCHAR lhp_ascii_upper(WCHAR c) {
    return (c >= L'a' && c <= L'z') ? (WCHAR)(c - 32) : c;
}

static BOOL lhp_leaf_lexical(const WCHAR *s, size_t n) {
    if (!n || n > 255 || s[0] == L' ' || s[n - 1] == L'.' || s[n - 1] == L' ') return FALSE;
    size_t stem = n;
    for (size_t i = 0; i < n; ++i) {
        const WCHAR c = s[i];
        if (c < 32 || c == 127 || wcschr(L"\\/:<>\"|?*", c)) return FALSE;
        if (c == L'.' && stem == n) stem = i;
        if (c >= 0xd800 && c <= 0xdbff) {
            if (++i == n || s[i] < 0xdc00 || s[i] > 0xdfff) return FALSE;
        } else if (c >= 0xdc00 && c <= 0xdfff) return FALSE;
    }
    while (stem && s[stem - 1] == L' ') --stem;
    static const WCHAR *const reserved[] = { L"CON", L"PRN", L"AUX", L"NUL", L"CONIN$", L"CONOUT$" };
    for (size_t i = 0; i < ARRAYSIZE(reserved); ++i)
        if (lhp_equal_fold(s, stem, reserved[i], wcslen(reserved[i]))) return FALSE;
    if (stem == 4 && (lhp_equal_fold(s, 3, L"COM", 3) || lhp_equal_fold(s, 3, L"LPT", 3))) {
        const WCHAR c = s[3];
        if ((c >= L'0' && c <= L'9') || c == 0x00b9 || c == 0x00b2 || c == 0x00b3) return FALSE;
    }
    return TRUE;
}

static BOOL lhp_dos_path(const WCHAR *s, size_t n, LhpFrame *plan) {
    if (n < 4 || n > LHP_DOS || lhp_ascii_upper(s[0]) < L'A' ||
        lhp_ascii_upper(s[0]) > L'Z' || s[1] != L':' || s[2] != L'\\') return FALSE;
    if (plan) {
        plan->planned = 1;  /* verified volume root already occupies slot 0 */
        plan->node[0].end = 3;
    }
    for (size_t first = 3; first < n;) {
        size_t end = first;
        while (end < n && s[end] != L'\\') ++end;
        if (!lhp_leaf_lexical(s + first, end - first) || end + 1 == n) return FALSE;
        if (plan) {
            if (plan->planned >= LHP_NODES - 2) return FALSE;
            LhpNode *next = &plan->node[plan->planned++];
            next->first = (USHORT)first;
            next->end = (USHORT)end;
        }
        first = end + 1;
    }
    return TRUE;
}

static BOOL lhp_unimpersonated(LhpFrame *f) {
    HANDLE token = NULL;
    if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token))
        return GetLastError() == ERROR_NO_TOKEN;
    if (!CloseHandle(token)) f->sdk.cleanup_unconfirmed = TRUE;
    return FALSE;
}

static BOOL lhp_outer_live(LhpFrame *f) {
    if (f->revoked || f->checking || f->sdk.quarantined ||
        f->sdk.cleanup_unconfirmed || !lhp_unimpersonated(f)) {
        f->revoked = TRUE;
        return FALSE;
    }
    f->checking = TRUE;
    const BOOL owns = f->owner.owns_isolated_instance(f->owner.native_context, f->owner.epoch);
    f->checking = FALSE;
    if (!owns || f->revoked || !lhp_unimpersonated(f)) f->revoked = TRUE;
    return !f->revoked;
}

static BOOL lhp_known(LhpFrame *f, BOOL initial) {
    WCHAR system[LHP_DOS + 1] = { 0 };
    const UINT system_len = GetSystemDirectoryW(system, (UINT)ARRAYSIZE(system));
    if (!system_len || system_len >= ARRAYSIZE(system) || system[system_len] ||
        !lhp_dos_path(system, system_len, NULL)) return FALSE;
    PWSTR selected = NULL;
    const HRESULT found = SHGetKnownFolderPath(&FOLDERID_RoamingAppData, KF_FLAG_DONT_VERIFY, NULL, &selected);
    BOOL good = FALSE;
    if (found == S_OK && selected) {
        const size_t n = lhp_length(selected, LHP_DOS + 1);
        const WCHAR drive = lhp_ascii_upper(system[0]);
        if (n <= LHP_DOS && n + ARRAYSIZE(lhp_product) + ARRAYSIZE(lhp_marker) <= LHP_DOS &&
            lhp_dos_path(selected, n, initial ? f : NULL) && lhp_ascii_upper(selected[0]) == drive) {
            if (initial) {
                f->drive = drive;
                f->known_end = (USHORT)n;
                memcpy(f->selector, selected, n * sizeof(WCHAR));
                LhpNode *node = &f->node[f->planned++];
                f->selector[n] = L'\\';
                node->first = (USHORT)(n + 1);
                node->end = (USHORT)(n + ARRAYSIZE(lhp_product));
                memcpy(f->selector + node->first, lhp_product, sizeof lhp_product);
                const USHORT last = node->end;
                node = &f->node[f->planned++];
                f->selector[last] = L'\\';
                node->first = (USHORT)(last + 1);
                node->end = (USHORT)(last + ARRAYSIZE(lhp_marker));
                memcpy(f->selector + node->first, lhp_marker, sizeof lhp_marker);
                good = TRUE;
            } else good = f->drive == drive && n == f->known_end &&
                          memcmp(selected + 2, f->selector + 2, (n - 2) * sizeof(WCHAR)) == 0;
        }
    }
    CoTaskMemFree(selected);
    return good;
}

static BOOL lhp_guid(const WCHAR *s) {
    static const WCHAR prefix[] = L"\\\\?\\Volume{";
    if (lhp_length(s, LHP_GUID + 1) != LHP_GUID ||
        memcmp(s, prefix, sizeof prefix - sizeof(WCHAR)) || s[47] != L'}' || s[48] != L'\\') return FALSE;
    for (unsigned i = 0; i < 36; ++i) {
        const WCHAR c = lhp_ascii_upper(s[i + 11U]);
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (c != L'-') return FALSE;
        } else if (!((c >= L'0' && c <= L'9') || (c >= L'A' && c <= L'F'))) return FALSE;
    }
    return TRUE;
}

static BOOL lhp_drive_binding(WCHAR drive, LhpBinding *out) {
    const WCHAR letter[] = { drive, L':', 0 };
    const WCHAR root[] = { drive, L':', L'\\', 0 };
    ZeroMemory(out, sizeof *out);
    const DWORD written = QueryDosDeviceW(letter, out->device, (DWORD)ARRAYSIZE(out->device));
    if (!written || written > ARRAYSIZE(out->device)) return FALSE;
    const size_t first = lhp_length(out->device, written);
    if (first <= 8 || first >= written || !lhp_equal_fold(out->device, 8, L"\\Device\\", 8))
        return FALSE;
    for (size_t i = first; i < written; ++i) if (out->device[i] != 0) return FALSE;
    for (size_t i = 8; i < first; ++i) {
        const WCHAR c = lhp_ascii_upper(out->device[i]);
        if (!((c >= L'A' && c <= L'Z') || (c >= L'0' && c <= L'9') || c == L'-' || c == L'_')) return FALSE;
    }
    return GetDriveTypeW(root) == DRIVE_FIXED &&
        GetVolumeNameForVolumeMountPointW(root, out->guid, (DWORD)ARRAYSIZE(out->guid)) &&
        lhp_guid(out->guid);
}

static BOOL lhp_root_device(LhpFrame *f) {
    WCHAR nt[LHP_DEVICE] = { 0 };
    const DWORD n = GetFinalPathNameByHandleW(f->node[0].handle, nt, (DWORD)ARRAYSIZE(nt),
                                              FILE_NAME_NORMALIZED | VOLUME_NAME_NT);
    if (!n || n >= ARRAYSIZE(nt) || nt[n] != 0) return FALSE;
    const size_t device_n = nt[n - 1] == L'\\' ? (size_t)n - 1 : n;
    return lhp_equal_fold(nt, device_n, f->binding.device, lhp_length(f->binding.device, LHP_DEVICE));
}

static BOOL lhp_object(LhpFrame *f, unsigned i, FILE_ID_INFO *id, FILE_STANDARD_INFO *standard) {
    const LhpNode *node = &f->node[i];
    const BOOL directory = i != f->planned - 1U;
    if (!lh_object(node->handle, directory, id, standard)) return FALSE;
    if (i && id->VolumeSerialNumber != f->node[0].id.VolumeSerialNumber) return FALSE;
    WCHAR actual[LHP_DOS + LHP_GUID + 1] = { 0 };
    const DWORD n = GetFinalPathNameByHandleW(node->handle, actual, (DWORD)ARRAYSIZE(actual),
                                              FILE_NAME_NORMALIZED | VOLUME_NAME_GUID);
    const size_t suffix = (size_t)node->end - 3U;
    /* Only compare the already-held object's normalized primary name. This
     * buffer is never used to open it, returned, searched, or logged. */
    return n == LHP_GUID + suffix && actual[n] == 0 &&
        lhp_equal_fold(actual, LHP_GUID, f->binding.guid, LHP_GUID) &&
        memcmp(actual + LHP_GUID, f->selector + 3, suffix * sizeof(WCHAR)) == 0;
}

static BOOL lhp_acl(LhpFrame *f, HANDLE handle, LhpAclRole role) {
    PSECURITY_DESCRIPTOR sd = NULL;
    PSID owner = NULL;
    PACL acl = NULL;
    ACL_SIZE_INFORMATION size = { 0 };
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    DWORD revision = 0;
    const BYTE inherit = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
    const BYTE flag_mask = inherit | NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE | INHERITED_ACE;
    BOOL good = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                   &owner, NULL, &acl, NULL, &sd) == ERROR_SUCCESS &&
        sd && IsValidSecurityDescriptor(sd) && GetSecurityDescriptorLength(sd) <= LHP_ACL &&
        owner && IsValidSid(owner) && EqualSid(owner, f->sdk.user.bytes) && acl && IsValidAcl(acl) &&
        GetSecurityDescriptorControl(sd, &control, &revision) && (control & SE_DACL_PRESENT) &&
        GetAclInformation(acl, &size, (DWORD)sizeof size, AclSizeInformation) &&
        size.AclBytesInUse >= sizeof(ACL) && size.AclBytesInUse <= acl->AclSize && size.AclBytesInUse <= LHP_ACL;
    if (role == LhpParentAcl) good = good && size.AceCount >= 1 && size.AceCount <= 48;
    else good = good && size.AceCount == 3 &&
        (((control & SE_DACL_PROTECTED) != 0) == (role == LhpProductAcl));
    unsigned found = 0;
    BOOL own_full = FALSE;
    for (DWORD i = 0; good && i < size.AceCount; ++i) {
        PVOID address = NULL;
        if (!GetAce(acl, i, &address) || !address) { good = FALSE; break; }
        const ACCESS_ALLOWED_ACE *rule = address;
        const size_t sid_offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
        const BYTE flags = rule->Header.AceFlags;
        if (rule->Header.AceType != ACCESS_ALLOWED_ACE_TYPE || rule->Header.AceSize < sid_offset + 8 ||
            !rule->Mask || (flags & ~flag_mask) ||
            ((flags & (NO_PROPAGATE_INHERIT_ACE | INHERIT_ONLY_ACE)) && !(flags & inherit))) {
            good = FALSE; break;
        }
        PSID sid = (BYTE *)address + sid_offset;
        if (!IsValidSid(sid) || GetLengthSid(sid) != (DWORD)(rule->Header.AceSize - sid_offset)) {
            good = FALSE; break;
        }
        const unsigned bit = EqualSid(sid, f->sdk.user.bytes) ? 1U :
            EqualSid(sid, f->sdk.system.bytes) ? 2U : EqualSid(sid, f->sdk.admins.bytes) ? 4U : 0U;
        if (role == LhpParentAcl) {
            if (!bit && IsWellKnownSid(sid, WinCreatorOwnerSid)) {
                const BYTE required = inherit | INHERIT_ONLY_ACE;
                good = (flags == required || flags == (required | INHERITED_ACE)) &&
                       !(rule->Mask & ~(DWORD)FILE_ALL_ACCESS);
            } else if (!bit) good = (rule->Mask & ~(DWORD)(FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)) == 0;
            else {
                good = (rule->Mask & ~(DWORD)FILE_ALL_ACCESS) == 0;
                if (bit == 1U && !(flags & INHERIT_ONLY_ACE) && rule->Mask == FILE_ALL_ACCESS) own_full = TRUE;
            }
        } else {
            good = bit && !(found & bit) && rule->Mask == FILE_ALL_ACCESS &&
                flags == (role == LhpProductAcl ? inherit : INHERITED_ACE);
            found |= bit;
        }
    }
    good = good && (role == LhpParentAcl ? own_full : found == 7U);
    if (good && role == LhpParentAcl) {
        if (!f->acl_used) {
            memcpy(f->parent_acl, acl, size.AclBytesInUse);
            f->acl_used = size.AclBytesInUse;
            f->parent_control = control;
        } else good = size.AclBytesInUse == f->acl_used && control == f->parent_control &&
                      memcmp(f->parent_acl, acl, size.AclBytesInUse) == 0;
    }
    if (sd && LocalFree(sd) != NULL) f->sdk.cleanup_unconfirmed = TRUE;
    return good && !f->sdk.cleanup_unconfirmed;
}

static BOOL lhp_same_binding(LhpFrame *f);

static BOOL lhp_take(LhpFrame *f, unsigned i) {
    LhFrame *sdk = &f->sdk;
    LhpNode *node = &f->node[i];
    if (!lhp_outer_live(f) || i != f->opened ||
        (i >= f->planned - 2U && !lhp_same_binding(f))) return FALSE;
    if (!i) {
        /* The one absolute filesystem open: the trailing-slash directory
         * root returned by the local mount manager, not a raw device. */
        node->handle = CreateFileW(f->binding.guid, FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL, NULL);
        if (!lh_valid_handle(node->handle)) return FALSE;
        ++f->opened;
    } else {
        const BOOL marker = i == f->planned - 1U;
        const ACCESS_MASK access = FILE_READ_ATTRIBUTES | SYNCHRONIZE |
            (marker ? FILE_READ_DATA : FILE_TRAVERSE) | (i >= f->planned - 3U ? READ_CONTROL : 0);
        sdk->name.Buffer = f->selector + node->first;
        sdk->name.Length = (USHORT)((node->end - node->first) * sizeof(WCHAR));
        sdk->name.MaximumLength = sdk->name.Length;
        InitializeObjectAttributes(&sdk->attributes, &sdk->name, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
            f->node[i - 1U].handle, NULL);
        ZeroMemory(&sdk->io, sizeof sdk->io);
        const NTSTATUS status = sdk->os.create(&node->handle, access, &sdk->attributes, &sdk->io,
            NULL, 0, marker ? FILE_SHARE_READ : (FILE_SHARE_READ | FILE_SHARE_WRITE), FILE_OPEN,
            /* Windows rejects FILE_DIRECTORY_FILE with NO_RECALL. Retain
             * no-recall and no-reparse on every existing component. Check
             * its type on the held object before using it as a parent. */
            (marker ? FILE_NON_DIRECTORY_FILE : 0) |
                FILE_OPEN_NO_RECALL | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT, NULL, 0);
        if (!lh_exact_status(sdk, status)) {
            if (lh_valid_handle(node->handle)) sdk->quarantined = TRUE;
            return FALSE;
        }
        if (!lh_valid_handle(node->handle)) { sdk->quarantined = TRUE; return FALSE; }
        for (unsigned j = 0; j < i; ++j)
            if (f->node[j].handle == node->handle) { sdk->quarantined = TRUE; return FALSE; }
        ++f->opened;
        if (sdk->io.Information != FILE_OPENED) return FALSE;
    }
    FILE_STANDARD_INFO standard = { 0 };
    if (!lhp_object(f, i, &node->id, &standard)) return FALSE;
    for (unsigned j = 0; j < i; ++j) if (lh_same_id(&node->id, &f->node[j].id)) return FALSE;
    if (i == 0) {
        const LhHeldCourse volume = { .held_course = node->handle, .course_id = node->id };
        if (!lhp_same_binding(f) || !lh_local_ntfs(sdk, &volume)) return FALSE;
    }
    if (i == f->planned - 3U) return lhp_acl(f, node->handle, LhpParentAcl);
    if (i == f->planned - 2U) return lhp_acl(f, node->handle, LhpProductAcl);
    if (i == f->planned - 1U) return lhp_acl(f, node->handle, LhpMarkerAcl);
    return TRUE;
}

static BOOL lhp_bound(LhpFrame *f) {
    if (!lhp_outer_live(f) || f->opened != f->planned) return FALSE;
    FILE_ID_INFO product = f->node[f->planned - 2U].id;
    FILE_ID_INFO marker = f->node[f->planned - 1U].id;
    f->checking = TRUE;
    const BOOL designated = f->owner.is_bound_product(f->owner.native_context, f->owner.epoch, &product, &marker);
    f->checking = FALSE;
    if (!designated || !lhp_outer_live(f)) f->revoked = TRUE;
    return !f->revoked;
}

static BOOL lhp_same_binding(LhpFrame *f) {
    LhpBinding now;
    return lhp_known(f, FALSE) && lhp_drive_binding(f->drive, &now) &&
        lhp_equal_fold(now.guid, LHP_GUID, f->binding.guid, LHP_GUID) &&
        lhp_equal_fold(now.device, lhp_length(now.device, LHP_DEVICE),
            f->binding.device, lhp_length(f->binding.device, LHP_DEVICE)) && lhp_root_device(f);
}

static BOOL lhp_root_live(PVOID opaque, HANDLE product, const FILE_ID_INFO *id, ULONGLONG epoch) {
    LhpFrame *f = opaque;
    const unsigned i = f->planned - 2U;
    BOOL good = epoch == f->owner.epoch && product == f->node[i].handle && id &&
        lh_same_id(id, &f->node[i].id) && lhp_bound(f) && lhp_same_binding(f);
    for (unsigned j = 0; good && j <= i; ++j) {
        FILE_STANDARD_INFO standard = { 0 };
        FILE_ID_INFO actual = { 0 };
        good = lhp_object(f, j, &actual, &standard) && lh_same_id(&actual, &f->node[j].id);
    }
    const LhHeldCourse volume = { .held_course = f->node[0].handle, .course_id = f->node[0].id };
    if (!good || !lh_local_ntfs(&f->sdk, &volume) ||
        !lhp_acl(f, f->node[i - 1U].handle, LhpParentAcl) || !lhp_acl(f, product, LhpProductAcl) ||
        !lhp_outer_live(f)) f->revoked = TRUE;
    return !f->revoked;
}

static BOOL lhp_marker_state(LhpFrame *f) {
    const unsigned i = f->planned - 1U;
    HANDLE marker = f->node[i].handle;
    FILE_ID_INFO actual = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    LhFrame *sdk = &f->sdk;
    if (!lhp_object(f, i, &actual, &standard) || !lh_same_id(&actual, &f->node[i].id) ||
        standard.NumberOfLinks != 1 || standard.EndOfFile.QuadPart != (LONGLONG)(sizeof lhp_body - 1) ||
        !lhp_acl(f, marker, LhpMarkerAcl)) return FALSE;
    ZeroMemory(&sdk->io, sizeof sdk->io);
    ZeroMemory(&sdk->link_counts, sizeof sdk->link_counts);
    const NTSTATUS status = sdk->os.query(marker, &sdk->io, &sdk->link_counts,
                                          (ULONG)sizeof sdk->link_counts, LH_LINK_COUNTS);
    return lh_exact_status(sdk, status) && sdk->io.Information == sizeof sdk->link_counts &&
        sdk->link_counts.accessible_links == 1 && sdk->link_counts.total_links == 1 &&
        !sdk->link_counts.delete_pending && !sdk->link_counts.directory;
}

static BOOL lhp_marker_live(PVOID opaque, HANDLE product, ULONGLONG epoch) {
    LhpFrame *f = opaque;
    const unsigned i = f->planned - 1U;
    BYTE bytes[sizeof lhp_body] = { 0 }, end = 0;
    DWORD count = 0, tail = 0;
    const LARGE_INTEGER start = { 0 };
    HANDLE marker = f->node[i].handle;
    const BOOL good = epoch == f->owner.epoch && product == f->node[i - 1U].handle &&
        lhp_bound(f) && lhp_marker_state(f) && SetFilePointerEx(marker, start, NULL, FILE_BEGIN) &&
        ReadFile(marker, bytes, (DWORD)sizeof bytes, &count, NULL) && count == sizeof lhp_body - 1 &&
        memcmp(bytes, lhp_body, sizeof lhp_body - 1) == 0 &&
        ReadFile(marker, &end, 1, &tail, NULL) && tail == 0 && lhp_marker_state(f) && lhp_bound(f);
    SecureZeroMemory(bytes, sizeof bytes);
    SecureZeroMemory(&end, sizeof end);
    if (!good) f->revoked = TRUE;
    return good;
}

static LhpOutcome lhp_release(LhpFrame *f, LhpOutcome result) {
    f->revoked = TRUE;
    if (f->sdk.quarantined || result == LhpNativeQuarantined) return LhpNativeQuarantined;
    if (f->sdk.cleanup_unconfirmed || result == LhpCloseUnconfirmed) return LhpCloseUnconfirmed;
    while (f->opened) {
        if (!CloseHandle(f->node[f->opened - 1U].handle)) return LhpCloseUnconfirmed;
        --f->opened;
    }
    if (f->sdk.os.module && !FreeLibrary(f->sdk.os.module)) return LhpCloseUnconfirmed;
    SecureZeroMemory(f, sizeof *f);
    return HeapFree(GetProcessHeap(), 0, f) ? result : LhpCloseUnconfirmed;
}

/* Observes the exact held root and marker. Never creates or rewrites them. */
static LhpOutcome lhp_acquire(LhpFrame *f) {
    if (!lhp_outer_live(f) || !lh_bind(&f->sdk.os)) return LhpProductDenied;
    /* The shared token proof can fail on an uncertain native close. Do not
     * try to disambiguate it with another call or a weaker token source. */
    if (!lh_principals(&f->sdk)) return LhpProductDenied;
    if (IsWellKnownSid(f->sdk.user.bytes, WinAnonymousSid) ||
        IsWellKnownSid(f->sdk.user.bytes, WinLocalServiceSid) ||
        IsWellKnownSid(f->sdk.user.bytes, WinNetworkServiceSid) ||
        IsWellKnownSid(f->sdk.user.bytes, WinCreatorOwnerSid) ||
        !lhp_known(f, TRUE) || !lhp_drive_binding(f->drive, &f->binding)) return LhpProductDenied;
    for (unsigned i = 0; i < f->planned; ++i) if (!lhp_take(f, i)) return LhpProductDenied;

    const unsigned i = f->planned - 2U;
    return lhp_root_live(f, f->node[i].handle, &f->node[i].id, f->owner.epoch) &&
        lhp_marker_live(f, f->node[i].handle, f->owner.epoch) ? LhpProductHeld : LhpProductDenied;
}
