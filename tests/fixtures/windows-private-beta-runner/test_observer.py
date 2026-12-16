"""Offline parser and fake Win32-call fixtures. These never launch an app."""

import ctypes as c
import unittest
from pathlib import PureWindowsPath
from types import SimpleNamespace
from unittest.mock import patch

from native_supervisor import (
    Accounting, D, H, OwnedProduct, Proc, SecurityAttributes, StageTrace, StartupEx,
    Stop, _JobObserverPipe,
)

READY = b"LH_DSH_PRODUCT/1 CLASSROOM_READY"
CLOSED = b"LH_DSH_PRODUCT/1 OWNER_CLOSED"


class TestFraming(unittest.TestCase):
    def test_byte_fragmented_ascii_and_single_optional_cr(self):
        trace = StageTrace()
        for byte in READY + b"\r\n":
            trace.feed(bytes((byte,)))
        self.assertTrue(trace.only_ready())
        for byte in CLOSED + b"\n":
            trace.feed(bytes((byte,)))
        trace.end()
        trace.require_transcript(2)
        self.assertFalse(trace.only_ready())

    def test_partial_next_stage_is_not_a_clean_ready_witness(self):
        trace = StageTrace()
        trace.feed(READY + b"\n" + CLOSED[:5])
        self.assertFalse(trace.only_ready())
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_PROTOCOL$"):
            trace.end()

    def test_early_eof_and_absence_are_not_positive_evidence(self):
        for data in (b"", READY + b"\n"):
            with self.subTest(state=bool(data)):
                trace = StageTrace()
                if data:
                    trace.feed(data)
                trace.end()
                with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_INCOMPLETE$"):
                    trace.require_transcript(2)
        trace = StageTrace()
        trace.end()
        trace.require_transcript(0)

    def test_positive_records_do_not_prove_the_missing_runtime_negative(self):
        trace = StageTrace()
        trace.feed(READY + b"\n" + CLOSED + b"\n")
        trace.end()
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_INCOMPLETE$"):
            trace.require_transcript(0)

    def test_reorder_duplicate_noise_overflow_control_bytes_and_raw_utf8_refuse(self):
        for sample in (CLOSED + b"\n", READY + b"\n" + READY + b"\n", READY + b"\n" + CLOSED + b"\nlog\n",
                       b"debug ignored?\n" + READY + b"\n", READY + b"\r\r\n", READY + b"\x00\n",
                       READY + b"\n" + b"\xff", b"x" * 129):
            trace = StageTrace()
            with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_PROTOCOL$"):
                trace.feed(sample)
            with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_INCOMPLETE$"):
                trace.require_transcript(2)

    def test_data_after_clean_eof_refuses(self):
        trace = StageTrace()
        trace.end()
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_PROTOCOL$"):
            trace.feed(READY + b"\n")


class FakeWin:
    """In-memory argument recorder, explicitly not Windows handle evidence."""

    def __init__(self, allow_private_reader=True):
        self.allow_private_reader = allow_private_reader
        self.closed = []
        self.inherited = None
        self.start_flags = None
        self.stdio = None
        self.attrs = False

    def make_pipe(self, reader, writer, _attributes, _size):
        c.cast(reader, c.POINTER(H))[0] = 70
        c.cast(writer, c.POINTER(H))[0] = 71
        return True

    def handle_flags(self, handle, mask, flags):
        if handle.value != 70 or mask != 1 or flags != 0:
            raise AssertionError("the pipe reader was not explicitly noninheritable")
        return self.allow_private_reader

    def open_file(self, name, *_args):
        if name != r"\\.\NUL":
            raise AssertionError("only the explicit null device is allowed")
        return 72

    def init_attributes(self, memory, count, flags, size):
        if count != 1 or flags != 0:
            raise AssertionError("attribute list must be single and explicit")
        if memory is None:
            c.cast(size, c.POINTER(c.c_size_t))[0] = 128
            return False
        self.attrs = True
        return True

    def set_attribute(self, _list, flag, kind, handles, length, *_end):
        if (flag, kind, length) != (0, 0x00020002, 2 * c.sizeof(H)):
            raise AssertionError("expected a bounded handle list, not general inheritance")
        self.inherited = tuple(handles)
        return True

    def delete_attributes(self, _ptr):
        self.attrs = False

    def create(self, _exe, _command, _process, _thread, inherit, flags, _env, _cwd, startup, _child):
        if not self.attrs or not inherit:
            raise AssertionError("expected scoped handle inheritance")
        self.start_flags = flags
        extended = c.cast(startup, c.POINTER(StartupEx)).contents
        self.stdio = (extended.start.stdin, extended.start.stdout, extended.start.stderr)
        return True

    def close(self, handle):
        self.closed.append(handle)
        return True


