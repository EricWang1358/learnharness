"""Test infrastructure only; intentionally not a CLI or a UI/input driver.

Use exclusively from the reviewed single-job workflow on a disposable, isolated
Windows runner. The trusted scheduler (not local environment markers or this
module) authorizes that runner and pins the exact artifact. Never import this
into the shipped application, and never use it on somebody's workstation.
"""

import ctypes as c
import hashlib
import os
import re
import stat
import time
from pathlib import Path

D = c.c_uint32
B = c.c_int32
H = c.c_void_p
W = c.c_uint16
U = c.c_uint64
S = c.c_size_t
WP = c.c_size_t
LP = c.c_ssize_t


class BasicLimits(c.Structure):
    _fields_ = [("per_process", c.c_int64), ("per_job", c.c_int64), ("flags", D),
                ("min_working", S), ("max_working", S), ("processes", D),
                ("affinity", S), ("priority", D), ("scheduling", D)]


class IoCounters(c.Structure):
    _fields_ = [(name, U) for name in ("read", "write", "other", "read_bytes", "write_bytes", "other_bytes")]


class ExtendedLimits(c.Structure):
    _fields_ = [("basic", BasicLimits), ("io", IoCounters), ("process_memory", S),
                ("job_memory", S), ("peak_process", S), ("peak_job", S)]


class Accounting(c.Structure):
    _fields_ = [(name, c.c_int64) for name in ("user", "kernel", "period_user", "period_kernel")] + [
        (name, D) for name in ("faults", "total", "active", "terminated")]


class Startup(c.Structure):
    _fields_ = [("size", D), ("reserved", c.c_wchar_p), ("desktop", c.c_wchar_p), ("title", c.c_wchar_p)] + [
        (name, D) for name in ("x", "y", "width", "height", "x_chars", "y_chars", "fill", "flags")] + [
        ("show", W), ("reserved_size", W), ("reserved_bytes", H), ("stdin", H), ("stdout", H), ("stderr", H)]


class StartupEx(c.Structure):
    _fields_ = [("start", Startup), ("attributes", H)]


class SecurityAttributes(c.Structure):
    _fields_ = [("size", D), ("descriptor", H), ("inherit", B)]


class Proc(c.Structure):
    _fields_ = [("process", H), ("thread", H), ("pid", D), ("tid", D)]


class Stop(RuntimeError):
    """Only a fixed code; never pass an OS message, pathname, or raw window data."""


_READY = b"LH_DSH_PRODUCT/1 CLASSROOM_READY"
_CLOSED = b"LH_DSH_PRODUCT/1 OWNER_CLOSED"
_OBSERVER_LINES = (_READY, _CLOSED)
_MAX_OBSERVER_BYTES = 128
_INVALID_HANDLE = H(-1).value
_BROKEN_PIPE = 109


class StageTrace:
    """Strict bounded framing, not an application or PID authentication proof."""

    def __init__(self):
        self.total = 0
        self.count = 0
        self.eof = False
        self._tail = b""
        self._invalid = False

    def _refuse(self):
        self._invalid = True
        self._tail = b""
        raise Stop("STOP_PRODUCT_OBSERVER_PROTOCOL")

    def feed(self, chunk):
        if (self._invalid or self.eof or not isinstance(chunk, bytes) or not chunk
                or self.total + len(chunk) > _MAX_OBSERVER_BYTES or not chunk.isascii()):
            self._refuse()
        self.total += len(chunk)
        self._tail += chunk
        while b"\n" in self._tail:
            line, _, self._tail = self._tail.partition(b"\n")
            if line.endswith(b"\r"):
                line = line[:-1]  # Optional single CR only in this position.
            if self.count >= len(_OBSERVER_LINES) or line != _OBSERVER_LINES[self.count]:
                self._refuse()
            self.count += 1
        if self._tail:
            if self.count >= len(_OBSERVER_LINES):
                self._refuse()
            expected = _OBSERVER_LINES[self.count]
            if not expected.startswith(self._tail) and self._tail != expected + b"\r":
                self._refuse()

    def end(self):
        if self._invalid or self.eof or self._tail:
            self._refuse()
        self.eof = True

    def only_ready(self):
        return not self._invalid and not self.eof and self.count == 1 and not self._tail

    def require_transcript(self, expected_count):
        if self._invalid or not self.eof or expected_count not in (0, 2) or self.count != expected_count:
            raise Stop("STOP_PRODUCT_OBSERVER_INCOMPLETE")


