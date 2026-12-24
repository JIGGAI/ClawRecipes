"""Additional offline admission/receipt regressions; independent QA fixture stays intact."""
import importlib.util
import os
import sys
import threading
import fcntl
import subprocess
from pathlib import Path
from unittest.mock import patch

# Reuse fixture setup and its audit hook, not a copied/relaxed independent test.
spec = importlib.util.spec_from_file_location("baseline_pipeline", Path(__file__).with_name("pipeline-corrections.py"))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
ROOT, sync, merge, evidence = base.ROOT, base.sync, base.merge, base.evidence
HEAD, COMMIT, LATER, URL = base.HEAD, base.COMMIT, base.LATER, base.URL


class RevisionBoundaries(base.Pipeline):
    def withdraw(self, path=None):
        path = path or self.ticket
        with evidence.board_lock(ROOT):
            path.write_text(path.read_text() + "- 2026-12-23 23:59 UTC — Lead Review: FAIL withdrawn\n")

    def assert_locked(self):
        with (ROOT / "shared-context/.ticket-board.lock").open("a+") as other:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_withdrawal_after_gh_read_prevents_all_consumers(self):
        def observed(url):
            self.withdraw()
            return base.pr("MERGED"), True
        with patch.object(sync, "run_gh", side_effect=observed), patch.object(sync, "sync_ready_alert") as alert, \
             patch.object(sync, "ensure_deployment") as deploy, patch.object(sync, "notify_merge") as notify:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                sync.process_ticket(ROOT, self.ticket, self.state, {"human"}, set(), None)
        alert.assert_not_called(); deploy.assert_not_called(); notify.assert_not_called()

    def test_withdrawal_before_deploy_prevents_deploy_and_email(self):
        def ready(*args):
            self.withdraw()
            return "NOT_READY"
        with patch.object(sync, "sync_ready_alert", side_effect=ready), \
             patch.object(sync, "ensure_deployment") as deploy, patch.object(sync, "notify_merge") as notify:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                self.process(base.pr("MERGED"))
        deploy.assert_not_called(); notify.assert_not_called()

    def test_withdrawal_after_deploy_prevents_email_and_done(self):
        def deployed(*args):
            self.withdraw()
            return None, "deployment not required for this repository"
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", side_effect=deployed), \
             patch.object(sync, "notify_merge") as notify, patch.object(sync, "transition") as move:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                self.process(base.pr("MERGED"))
        notify.assert_not_called(); move.assert_not_called()
        self.assertFalse(list(self.state.glob("*.json")))

    def test_withdrawal_after_email_prevents_done(self):
        def notified(*args):
            self.withdraw()
            return "SENT"
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", return_value=(None, "deployment not required for this repository")), \
             patch.object(sync, "notify_merge", side_effect=notified), patch.object(sync, "transition") as move:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                self.process(base.pr("MERGED"))
        move.assert_not_called()

    def test_actual_transition_passes_snapshot_revision_without_cli(self):
        original = base.load("ticket-transition")
        real = original.transition_locked
        revisions = []
        def observed(*args, **kwargs):
            self.assert_locked()
            revisions.append(kwargs.get("expected_revision"))
            return real(*args, **kwargs)
        original.transition_locked = observed
        with evidence.ticket_evidence(ROOT, self.ticket) as snapshot, \
             patch.object(importlib.util, "module_from_spec", return_value=original), \
             patch.object(importlib.machinery.SourceFileLoader, "exec_module"), \
             patch.object(sync.subprocess, "run", side_effect=AssertionError("no locking CLI")):
            expected = snapshot.revision(self.ticket)
            sync.transition(ROOT, self.ticket, "done", "lead", "fixture completion")
        self.assertEqual(revisions, [expected])
        self.assertFalse(self.ticket.exists())
        self.assertTrue((ROOT / "work/done" / self.ticket.name).exists())
        self.assertNotIn("DEV_TEAM_SYNC_CLOSEOUT", os.environ)

    def test_full_code_closeout_uses_real_inprocess_transition(self):
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", return_value=(None, "deployment not required for this repository")), \
             patch.object(sync, "notify_merge", return_value="ALREADY_SENT"), \
             patch.object(sync.subprocess, "run", side_effect=AssertionError("no transition CLI")):
            self.assertIn("DONE", self.process(base.pr("MERGED")))
        done = ROOT / "work/done" / self.ticket.name
        self.assertFalse(self.ticket.exists())
        self.assertIn("Status: done", done.read_text())
        self.assertIn("merge email already_sent", done.read_text())
        self.assertTrue((self.state / (self.ticket.name + ".json")).exists())

    def test_pending_handler_cannot_readmit_a_withdrawn_revision(self):
        self.fixture.write_text(base.json.dumps(base.pr("MERGED")))
        def staged(*args):
            self.withdraw()
            raise sync.AdapterStaged("JIGGAI/albert-cloud")
        with patch.object(sys, "argv", ["sync", "--root", str(ROOT), "--pr-json-file", str(self.fixture)]), \
             patch.dict(os.environ, {"DEV_TEAM_MERGE_AUTHORS": "human"}), \
             patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", side_effect=staged), patch.object(sync, "transition") as move:
            self.assertEqual(sync.main(), 1)
        move.assert_not_called()
        self.assertIn("Lead Review: FAIL", self.ticket.read_text())

    def test_stale_revision_never_enters_real_transition(self):
        before = self.ticket.read_bytes()
        with evidence.ticket_evidence(ROOT, self.ticket):
            self.withdraw()
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                sync.transition(ROOT, self.ticket, "done", "lead", "must not append")
        self.assertTrue(self.ticket.read_bytes().startswith(before))
        self.assertNotIn("must not append", self.ticket.read_text())
        self.assertFalse((ROOT / "work/done" / self.ticket.name).exists())

    def test_withdrawal_after_precheck_is_rejected_at_actual_email_boundary(self):
        real = sync.notify_merge
        def late_withdrawal(*args, **kwargs):
            self.withdraw()
            return real(*args, **kwargs)
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", return_value=(None, "deployment not required for this repository")), \
             patch.object(sync, "notify_merge", side_effect=late_withdrawal), \
             patch.object(sync.subprocess, "run") as transport, patch.object(sync, "transition") as move:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                self.process(base.pr("MERGED"))
        transport.assert_not_called(); move.assert_not_called()

    def test_boundary_releases_lock_and_snapshot_on_transport_error(self):
        with evidence.ticket_evidence(ROOT, self.ticket), \
             patch.object(sync.subprocess, "run", side_effect=OSError("fixture transport failure")):
            with self.assertRaises(OSError):
                sync.notify_merge(ROOT, self.ticket, URL, COMMIT, "human", "fixture", {}, None)
        with (ROOT / "shared-context/.ticket-board.lock").open("a+") as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.withdraw()
        with evidence.ticket_evidence(ROOT, self.ticket):
            evidence.check_ticket_evidence(ROOT, self.ticket)

    def test_actual_notification_boundaries_hold_board_lock(self):
        def sent(*args, **kwargs):
            self.assert_locked()
            return subprocess.CompletedProcess([], 0, "SENT\n", "")
        with evidence.ticket_evidence(ROOT, self.ticket), patch.object(sync.subprocess, "run", side_effect=sent):
            self.assertEqual(sync.completion_notify(ROOT, self.ticket, "scope-parent", "fixture"), "SENT")
            self.assertEqual(sync.notify_merge(ROOT, self.ticket, URL, COMMIT, "human", "fixture", {}, None), "SENT")
            self.assertEqual(sync.request_human_action(ROOT, self.ticket, "approve", "fixture"), "SENT")
            self.assertEqual(sync.sync_ready_alert(ROOT, self.ticket, True, {}, base.pr(), {}, URL, HEAD), "SENT")

    def test_actual_deployment_boundary_holds_board_lock(self):
        def executed(*args, **kwargs):
            self.assert_locked()
            return subprocess.CompletedProcess([], 0, "", "")
        proof = ROOT / "fixture-proof.json"
        with evidence.ticket_evidence(ROOT, self.ticket), patch.object(sync.subprocess, "run", side_effect=executed), \
             patch.object(sync, "valid_deployment", return_value=proof):
            self.assertEqual(sync.run_deployment(ROOT, self.ticket, URL, COMMIT, base.pr(), self.fixture), proof)

    def test_cooperative_writer_waits_until_effect_boundary_exits(self):
        started, finished = threading.Event(), threading.Event()
        errors = []
        def writer():
            try:
                started.set()
                self.withdraw()
                finished.set()
            except Exception as exc:
                errors.append(exc)
        with evidence.ticket_evidence(ROOT, self.ticket):
            with evidence.evidence_boundary(ROOT, self.ticket):
                worker = threading.Thread(target=writer)
                worker.start()
                self.assertTrue(started.wait(1))
                self.assertFalse(finished.wait(0.03))
                self.assert_locked()
            worker.join(2)
            self.assertFalse(worker.is_alive()); self.assertFalse(errors)
            self.assertTrue(finished.is_set())
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                evidence.check_ticket_evidence(ROOT, self.ticket)

    def test_lead_withdrawal_during_lookup_blocks_merge(self):
        def method(*args):
            self.withdraw()
            return "--squash"
        with patch.object(sys, "argv", ["lead-merge", "--root", str(ROOT), "--ticket", "0001", "--pr-json-file", str(self.fixture)]), \
             patch.object(merge, "github_app_env", return_value={}), patch.object(merge, "check_email"), \
             patch.object(merge, "merge_method", side_effect=method), patch.object(merge.subprocess, "run") as run:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                merge.main()
        run.assert_not_called()

    def test_actual_lead_merge_boundary_holds_board_lock(self):
        def merged(*args, **kwargs):
            self.assert_locked()
            self.assertEqual(args[0][-2:], ["--match-head-commit", HEAD])
            return subprocess.CompletedProcess([], 0, "", "")
        with patch.object(sys, "argv", ["lead-merge", "--root", str(ROOT), "--ticket", "0001", "--pr-json-file", str(self.fixture)]), \
             patch.object(merge, "github_app_env", return_value={}), patch.object(merge, "check_email"), \
             patch.object(merge, "merge_method", return_value="--squash"), patch.object(merge.subprocess, "run", side_effect=merged):
            self.assertEqual(merge.main(), 0)

    def test_missing_or_moved_snapshot_fails_closed(self):
        with evidence.ticket_evidence(ROOT, self.ticket):
            with evidence.board_lock(ROOT):
                self.ticket.rename(ROOT / "work/backlog" / self.ticket.name)
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                evidence.check_ticket_evidence(ROOT, self.ticket)

    def test_child_withdrawal_between_validation_and_parent_email_blocks(self):
        config, text = self.op_fixture()
        manifest = config["operational-no-pr"]["tickets"]["0001"]["artifacts"]
        config["scope-parent"] = dict(tickets={"0001": dict(repository=str(ROOT), children=["0002"], artifacts=manifest)})
        text = text.replace("Delivery Class: operational-no-pr", "Delivery Class: scope-parent") + "Child Delivery Tickets: 0002\n"
        self.ticket.write_text(text)
        (ROOT / "shared-context/delivery-closeout.json").write_text(base.json.dumps(config))
        child = ROOT / "work/done/0002-child.md"
        child.write_text(base.ticket_text().replace("Status: testing", "Status: done").replace(f"PR: {URL}\n", "") +
                         "Parent: 0001\nDelivery Class: operational-no-pr\n" +
                         f"- 2026-12-23 22:00 UTC (closeout sync): operational-no-pr evidence verified at manifest {base.BT}{'d'*64}{base.BT}; configured verification passed; low-risk change closed on QA and Lead review; completion email sent; moved ticket to Done.\n")
        real = sync.require_completed_child
        def reviewed(*args):
            result = real(*args)
            self.withdraw(child)
            return result
        with patch.object(sync, "require_completed_child", side_effect=reviewed), \
             patch.object(sync, "completion_notify") as notify, patch.object(sync, "transition") as move:
            with self.assertRaisesRegex(RuntimeError, "CONFLICT"):
                self.process()
        notify.assert_not_called(); move.assert_not_called()

    def test_parent_code_and_docs_require_unambiguous_full_candidate_reviews(self):
        child = ROOT / "work/done/0002-child.md"
        for delivery in ("code", "docs-no-deploy"):
            prefix = "authorized merge by" if delivery == "code" else "authorized docs-no-deploy merge by"
            outcome = "deployment not required for this repository" if delivery == "code" else "exact tested head and 2 allowlisted changed files verified; deployment not applicable"
            record = f"- 2026-12-23 22:00 UTC (PR sync): {prefix} {base.BT}human{base.BT} for {URL} at {base.BT}{COMMIT}{base.BT}; {outcome}; completion email sent; moved ticket to Done.\n"
            good = base.ticket_text().replace("Status: testing", "Status: done") + f"Parent: 0001\nDelivery Class: {delivery}\n" + record
            child.write_text(good)
            self.assertEqual(sync.require_completed_child(ROOT, "0001", "0002"), child)
            for bad in (good.replace(base.reviews(), base.reviews(LATER)),
                        good.replace("Commit SHA(s): " + HEAD, "Commit SHA(s): " + HEAD[:8]),
                        good.replace("Lead Review: PASS " + base.BT + HEAD, "Lead Review: PASS " + base.BT + LATER),
                        good.replace(base.reviews(), base.reviews(HEAD + " " + LATER))):
                child.write_text(bad)
                with self.assertRaises(RuntimeError):
                    sync.require_completed_child(ROOT, "0001", "0002")

    def test_completion_receipts_are_exact_positive_values(self):
        for receipt in ("", "QUEUED", "SENT queued", "sent", "SENT\nALREADY_SENT", "FAILED"):
            with self.assertRaises(RuntimeError):
                evidence.completion_receipt(receipt)
        for receipt in ("SENT", "ALREADY_SENT"):
            self.assertEqual(evidence.completion_receipt(receipt + "\n"), receipt)

    def test_unconfirmed_transport_blocks_real_code_closeout(self):
        for output in ("", "QUEUED"):
            with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
                 patch.object(sync, "ensure_deployment", return_value=(None, "deployment not required for this repository")), \
                 patch.object(sync.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, output, "")), \
                 patch.object(sync, "transition") as move:
                with self.assertRaisesRegex(RuntimeError, "receipt"):
                    self.process(base.pr("MERGED"))
            move.assert_not_called()

    def test_pending_transition_recovers_before_evidence_capture(self):
        before = self.ticket.read_text()
        after = before.replace("Status: testing", "Status: done")
        journal = ROOT / "shared-context/.ticket-transition-journal.json"
        journal.write_text(base.json.dumps({"contract": "ticket-transition-journal-v1",
            "source": str(self.ticket.relative_to(ROOT)),
            "target": "work/done/" + self.ticket.name,
            "before": before, "after": after, "mode": self.ticket.stat().st_mode & 0o7777}))
        self.ticket.write_text(after)
        with evidence.ticket_evidence(ROOT, self.ticket):
            self.assertEqual(evidence.evidence_text(ROOT, self.ticket), before)
        self.assertEqual(self.ticket.read_text(), before)
        self.assertFalse(journal.exists())

    def pending_rename(self, source, destination, before=None):
        before = before or source.read_bytes().decode()
        after = before.replace("Status: " + source.parent.name, "Status: " + destination.parent.name)
        journal = ROOT / "shared-context/.ticket-transition-journal.json"
        journal.write_text(base.json.dumps({"contract": "ticket-transition-journal-v1",
            "source": str(source.relative_to(ROOT)), "target": str(destination.relative_to(ROOT)),
            "before": before, "after": after, "mode": source.stat().st_mode & 0o7777}))
        source.write_text(after)
        source.rename(destination)
        return journal, before

    def test_lead_discovers_recovered_ticket_by_id_and_direct_path(self):
        for selector in ("0001", str(self.ticket)):
            journal, before = self.pending_rename(self.ticket, ROOT / "work/done" / self.ticket.name)
            self.assertEqual(merge.find_ticket(ROOT, selector), self.ticket)
            self.assertEqual(self.ticket.read_text(), before)
            self.assertFalse(journal.exists())
            # A new snapshot after discovery must not encounter a recursive flock.
            with evidence.ticket_evidence(ROOT, self.ticket):
                self.assertEqual(evidence.evidence_text(ROOT, self.ticket), before)

    def test_child_discovery_recovers_before_rejecting_uncommitted_done(self):
        child = ROOT / "work/testing/0002-child.md"
        child.write_text(base.ticket_text() + "Parent: 0001\n")
        with evidence.ticket_evidence(ROOT, self.ticket):
            journal, before = self.pending_rename(child, ROOT / "work/done" / child.name)
            with self.assertRaisesRegex(RuntimeError, "exactly once in work/done"):
                sync.require_completed_child(ROOT, "0001", "0002")
        self.assertEqual(child.read_text(), before)
        self.assertFalse(journal.exists())

    def test_child_discovery_restores_last_done_child_and_captures_it(self):
        child = ROOT / "work/done/0002-child.md"
        child.write_text(base.ticket_text().replace("Status: testing", "Status: done").replace(f"PR: {URL}\n", "") +
                         "Parent: 0001\nDelivery Class: operational-no-pr\n" +
                         f"- 2026-12-23 22:00 UTC (closeout sync): operational-no-pr evidence verified at manifest {base.BT}{'d'*64}{base.BT}; configured verification passed; low-risk change closed on QA and Lead review; completion email sent; moved ticket to Done.\n")
        with evidence.ticket_evidence(ROOT, self.ticket) as snapshot:
            journal, before = self.pending_rename(child, ROOT / "work/testing" / child.name)
            self.assertEqual(sync.require_completed_child(ROOT, "0001", "0002"), child)
            self.assertEqual(snapshot.snapshots[child].decode(), before)
            self.assertFalse(journal.exists())

    def test_empty_discovery_fails_closed_on_corrupt_journal(self):
        self.ticket.unlink()
        journal = ROOT / "shared-context/.ticket-transition-journal.json"
        journal.write_text('{bad')
        try:
            for operation in (lambda: sync.canonical_testing_tickets(ROOT), lambda: merge.find_ticket(ROOT, "0001"),
                              lambda: sync.require_completed_child(ROOT, "0001", "0002")):
                with self.assertRaises(Exception): operation()
                self.assertEqual(journal.read_text(), '{bad')
        finally:
            journal.unlink()

    def test_policy_denial_and_plan_leave_pending_recovery_untouched(self):
        journal, _ = self.pending_rename(self.ticket, ROOT / "work/done" / self.ticket.name)
        config = ROOT / "shared-context/operational-policy.json"
        original = config.read_text()
        try:
            for module, args in ((sync, []), (merge, ["--ticket", "0001"])):
                for mode in ("denied", "plan"):
                    policy = base.json.loads(original)
                    if mode == "denied": policy["enabled"] = False
                    config.write_text(base.json.dumps(policy))
                    before = {str(p): p.read_bytes() for p in ROOT.rglob('*') if p.is_file()}
                    argv = ["fixture", "--root", str(ROOT)] + args + (["--plan"] if mode == "plan" else [])
                    with patch.object(sys, "argv", argv):
                        with self.assertRaises((ValueError, RuntimeError, SystemExit)):
                            module.main()
                    self.assertEqual(before, {str(p): p.read_bytes() for p in ROOT.rglob('*') if p.is_file()})
                    self.assertTrue(journal.exists())
        finally:
            config.write_text(original)
            with evidence.board_lock(ROOT): pass

    def test_recovered_board_authority_is_revalidated_before_processing(self):
        self.ticket.write_text(base.ticket_text().replace("JIGGAI/albert-cloud", "OTHER/unapproved"))
        journal, before = self.pending_rename(self.ticket, ROOT / "work/done" / self.ticket.name)
        for module, args, entrypoint in ((sync, [], "process_ticket"), (merge, ["--ticket", "0001"], "merge_ticket")):
            if not journal.exists(): self.pending_rename(self.ticket, ROOT / "work/done" / self.ticket.name)
            with patch.object(sys, "argv", ["fixture", "--root", str(ROOT)] + args), patch.object(module, entrypoint) as process:
                with self.assertRaisesRegex(ValueError, "unauthorized repository"):
                    module.main()
            process.assert_not_called()
            self.assertFalse(journal.exists())
            self.assertEqual(self.ticket.read_text(), before)


if __name__ == "__main__":
    base.unittest.main(verbosity=2)