class TestFakePipeBinding(unittest.TestCase):
    def test_explicit_child_handles_and_immediate_parent_writer_close(self):
        win = FakeWin()
        pipe = _JobObserverPipe(win)
        with patch.object(c, "set_last_error", create=True), patch.object(c, "get_last_error", return_value=122, create=True):
            pipe.start_suspended(PureWindowsPath(r"C:\qa\LearnHarnessDshPrivateBeta.exe"), None, Proc())
        self.assertEqual(c.sizeof(StartupEx), 112)
        self.assertEqual(c.sizeof(SecurityAttributes), 24)
        self.assertEqual(win.inherited, (71, 72))
        self.assertEqual(win.stdio, (72, 71, 72))
        self.assertEqual(win.start_flags, 0x8040C)
        self.assertFalse(win.attrs)
        self.assertEqual(win.closed, [71, 72])
        pipe.close()
        self.assertEqual(win.closed, [71, 72, 70])

    def test_refuses_if_reader_cannot_be_noninheritable_no_process_attempt(self):
        win = FakeWin(allow_private_reader=False)
        pipe = _JobObserverPipe(win)
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_BINDING$"):
            pipe.start_suspended(PureWindowsPath(r"C:\qa\LearnHarnessDshPrivateBeta.exe"), None, Proc())
        self.assertIsNone(win.start_flags)
        self.assertEqual(win.closed, [71, 70])

    def test_pending_bytes_then_failed_read_are_not_negative_eof(self):
        def peek(_reader, _buffer, _size, _received, pending, _tail):
            c.cast(pending, c.POINTER(D))[0] = 1
            return True
        pipe = _JobObserverPipe(SimpleNamespace(peek=peek, read=lambda *_: False))
        pipe._reader = 70
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_IO$"):
            pipe.poll()
        self.assertFalse(pipe.trace.eof)


class TestReadyObservation(unittest.TestCase):
    @staticmethod
    def owned(trace, waiting=0x102):
        # Deliberate fake for phase handling only. No OS/Window initialized.
        owner = OwnedProduct.__new__(OwnedProduct)
        owner._closed = False
        owner._assign_done = True
        owner._ready_observed = False
        owner._observer = SimpleNamespace(trace=trace, poll=lambda: None)
        owner._api = SimpleNamespace(wait=lambda *_: waiting)
        owner._ownership = Proc()
        return owner

    def test_returns_only_job_scoped_observation_and_not_a_second_ready(self):
        trace = StageTrace()
        trace.feed(READY + b"\n")
        owner = self.owned(trace)
        self.assertEqual(owner.wait_classroom_ready(), "OWNED_JOB_PIPE_CLASSROOM_READY")
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_READY_UNPROVED$"):
            owner.wait_classroom_ready()

    def test_eof_process_exit_extra_stage_and_timeout_refuse(self):
        eof = StageTrace()
        eof.end()
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_READY_UNPROVED$"):
            self.owned(eof).wait_classroom_ready()
        full = StageTrace()
        full.feed(READY + b"\n" + CLOSED + b"\n")
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_READY_UNPROVED$"):
            self.owned(full).wait_classroom_ready()
        ready = StageTrace()
        ready.feed(READY + b"\n")
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_READY_UNPROVED$"):
            self.owned(ready, waiting=0).wait_classroom_ready()
        with patch("native_supervisor.time.monotonic", side_effect=[0, 61]):
            with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_READY_UNPROVED$"):
                self.owned(StageTrace()).wait_classroom_ready()


class TestTerminalObservation(unittest.TestCase):
    @staticmethod
    def owned(trace, status, active):
        owner = TestReadyObservation.owned(trace, waiting=0)
        owner._job = 91
        owner._ready_observed = owner._close_requested = status == 0

        def code(_process, output):
            c.cast(output, c.POINTER(D))[0] = status
            return True

        def accounting(job, kind, output, length, _size):
            if job != 91 or kind != 1 or length != c.sizeof(Accounting):
                raise AssertionError("expected the original own Job's basic accounting")
            c.cast(output, c.POINTER(Accounting)).contents.active = active
            return True

        owner._api.exit_code = code
        owner._api.job_query = accounting
        return owner

    def test_full_transcript_requires_an_independently_empty_owned_job(self):
        trace = StageTrace()
        trace.feed(READY + b"\n" + CLOSED + b"\n")
        trace.end()
        self.owned(trace, status=0, active=0).assert_empty_after_exit(0)
        with (patch("native_supervisor.time.monotonic", side_effect=[0, 0, 0, 0, 4]),
              patch("native_supervisor.time.sleep")):
            with self.assertRaisesRegex(Stop, "^STOP_OWNED_CLEANUP_UNPROVED$"):
                self.owned(trace, status=0, active=1).assert_empty_after_exit(0)

    def test_missing_runtime_requires_its_failure_code_and_no_stage_record(self):
        empty = StageTrace()
        empty.end()
        self.owned(empty, status=2, active=0).assert_empty_after_exit(2)
        first = StageTrace()
        first.feed(READY + b"\n")
        first.end()
        with self.assertRaisesRegex(Stop, "^STOP_PRODUCT_OBSERVER_INCOMPLETE$"):
            self.owned(first, status=2, active=0).assert_empty_after_exit(2)


if __name__ == "__main__":
    unittest.main()
