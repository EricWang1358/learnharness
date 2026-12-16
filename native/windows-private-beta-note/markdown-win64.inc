/* Shared native primitives; include only inside a guarded Win64 translation unit. */
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#if _WIN32_WINNT < 0x0A00
#error This module requires a Windows 10 or newer desktop target.
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <stddef.h>
#include <string.h>
#include <wchar.h>

#ifndef LH_MD_LINKAGE
#define LH_MD_LINKAGE static
#endif
enum { LH_BYTES = 32768, LH_NAME = 63, LH_HASH = 32 };
enum { LH_DEVICE_INFORMATION = 4, LH_RENAME = 10, LH_DISPOSITION = 13,
       LH_LINK_COUNTS = 54, LH_EXTENDED_DIRECTORY = 60 };
#define LH_DISK_DEVICE 0x00000007UL
#define LH_NONFIXED_DEVICE_FLAGS (0x00000001UL | 0x00000002UL | 0x00000010UL)
#define LH_PENDING              ((NTSTATUS)0x103L)
#define LH_NAME_COLLISION       ((NTSTATUS)0xC0000035UL)
#define LH_NO_SUCH_FILE          ((NTSTATUS)0xC000000FUL)
#define LH_DISALLOWED_ATTRIBUTES (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE | \
    FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_UNPINNED | \
    FILE_ATTRIBUTE_VIRTUAL | 0x00400000UL /* FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS */)

