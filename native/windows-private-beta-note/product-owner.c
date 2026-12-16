/* Compiled only into the private DSH worker. All operations are synchronous
 * on that process's owning JS thread. There is no raw handle or path API. */
#define NAPI_VERSION 8
#include <node_api.h>
#include "carrier-win64.c"

BOOL lh_desktop_family(HANDLE *server, HANDLE *desktop);

enum { Root, Marker, Data, Dsh, Workspace, Home, Profiles, Web, SlotCount };
static const WCHAR *const leaf[] = {
    L"", L"\\.learnharness-dsh-private-beta-product-profile-v1",
    L"\\data", L"\\data\\dsh", L"\\data\\dsh\\workspace", L"\\data\\dsh\\home",
    L"\\data\\dsh\\home\\profiles", L"\\data\\dsh\\home\\profiles\\web"
};

typedef struct {
    DWORD thread;
    HANDLE server, desktop, held[SlotCount];
    WCHAR base[MAX_PATH];
    FILE_ID_INFO id[SlotCount];
    OVERLAPPED lock;
    uint64_t epoch;
    BOOL attempted, locked, revoked, uncertain;
    LhNoteCarrier *carrier;
    LhNoteMetadata publication;
} Owner;

static int alive(void *context, uint64_t epoch) {
    Owner *o = context;
    return !o->revoked && !o->uncertain && o->locked && o->thread == GetCurrentThreadId() &&
        o->epoch && o->epoch == epoch && WaitForSingleObject(o->server, 0) == WAIT_TIMEOUT &&
        WaitForSingleObject(o->desktop, 0) == WAIT_TIMEOUT;
}

static int bound(void *context, uint64_t epoch, const LhNoteIdentity *root, const LhNoteIdentity *marker) {
    Owner *o = context;
    if (!alive(o, epoch)) return 0;
    for (int i = Root; i <= Marker; ++i) {
        LhNoteIdentity captured;
        lh_note_identity(o->id[i].VolumeSerialNumber, o->id[i].FileId.Identifier, &captured);
        if (memcmp(i == Root ? root : marker, &captured, sizeof captured)) return 0;
    }
    return 1;
}

static BOOL path_for(const Owner *o, int i, WCHAR path[MAX_PATH]) {
    const size_t length = wcslen(o->base);
    const size_t extra = wcslen(leaf[i]) + 1;
    if (length + extra > MAX_PATH) return FALSE;
    memcpy(path, o->base, length * sizeof(WCHAR));
    memcpy(path + length, leaf[i], extra * sizeof(WCHAR));
    return TRUE;
}

/* Pin handles without delete sharing. The independent carrier then proves
 * the whole Known Folder chain, exact NTFS identities, ACLs and marker. */
static BOOL pin(Owner *o, int i) {
    if (!o->held[i]) {
        WCHAR path[MAX_PATH];
        if (!path_for(o, i, path)) return FALSE;
        HANDLE held = CreateFileW(path, i == Marker ? GENERIC_READ : READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
            i == Marker ? FILE_SHARE_READ : FILE_SHARE_READ | FILE_SHARE_WRITE,
            NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL |
                (i == Marker ? 0 : FILE_FLAG_BACKUP_SEMANTICS), NULL);
        if (!lh_valid_handle(held)) return FALSE;
        o->held[i] = held;
        FILE_STANDARD_INFO standard = { 0 };
        if (!lh_object(held, i != Marker, &o->id[i], &standard)) return FALSE;
        if (i != Root && o->id[i].VolumeSerialNumber != o->id[Root].VolumeSerialNumber) return FALSE;
    }
    FILE_ID_INFO now = { 0 };
    FILE_STANDARD_INFO standard = { 0 };
    if (!lh_object(o->held[i], i != Marker, &now, &standard) || !lh_same_id(&now, &o->id[i])) return FALSE;
    if (i < Data) return TRUE;
    return o->carrier && o->carrier->profile &&
        lh_private_acl(o->held[i], &o->carrier->profile->sdk, TRUE);
}