class Win:
    def __init__(self):
        if os.name != "nt" or c.sizeof(H) != 8:
            raise Stop("STOP_WINDOWS_X64_REQUIRED")
        k = c.WinDLL("kernel32", use_last_error=True)
        u = c.WinDLL("user32", use_last_error=True)
        ptr = c.POINTER

        def bind(lib, name, result, *args):
            call = getattr(lib, name)
            call.restype, call.argtypes = result, args
            return call

        self.proc = bind(k, "GetCurrentProcess", H)
        self.pid = bind(k, "GetCurrentProcessId", D)
        self.tid = bind(k, "GetCurrentThreadId", D)
        self.machine = bind(k, "IsWow64Process2", B, H, ptr(W), ptr(W))
        self.proc_session = bind(k, "ProcessIdToSessionId", B, D, ptr(D))
        self.system_dir = bind(k, "GetWindowsDirectoryW", D, c.c_wchar_p, D)
        self.working_station = bind(u, "GetProcessWindowStation", H)
        self.thread_desktop = bind(u, "GetThreadDesktop", H, D)
        self.info = bind(u, "GetUserObjectInformationW", B, H, c.c_int32, H, D, ptr(D))
        self.foreground = bind(u, "GetForegroundWindow", H)
        self.window_pid = bind(u, "GetWindowThreadProcessId", D, H, ptr(D))
        self.visible = bind(u, "IsWindowVisible", B, H)
        self.ancestor = bind(u, "GetAncestor", H, H, D)
        self.close_window = bind(u, "PostMessageW", B, H, D, WP, LP)
        self.create_job = bind(k, "CreateJobObjectW", H, H, c.c_wchar_p)
        self.job_limits = bind(k, "SetInformationJobObject", B, H, c.c_int32, H, D)
        self.job_query = bind(k, "QueryInformationJobObject", B, H, c.c_int32, H, D, ptr(D))
        self.assign = bind(k, "AssignProcessToJobObject", B, H, H)
        self.in_job = bind(k, "IsProcessInJob", B, H, H, ptr(B))
        self.create = bind(k, "CreateProcessW", B, c.c_wchar_p, ptr(c.c_wchar), H, H, B, D, H,
                           c.c_wchar_p, ptr(Startup), ptr(Proc))
        self.resume = bind(k, "ResumeThread", D, H)
        self.wait = bind(k, "WaitForSingleObject", D, H, D)
        self.exit_code = bind(k, "GetExitCodeProcess", B, H, ptr(D))
        self.image_name = bind(k, "QueryFullProcessImageNameW", B, H, D, c.c_wchar_p, ptr(D))
        self.make_pipe = bind(k, "CreatePipe", B, ptr(H), ptr(H), ptr(SecurityAttributes), D)
        self.handle_flags = bind(k, "SetHandleInformation", B, H, D, D)
        self.open_file = bind(k, "CreateFileW", H, c.c_wchar_p, D, D, ptr(SecurityAttributes), D, D, H)
        self.init_attributes = bind(k, "InitializeProcThreadAttributeList", B, H, D, D, ptr(S))
        self.set_attribute = bind(k, "UpdateProcThreadAttribute", B, H, D, S, H, S, H, ptr(S))
        self.delete_attributes = bind(k, "DeleteProcThreadAttributeList", None, H)
        self.peek = bind(k, "PeekNamedPipe", B, H, H, D, ptr(D), ptr(D), ptr(D))
        self.read = bind(k, "ReadFile", B, H, H, D, ptr(D), H)
        self.kill_unassigned = bind(k, "TerminateProcess", B, H, D)
        self.close = bind(k, "CloseHandle", B, H)

    def session(self, pid):
        sess = D()
        if not self.proc_session(pid, c.byref(sess)) or sess.value == 0:
            raise Stop("STOP_NO_INTERACTIVE_SESSION")
        return sess.value

    def name_is(self, handle, expected):
        text, used = c.create_unicode_buffer(64), D()
        return bool(handle and self.info(handle, 2, text, c.sizeof(text), c.byref(used)) and text.value == expected)

    def assert_seat(self):
        process, native = W(), W()
        if not self.machine(self.proc(), c.byref(process), c.byref(native)) or process.value != 0 or native.value != 0x8664:
            raise Stop("STOP_WINDOWS_X64_REQUIRED")
        session = self.session(self.pid())
        desktop = self.thread_desktop(self.tid())
        accepts_input, used = B(), D()
        if (not self.name_is(self.working_station(), "WinSta0") or not self.name_is(desktop, "Default")
                or not self.info(desktop, 6, c.byref(accepts_input), c.sizeof(accepts_input), c.byref(used))
                or accepts_input.value != 1):
            raise Stop("STOP_NO_INTERACTIVE_DESKTOP")
        return session

    def clean_environment(self):
        win = c.create_unicode_buffer(1024)
        length = self.system_dir(win, len(win))
        if not 0 < length < len(win):
            raise Stop("STOP_RUNNER_PREREQUISITE")
        # No app/dev flags, account keys, proxy, GitHub token or NODE_OPTIONS.
        # Existing system profile values are not overrides: the application
        # verifies its independent native Known Folder and DACL on its own.
        values = {key: os.environ[key] for key in (
            "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP", "ProgramFiles", "ProgramData",
        ) if key in os.environ}
        values.update(SystemRoot=win.value, WINDIR=win.value)
        return c.create_unicode_buffer("\0".join(f"{k}={v}" for k, v in sorted(values.items(), key=lambda kv: kv[0].upper())) + "\0\0")


