/*
 * Test-only host for a separately authorized Windows x64 NTFS fixture.
 * Compile this translation unit ONCE, not alongside the included source:
 *   cl /nologo /std:c17 /W4 /WX /c /DLH_BUILD_WIN64_MARKDOWN_FIXTURE /DLH_BUILD_WIN64_MARKDOWN_TEST_HOST relative-markdown-native-win64.test.c
 * A trusted isolated runner may link Advapi32.lib and Bcrypt.lib, then call
 * LhTestRunHeldWindowsMarkdown. No main, process, CLI argument, profile
 * discovery, path open, login, or stock viewer is available from here.
 * A genuine owner must have just created its disposable, empty course
 * directory on fixed local NTFS with the required private DACL and no-delete
 * guarding handles. The runner keeps that actual chain/lease, uses a dedicated
 * thread, and owns follow-up cleanup. Never pass an existing user directory.
 */
#if !defined(_WIN64) || !defined(_M_X64) || !defined(LH_BUILD_WIN64_MARKDOWN_FIXTURE) || \
    !defined(LH_BUILD_WIN64_MARKDOWN_TEST_HOST)
#error This test host is an explicitly opted-in Windows x64 SDK source.
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <winternl.h>

static FARPROC WINAPI lht_sdk_symbol(HMODULE, LPCSTR);
static BOOL WINAPI lht_observed_read(HANDLE, LPVOID, DWORD, LPDWORD, LPOVERLAPPED);
static BOOL WINAPI lht_observed_close(HANDLE);
/* Observe only this fixture translation unit's calls. No substituted
 * capabilities, buffers, status codes or written/read bytes on normal calls.
 */
#define GetProcAddress lht_sdk_symbol
#define ReadFile lht_observed_read
#define CloseHandle lht_observed_close
#include "relative-markdown-native-win64.c"
#undef CloseHandle
#undef ReadFile
#undef GetProcAddress

typedef enum {
    LhtVerifiedNativeFixture,
    LhtNeedsNewOwnedCourse, LhtFirstPublicationUnconfirmed,
    LhtRetainedReadUnconfirmed, LhtCollisionUnconfirmed,
    LhtRevocationUnconfirmed, LhtStopUnconfirmed, LhtNativeQuarantine
} LhtOutcome;

#define LHT_NO_MORE_NAMES ((NTSTATUS)0x80000006UL)
static const WCHAR lht_leaf[] = L"held-markdown-fixture.md";
static const BYTE lht_original[] = "# Native fixture\nThe original bytes stay.\n";
static const BYTE lht_conflict[] = "# Collision control\nThese bytes must not replace the first file.\n";
static const BYTE lht_digest[LH_HASH] = {
    0xc2, 0xc3, 0x41, 0xfb, 0xfe, 0x7d, 0x0b, 0xb2, 0x2a, 0xb7, 0x7c, 0xe7, 0xe6, 0xaa, 0xd0, 0x28,
    0x77, 0xef, 0x49, 0xd5, 0x12, 0xd9, 0x07, 0x03, 0x6f, 0x82, 0x7c, 0x8a, 0x7e, 0x7f, 0x73, 0x90
};
enum { LHT_LEAF_LENGTH = ARRAYSIZE(lht_leaf) - 1, LHT_ORIGINAL_LENGTH = sizeof lht_original - 1 };

typedef struct {
    LhNtInfo system_set;
    HANDLE original, renamed, disposed;
    NTSTATUS rename_status, disposition_status;
    unsigned renames, dispositions, reads, original_closes, early_rename_closes;
    BOOL expected_rename, track_reads, wrong_read_handle, original_close_ok;
} LhtTrace;

static __declspec(thread) LhtTrace *lht_trace;

