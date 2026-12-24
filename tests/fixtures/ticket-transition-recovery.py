"""Real extracted helper, local subprocess death (os._exit), no live board/network."""
import contextlib
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(sys.argv.pop(1))
sys.path.insert(0, str(SCRIPTS))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("transition", SCRIPTS / "ticket-transition.py")
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
BEFORE = "# Fixture\r\nOwner: test\r\nStatus: testing\r\nImplementation Owner: dev\r\nActionability: waiting\r\n"

@contextlib.contextmanager
def locked(root):
    with (root / "shared-context/.ticket-board.lock").open("a+") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield


def paths(root):
    return root / "work/testing/0001-fixture.md", root / "work/in-progress/0001-fixture.md"


def transition(root, same=False):
    return helper.transition_locked(root, ticket="0001", operation="assign" if same else "move",
                                    to_lane=None if same else "in-progress", owner="lead" if same else "dev-2")


def worker():
    root, operation, behavior, stop = Path(sys.argv[2]), sys.argv[3], sys.argv[4], int(sys.argv[5])
    count = 0
    def boundary(name):
        nonlocal count
        count += 1
        print(name, flush=True)
        if count == stop:
            if behavior == "crash": os._exit(77)
            raise OSError("injected persistence fault")
    helper.persistence_boundary = boundary
    with locked(root):
        if operation == "recover": helper.reconcile_locked(root)
        else: transition(root, operation == "same")
    return 0