class _JobObserverPipe:
    """Private stdout of the known launch Job. The stream carries no writer PID."""

    def __init__(self, win):
        self.win = win
        self._reader = None
        self.trace = StageTrace()

    def start_suspended(self, exe, environment, child):
        win = self.win
        read, write, allocation = H(), H(), S()
        nul, attr = None, None
        initialized = False
        shared = SecurityAttributes(size=c.sizeof(SecurityAttributes), inherit=1)
        try:
            if not win.make_pipe(c.byref(read), c.byref(write), c.byref(shared), 512) or not read.value or not write.value:
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            # Never pass the reader, even if an outer process changes how it
            # spawns us. The attribute list is independently exact below.
            if not win.handle_flags(read, 1, 0):  # HANDLE_FLAG_INHERIT off.
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            nul = win.open_file(r"\\.\NUL", 0xC0000000, 3, c.byref(shared), 3, 0, None)
            if not nul or nul == _INVALID_HANDLE:
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            c.set_last_error(0)
            if (win.init_attributes(None, 1, 0, c.byref(allocation)) or c.get_last_error() != 122
                    or not 0 < allocation.value <= 16384):
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            attr = c.create_string_buffer(allocation.value)
            if not win.init_attributes(attr, 1, 0, c.byref(allocation)):
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            initialized = True
            handles = (H * 2)(write.value, nul)
            # PROC_THREAD_ATTRIBUTE_HANDLE_LIST; no job, process, other pipe
            # ends, or ambient stdio are in the child inheritance list.
            if not win.set_attribute(attr, 0, 0x00020002, handles, c.sizeof(handles), None, None):
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
            start = StartupEx()
            start.start.size = c.sizeof(start)
            start.start.flags = 0x100  # STARTF_USESTDHANDLES
            start.start.stdin, start.start.stderr, start.start.stdout = nul, nul, write.value
            start.attributes = c.cast(attr, H).value
            command = c.create_unicode_buffer(f'"{exe}"')
            # True here is required by this explicit list, never a fallback.
            # Suspended + detached console + Unicode env + EXTENDED_STARTUPINFO_PRESENT.
            if not win.create(str(exe), command, None, None, True, 0x4 | 0x8 | 0x400 | 0x80000,
                              environment, str(exe.parent), c.byref(start.start), c.byref(child)):
                raise Stop("STOP_OWNED_APP_LAUNCH")
            self._reader = read.value
        finally:
            if initialized:
                win.delete_attributes(attr)
            # Drop the supervisor's writer immediately; an EOF cannot be
            # inferred until the remaining copies of that end really close.
            ok = True
            for handle in (write.value, nul, read.value if self._reader is None else None):
                if handle and handle != _INVALID_HANDLE and not win.close(handle):
                    ok = False
            if not ok:
                self.close()
                raise Stop("STOP_PRODUCT_OBSERVER_BINDING")

    def poll(self):
        if self.trace.eof:
            return
        if not self._reader:
            raise Stop("STOP_PRODUCT_OBSERVER_BINDING")
        win, waiting = self.win, D()
        if not win.peek(self._reader, None, 0, None, c.byref(waiting), None):
            if c.get_last_error() == _BROKEN_PIPE:
                self.trace.end()
                return
            raise Stop("STOP_PRODUCT_OBSERVER_IO")
        if waiting.value == 0:
            return
        if waiting.value + self.trace.total > _MAX_OBSERVER_BYTES:
            self.trace._refuse()
        received = D()
        buffer = c.create_string_buffer(waiting.value)
        # One reader, never read more than the kernel already reports ready.
        if not win.read(self._reader, buffer, waiting.value, c.byref(received), None):
            # We observed queued bytes; a failed read is not evidence that
            # the expected stream was empty (especially for the negative).
            raise Stop("STOP_PRODUCT_OBSERVER_IO")
        if not 0 < received.value <= waiting.value:
            raise Stop("STOP_PRODUCT_OBSERVER_IO")
        self.trace.feed(buffer.raw[:received.value])

    def close(self):
        if self._reader:
            self.win.close(self._reader)
            self._reader = None


