"""Offline regressions against the YAML-extracted distributed scripts."""
import copy
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(sys.argv.pop(1))
sys.path.insert(0, str(ROOT / "scripts"))
sys.dont_write_bytecode = True

def audit(event, args):
    if event in {"subprocess.Popen", "os.system", "socket.connect"}:
        raise AssertionError("external execution/network forbidden in fixture: " + event)
sys.addaudithook(audit)

def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "scripts" / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

for script in (ROOT / "scripts").glob("*.py"):
    compile(script.read_text(), str(script), "exec")
assert json.loads((ROOT / "shared-context/operational-policy.json").read_text())["enabled"] is False
DEFAULT_CLOSEOUT = json.loads((ROOT / "shared-context/delivery-closeout.json").read_text())
assert DEFAULT_CLOSEOUT["operational-no-pr"]["tickets"] == {}
assert DEFAULT_CLOSEOUT["scope-parent"]["tickets"] == {}
sync = load("pr-state-sync")
merge = load("lead-merge-pr")
deploy = load("release-deploy")
snapshot = load("closeout-snapshot")
import pipeline_evidence as evidence
import operational_policy as policy_module

HEAD, COMMIT, LATER = "a" * 40, "b" * 40, "c" * 40
URL = "https://github.com/JIGGAI/albert-cloud/pull/123"
OTHER = "https://github.com/JIGGAI/albert-cloud/pull/999"
BT = chr(96)

def reviews(head=HEAD):
    return (f"- 2026-12-23 21:00 UTC (test): QA: PASS {BT}{head}{BT}\n"
            f"- 2026-12-23 21:01 UTC (lead): Lead Review: PASS {BT}{head}{BT}\n")

def ticket_text(owner="lead"):
    return (f"Owner: {owner}\nStatus: testing\nImplementation Owner: dev-2\nPR: {URL}\n"
            f"- Commit SHA(s): {HEAD}\n- Base branch: main\n"
            "## Merge summary\nBounded fixture change.\n## Findings\nIndependent fixture checks.\n"
            "## Comments\n" + reviews())

def pr(state="OPEN"):
    return dict(number=123, url=URL, state=state, isDraft=False, headRefOid=HEAD,
                mergeable="MERGEABLE", mergeStateStatus="CLEAN", baseRefName="main",
                statusCheckRollup=[dict(name="test", conclusion="SUCCESS")],
                mergedBy=dict(login="human"), mergeCommit=dict(oid=COMMIT))

