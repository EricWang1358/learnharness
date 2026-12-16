/* Test TU only. Never package or link this file in a product build.
 * Substitute only the external process family and the Roaming selector.
 * Every access, lock, ACL, NTFS, identity and carrier call stays real. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <wchar.h>

static HRESULT isolated_folder(REFKNOWNFOLDERID folder, DWORD flags, HANDLE token, PWSTR *out) {
    (void)folder;
    if (flags != KF_FLAG_DONT_VERIFY || token) return E_INVALIDARG;
    WCHAR temp[MAX_PATH], cwd[MAX_PATH];
    DWORD n = GetTempPathW(MAX_PATH, temp);
    DWORD length = GetCurrentDirectoryW(MAX_PATH, cwd);
    const WCHAR suffix[] = L"\\LearnHarness DSH Private Beta\\data\\dsh\\workspace";
    if (!n || n >= MAX_PATH || length >= MAX_PATH || length < n + ARRAYSIZE(suffix) ||
        _wcsnicmp(cwd, temp, n) || wcsncmp(cwd + n, L"lh-dsh-ntfs-", 12)) return E_FAIL;
    WCHAR *tail = wcschr(cwd + n, L'\\');
    if (!tail || wcscmp(tail, suffix)) return E_FAIL;
    *tail = 0;
    const size_t bytes = (wcslen(cwd) + 1) * sizeof(WCHAR);
    *out = CoTaskMemAlloc(bytes);
    if (!*out) return E_OUTOFMEMORY;
    memcpy(*out, cwd, bytes);
    return S_OK;
}

BOOL lh_desktop_family(HANDLE *server, HANDLE *desktop) {
    *server = OpenProcess(SYNCHRONIZE, FALSE, GetCurrentProcessId());
    *desktop = OpenProcess(SYNCHRONIZE, FALSE, GetCurrentProcessId());
    return *server && *desktop;
}
#define SHGetKnownFolderPath isolated_folder
#include "../../../native/windows-private-beta-note/product-owner.c"