typedef NTSTATUS (NTAPI *LhNtCreate)(
    PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
    ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
typedef NTSTATUS (NTAPI *LhNtInfo)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
typedef NTSTATUS (NTAPI *LhNtDir)(
    HANDLE, HANDLE, PIO_APC_ROUTINE, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG,
    BOOLEAN, PUNICODE_STRING, BOOLEAN);
typedef struct {
    HMODULE module;
    LhNtCreate create;
    LhNtInfo set, query, volume;
    LhNtDir directory;
} LhNative;

typedef struct {
    ULONG accessible_links, total_links;
    BOOLEAN delete_pending, directory;
    USHORT reserved;
} LhStandardLinks;
typedef struct { ULONG type, characteristics; } LhDevice;
typedef struct { BOOLEAN remove; } LhDisposition;
typedef struct {
    union { BOOLEAN replace; ULONG flags; } option;
    HANDLE root;
    ULONG name_bytes;
    WCHAR name[LH_NAME + 2];
} LhRename;
typedef union {
    FILE_ID_EXTD_DIR_INFO entry;
    BYTE storage[sizeof(FILE_ID_EXTD_DIR_INFO) + ((LH_NAME + 1) * sizeof(WCHAR))];
    ULONGLONG alignment;
} LhDirectoryAnswer;
typedef union { DWORD alignment; BYTE bytes[SECURITY_MAX_SID_SIZE]; } LhSid;
typedef union {
    DWORD alignment;
    BYTE bytes[sizeof(ACL) + 3 * (sizeof(ACCESS_ALLOWED_ACE) + SECURITY_MAX_SID_SIZE)];
} LhAclSpace;
typedef union {
    DWORD alignment;
    BYTE bytes[sizeof(SECURITY_DESCRIPTOR_RELATIVE) + sizeof(LhAclSpace) + SECURITY_MAX_SID_SIZE];
} LhRelativeSd;
_Static_assert(sizeof(HANDLE) == 8 && sizeof(WCHAR) == 2 && sizeof(IO_STATUS_BLOCK) == 16,
               "Windows x64 SDK ABI");
_Static_assert(offsetof(LhRename, root) == 8 && offsetof(LhRename, name_bytes) == 16 &&
               offsetof(LhRename, name) == 20 &&
               sizeof(LhRename) >= sizeof(FILE_RENAME_INFO) + LH_NAME * sizeof(WCHAR),
               "FILE_RENAME_INFORMATION counted name and padding");
_Static_assert(sizeof(LhStandardLinks) == 12 && sizeof(LhDisposition) == 1 && sizeof(LhDevice) == 8 &&
               offsetof(FILE_ID_EXTD_DIR_INFO, FileName) == 88, "NT information layouts");

typedef struct {
    HANDLE held_course;
    FILE_ID_INFO course_id;
    ULONGLONG epoch;
    PVOID private_owner;
    BOOL (*owner_still_holds_lease)(PVOID, ULONGLONG);
} LhHeldCourse;

typedef struct {
    ULONG size;
    FILE_ID_INFO file;
    BYTE sha256[LH_HASH];
    BYTE bytes[LH_BYTES];
} LhReadback;
typedef enum {
    LhNoWitness, LhVerifiedReadback, LhQuarantinedNativeCompletion,
    LhRetainedOriginal, LhStopped, LhCleanupUnconfirmed
} LhMarkdownOutcome;
typedef struct LhHeldMarkdown LhHeldMarkdown;
typedef enum { LhNameUnknown, LhNameAbsent, LhNameExact } LhNameState;

/* Responses, security pointers, counted strings and input buffers for raw NT
 * operations live in this private arena. The create and reopened directory
 * objects are synchronous. If a driver nevertheless returns STATUS_PENDING,
 * the host must retain and stop using the course lease: this implementation pins the
 * request arena, owned handles and DLL reference until process termination.
 * No subsequent operation can consume it or get readback bytes.
 */
struct LhHeldMarkdown {
    LhNative os;
    HANDLE file, directory;
    BCRYPT_ALG_HANDLE sha;
    LhHeldCourse lease;
    FILE_ID_INFO source;
    ULONG size;
    USHORT leaf_length;
    LhSid user, system, admins;
    SECURITY_DESCRIPTOR security;
    LhAclSpace acl;
    LhRelativeSd relative_sd;
    IO_STATUS_BLOCK io;
    OBJECT_ATTRIBUTES attributes;
    UNICODE_STRING name;
    LhDirectoryAnswer answer;
    LhStandardLinks link_counts;
    LhDevice device;
    LhDisposition disposition;
    LhRename rename;
    WCHAR stage[LH_NAME + 1], final[LH_NAME + 1], filter[LH_NAME + 1];
    BYTE wanted[LH_BYTES], actual[LH_BYTES], hash[LH_HASH];
    BOOL owns_file, retained, quarantined, cleanup_unconfirmed;
};
typedef LhHeldMarkdown LhFrame;

static BOOL lh_valid_handle(HANDLE h) { return h != NULL && h != INVALID_HANDLE_VALUE; }

static BOOL lh_bind(LhNative *os) {
    os->module = LoadLibraryExW(L"ntdll.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!os->module) return FALSE;
#define LH_BIND(field, symbol) do { \
        FARPROC address = GetProcAddress(os->module, symbol); \
        _Static_assert(sizeof(os->field) == sizeof(address), "Windows x64 function pointer"); \
        if (!address) return FALSE; \
        memcpy(&os->field, &address, sizeof address); \
    } while (0)
    LH_BIND(create, "NtCreateFile");
    LH_BIND(set, "NtSetInformationFile");
    LH_BIND(query, "NtQueryInformationFile");
    LH_BIND(volume, "NtQueryVolumeInformationFile");
    LH_BIND(directory, "NtQueryDirectoryFile");
#undef LH_BIND
    return TRUE;
}

static BOOL lh_exact_status(LhFrame *f, NTSTATUS status) {
    if (status == LH_PENDING) f->quarantined = TRUE;
    return status == 0;
}

static BOOL lh_no_impersonation(LhFrame *f) {
    HANDLE token = NULL;
    if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token)) {
        if (!CloseHandle(token)) f->cleanup_unconfirmed = TRUE;
        return FALSE;
    }
    return GetLastError() == ERROR_NO_TOKEN;
}