static BOOL open_owner(Owner *o) {
    if (o->attempted || o->revoked) return FALSE;
    o->attempted = TRUE;
    if (!lh_desktop_family(&o->server, &o->desktop)) return FALSE;
    PWSTR roaming = NULL;
    const HRESULT found = SHGetKnownFolderPath(&FOLDERID_RoamingAppData, KF_FLAG_DONT_VERIFY, NULL, &roaming);
    if (found != S_OK || !roaming || wcslen(roaming) + ARRAYSIZE(lhp_product) + 1 > MAX_PATH) {
        CoTaskMemFree(roaming);
        return FALSE;
    }
    const size_t n = wcslen(roaming);
    memcpy(o->base, roaming, n * sizeof(WCHAR));
    o->base[n] = L'\\';
    memcpy(o->base + n + 1, lhp_product, sizeof lhp_product);
    CoTaskMemFree(roaming);
    WCHAR path[MAX_PATH], expected[MAX_PATH];
    const DWORD cwd = GetCurrentDirectoryW(MAX_PATH, path);
    if (!cwd || cwd >= MAX_PATH || !path_for(o, Workspace, expected) || wcscmp(path, expected)) return FALSE;
    const DWORD home = GetEnvironmentVariableW(L"DSH_HOME", path, MAX_PATH);
    if (!home || home >= MAX_PATH || !path_for(o, Home, expected) || wcscmp(path, expected)) return FALSE;

    if (!pin(o, Root) || !pin(o, Marker)) return FALSE;
    /* Independent cross-process lease on a byte beyond the immutable marker.
     * No new file and no conflict with the desktop's read-only marker proof. */
    o->lock.Offset = 4096;
    o->locked = LockFileEx(o->held[Marker], LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                           0, 1, 0, &o->lock);
    if (!o->locked || BCryptGenRandom(NULL, (PUCHAR)&o->epoch, (ULONG)sizeof o->epoch,
                                       BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0 || !o->epoch) return FALSE;
    const LhNoteNativeAdmission admission = { o, o->epoch, alive, bound };
    if (lh_note_open(&admission, &o->carrier) != LH_NOTE_OK) return FALSE;
    for (int i = Data; i <= Home; ++i) if (!pin(o, i)) return FALSE;
    return alive(o, o->epoch);
}

static BOOL stop_owner(Owner *o) {
    o->revoked = TRUE;
    if (o->uncertain) return FALSE;
    o->uncertain = TRUE;
    if (lh_note_stop(&o->carrier) != LH_NOTE_OK) return FALSE;
    for (int i = Web; i >= Root; --i) {
        if (i == Marker && o->locked) {
            if (!UnlockFileEx(o->held[i], 0, 1, 0, &o->lock)) return FALSE;
            o->locked = FALSE;
        }
        if (o->held[i] && !CloseHandle(o->held[i])) return FALSE;
        o->held[i] = NULL;
    }
    if (o->server && !CloseHandle(o->server)) return FALSE;
    o->server = NULL;
    if (o->desktop && !CloseHandle(o->desktop)) return FALSE;
    o->desktop = NULL;
    o->uncertain = FALSE;
    return TRUE;
}

static void cleanup(void *context) {
    Owner *o = context;
    if (stop_owner(o)) {
        SecureZeroMemory(o, sizeof *o);
        HeapFree(GetProcessHeap(), 0, o);
    }
}

static BOOL ascii(napi_env env, napi_value value, char *text, size_t cap, size_t *length) {
    size_t n = 0;
    return napi_get_value_string_utf8(env, value, NULL, 0, &n) == napi_ok && n && n < cap &&
        napi_get_value_string_utf8(env, value, text, cap, length) == napi_ok && n == *length;
}

static napi_value owner_boolean(napi_env env, BOOL yes) {
    napi_value value;
    return napi_get_boolean(env, yes != FALSE, &value) == napi_ok ? value : NULL;
}

static napi_value invoke(napi_env env, napi_callback_info info) {
    napi_value args[4], value;
    void *context = NULL;
    size_t argc = ARRAYSIZE(args), n = 0;
    char op[16], name[LH_NAME + 1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, &context) != napi_ok || !context || !argc ||
        !ascii(env, args[0], op, sizeof op, &n) || strlen(op) != n) return owner_boolean(env, FALSE);
    Owner *o = context;
    if (o->thread != GetCurrentThreadId()) return owner_boolean(env, FALSE);
    if (argc == 1 && !strcmp(op, "start")) {
        if (open_owner(o)) return owner_boolean(env, TRUE);
        stop_owner(o);
        return owner_boolean(env, FALSE);
    }
    if (argc == 1 && !strcmp(op, "stop")) return owner_boolean(env, stop_owner(o));
    if (!alive(o, o->epoch) || !o->carrier) return owner_boolean(env, FALSE);
    const LhNoteNativeRequest request = { o, alive };
    if (argc == 1 && !strcmp(op, "live")) return owner_boolean(env, o->carrier->gate.phase != LhGateRevoked);
    if (argc == 1 && !strcmp(op, "settings")) {
        if (lh_note_check(o->carrier, &request) != LH_NOTE_OK) return owner_boolean(env, FALSE);
        for (int i = Data; i <= Web; ++i) {
            if (!pin(o, i)) {
                o->revoked = TRUE;
                return owner_boolean(env, FALSE);
            }
        }
        return owner_boolean(env, alive(o, o->epoch));
    }
    if (argc == 2 && !strcmp(op, "course") && ascii(env, args[1], name, sizeof name, &n)) {
        return owner_boolean(env, lh_note_create_course(o->carrier, &request, name, n) == LH_NOTE_OK);
    }
    if (argc == 3 && !strcmp(op, "publish") && ascii(env, args[1], name, sizeof name, &n)) {
        void *bytes = NULL;
        size_t size = 0;
        LhNoteMetadata note;
        if (napi_get_buffer_info(env, args[2], &bytes, &size) != napi_ok ||
            lh_note_publish(o->carrier, &request, name, n, bytes, size, &note) != LH_NOTE_OK) return owner_boolean(env, FALSE);
        o->publication = note;
        if (napi_create_object(env, &value) != napi_ok) return NULL;
        const char *keys[] = { "volume", "fileId", "sha256" };
        const char *fields[] = { note.identity.volume, note.identity.file_id, note.sha256 };
        for (size_t i = 0; i < ARRAYSIZE(keys); ++i) {
            napi_value field;
            if (napi_create_string_utf8(env, fields[i], NAPI_AUTO_LENGTH, &field) != napi_ok ||
                napi_set_named_property(env, value, keys[i], field) != napi_ok) return NULL;
        }
        napi_value length;
        if (napi_create_uint32(env, (uint32_t)note.size, &length) != napi_ok ||
            napi_set_named_property(env, value, "size", length) != napi_ok) return NULL;
        return value;
    }
    if (argc == 1 && !strcmp(op, "read")) {
        LhNoteReadback readback;
        const BOOL ok = lh_note_read(o->carrier, &request, &readback) == LH_NOTE_OK &&
            readback.note.size == o->publication.size &&
            !memcmp(&readback.note.identity, &o->publication.identity, sizeof readback.note.identity) &&
            !strcmp(readback.note.sha256, o->publication.sha256) &&
            napi_create_buffer_copy(env, readback.note.size, readback.bytes, NULL, &value) == napi_ok;
        SecureZeroMemory(&readback, sizeof readback);
        if (ok) return value;
    }
    return owner_boolean(env, FALSE);
}

NAPI_MODULE_INIT() {
    (void)exports;
    Owner *o = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof *o);
    if (!o) return NULL;
    o->thread = GetCurrentThreadId();
    if (napi_add_env_cleanup_hook(env, cleanup, o) != napi_ok) {
        HeapFree(GetProcessHeap(), 0, o);
        return NULL;
    }
    napi_value call;
    return napi_create_function(env, "lesson", NAPI_AUTO_LENGTH, invoke, o, &call) == napi_ok ? call : NULL;
}
