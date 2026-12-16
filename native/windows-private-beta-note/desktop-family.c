/* The product worker runs the same packaged node.exe as its direct parent.
 * Bind both parents before touching the profile. No caller-supplied PID,
 * pathname, class name, marker or command line selects the desktop owner. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <wchar.h>
#include <string.h>

typedef NTSTATUS (NTAPI *QueryInfo)(HANDLE, ULONG, PVOID, ULONG, PULONG);
typedef struct {
    NTSTATUS exit_status;
    PVOID peb;
    ULONG_PTR affinity;
    LONG priority;
    ULONG_PTR self, parent;
} ProcessInfo;
_Static_assert(sizeof(ProcessInfo) == 48, "x64 process layout");

static HANDLE parent_of(QueryInfo query, HANDLE child, const WCHAR *expected) {
    ProcessInfo info = { 0 };
    ULONG size = 0;
    if (query(child, 0, &info, (ULONG)sizeof info, &size) != 0 || size != sizeof info ||
        info.self != GetProcessId(child) || !info.parent || info.parent > MAXDWORD) return NULL;
    HANDLE parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)info.parent);
    if (!parent) return NULL;
    WCHAR actual[MAX_PATH];
    DWORD n = ARRAYSIZE(actual);
    FILETIME born, started, exit_time, kernel, user;
    if (QueryFullProcessImageNameW(parent, 0, actual, &n) && !wcscmp(actual, expected) &&
        GetProcessTimes(parent, &born, &exit_time, &kernel, &user) &&
        GetProcessTimes(child, &started, &exit_time, &kernel, &user) &&
        CompareFileTime(&born, &started) <= 0 && WaitForSingleObject(parent, 0) == WAIT_TIMEOUT) return parent;
    CloseHandle(parent);
    return NULL;
}

BOOL lh_desktop_family(HANDLE *server, HANDLE *desktop) {
    const WCHAR suffix[] = L"\\resources\\server\\dsh\\node.exe";
    const WCHAR executable[] = L"\\LearnHarnessDshPrivateBeta.exe";
    WCHAR image[MAX_PATH] = { 0 };
    const DWORD n = GetModuleFileNameW(NULL, image, ARRAYSIZE(image));
    if (n >= ARRAYSIZE(image) || n < ARRAYSIZE(suffix) ||
        wcscmp(image + n + 1 - ARRAYSIZE(suffix), suffix)) return FALSE;
    const size_t prefix = n + 1 - ARRAYSIZE(suffix);
    if (prefix + ARRAYSIZE(executable) > ARRAYSIZE(image)) return FALSE;
    HMODULE library = GetModuleHandleW(L"ntdll.dll");
    FARPROC address = library ? GetProcAddress(library, "NtQueryInformationProcess") : NULL;
    QueryInfo query;
    _Static_assert(sizeof query == sizeof address, "Windows x64 function pointer");
    if (!address) return FALSE;
    memcpy(&query, &address, sizeof query);
    *server = parent_of(query, GetCurrentProcess(), image);
    if (!*server) return FALSE;
    memcpy(image + prefix, executable, sizeof executable);
    *desktop = parent_of(query, *server, image);
    return *desktop != NULL;
}