static NTSTATUS NTAPI lht_observed_set(HANDLE file, PIO_STATUS_BLOCK io, PVOID data, ULONG length, ULONG klass) {
    LhtTrace *trace = lht_trace;
    if (!trace || !trace->system_set) return (NTSTATUS)0xC0000008UL; // bad fixture binding, not a witness
    const NTSTATUS status = trace->system_set(file, io, data, length, klass);
    if (klass == LH_RENAME) {
        const ULONG bytes = (ULONG)(LHT_LEAF_LENGTH * sizeof(WCHAR));
        const LhRename *rename = data;
        ++trace->renames;
        trace->renamed = file;
        trace->rename_status = status;
        trace->expected_rename = rename && length == (ULONG)sizeof(FILE_RENAME_INFO) + bytes &&
            rename->option.flags == 0 && rename->root == NULL && rename->name_bytes == bytes &&
            memcmp(rename->name, lht_leaf, bytes) == 0;
    } else if (klass == LH_DISPOSITION) {
        ++trace->dispositions;
        trace->disposed = file;
        trace->disposition_status = status;
    }
    return status;
}

static FARPROC WINAPI lht_sdk_symbol(HMODULE library, LPCSTR name) {
    FARPROC address = GetProcAddress(library, name);
    if (!address || !lht_trace || (ULONG_PTR)name <= 0xffffU ||
        strcmp(name, "NtSetInformationFile") != 0) return address;
    LhNtInfo observer = lht_observed_set;
    _Static_assert(sizeof address == sizeof observer, "transparent SDK function-pointer width");
    memcpy(&lht_trace->system_set, &address, sizeof address);
    memcpy(&address, &observer, sizeof address);
    return address;
}

static BOOL WINAPI lht_observed_read(HANDLE file, LPVOID buffer, DWORD capacity, LPDWORD read,
                                    LPOVERLAPPED overlap) {
    const BOOL status = ReadFile(file, buffer, capacity, read, overlap);
    const DWORD last = GetLastError();
    if (lht_trace && lht_trace->track_reads) {
        ++lht_trace->reads;
        if (file != lht_trace->original || overlap) lht_trace->wrong_read_handle = TRUE;
    }
    SetLastError(last);
    return status;
}

static BOOL WINAPI lht_observed_close(HANDLE file) {
    const BOOL status = CloseHandle(file);
    const DWORD last = GetLastError();
    if (lht_trace && lht_trace->original && file == lht_trace->original) {
        ++lht_trace->original_closes;
        lht_trace->original_close_ok = status;
    } else if (lht_trace && !lht_trace->original && lht_trace->renamed == file &&
               lht_trace->expected_rename && lht_trace->rename_status == 0) {
        ++lht_trace->early_rename_closes;
    }
    SetLastError(last);
    return status;
}

typedef struct {
    const LhHeldCourse *runner;
    BOOL revoked;
    unsigned saw_revocation;
} LhtGate;

static BOOL lht_live(PVOID opaque, ULONGLONG epoch) {
    LhtGate *gate = opaque;
    const LhHeldCourse *outer = gate->runner;
    if (epoch != outer->epoch ||
        !outer->owner_still_holds_lease(outer->private_owner, epoch)) return FALSE;
    // Local monotonic STOP restricts the real native owner's lease. It can
    // never grant ownership if the outer runner denies the current epoch.
    if (gate->revoked) { ++gate->saw_revocation; return FALSE; }
    return TRUE;
}

static BOOL lht_name_is(const FILE_ID_EXTD_DIR_INFO *entry, const WCHAR *name, ULONG length) {
    return entry->FileNameLength == length && memcmp(entry->FileName, name, length) == 0;
}

/* For the runner's owned fresh fixture only. A new handle to that same
 * verified directory queries at most dot, dotdot, expected file and end.
 * An unexpected record stops immediately; its name is never reported.
 */