static BOOL lh_principals(LhFrame *f) {
    union {
        TOKEN_USER user;
        BYTE storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE + sizeof(ULONG_PTR)];
    } answer = { 0 };
    HANDLE token = NULL;
    DWORD written = 0, system_len = (DWORD)sizeof f->system.bytes, admin_len = (DWORD)sizeof f->admins.bytes;
    if (!lh_no_impersonation(f) || !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token))
        return FALSE;
    const BOOL have_user = GetTokenInformation(token, TokenUser, &answer, (DWORD)sizeof answer, &written) &&
        written <= (DWORD)sizeof answer && written >= (DWORD)sizeof(TOKEN_USER) &&
        answer.user.User.Sid && IsValidSid(answer.user.User.Sid) &&
        CopySid((DWORD)sizeof f->user.bytes, f->user.bytes, answer.user.User.Sid);
    if (!CloseHandle(token)) f->cleanup_unconfirmed = TRUE;
    if (f->cleanup_unconfirmed || !have_user) return FALSE;
    return CreateWellKnownSid(WinLocalSystemSid, NULL, f->system.bytes, &system_len) &&
           CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, f->admins.bytes, &admin_len) &&
           !EqualSid(f->user.bytes, f->system.bytes) && !EqualSid(f->user.bytes, f->admins.bytes);
}

static BOOL lh_private_stage_sd(LhFrame *f) {
    PACL acl = (PACL)f->acl.bytes;
    DWORD length = (DWORD)sizeof f->relative_sd.bytes;
    return InitializeSecurityDescriptor(&f->security, SECURITY_DESCRIPTOR_REVISION) &&
           InitializeAcl(acl, (DWORD)sizeof f->acl.bytes, ACL_REVISION) &&
           AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, f->user.bytes) &&
           AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, f->system.bytes) &&
           AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, f->admins.bytes) &&
           SetSecurityDescriptorOwner(&f->security, f->user.bytes, FALSE) &&
           SetSecurityDescriptorDacl(&f->security, TRUE, acl, FALSE) &&
           SetSecurityDescriptorControl(&f->security, SE_DACL_PROTECTED, SE_DACL_PROTECTED) &&
           MakeSelfRelativeSD(&f->security, (PSECURITY_DESCRIPTOR)f->relative_sd.bytes, &length);
}

static BOOL lh_private_acl(HANDLE handle, LhFrame *f, BOOL directory) {
    PSECURITY_DESCRIPTOR sd = NULL;
    PSID owner = NULL;
    PACL acl = NULL;
    SECURITY_DESCRIPTOR_CONTROL control = 0;
    ACL_SIZE_INFORMATION size = { 0 };
    DWORD revision = 0;
    unsigned found = 0;
    BOOL good = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                &owner, NULL, &acl, NULL, &sd) == ERROR_SUCCESS &&
        sd && IsValidSecurityDescriptor(sd) && owner && IsValidSid(owner) && EqualSid(owner, f->user.bytes) &&
        acl && IsValidAcl(acl) && GetSecurityDescriptorControl(sd, &control, &revision) &&
        (control & SE_DACL_PRESENT) != 0 && (directory || (control & SE_DACL_PROTECTED) != 0) &&
        GetAclInformation(acl, &size, (DWORD)sizeof size, AclSizeInformation) && size.AceCount == 3;
    if (good) {
        const BYTE flags = (BYTE)((directory ? (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) : 0) |
                                 ((control & SE_DACL_PROTECTED) ? 0 : INHERITED_ACE));
        for (DWORD index = 0; index < size.AceCount; ++index) {
            PVOID address = NULL;
            if (!GetAce(acl, index, &address) || !address) { good = FALSE; break; }
            const ACCESS_ALLOWED_ACE *rule = (const ACCESS_ALLOWED_ACE *)address;
            const size_t sid_offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
            if (rule->Header.AceType != ACCESS_ALLOWED_ACE_TYPE || rule->Header.AceFlags != flags ||
                rule->Header.AceSize < sid_offset + 8 || rule->Mask != FILE_ALL_ACCESS) { good = FALSE; break; }
            PSID sid = (BYTE *)address + sid_offset;
            if (!IsValidSid(sid) || GetLengthSid(sid) > (DWORD)(rule->Header.AceSize - sid_offset)) {
                good = FALSE; break;
            }
            const unsigned bit = EqualSid(sid, f->user.bytes) ? 1U :
                EqualSid(sid, f->system.bytes) ? 2U : EqualSid(sid, f->admins.bytes) ? 4U : 0U;
            if (!bit || (found & bit)) { good = FALSE; break; }
            found |= bit;
        }
    }
    if (sd && LocalFree(sd) != NULL) f->cleanup_unconfirmed = TRUE;
    return !f->cleanup_unconfirmed && good && found == 7;
}