class Recovery(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="transition-matrix-")
        self.root = Path(self.tmp.name)
        self.reset()

    def tearDown(self):
        self.tmp.cleanup()

    def reset(self):
        for path in self.root.iterdir():
            if path.is_dir() and not path.is_symlink(): shutil.rmtree(path)
            else: path.unlink()
        for lane in helper.LANES: (self.root / "work" / lane).mkdir(parents=True)
        (self.root / "shared-context").mkdir()
        source, _ = paths(self.root)
        source.write_bytes(BEFORE.encode())
        source.chmod(0o640)

    def run_worker(self, operation="move", behavior="crash", stop=0):
        return subprocess.run([sys.executable, "-B", __file__, str(SCRIPTS), "--worker", str(self.root),
                               operation, behavior, str(stop)], text=True, capture_output=True, timeout=5)

    def reconcile(self):
        with locked(self.root): return helper.reconcile_locked(self.root)

    def assert_original(self):
        source, target = paths(self.root)
        self.assertEqual(source.read_bytes(), BEFORE.encode())
        self.assertEqual(source.stat().st_mode & 0o777, 0o640)
        self.assertFalse(target.exists())
        self.assertFalse((self.root / "shared-context" / helper.JOURNAL).exists())

    def assert_consistent(self, expected_after=None):
        tickets = [p for lane in helper.LANES for p in (self.root / "work" / lane).glob("*.md")]
        self.assertEqual(len(tickets), 1)
        content = tickets[0].read_bytes().decode()
        self.assertEqual(helper.field(content, "Status"), tickets[0].parent.name)
        if expected_after is not None: self.assertIn(content, (BEFORE, expected_after))
        self.assertFalse((self.root / "shared-context" / helper.JOURNAL).exists())
        self.assertFalse(self.reconcile()["recovered"])

    def test_crash_and_exception_at_every_forward_persistence_boundary(self):
        for operation in ("move", "same"):
            baseline = self.run_worker(operation)
            self.assertEqual(baseline.returncode, 0, baseline.stderr)
            events = baseline.stdout.splitlines()
            source, target = paths(self.root)
            after = (source if operation == "same" else target).read_bytes().decode()
            self.assertIn("journal-unlink", events)
            self.assertGreaterEqual(events.count("file-fsync"), 2)
            commit = events.index("journal-unlink") + 1
            for behavior in ("crash", "exception"):
                for stop, event in enumerate(events, 1):
                    with self.subTest(operation=operation, behavior=behavior, stop=stop, event=event):
                        self.reset()
                        result = self.run_worker(operation, behavior, stop)
                        self.assertEqual(result.returncode, 77 if behavior == "crash" else 1, result.stderr)
                        if behavior == "exception": self.assert_consistent(after)
                        self.reconcile()
                        self.assert_consistent(after)
                        if stop < commit: self.assert_original()
            print("PERSISTENCE_MATRIX", operation, len(events), "boundaries x crash/exception", flush=True)
            self.reset()

    def pending(self, after_rename=True):
        trace = self.run_worker()
        events = trace.stdout.splitlines()
        # Crash directly after replacing ticket bytes, or directly after lane rename.
        stop = events.index("lane-rename") + 1 if after_rename else [i+1 for i,e in enumerate(events) if e == "file-replace"][1]
        self.reset()
        self.assertEqual(self.run_worker(stop=stop).returncode, 77)
        self.assertTrue((self.root / "shared-context" / helper.JOURNAL).is_file())

    def test_recovery_is_idempotent_at_every_recovery_persistence_boundary(self):
        for after_rename in (False, True):
            self.pending(after_rename)
            baseline = self.run_worker("recover")
            self.assertEqual(baseline.returncode, 0, baseline.stderr)
            events = baseline.stdout.splitlines()
            for behavior in ("crash", "exception"):
                for stop, event in enumerate(events, 1):
                    with self.subTest(after_rename=after_rename, behavior=behavior, stop=stop, event=event):
                        self.reset()
                        self.pending(after_rename)
                        result = self.run_worker("recover", behavior, stop)
                        self.assertEqual(result.returncode, 77 if behavior == "crash" else 1, result.stderr)
                        self.reconcile()
                        self.assert_original()
            print("PERSISTENCE_MATRIX recovery", after_rename, len(events), "boundaries x crash/exception", flush=True)
            self.reset()

    def test_real_persistence_syscalls_fail_before_each_effect(self):
        calls = [(helper.os, "replace"), (helper.os, "fsync"), (helper.os, "fchmod"),
                 (helper.os, "unlink"), (helper.tempfile, "mkstemp")]
        originals = [(obj, name, getattr(obj, name)) for obj, name in calls]
        def exercise(stop):
            events = []
            def wrapped(name, original):
                def invoke(*args, **kwargs):
                    events.append(name)
                    if len(events) == stop: raise OSError("injected syscall failure: " + name)
                    return original(*args, **kwargs)
                return invoke
            with locked(self.root), contextlib.ExitStack() as stack:
                for obj, name, original in originals:
                    stack.enter_context(patch.object(obj, name, side_effect=wrapped(name, original)))
                if stop:
                    with self.assertRaises(OSError): transition(self.root)
                else: transition(self.root)
            return events
        events = exercise(0)
        after = paths(self.root)[1].read_bytes().decode()
        for stop, name in enumerate(events, 1):
            with self.subTest(stop=stop, syscall=name):
                self.reset()
                exercise(stop)
                self.assert_consistent(after)
        print("SYSCALL_MATRIX", len(events), "pre-effect failures", flush=True)

    def test_original_qa_fault_rolls_back_without_requiring_another_read(self):
        source, _ = paths(self.root)
        original = helper.os.replace
        def fail_lane_rename(src, dst):
            if Path(src) == source: raise OSError("original independent QA failure")
            return original(src, dst)
        with locked(self.root), patch.object(helper.os, "replace", side_effect=fail_lane_rename):
            with self.assertRaises(OSError): transition(self.root)
        self.assert_original()

    def test_persistent_storage_failure_blocks_recovery_and_preserves_journal(self):
        self.pending(False)
        journal = self.root / "shared-context" / helper.JOURNAL
        record = journal.read_bytes()
        with patch.object(helper.os, "replace", side_effect=OSError("storage unavailable")):
            with self.assertRaises(OSError): self.reconcile()
        self.assertEqual(journal.read_bytes(), record)
        self.reconcile()
        self.assert_original()

    def test_recovery_conflict_never_overwrites_intervening_changes(self):
        self.pending(False)
        source, _ = paths(self.root)
        changed = source.read_bytes() + b"External edit\n"
        source.write_bytes(changed)
        with self.assertRaisesRegex(ValueError, "conflicts"): self.reconcile()
        self.assertEqual(source.read_bytes(), changed)
        self.assertTrue((self.root / "shared-context" / helper.JOURNAL).exists())

    def test_corrupt_journal_and_path_or_ticket_symlink_fail_closed(self):
        for kind in ("json", "traversal", "journal-link", "ticket-link", "duplicate", "metadata", "missing"):
            with self.subTest(kind=kind):
                self.reset()
                self.pending(False)
                source, _ = paths(self.root)
                journal = self.root / "shared-context" / helper.JOURNAL
                if kind == "json": journal.write_text("{")
                if kind in {"traversal", "metadata"}:
                    record = json.loads(journal.read_bytes())
                    record["source" if kind == "traversal" else "before"] = "../../outside" if kind == "traversal" else "Status: done\n"
                    journal.write_text(json.dumps(record))
                if kind == "journal-link":
                    other = journal.with_name("saved")
                    journal.rename(other); journal.symlink_to(other)
                if kind == "ticket-link":
                    other = source.with_name("saved")
                    source.rename(other); source.symlink_to(other)
                if kind == "duplicate": (source.parent / "0001-duplicate.md").write_bytes(BEFORE.encode())
                if kind == "missing": source.unlink()
                with self.assertRaises(ValueError): self.reconcile()
                self.assertTrue(journal.exists())

    def test_transition_recovers_before_resolution_revision_and_wip_read(self):
        self.pending(False)
        import hashlib
        with locked(self.root):
            result = helper.transition_locked(self.root, ticket="0001", operation="assign", owner="lead",
                expected_revision=hashlib.sha256(BEFORE.encode()).hexdigest())
        self.assertEqual(result["to"], str(paths(self.root)[0]))
        self.assertEqual(helper.field(result["content"], "Status"), "testing")

    def test_standalone_reconcile_waits_for_same_physical_board_lock(self):
        self.pending(False)
        with locked(self.root):
            child = subprocess.Popen([sys.executable, "-B", str(SCRIPTS / "ticket-transition.py"),
                                      "--root", str(self.root), "--reconcile", "--json"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                with self.assertRaises(subprocess.TimeoutExpired): child.communicate(timeout=0.2)
            finally:
                # Release lock before collecting result; no independent root-level lock.
                pass
        stdout, stderr = child.communicate(timeout=3)
        self.assertEqual(child.returncode, 0, stderr)
        self.assertTrue(json.loads(stdout)["recovered"])
        self.assert_original()
        self.assertFalse((self.root / ".ticket-board.lock").exists())

    def test_locked_cli_does_not_recursively_acquire_lock(self):
        self.pending(False)
        with locked(self.root):
            result = subprocess.run([sys.executable, "-B", str(SCRIPTS / "ticket-transition.py"),
                                     "--root", str(self.root), "--reconcile-locked", "--json"], capture_output=True, timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)["recovered"])
        self.assert_original()

if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--worker": raise SystemExit(worker())
    unittest.main(verbosity=2)