static BOOL lht_inventory(LhFrame *probe, const LhHeldCourse *course, const FILE_ID_INFO *target) {
    FILE_ID_INFO id = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    if (!lh_course_live(probe, course)) return FALSE;
    probe->directory = ReOpenFile(course->held_course, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL);
    if (!lh_valid_handle(probe->directory)) return FALSE;
    BOOL good = FALSE;
    if (lh_object(probe->directory, TRUE, &id, &standard) && lh_same_id(&id, &course->course_id)) {
        unsigned seen = 0;
        for (unsigned i = 0; i < 4; ++i) {
            ZeroMemory(&probe->io, sizeof probe->io);
            ZeroMemory(&probe->answer, sizeof probe->answer);
            const NTSTATUS status = probe->os.directory(probe->directory, NULL, NULL, NULL, &probe->io,
                &probe->answer, (ULONG)sizeof probe->answer, LH_EXTENDED_DIRECTORY, TRUE, NULL, (BOOLEAN)(i == 0));
            const BOOL success = lh_exact_status(probe, status);
            if (status == LHT_NO_MORE_NAMES || status == LH_NO_SUCH_FILE) {
                good = ((seen & 4U) != 0) == (target != NULL);
                break;
            }
            const size_t header = offsetof(FILE_ID_EXTD_DIR_INFO, FileName);
            const FILE_ID_EXTD_DIR_INFO *entry = &probe->answer.entry;
            if (!success || probe->io.Information < header || probe->io.Information > sizeof probe->answer ||
                entry->NextEntryOffset != 0 || entry->FileNameLength > probe->io.Information - header ||
                (entry->FileNameLength & 1U) != 0) break;
            unsigned bit = 0;
            if ((entry->FileAttributes & LH_DISALLOWED_ATTRIBUTES) == 0) {
                if ((entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
                    if (lht_name_is(entry, L".", (ULONG)sizeof(WCHAR))) bit = 1;
                    if (lht_name_is(entry, L"..", (ULONG)(2 * sizeof(WCHAR)))) bit = 2;
                } else if (target && id.VolumeSerialNumber == target->VolumeSerialNumber &&
                    lht_name_is(entry, lht_leaf, (ULONG)(LHT_LEAF_LENGTH * sizeof(WCHAR))) &&
                    memcmp(&entry->FileId, &target->FileId, sizeof target->FileId) == 0) {
                    bit = 4;
                }
            }
            if (bit == 0 || (seen & bit) != 0) break;
            seen |= bit;
        }
    }
    if (probe->quarantined) return FALSE;
    const BOOL closed = CloseHandle(probe->directory);
    probe->directory = NULL;
    if (!closed) probe->cleanup_unconfirmed = TRUE;
    return closed && good && lh_course_live(probe, course);
}

static BOOL lht_empty_readback(const LhReadback *bytes) {
    const BYTE *storage = (const BYTE *)bytes;
    for (size_t i = 0; i < sizeof *bytes; ++i) if (storage[i] != 0) return FALSE;
    return TRUE;
}

static LhMarkdownOutcome lht_read_again(LhtTrace *trace, LhHeldMarkdown *original,
                                        const LhHeldCourse *course, LhReadback *out) {
    trace->reads = 0;
    trace->wrong_read_handle = FALSE;
    trace->track_reads = TRUE;
    const LhMarkdownOutcome result = LhFixtureReadRetainedMarkdown(original, course, out);
    trace->track_reads = FALSE;
    return result;
}

static BOOL lht_verified_read(const LhtTrace *trace, const LhReadback *out, const FILE_ID_INFO *file) {
    return trace->reads == 2 && !trace->wrong_read_handle && trace->original_closes == 0 &&
           out->size == LHT_ORIGINAL_LENGTH && lh_same_id(&out->file, file) &&
           memcmp(out->bytes, lht_original, LHT_ORIGINAL_LENGTH) == 0 &&
           memcmp(out->sha256, lht_digest, LH_HASH) == 0;
}

/* Native test host entry. Input is a borrowed already-held runner capability,
 * not a factory for course authority. Only a fixed result code is returned.
 * Quarantine means terminate the isolated fixture and keep its runner lease
 * pinned until then; do not rerun or interpret a partial result as PASS.
 */
LhtOutcome LhTestRunHeldWindowsMarkdown(const LhHeldCourse *already_owned_new_scratch) {
    if (lht_trace || !already_owned_new_scratch || !already_owned_new_scratch->owner_still_holds_lease)
        return LhtNeedsNewOwnedCourse;
    LhtGate gate = { .runner = already_owned_new_scratch };
    LhHeldCourse course = *already_owned_new_scratch;
    course.private_owner = &gate;
    course.owner_still_holds_lease = lht_live;
    LhFrame *probe = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *probe);
    if (!probe) return LhtNeedsNewOwnedCourse;

    LhtTrace trace = { 0 };
    FILE_ID_INFO final_id = { 0 };
    LhReadback read = { 0 };
    LhHeldMarkdown *original = NULL, *conflict = NULL;
    LhtOutcome outcome = LhtNeedsNewOwnedCourse;
    LhMarkdownOutcome status = LhNoWitness;
    lht_trace = &trace;
    if (!lh_bind(&probe->os) || !lh_principals(probe) || !lh_course_live(probe, &course) ||
        !lh_local_ntfs(probe, &course) || !lht_inventory(probe, &course, NULL)) goto done;

    outcome = LhtFirstPublicationUnconfirmed;
    status = LhFixturePublishMarkdown(&course, lht_leaf, LHT_LEAF_LENGTH,
                                       lht_original, LHT_ORIGINAL_LENGTH, &original);
    if (status != LhRetainedOriginal || !original) goto done;
    trace.original = original->file;
    if (!lh_valid_handle(trace.original) || trace.renames != 1 || !trace.expected_rename ||
        trace.rename_status != 0 || trace.renamed != trace.original || trace.dispositions != 0 ||
        trace.early_rename_closes != 0 || !GetFileInformationByHandleEx(trace.original, FileIdInfo, &final_id, (DWORD)sizeof final_id) ||
        !lh_same_id(&original->source, &final_id) || !lht_inventory(probe, &course, &final_id)) goto done;

    outcome = LhtRetainedReadUnconfirmed;
    status = lht_read_again(&trace, original, &course, &read);
    if (status != LhVerifiedReadback || !lht_verified_read(&trace, &read, &final_id)) goto done;

    outcome = LhtCollisionUnconfirmed;
    trace.renames = trace.dispositions = 0;
    trace.renamed = trace.disposed = NULL;
    status = LhFixturePublishMarkdown(&course, lht_leaf, LHT_LEAF_LENGTH,
                                       lht_conflict, (ULONG)sizeof lht_conflict - 1U, &conflict);
    if (status != LhNoWitness || conflict || trace.renames != 1 || !trace.expected_rename ||
        trace.rename_status != LH_NAME_COLLISION || !lh_valid_handle(trace.renamed) ||
        trace.renamed == trace.original || trace.dispositions != 1 || trace.disposed != trace.renamed ||
        trace.disposition_status != 0 || trace.original_closes != 0 ||
        !lht_inventory(probe, &course, &final_id)) goto done;
    status = lht_read_again(&trace, original, &course, &read);
    if (status != LhVerifiedReadback || !lht_verified_read(&trace, &read, &final_id)) goto done;

    outcome = LhtRevocationUnconfirmed;
    gate.revoked = TRUE;
    status = lht_read_again(&trace, original, &course, &read);
    if (status != LhNoWitness || trace.reads != 0 || trace.original_closes != 0 ||
        gate.saw_revocation == 0 || original->retained || !lht_empty_readback(&read)) goto done;

    outcome = LhtStopUnconfirmed;
    status = LhFixtureStopMarkdown(&original);
    if (status != LhStopped || original != NULL || trace.original_closes != 1 || !trace.original_close_ok)
        goto done;
    outcome = LhtVerifiedNativeFixture;

done:
    SecureZeroMemory(&read, sizeof read);
    if (status == LhQuarantinedNativeCompletion || probe->quarantined) {
        lht_trace = NULL;
        return LhtNativeQuarantine;
    }
    if (status == LhCleanupUnconfirmed) outcome = LhtStopUnconfirmed;
    if (conflict && LhFixtureStopMarkdown(&conflict) != LhStopped) outcome = LhtStopUnconfirmed;
    if (original && LhFixtureStopMarkdown(&original) != LhStopped) outcome = LhtStopUnconfirmed;
    if (lh_release(probe) != LhStopped) outcome = LhtStopUnconfirmed;
    lht_trace = NULL;
    return outcome;
}