class OwnedProduct:
    """Owns only the child this test created and its unnamed, non-breakaway Job.

    The caller must have checked the current private runner/signed-off tree and
    the separate entire-tree manifest + native NTFS controls. No normal UI
    action is inferred from HWND ownership, and no input is injected here.
    """

    def __init__(self, package, expected_exe_sha256):
        # Additional consistency conditions for the intended workflow, not
        # remote attestation or a substitute for trusted scheduler approval.
        if (os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
                or os.environ.get("RUNNER_OS") != "Windows" or os.environ.get("RUNNER_ARCH") != "X64"):
            raise Stop("STOP_RUNNER_NOT_APPROVED")
        self._api = Win()
        self._session = self._api.assert_seat()
        self._ownership = Proc()
        self._job = None
        self._assign_done = False
        self._closed = False
        self._ready_observed = False
        self._close_requested = False
        self._observer = _JobObserverPipe(self._api)
        self._package = package
        self._expected = expected_exe_sha256

    def _reviewed_exe(self):
        if (not isinstance(self._package, str) or not re.match(r"^[A-Za-z]:\\", self._package)
                or not isinstance(self._expected, str) or not re.fullmatch(r"[a-f0-9]{64}", self._expected)):
            raise Stop("STOP_ARTIFACT_IDENTITY")
        try:
            root = Path(self._package)
            if str(root) != self._package or root == root.parent or root.resolve(strict=True) != root:
                raise Stop("STOP_ARTIFACT_IDENTITY")
            exe = root / "LearnHarnessDshPrivateBeta.exe"
            first = os.lstat(exe)
            if (not stat.S_ISREG(first.st_mode) or not first.st_ino or first.st_nlink != 1
                    or first.st_file_attributes & 0x400 or first.st_size <= 0 or first.st_size > 2 * 1024**3):
                raise Stop("STOP_ARTIFACT_IDENTITY")
            with exe.open("rb") as fd:
                def same_file():
                    now = os.fstat(fd.fileno())
                    return (first.st_dev, first.st_ino, first.st_size, first.st_mtime_ns, first.st_nlink) == (
                        now.st_dev, now.st_ino, now.st_size, now.st_mtime_ns, now.st_nlink)
                if not same_file() or hashlib.file_digest(fd, "sha256").hexdigest() != self._expected or not same_file():
                    raise Stop("STOP_ARTIFACT_IDENTITY")
            if not os.path.samestat(first, os.lstat(exe)) or exe.resolve(strict=True) != exe:
                raise Stop("STOP_ARTIFACT_IDENTITY")
            return exe
        except (OSError, UnicodeError, ValueError):
            raise Stop("STOP_ARTIFACT_IDENTITY") from None

    def __enter__(self):
        if self._job or self._closed:
            raise Stop("STOP_OWNED_JOB_REUSED")
        exe = self._reviewed_exe()
        win, child = self._api, self._ownership
        if win.assert_seat() != self._session:
            raise Stop("STOP_NO_INTERACTIVE_DESKTOP")
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
        self._job = win.create_job(None, None)
        try:
            if not self._job or not win.job_limits(self._job, 9, c.byref(limits), c.sizeof(limits)):
                raise Stop("STOP_OWNED_JOB_UNAVAILABLE")
            # The fixture attaches only the private stdout and NUL. There
            # is still no app launch argument, preload, or production flag.
            self._observer.start_suspended(exe, win.clean_environment(), child)
            observed = c.create_unicode_buffer(32768)
            limit = D(len(observed))
            if not win.image_name(child.process, 0, observed, c.byref(limit)) or Path(observed.value) != exe:
                raise Stop("STOP_ARTIFACT_IDENTITY")
            if not win.assign(self._job, child.process):
                raise Stop("STOP_OWNED_JOB_UNAVAILABLE")
            self._assign_done = True
            belongs = B()
            if (not win.in_job(child.process, self._job, c.byref(belongs)) or not belongs.value
                    or win.session(child.pid) != self._session or win.assert_seat() != self._session):
                raise Stop("STOP_OWNED_JOB_UNAVAILABLE")
            if win.resume(child.thread) != 1:
                raise Stop("STOP_OWNED_APP_LAUNCH")
            return self
        except BaseException:
            self._fallback_close()
            raise

    def _fallback_close(self):
        """Only this newly owned process or Job; emergency teardown is never a pass."""
        if self._closed:
            return
        self._closed = True
        self._observer.close()
        win, child = self._api, self._ownership
        if child.process and not self._assign_done and win.wait(child.process, 0) == 0x102:
            win.kill_unassigned(child.process, 2)
        if self._job:
            win.close(self._job)
        if child.thread:
            win.close(child.thread)
        if child.process:
            win.wait(child.process, 2000)
            win.close(child.process)

    def __exit__(self, *_exception):
        self._fallback_close()

    def assert_focused_product_window(self, hwnd):
        """Call before every externally driven UI action, never force focus."""
        win, child = self._api, self._ownership
        pid = D()
        if (not isinstance(hwnd, int) or hwnd <= 0 or self._closed or not self._assign_done
                or win.wait(child.process, 0) != 0x102 or win.assert_seat() != self._session
                or win.foreground() != hwnd or win.ancestor(hwnd, 2) != hwnd or not win.visible(hwnd)
                or not win.window_pid(hwnd, c.byref(pid)) or pid.value != child.pid
                or win.session(pid.value) != self._session or win.foreground() != hwnd):
            raise Stop("STOP_NO_OWNED_FOCUSED_WINDOW")
        # Keep HWND and PID private. This is a precondition, not document proof.

    def wait_classroom_ready(self):
        """Return a fixed observation, not HWND/frame proof or PID attribution."""
        if self._closed or not self._assign_done or self._ready_observed:
            raise Stop("STOP_PRODUCT_READY_UNPROVED")
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            self._observer.poll()
            trace = self._observer.trace
            if trace.eof or trace.count > 1 or self._api.wait(self._ownership.process, 0) != 0x102:
                break
            if trace.only_ready():
                self._ready_observed = True
                return "OWNED_JOB_PIPE_CLASSROOM_READY"
            time.sleep(0.025)
        raise Stop("STOP_PRODUCT_READY_UNPROVED")

    def ask_normal_close(self, hwnd):
        self._observer.poll()
        if not self._ready_observed or self._close_requested or not self._observer.trace.only_ready():
            raise Stop("STOP_OWNED_CLOSE_FAILED")
        self.assert_focused_product_window(hwnd)
        if not self._api.close_window(hwnd, 0x0010, 0, 0):  # WM_CLOSE to this specific owned window.
            raise Stop("STOP_OWNED_CLOSE_FAILED")
        self._close_requested = True

    def assert_empty_after_exit(self, expected_exit):
        if (self._closed or not self._assign_done or expected_exit not in (0, 2)
                or (expected_exit == 0 and not (self._ready_observed and self._close_requested))):
            raise Stop("STOP_OWNED_CLEANUP_UNPROVED")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            self._observer.poll()
            waiting = self._api.wait(self._ownership.process, 0)
            if waiting == 0:
                break
            if waiting != 0x102:
                raise Stop("STOP_OWNED_CLEANUP_UNPROVED")
            time.sleep(0.025)
        else:
            raise Stop("STOP_OWNED_CLEANUP_UNPROVED")
        code = D()
        if not self._api.exit_code(self._ownership.process, c.byref(code)) or code.value != expected_exit:
            raise Stop("STOP_UNEXPECTED_EXIT")
        limit = time.monotonic() + 3
        while time.monotonic() < limit:
            self._observer.poll()
            accounting = Accounting()
            if not self._api.job_query(self._job, 1, c.byref(accounting), c.sizeof(accounting), None):
                raise Stop("STOP_OWNED_CLEANUP_UNPROVED")
            if accounting.active == 0 and self._observer.trace.eof:
                self._observer.trace.require_transcript(2 if expected_exit == 0 else 0)
                return
            time.sleep(0.05)
        raise Stop("STOP_OWNED_CLEANUP_UNPROVED")