static BOOL lh_valid_id(const FILE_ID_INFO *id) {
    const FILE_ID_128 empty = { 0 };
    return id->VolumeSerialNumber != 0 && memcmp(&id->FileId, &empty, sizeof empty) != 0;
}
static BOOL lh_same_id(const FILE_ID_INFO *first, const FILE_ID_INFO *second) {
    return lh_valid_id(first) && first->VolumeSerialNumber == second->VolumeSerialNumber &&
           memcmp(&first->FileId, &second->FileId, sizeof first->FileId) == 0;
}

static BOOL lh_object(HANDLE h, BOOL is_directory, FILE_ID_INFO *id, FILE_STANDARD_INFO *standard) {
    FILE_ATTRIBUTE_TAG_INFO tag = { 0 };
    return lh_valid_handle(h) && GetFileType(h) == FILE_TYPE_DISK &&
           GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, (DWORD)sizeof tag) &&
           (tag.FileAttributes & LH_DISALLOWED_ATTRIBUTES) == 0 &&
           (((tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == (is_directory != FALSE)) &&
           GetFileInformationByHandleEx(h, FileStandardInfo, standard, (DWORD)sizeof *standard) &&
           !standard->DeletePending && ((standard->Directory != FALSE) == (is_directory != FALSE)) &&
           GetFileInformationByHandleEx(h, FileIdInfo, id, (DWORD)sizeof *id) && lh_valid_id(id);
}

static BOOL lh_course_live(LhFrame *f, const LhHeldCourse *course) {
    FILE_ID_INFO id = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    return !f->quarantined && !f->cleanup_unconfirmed && course->epoch != 0 && course->owner_still_holds_lease &&
           course->owner_still_holds_lease(course->private_owner, course->epoch) &&
           lh_no_impersonation(f) && lh_object(course->held_course, TRUE, &id, &standard) &&
           lh_same_id(&course->course_id, &id) && lh_private_acl(course->held_course, f, TRUE);
}

static BOOL lh_local_ntfs(LhFrame *f, const LhHeldCourse *course) {
    WCHAR fs_name[8] = { 0 };
    ZeroMemory(&f->io, sizeof f->io);
    ZeroMemory(&f->device, sizeof f->device);
    const NTSTATUS status = f->os.volume(course->held_course, &f->io, &f->device,
                                         (ULONG)sizeof f->device, LH_DEVICE_INFORMATION);
    return lh_exact_status(f, status) && f->io.Information == sizeof f->device &&
           f->device.type == LH_DISK_DEVICE && (f->device.characteristics & LH_NONFIXED_DEVICE_FLAGS) == 0 &&
           GetVolumeInformationByHandleW(course->held_course, NULL, 0, NULL, NULL, NULL,
                                         fs_name, (DWORD)ARRAYSIZE(fs_name)) &&
           fs_name[ARRAYSIZE(fs_name) - 1] == 0 && wcscmp(fs_name, L"NTFS") == 0;
}

static BOOL lh_owned_file(LhFrame *f, const LhHeldCourse *course, FILE_ID_INFO *id, ULONG *length) {
    FILE_STANDARD_INFO standard = { 0 };
    if (f->quarantined || !lh_object(f->file, FALSE, id, &standard) ||
        id->VolumeSerialNumber != course->course_id.VolumeSerialNumber ||
        lh_same_id(&course->course_id, id) || standard.NumberOfLinks != 1 ||
        standard.EndOfFile.QuadPart < 0 || standard.EndOfFile.QuadPart > LH_BYTES ||
        !lh_private_acl(f->file, f, FALSE)) return FALSE;
    ZeroMemory(&f->io, sizeof f->io);
    ZeroMemory(&f->link_counts, sizeof f->link_counts);
    const NTSTATUS status = f->os.query(f->file, &f->io, &f->link_counts,
                                       (ULONG)sizeof f->link_counts, LH_LINK_COUNTS);
    if (!lh_exact_status(f, status) || f->io.Information != sizeof f->link_counts ||
        f->link_counts.accessible_links != 1 || f->link_counts.total_links != 1 ||
        f->link_counts.delete_pending || f->link_counts.directory) return FALSE;
    *length = (ULONG)standard.EndOfFile.QuadPart;
    return TRUE;
}

static WCHAR lh_lower(WCHAR ch) { return (ch >= L'A' && ch <= L'Z') ? (WCHAR)(ch + 32) : ch; }
static BOOL lh_alpha_num(WCHAR ch) {
    ch = lh_lower(ch);
    return (ch >= L'a' && ch <= L'z') || (ch >= L'0' && ch <= L'9');
}
static BOOL lh_leaf(const WCHAR *leaf, USHORT n) {
    if (!leaf || n < 4 || n > LH_NAME || !lh_alpha_num(leaf[0]) ||
        memcmp(leaf + n - 3, L".md", 3 * sizeof(WCHAR)) != 0) return FALSE;
    const USHORT stem = (USHORT)(n - 3);
    for (USHORT i = 0; i < stem; ++i) if (!lh_alpha_num(leaf[i]) && leaf[i] != L'-' && leaf[i] != L'_') return FALSE;
    if (stem == 3 || stem == 4) {
        WCHAR folded[5] = { 0 };
        for (USHORT i = 0; i < stem; ++i) folded[i] = lh_lower(leaf[i]);
        if (stem == 3 && (!wcscmp(folded, L"con") || !wcscmp(folded, L"prn") ||
                          !wcscmp(folded, L"aux") || !wcscmp(folded, L"nul"))) return FALSE;
        if (stem == 4 && folded[3] >= L'0' && folded[3] <= L'9' &&
            (!wcsncmp(folded, L"com", 3) || !wcsncmp(folded, L"lpt", 3))) return FALSE;
    }
    return TRUE;
}
static BOOL lh_new_stage(LhFrame *f) {
    static const WCHAR hex[] = L"0123456789abcdef";
    BYTE nonce[16];
    if (BCryptGenRandom(NULL, nonce, (ULONG)sizeof nonce, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return FALSE;
    memcpy(f->stage, L".lh-md-", 7 * sizeof(WCHAR));
    for (size_t i = 0; i < sizeof nonce; ++i) {
        f->stage[7 + i * 2] = hex[nonce[i] >> 4];
        f->stage[8 + i * 2] = hex[nonce[i] & 15];
    }
    memcpy(f->stage + 39, L".tmp", 5 * sizeof(WCHAR));
    return TRUE;
}

static void lh_filter(LhFrame *f, const WCHAR *name, USHORT n) {
    memcpy(f->filter, name, (size_t)n * sizeof(WCHAR));
    f->filter[n] = 0;
    f->name.Buffer = f->filter;
    f->name.Length = (USHORT)(n * sizeof(WCHAR));
    f->name.MaximumLength = (USHORT)((n + 1U) * sizeof(WCHAR));
}

/* Reopen the already held directory with an empty relative name. This keeps
 * no-recall and no-reparse together without ReOpenFile's directory flags.
 * The caller verifies the returned type and 128-bit identity before use. */
static BOOL lh_query_directory(LhFrame *f, HANDLE parent) {
    f->directory = NULL;
    ZeroMemory(&f->name, sizeof f->name);
    f->name.Buffer = f->filter;
    InitializeObjectAttributes(&f->attributes, &f->name, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE, parent, NULL);
    ZeroMemory(&f->io, sizeof f->io);
    const NTSTATUS status = f->os.create(&f->directory, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        &f->attributes, &f->io, NULL, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN,
        FILE_OPEN_NO_RECALL | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT, NULL, 0);
    if (!lh_exact_status(f, status) || !lh_valid_handle(f->directory) || f->directory == parent ||
        f->io.Information != FILE_OPENED) {
        if (lh_valid_handle(f->directory) || status == 0) f->quarantined = TRUE;
        return FALSE;
    }
    return TRUE;
}

/* Each new directory file
 * object has its own initial exact search string. An unknown answer, alternate
 * spelling, partial record, unsupported class or failed CloseHandle is denial.
 */
static LhNameState lh_where(LhFrame *f, const LhHeldCourse *course, const WCHAR *leaf, USHORT n,
                             const FILE_ID_INFO *wanted) {
    FILE_ID_INFO id = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    if (!lh_course_live(f, course)) return LhNameUnknown;
    if (!lh_query_directory(f, course->held_course)) return LhNameUnknown;
    LhNameState result = LhNameUnknown;
    if (lh_object(f->directory, TRUE, &id, &standard) && lh_same_id(&id, &course->course_id)) {
        lh_filter(f, leaf, n);
        ZeroMemory(&f->io, sizeof f->io);
        ZeroMemory(&f->answer, sizeof f->answer);
        const NTSTATUS status = f->os.directory(f->directory, NULL, NULL, NULL, &f->io, &f->answer,
            (ULONG)sizeof f->answer, LH_EXTENDED_DIRECTORY, TRUE, &f->name, TRUE);
        const BOOL ok = lh_exact_status(f, status);
        const FILE_ID_EXTD_DIR_INFO *entry = &f->answer.entry;
        const size_t header = offsetof(FILE_ID_EXTD_DIR_INFO, FileName);
        if (status == LH_NO_SUCH_FILE) result = LhNameAbsent;
        if (ok && f->io.Information >= header && f->io.Information <= sizeof f->answer &&
            entry->NextEntryOffset == 0 && entry->FileNameLength == (ULONG)(n * sizeof(WCHAR)) &&
            entry->FileNameLength <= f->io.Information - header &&
            (entry->FileAttributes & (LH_DISALLOWED_ATTRIBUTES | FILE_ATTRIBUTE_DIRECTORY)) == 0 &&
            id.VolumeSerialNumber == wanted->VolumeSerialNumber &&
            memcmp(&entry->FileId, &wanted->FileId, sizeof wanted->FileId) == 0 &&
            memcmp(entry->FileName, leaf, entry->FileNameLength) == 0) result = LhNameExact;
    }
    if (f->quarantined) return LhNameUnknown;
    const BOOL closed = CloseHandle(f->directory);
    f->directory = NULL;
    if (!closed) f->cleanup_unconfirmed = TRUE;
    return closed ? result : LhNameUnknown;
}

static BOOL lh_hash(BCRYPT_ALG_HANDLE sha, BYTE *bytes, ULONG n, BYTE result[LH_HASH]) {
    return BCryptHash(sha, NULL, 0, bytes, n, result, LH_HASH) == 0;
}
static BOOL lh_read_bytes(LhFrame *f, BCRYPT_ALG_HANDLE sha, ULONG n) {
    const LARGE_INTEGER beginning = { 0 };
    DWORD read = 0, tail = 0;
    BYTE extra = 0, digest[LH_HASH];
    if (!SetFilePointerEx(f->file, beginning, NULL, FILE_BEGIN) ||
        !ReadFile(f->file, f->actual, n, &read, NULL) || read != n) return FALSE;
    const BOOL finished = ReadFile(f->file, &extra, 1, &tail, NULL);
    if ((!finished && GetLastError() != ERROR_HANDLE_EOF) || tail != 0) return FALSE;
    return lh_hash(sha, f->actual, n, digest) && memcmp(digest, f->hash, sizeof digest) == 0;
}

static BOOL lh_still_stage(LhFrame *f, const LhHeldCourse *course, const FILE_ID_INFO *source) {
    FILE_ID_INFO current = { 0 };
    ULONG length = 0;
    return lh_course_live(f, course) && lh_owned_file(f, course, &current, &length) &&
           lh_same_id(source, &current) && lh_where(f, course, f->stage, 43, source) == LhNameExact &&
           lh_course_live(f, course);
}

static BOOL lh_final_still_bound(LhFrame *f, const LhHeldCourse *course) {
    FILE_ID_INFO current = { 0 };
    ULONG length = 0;
    return lh_course_live(f, course) && lh_owned_file(f, course, &current, &length) &&
           lh_same_id(&f->source, &current) && length == f->size &&
           lh_where(f, course, f->final, f->leaf_length, &f->source) == LhNameExact &&
           lh_where(f, course, f->stage, 43, &f->source) == LhNameAbsent &&
           lh_course_live(f, course);
}

static BOOL lh_read_and_reprove(LhFrame *f, const LhHeldCourse *course) {
    return lh_final_still_bound(f, course) && lh_read_bytes(f, f->sha, f->size) &&
           lh_final_still_bound(f, course);
}

static BOOL lh_same_lease(const LhFrame *f, const LhHeldCourse *course) {
    return course && course->held_course == f->lease.held_course && course->epoch == f->lease.epoch &&
           course->private_owner == f->lease.private_owner &&
           course->owner_still_holds_lease == f->lease.owner_still_holds_lease &&
           lh_same_id(&course->course_id, &f->lease.course_id);
}

static LhMarkdownOutcome lh_release(LhFrame *f) {
    f->retained = FALSE;
    // These content buffers are used only by completed synchronous Win32
    // ReadFile/WriteFile, never passed to an outstanding raw NT request.
    SecureZeroMemory(f->wanted, sizeof f->wanted);
    SecureZeroMemory(f->actual, sizeof f->actual);
    if (f->quarantined) return LhQuarantinedNativeCompletion;
    if (f->cleanup_unconfirmed) return LhCleanupUnconfirmed;
    if (f->owns_file && !CloseHandle(f->file)) return LhCleanupUnconfirmed;
    if (f->sha && BCryptCloseAlgorithmProvider(f->sha, 0) != 0) return LhCleanupUnconfirmed;
    if (f->os.module && !FreeLibrary(f->os.module)) return LhCleanupUnconfirmed;
    SecureZeroMemory(f, sizeof *f);
    return HeapFree(GetProcessHeap(), 0, f) ? LhStopped : LhCleanupUnconfirmed;
}

/* Process-local native protocol, serialized by exactly one trusted owner.
 * Use a NULL-initialized unique out slot; do not copy/swap the opaque pointer
 * between owners, reincarnate an epoch, or close/repurpose borrowed handles.
 * Keep the native Known Folder -> course chain stable through Stop. A future
 * host must validate the native journal separately before requesting the
 * later read. This file neither observes nor establishes a durable journal.
 * On any uncertain status: no replay or path cleanup. Same-token hostile
 * processes/admins and crash/directory durability are outside this contract.
 */
LH_MD_LINKAGE LhMarkdownOutcome lh_publish_markdown(const LhHeldCourse *course, const WCHAR *leaf, USHORT n,
                                             const BYTE *bytes, ULONG size, LhHeldMarkdown **retained) {
    if (!retained || *retained || !course || !lh_leaf(leaf, n) ||
        !bytes || size == 0 || size > LH_BYTES || memchr(bytes, 0, size) != NULL ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (LPCCH)bytes, (int)size, NULL, 0) <= 0)
        return LhNoWitness;
    LhFrame *f = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *f);
    if (!f) return LhNoWitness;
    ULONG length = 0;
    DWORD written = 0;
    NTSTATUS status = 0;
    BOOL may_clean_stage = FALSE;
    f->size = size;
    f->leaf_length = n;
    memcpy(f->wanted, bytes, size);
    memcpy(f->final, leaf, (size_t)n * sizeof(WCHAR));

    if (!lh_bind(&f->os) || !lh_principals(f) || !lh_private_stage_sd(f) ||
        !lh_course_live(f, course) || !lh_local_ntfs(f, course) ||
        !lh_new_stage(f) ||
        BCryptOpenAlgorithmProvider(&f->sha, BCRYPT_SHA256_ALGORITHM, MS_PRIMITIVE_PROVIDER, 0) != 0 ||
        !lh_hash(f->sha, f->wanted, size, f->hash) || !lh_course_live(f, course)) goto done;

    lh_filter(f, f->stage, 43);
    InitializeObjectAttributes(&f->attributes, &f->name, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
                               course->held_course, f->relative_sd.bytes);
    ZeroMemory(&f->io, sizeof f->io);
    status = f->os.create(&f->file, GENERIC_WRITE | FILE_READ_DATA | FILE_READ_ATTRIBUTES |
        READ_CONTROL | DELETE | SYNCHRONIZE, &f->attributes, &f->io, NULL, FILE_ATTRIBUTE_NORMAL,
        0, FILE_CREATE, FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT,
        NULL, 0);
    if (!lh_exact_status(f, status)) {
        if (lh_valid_handle(f->file)) f->quarantined = TRUE;
        goto done;
    }
    if (!lh_valid_handle(f->file) || f->file == course->held_course) {
        f->quarantined = TRUE;
        goto done;
    }
    f->owns_file = TRUE;
    if (f->io.Information != FILE_CREATED || !lh_owned_file(f, course, &f->source, &length) || length != 0 ||
        !lh_still_stage(f, course, &f->source)) goto done;
    may_clean_stage = TRUE;

    if (!WriteFile(f->file, f->wanted, size, &written, NULL) || written != size ||
        !FlushFileBuffers(f->file) || !lh_still_stage(f, course, &f->source) ||
        !lh_read_bytes(f, f->sha, size) || !lh_still_stage(f, course, &f->source)) goto done;

    // WDK same-directory form: original open's parent, no pathname or replace.
    f->rename.option.replace = FALSE;
    f->rename.root = NULL;
    f->rename.name_bytes = (ULONG)(n * sizeof(WCHAR));
    memcpy(f->rename.name, f->final, f->rename.name_bytes);
    may_clean_stage = FALSE;
    ZeroMemory(&f->io, sizeof f->io);
    status = f->os.set(f->file, &f->io, &f->rename,
                       (ULONG)sizeof(FILE_RENAME_INFO) + f->rename.name_bytes, LH_RENAME);
    if (!lh_exact_status(f, status)) {
        may_clean_stage = status == LH_NAME_COLLISION;
        goto done;
    }
    if (lh_read_and_reprove(f, course)) {
        f->lease = *course;
        // The publish operation exposes no bytes, and no cached readback
        // survives into the later reader, even though the original handle does.
        SecureZeroMemory(f->wanted, sizeof f->wanted);
        SecureZeroMemory(f->actual, sizeof f->actual);
        f->retained = TRUE;
        *retained = f;
        return LhRetainedOriginal;
    }

done:
    if (may_clean_stage && lh_still_stage(f, course, &f->source)) {
        f->disposition.remove = TRUE;
        ZeroMemory(&f->io, sizeof f->io);
        status = f->os.set(f->file, &f->io, &f->disposition, (ULONG)sizeof f->disposition, LH_DISPOSITION);
        if (!lh_exact_status(f, status)) f->cleanup_unconfirmed = TRUE;
    }
    const LhMarkdownOutcome stopped = lh_release(f);
    return stopped == LhStopped ? LhNoWitness : stopped;
}

/* This is a separate, explicit observation of the original still-open object.
 * A failed read revokes the retained capability for the rest of its life.
 * The owner must call Stop even on failure; Stop never deletes the file.
 */
LH_MD_LINKAGE LhMarkdownOutcome lh_read_retained_markdown(LhHeldMarkdown *held, const LhHeldCourse *course,
                                                  LhReadback *out) {
    if (!out) return LhNoWitness;
    ZeroMemory(out, sizeof *out);
    if (!held) return LhNoWitness;
    if (held->quarantined) return LhQuarantinedNativeCompletion;
    if (!held->retained || !held->owns_file || !lh_same_lease(held, course) ||
        !lh_read_and_reprove(held, course)) {
        held->retained = FALSE;
        SecureZeroMemory(held->actual, sizeof held->actual);
        return held->quarantined ? LhQuarantinedNativeCompletion : LhNoWitness;
    }
    out->size = held->size;
    out->file = held->source;
    memcpy(out->sha256, held->hash, LH_HASH);
    memcpy(out->bytes, held->actual, held->size);
    SecureZeroMemory(held->actual, sizeof held->actual);
    return LhVerifiedReadback;
}

LH_MD_LINKAGE LhMarkdownOutcome lh_stop_markdown(LhHeldMarkdown **sole_owner) {
    if (!sole_owner || !*sole_owner) return LhStopped;
    LhFrame *f = *sole_owner;
    *sole_owner = NULL; // Revoke before the only release; never revive or retry on close error.
    return lh_release(f);
}