class Pipeline(unittest.TestCase):
    def setUp(self):
        for lane in ("testing", "done", "backlog", "in-progress"):
            directory = ROOT / "work" / lane
            directory.mkdir(parents=True, exist_ok=True)
            for item in directory.glob("*.md"):
                item.unlink()
        self.ticket = ROOT / "work/testing/0001-fixture.md"
        self.ticket.write_text(ticket_text())
        self.fixture = ROOT / "pr.json"
        self.fixture.write_text(json.dumps(pr()))
        self.state = ROOT / "state"
        self.state.mkdir(exist_ok=True)
        for item in self.state.glob("*.json"):
            item.unlink()
        failures = ROOT / "shared-context/deployments/failure"
        failures.mkdir(parents=True, exist_ok=True)
        for item in failures.glob("*.json"):
            item.unlink()
        repos = {}
        for identity, directory in (("JIGGAI/albert-cloud", "cloud"), ("JIGGAI/albert", "runtime")):
            checkout = ROOT / directory
            (checkout / ".git").mkdir(parents=True, exist_ok=True)
            (checkout / ".git/config").write_text(f'[remote "origin"]\nurl = https://github.com/{identity}.git\n')
            repos[identity] = str(checkout)
        registry = ROOT / "registry"
        registry.mkdir(exist_ok=True)
        (registry / "config.json").write_text("{}")
        env = ROOT / "runtime.env"
        env.write_text("# fixture")
        env.chmod(0o600)
        self.policy = dict(schemaVersion=1, enabled=True, teamRoot=str(ROOT), teamId="fixture-team",
                           environment="test", authority="fixture only", operations=sorted(policy_module.OPERATIONS),
                           repositories=repos, releaseRoot=str(ROOT / "release"),
                           successRoot=str(ROOT / "shared-context/deployments/success"),
                           allowedWorktreeRoots=[str(ROOT / "worktrees")],
                           adapterPaths=dict(cloudRepository=repos["JIGGAI/albert-cloud"],
                                             runtimeRepository=repos["JIGGAI/albert"], runtimeEnv=str(env),
                                             registryConfig=str(registry), backupRoot=str(ROOT / "backup"),
                                             planRoot=str(ROOT / "plans"), runtimeState=str(ROOT / "runtime-state")))
        (ROOT / "shared-context/operational-policy.json").write_text(json.dumps(self.policy))
        self.adapter = dict(environment="test", defaultBranch="main", workingDirectory=repos["JIGGAI/albert-cloud"],
                            expectedRevisionCommand=["expected"], deployCommand=["deploy"],
                            deployedRevisionCommand=["deployed"], healthCommand=["health"], timeoutSeconds=1)
        self.adapters = dict(deploymentRequired=["JIGGAI/albert-cloud"], repositories={"JIGGAI/albert-cloud": self.adapter})
        self.save_adapters()

    def save_adapters(self):
        (ROOT / "shared-context/deployment-adapters.json").write_text(json.dumps(self.adapters))

    def process(self, payload=None):
        self.fixture.write_text(json.dumps(payload or pr()))
        return sync.process_ticket(ROOT, self.ticket, self.state, {"human"}, set(), self.fixture)

    def test_date_parser_real_dates_latest_verdict(self):
        self.assertTrue(sync.dated_pass(reviews(), "QA"))
        self.assertTrue(sync.dated_pass("- QA: PASS\n" + reviews(), "QA"))
        self.assertEqual(sync.latest_dated_pass(reviews(), "Lead Review"), "2026-12-23 21:01")
        for stamp in ("6-2-3 1:0", "2026-02-30 21:00", "2026-12-23 25:00"):
            self.assertFalse(sync.dated_pass(f"- {stamp} UTC — QA: PASS", "QA"))
        self.assertFalse(sync.dated_pass(reviews() + "- 2026-12-23 22:00 UTC — QA: FAIL\n", "QA"))
        self.assertIsNone(sync.latest_dated_pass(reviews() + "- QA: PASS\n", "QA"))
        self.assertTrue(sync.dated_pass("- 2024-02-29 UTC — QA: PASS", "QA"))

    def test_exact_reviews_reject_stale_partial_and_later_failure(self):
        evidence.require_exact_reviews(reviews(), HEAD)
        for text in (reviews(HEAD[:8]), reviews(LATER), reviews().replace("21:01", "20:59"),
                     reviews() + "- 2026-12-23 22:00 UTC — Lead Review: FAIL\n",
                     reviews() + f"- 2026-12-23 22:00 UTC — QA: PASS {HEAD}\n"):
            with self.assertRaises(RuntimeError):
                evidence.require_exact_reviews(text, HEAD)

    def test_canonical_pr_ignores_followups_and_rejects_ambiguity(self):
        text = ticket_text() + f"- dependency: {OTHER}\n"
        self.assertEqual(evidence.canonical_pr(text), URL)
        self.ticket.write_text(text)
        self.assertEqual(deploy.ticket_pr(self.ticket)[0], URL)
        self.assertIsNone(evidence.canonical_pr("Dependency " + URL))
        for text in (f"PR: {URL}\nPR: {OTHER}\n", f"PR: {URL} extra", "PR: \n" + URL):
            with self.assertRaises(RuntimeError):
                evidence.canonical_pr(text)
        with self.assertRaises(RuntimeError):
            evidence.require_pr_identity(pr(), OTHER)

    def test_merge_full_head_base_and_green_checks(self):
        self.assertEqual(merge.check_pr(ticket_text(), pr()), (HEAD, "main"))
        for text in (ticket_text().replace(HEAD, HEAD[:8]), ticket_text().replace("Base branch: main", "No base: main"),
                     ticket_text().replace("Lead Review: PASS", "Lead Review: FAIL")):
            with self.assertRaises(RuntimeError):
                merge.check_pr(text, pr())
        for result in ([], [dict(conclusion="BOGUS")], [dict(conclusion="FAILURE")]):
            value = pr(); value["statusCheckRollup"] = result
            with self.assertRaises(RuntimeError):
                merge.check_pr(ticket_text(), value)

    def test_merge_command_pins_inspected_head(self):
        with patch.object(sys, "argv", ["lead-merge", "--root", str(ROOT), "--ticket", "0001", "--pr-json-file", str(self.fixture)]), \
             patch.object(merge, "github_app_env", return_value={}), \
             patch.object(merge, "check_email"), patch.object(merge, "merge_method", return_value="--squash"), \
             patch.object(merge.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            self.assertEqual(merge.main(), 0)
            self.assertEqual(run.call_args.args[0][-2:], ["--match-head-commit", HEAD])

    def test_ready_requires_visible_checks_and_current_reviews(self):
        for available, conclusion, ready in ((True, "SUCCESS", True), (False, "SUCCESS", False), (True, "UNKNOWN_NEW", False)):
            value = pr(); value["statusCheckRollup"][0]["conclusion"] = conclusion
            self.assertEqual(sync.review_ready(ticket_text(), "lead", "OPEN", HEAD, {HEAD}, True,
                                               sync.check_summary(value, available), value), ready)

    def test_failed_pr_routes_all_implementation_roles(self):
        for role in ("dev", "dev-2", "devops"):
            self.ticket.write_text(ticket_text().replace("Implementation Owner: dev-2", "Implementation Owner: " + role))
            for f in self.state.glob("*.json"): f.unlink()
            value = pr(); value["statusCheckRollup"] = [dict(conclusion="FAILURE")]
            with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), patch.object(sync, "transition") as move:
                self.process(value)
                self.assertEqual(move.call_args.args[2:4], ("in-progress", role))

    def test_legacy_failed_pr_fingerprint_is_reprocessed(self):
        value = pr(); value["statusCheckRollup"] = [dict(conclusion="FAILURE")]
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), patch.object(sync, "transition") as move:
            self.process(value)
            state_path = self.state / (self.ticket.name + ".json")
            saved = json.loads(state_path.read_text())
            for key in ("schemaVersion", "implementationOwner", "candidateHeads"):
                saved["fingerprint"].pop(key)
            state_path.write_text(json.dumps(saved))
            self.process(value)
            self.assertEqual(move.call_count, 2)
            self.assertEqual(move.call_args.args[2:4], ("in-progress", "dev-2"))
            self.process(value)
            self.assertEqual(move.call_count, 2)  # unchanged repaired state is quiet

    def test_merged_stale_review_never_deploys_or_notifies(self):
        self.ticket.write_text(ticket_text().replace("Lead Review: PASS", "Lead Review: FAIL"))
        with patch.object(sync, "ensure_deployment") as deploy_call, patch.object(sync, "notify_merge") as notify:
            with self.assertRaises(RuntimeError): self.process(pr("MERGED"))
            deploy_call.assert_not_called(); notify.assert_not_called()

    def test_same_merged_fingerprint_only_one_notification_per_poll(self):
        with patch.object(sync, "sync_ready_alert", return_value="NOT_READY"), \
             patch.object(sync, "ensure_deployment", return_value=(None, "deployment not required for this repository")), \
             patch.object(sync, "notify_merge", return_value="SENT") as notify, patch.object(sync, "transition"):
            self.process(pr("MERGED")); self.process(pr("MERGED"))
            self.assertEqual(notify.call_count, 2)

    def test_wrong_pr_fixture_rejected_before_effects(self):
        with patch.object(sync, "sync_ready_alert") as alert:
            value = pr(); value["url"] = OTHER
            with self.assertRaises(RuntimeError): self.process(value)
            alert.assert_not_called()

    def op_fixture(self):
        artifact = ROOT / "notes/assessment.md"
        artifact.parent.mkdir(exist_ok=True)
        artifact.write_text("reviewed assessment")
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        operational = dict(authoritativeRoots=[str(ROOT)], tickets={"0001": dict(artifacts={"notes/assessment.md": digest}, verificationCommands=[["fixture-check"]])})
        config = {"schemaVersion": 1, "operational-no-pr": operational}
        scoped = sync.closeout_ticket_policy_digest(operational, operational["tickets"]["0001"])
        text = ticket_text().replace(f"PR: {URL}\n", "") + f"\nRepository: {ROOT}\nDelivery Class: operational-no-pr\n{digest}\n{scoped}\n"
        return config, text

    def test_configured_no_pr_closeout_and_missing_admission(self):
        config, text = self.op_fixture()
        with patch.object(sync.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")), \
             patch.object(sync, "completion_notify", return_value="SENT") as notify, patch.object(sync, "transition") as move:
            self.assertIn("DONE", sync.operational_closeout(ROOT, self.ticket, text, config, "unused", False))
            self.assertEqual(move.call_args.args[2:4], ("done", "lead"))
            notify.assert_called_once()
            config["operational-no-pr"]["tickets"] = {}
            with self.assertRaises(RuntimeError): sync.operational_closeout(ROOT, self.ticket, text, config, "unused", True)

    def test_no_pr_missing_root_and_outside_manifest_fail_closed(self):
        config, text = self.op_fixture()
        with self.assertRaises(ValueError): sync.operational_closeout(ROOT, self.ticket, text.replace(f"Repository: {ROOT}", "Repository: "), config, "unused", True)
        entry = config["operational-no-pr"]["tickets"]["0001"]
        digest = next(iter(entry["artifacts"].values()))
        entry["artifacts"] = {"../outside.md": digest}
        text += sync.closeout_ticket_policy_digest(config["operational-no-pr"], entry)
        with self.assertRaises(ValueError): sync.operational_closeout(ROOT, self.ticket, text, config, "unused", True)

    def test_parent_accepts_each_completed_child_class_but_not_missing_email(self):
        child = ROOT / "work/done/0002-child.md"
        identity = f"authorized merge by {BT}human{BT} for {URL} at {BT}{COMMIT}{BT}; "
        cases = [("code", identity + outcome + "; merge email sent; moved ticket to Done.") for outcome in (
            "deployment not required for this repository", f"deployment {BT}proof.json{BT} verified",
            f"post-merge deployment {BT}proof.json{BT} verified",
            "post-merge deployment skipped (adapter staged); not blocking Done",
            "post-merge deployment FAILED and needs follow-up (failure evidence under shared-context/deployments/failure/; not blocking Done): failed")]
        cases += [("docs-no-deploy", f"authorized docs-no-deploy merge by {BT}human{BT} for {URL} at {BT}{COMMIT}{BT}; exact tested head and 2 allowlisted changed files verified; deployment not applicable; completion email already_sent; moved ticket to Done."),
                  ("operational-no-pr", f"operational-no-pr evidence verified at manifest {BT}{'d'*64}{BT}; configured verification passed; low-risk change closed on QA and Lead review; completion email sent; moved ticket to Done."),
                  ("scope-parent", f"scope-parent artifacts and completed child delivery evidence verified at manifest {BT}{'d'*64}{BT}; completion email sent; moved ticket to Done.")]
        for delivery, record in cases:
            base = ticket_text().replace("Status: testing", "Status: done") + f"\nParent: 0001\nDelivery Class: {delivery}\n"
            if delivery in {"operational-no-pr", "scope-parent"}: base = base.replace(f"PR: {URL}\n", "")
            text = base + "- 2026-12-23 22:00 UTC (closeout sync): " + record + "\n"
            child.write_text(text)
            self.assertEqual(sync.require_completed_child(ROOT, "0001", "0002"), child)
            child.write_text(text.replace("email sent", "email failed").replace("email already_sent", "email failed"))
            with self.assertRaises(RuntimeError): sync.require_completed_child(ROOT, "0001", "0002")

    def test_configured_scope_parent_closes_without_inventing_pr(self):
        config, text = self.op_fixture()
        manifest = config["operational-no-pr"]["tickets"]["0001"]["artifacts"]
        config["scope-parent"] = dict(tickets={"0001": dict(repository=str(ROOT), children=["0002"], artifacts=manifest)})
        text = text.replace("Delivery Class: operational-no-pr", "Delivery Class: scope-parent") + "Child Delivery Tickets: 0002\n"
        child = ROOT / "work/done/0002-child.md"
        child.write_text(ticket_text().replace("Status: testing", "Status: done").replace(f"PR: {URL}\n", "") +
                         "Parent: 0001\nDelivery Class: operational-no-pr\n" +
                         f"- 2026-12-23 22:00 UTC (closeout sync): operational-no-pr evidence verified at manifest {BT}{'d'*64}{BT}; configured verification passed; low-risk change closed on QA and Lead review; completion email sent; moved ticket to Done.\n")
        with patch.object(sync, "completion_notify", return_value="SENT") as notify, patch.object(sync, "transition") as move:
            self.assertIn("DONE", sync.scope_parent_closeout(ROOT, self.ticket, text, config, False))
            notify.assert_called_once(); self.assertEqual(move.call_args.args[2], "done")
            with self.assertRaises(RuntimeError): sync.scope_parent_closeout(ROOT, self.ticket, text, {}, True)
            with self.assertRaises(RuntimeError): sync.scope_parent_closeout(ROOT, self.ticket, text.replace("0002", "0003"), config, True)

    def test_docs_template_allowlist_and_real_closeout(self):
        config = copy.deepcopy(DEFAULT_CLOSEOUT)
        rules = config["docs-no-deploy"]["repositories"]["jiggai/albert-cloud"]
        for name in ("docs/assessment.md", "docs/nested/notes.md", "spikes/0001-evidence/README.md"):
            self.assertTrue(any(re.fullmatch(pattern, name) for pattern in rules["allow"]), name)
        for name in ("package.json", ".env", ".github/workflows/check.yml", "src/app.ts", "scripts/deploy.sh"):
            self.assertTrue(any(re.search(pattern, name) for pattern in rules["deny"]), name)
        text = ticket_text() + "Repository: JIGGAI/albert-cloud\nDelivery Class: docs-no-deploy\n"
        value = pr("MERGED"); value["files"] = ["docs/assessment.md"]
        self.assertIn("DRY_RUN", sync.docs_closeout(ROOT, self.ticket, text, config, value, {"state": "green"}, URL, HEAD, COMMIT, "human", True, self.fixture, True))
        value["files"] = ["src/app.ts"]
        with self.assertRaises(RuntimeError): sync.docs_closeout(ROOT, self.ticket, text, config, value, {"state": "green"}, URL, HEAD, COMMIT, "human", True, self.fixture, True)

    def test_absolute_guard_artifact_still_requires_human_approval(self):
        config = copy.deepcopy(DEFAULT_CLOSEOUT)
        op = config["operational-no-pr"]
        artifact = ROOT / "scripts/pipeline_evidence.py"
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        op["tickets"] = {"0001": dict(artifacts={str(artifact): digest}, verificationCommands=[["fixture-check"]])}
        scoped = sync.closeout_ticket_policy_digest(op, op["tickets"]["0001"])
        text = ticket_text().replace(f"PR: {URL}\n", "") + f"Repository: {ROOT}\n{digest}\n{scoped}\n"
        with patch.object(sync.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            with self.assertRaises(sync.HumanApprovalPending): sync.operational_closeout(ROOT, self.ticket, text, config, "unused", True)

    def test_confirmed_auto_failure_suppresses_adapter_execution(self):
        attempt = "auto-0001-" + COMMIT[:16]
        value = dict(schemaVersion=1, status="failure", attemptId=attempt, repository="JIGGAI/albert-cloud",
                     requestedRevision=LATER, notificationStatus="sent", covered=[dict(ticket="0001", url=URL, mergeCommit=COMMIT)])
        (ROOT / f"shared-context/deployments/failure/{attempt}.json").write_text(json.dumps(value))
        with patch.object(sync.subprocess, "run") as run:
            with self.assertRaises(sync.PreviousDeploymentFailure): sync.run_deployment(ROOT, self.ticket, URL, COMMIT, pr("MERGED"), None)
            run.assert_not_called()
        self.adapters["deploymentRequired"] = []; self.save_adapters()
        with patch.object(sync, "valid_deployment", return_value=None):
            self.assertIn("needs follow-up", sync.ensure_deployment(ROOT, self.ticket, URL, COMMIT, pr("MERGED"), None)[1])

    def test_notification_requires_confirmed_transport_result(self):
        failure = ROOT / "shared-context/deployments/failure/fixture-attempt.json"
        failure.write_text(json.dumps(dict(status="failure")))
        with patch.object(deploy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "QUEUED", "")):
            with self.assertRaises(RuntimeError): deploy.notify_failure(ROOT, failure)
        self.assertNotIn("notificationStatus", json.loads(failure.read_text()))

    def test_previous_failure_matches_coverage_not_deployed_revision(self):
        attempt = "auto-0001-" + COMMIT[:16]
        path = ROOT / f"shared-context/deployments/failure/{attempt}.json"
        value = dict(schemaVersion=1, status="failure", attemptId=attempt, repository="JIGGAI/albert-cloud",
                     requestedRevision=LATER, covered=[dict(ticket="0001", url=URL, mergeCommit=COMMIT)])
        path.write_text(json.dumps(value))
        self.assertFalse(sync.previous_deployment_failure(ROOT, self.ticket, URL, COMMIT, attempt))
        value["notificationStatus"] = "sent"; path.write_text(json.dumps(value))
        self.assertTrue(sync.previous_deployment_failure(ROOT, self.ticket, URL, COMMIT, attempt))
        self.assertFalse(sync.previous_deployment_failure(ROOT, self.ticket, OTHER, COMMIT, attempt))

    def test_watched_notification_or_configuration_failure_blocks(self):
        self.adapters["deploymentRequired"] = []; self.save_adapters()
        for error in (sync.DeploymentNotificationPending("notify pending"), RuntimeError("bad root")):
            with patch.object(sync, "valid_deployment", return_value=None), patch.object(sync, "run_deployment", side_effect=error):
                with self.assertRaises(RuntimeError): sync.ensure_deployment(ROOT, self.ticket, URL, COMMIT, pr("MERGED"), self.fixture)

    def release_main(self, attempt="fixture-attempt"):
        fixture_dir = ROOT / "pr-fixtures"; fixture_dir.mkdir(exist_ok=True)
        (fixture_dir / "123.json").write_text(json.dumps(pr("MERGED")))
        with patch.object(sys, "argv", ["release-deploy", "--root", str(ROOT), "--ticket", "0001", "--attempt-id", attempt, "--pr-fixture-dir", str(fixture_dir)]):
            return deploy.main()

    def test_deploy_failure_notification_retry_never_redeploys(self):
        failure = ROOT / "shared-context/deployments/failure/fixture-attempt.json"
        outputs = [LATER, RuntimeError("adapter failed")]
        with patch.object(deploy, "execute", side_effect=outputs) as execute, \
             patch.object(deploy.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0, "", ""), subprocess.CompletedProcess([], 1, "", "mail unavailable")]):
            with self.assertRaises(RuntimeError): self.release_main()
            self.assertEqual(execute.call_count, 2)
        self.assertEqual(json.loads(failure.read_text())["requestedRevision"], LATER)
        with patch.object(deploy, "execute") as execute, patch.object(deploy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "SENT", "")) as run:
            self.assertEqual(self.release_main(), 1)
            self.assertEqual(self.release_main(), 1)
            execute.assert_not_called(); self.assertEqual(run.call_count, 1)
        self.assertEqual(json.loads(failure.read_text())["notificationStatus"], "sent")

    def test_adapter_validation_failure_is_evidenced_after_authority(self):
        self.adapter["timeoutSeconds"] = -1; self.save_adapters()
        with patch.object(deploy, "execute") as execute, patch.object(deploy.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "SENT", "")):
            self.assertEqual(self.release_main(), 1)
            execute.assert_not_called()
        value = json.loads((ROOT / "shared-context/deployments/failure/fixture-attempt.json").read_text())
        self.assertEqual(value["failedStage"], "adapter-validation")
        self.assertEqual(value["notificationStatus"], "sent")

    def test_deploy_attempt_traversal_and_missing_root_rejected(self):
        with patch.object(deploy, "execute") as execute:
            for attempt in ("../outside", "/outside", ".", "x/../../y"):
                with self.assertRaises(ValueError): self.release_main(attempt)
            execute.assert_not_called()
        self.adapter["workingDirectory"] = ""; self.save_adapters()
        with self.assertRaises(ValueError): self.release_main()
        self.assertEqual(list((ROOT / "shared-context/deployments/failure").glob("*.json")), [])

    def test_snapshot_rejects_missing_authority_and_outside_paths(self):
        config, text = self.op_fixture()
        (ROOT / "shared-context/delivery-closeout.json").write_text(json.dumps(config))
        self.assertTrue(snapshot.snapshot(ROOT, "0001"))
        with self.assertRaises(ValueError): snapshot.snapshot(ROOT, "0001-extra")
        config["operational-no-pr"]["tickets"]["0001"]["artifacts"] = {"../outside.md": "d" * 64}
        (ROOT / "shared-context/delivery-closeout.json").write_text(json.dumps(config))
        with self.assertRaises(ValueError): snapshot.snapshot(ROOT, "0001")
        self.policy["enabled"] = False
        (ROOT / "shared-context/operational-policy.json").write_text(json.dumps(self.policy))
        with self.assertRaises(ValueError): snapshot.snapshot(ROOT, "0001")


    def test_independent_review_withdrawal_between_validation_and_closeout(self):
        import fcntl, os
        helper = load("ticket-transition")
        def concurrent_change(*args):
            with (ROOT / "shared-context/.ticket-board.lock").open("a+") as lock:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
                self.ticket.write_text(self.ticket.read_text() + "- 2026-12-23 23:59 UTC — Lead Review: FAIL approval withdrawn\n")
            return None, "deployment not required for this repository"
        def actual_guarded_transition(root, ticket, lane, owner, comment, actionability=None):
            with (ROOT / "shared-context/.ticket-board.lock").open("a+") as lock:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
                with patch.dict(os.environ, {"DEV_TEAM_SYNC_CLOSEOUT":"pr-state-sync-v1"}):
                    return helper.transition_locked(root,ticket=str(ticket),to_lane=lane,owner=owner,comment=comment,synchronizer_owned=True)
        with patch.object(sync,"sync_ready_alert",return_value="NOT_READY"), \
             patch.object(sync,"ensure_deployment",side_effect=concurrent_change), \
             patch.object(sync,"notify_merge",return_value="SENT"), \
             patch.object(sync,"transition",side_effect=actual_guarded_transition):
            with self.assertRaisesRegex((RuntimeError, ValueError), "CONFLICT|review|revision"):
                self.process(pr("MERGED"))

    def test_independent_transition_crash_does_not_leave_wrong_lane_status(self):
        helper=load("ticket-transition")
        before=self.ticket.read_bytes()
        original_replace=helper.os.replace
        def fail_lane_rename(src,dst):
            if Path(src)==self.ticket:
                raise OSError("injected interruption between content replacement and lane rename")
            return original_replace(src,dst)
        with patch.object(helper.os,"replace",side_effect=fail_lane_rename):
            with self.assertRaises(OSError):
                helper.transition_locked(ROOT,ticket=str(self.ticket),operation="move",to_lane="in-progress",owner="dev-2")
        self.assertEqual(self.ticket.read_bytes(),before)

    def test_independent_unconfirmed_completion_notification_rejected(self):
        accepted=[]
        for output in ("", "QUEUED"):
            with patch.object(sync.subprocess,"run",return_value=subprocess.CompletedProcess([],0,output,"")):
                for name,call in (("completion",lambda:sync.completion_notify(ROOT,self.ticket,"operational-no-pr","fixture")), ("merge",lambda:sync.notify_merge(ROOT,self.ticket,URL,COMMIT,"human","fixture",{},None))):
                    try: accepted.append((name,output,call()))
                    except RuntimeError: pass
        self.assertEqual(accepted,[])

    def test_independent_parent_rejects_child_reviews_for_wrong_head(self):
        child=ROOT / "work/done/0002-child.md"
        text=ticket_text().replace("Status: testing","Status: done").replace(reviews(),reviews(LATER))
        text += "Parent: 0001\nDelivery Class: code\n"
        text += f"- 2026-12-23 22:00 UTC (PR sync): authorized merge by {BT}human{BT} for {URL} at {BT}{COMMIT}{BT}; deployment not required for this repository; merge email sent; moved ticket to Done.\n"
        child.write_text(text)
        with self.assertRaises(RuntimeError):
            sync.require_completed_child(ROOT,"0001","0002")


if __name__ == "__main__":
    unittest.main(verbosity=2)
