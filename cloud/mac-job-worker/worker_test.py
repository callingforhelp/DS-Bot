#!/usr/bin/env python3
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler
from unittest.mock import patch

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
sys.path.insert(0, os.path.abspath(os.path.join(_HERE, "..", "mac-job-broker")))
from broker import BrokerStore, ThreadingHTTPServer, make_handler

from worker import (
    _PROBE_BANNER_PREFIX,
    BrokerClient,
    ContextSyncManager,
    HttpHealthProbe,
    MacJobWorker,
    SsmTunnelManager,
    WaitingSyncManager,
    _acquire_dir_lock,
    _ensure_local_git_repo,
    _frame_dsbot_task,
    _mcp_read_chat,
    _release_dir_lock,
    build_mac_context_markdown,
    collect_local_waiting_items,
    default_dsbot_runner,
    default_git_sync_runner,
    is_authorized_local_path,
    run_dsbot_via_local_mcp,
    start_tunnel_watchdog,
    write_local_cloud_mirror,
)


class WorkerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "jobs.db")
        self.state_dir = os.path.join(self.tmpdir.name, "state")
        self.store = BrokerStore(self.db_path)
        self.delivered = []
        handler = make_handler(
            self.store,
            producer_token="prod-tok",
            worker_token="work-tok",
            deliver_fn=lambda job: (
                self.delivered.append(job["job_id"]),
                self.store.mark_delivery(job["job_id"], True),
            ),
        )
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.broker_client = BrokerClient(f"http://127.0.0.1:{self.port}", "work-tok")

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.store.close()
        self.tmpdir.cleanup()

    def test_reconcile_resubmits_cached_and_fails_uncached(self) -> None:
        j_cached, _ = self.store.enqueue_job(
            {"target": "dsbot", "task": "cached", "aws_session_id": "s1"}
        )
        j_uncached, _ = self.store.enqueue_job(
            {"target": "dsbot", "task": "uncached", "aws_session_id": "s1"}
        )
        self.store.claim_next_job("mac-test")
        self.store.claim_next_job("mac-test")

        worker = MacJobWorker(
            broker=self.broker_client,
            worker_id="mac-test",
            state_dir=self.state_dir,
            dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "ok"},
        )
        worker.save_cached_result(
            j_cached["job_id"],
            {
                "job_id": j_cached["job_id"],
                "worker_id": "mac-test",
                "status": "succeeded",
                "result_summary": "CACHED_DONE",
                "pr_url": None,
                "error": None,
            },
        )
        count = worker.reconcile()
        self.assertEqual(count, 2)

        after_cached = self.store.get_job(j_cached["job_id"])
        after_uncached = self.store.get_job(j_uncached["job_id"])
        self.assertEqual(after_cached["status"], "succeeded")
        self.assertEqual(after_cached["result_summary"], "CACHED_DONE")
        self.assertEqual(after_uncached["status"], "failed")
        self.assertIn("not auto-retried", after_uncached["error"])

    def test_claim_adapter_routing_pr_extraction_and_redaction(self) -> None:
        calls = []
        self.store.enqueue_job(
            {"target": "dsbot", "task": "open pr", "aws_session_id": "s1"}
        )
        self.store.enqueue_job(
            {"target": "git_sync", "task": "push", "repo": "demo", "aws_session_id": "s1"}
        )

        def fake_dsbot(job):
            calls.append(("dsbot", job["job_id"]))
            return {
                "status": "succeeded",
                "result_summary": "Opened https://github.com/callingforhelp/app/pull/42 with token sk-test-1234567890abcdef1234",
                "pr_url": "https://github.com/callingforhelp/app/pull/42",
                "error": None,
            }

        def fake_git_sync(job):
            calls.append(("git_sync", job["job_id"]))
            return {
                "status": "succeeded",
                "result_summary": "SYNC_DONE",
                "pr_url": None,
                "error": None,
            }

        worker = MacJobWorker(
            broker=self.broker_client,
            worker_id="mac-test",
            state_dir=self.state_dir,
            dsbot_runner=fake_dsbot,
            git_sync_runner=fake_git_sync,
            heartbeat_interval=0.05,
        )
        r1 = worker.poll_once()
        r2 = worker.poll_once()
        self.assertIsNotNone(r1)
        self.assertIsNotNone(r2)
        self.assertEqual(calls[0][0], "dsbot")
        self.assertEqual(calls[1][0], "git_sync")
        self.assertEqual(r1["pr_url"], "https://github.com/callingforhelp/app/pull/42")
        self.assertIn("[REDACTED]", r1["result_summary"])
        self.assertIsNone(worker.poll_once())

    def test_git_sync_push_and_pull(self) -> None:
        bare_dir = os.path.join(self.tmpdir.name, "remote.git")
        subprocess.run(["git", "init", "--bare", "-b", "main", bare_dir], check=True, capture_output=True)

        src_dir = os.path.join(self.tmpdir.name, "demo-app")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# demo-app\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "remote", "add", "origin", bare_dir], cwd=src_dir, check=True)
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=src_dir, check=True, capture_output=True)

        # Make dirty edits on Mac and trigger git_sync push via MacJobWorker
        with open(os.path.join(src_dir, "feature.txt"), "w", encoding="utf-8") as f:
            f.write("from mac\n")

        self.store.enqueue_job(
            {
                "target": "git_sync",
                "task": json.dumps({"action": "push", "repo": src_dir, "branch": "feat/mac-sync"}),
                "repo": src_dir,
                "branch": "feat/mac-sync",
                "aws_session_id": "s1",
            }
        )
        worker = MacJobWorker(
            broker=self.broker_client,
            worker_id="mac-test",
            state_dir=self.state_dir,
            dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "ok"},
            git_sync_runner=lambda job: default_git_sync_runner(job, parent_dir=self.tmpdir.name),
        )
        push_res = worker.poll_once()
        self.assertIsNotNone(push_res)
        self.assertEqual(push_res["status"], "succeeded")
        push_meta = json.loads(push_res["result_summary"])
        self.assertEqual(push_meta["action"], "push")
        self.assertEqual(push_meta["branch"], "feat/mac-sync")
        self.assertTrue(push_meta["dirty_committed"])
        self.assertEqual(push_meta["remote_url"], bare_dir)

        # Simulate cloud updating feat/mac-sync via another clone, then git_sync pull on Mac
        cloud_dir = os.path.join(self.tmpdir.name, "cloud-clone")
        subprocess.run(["git", "clone", "-b", "feat/mac-sync", bare_dir, cloud_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "cloud@example.com"], cwd=cloud_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Cloud User"], cwd=cloud_dir, check=True)
        with open(os.path.join(cloud_dir, "from_cloud.txt"), "w", encoding="utf-8") as f:
            f.write("updated in daytona\n")
        subprocess.run(["git", "add", "-A"], cwd=cloud_dir, check=True)
        subprocess.run(["git", "commit", "-m", "cloud update"], cwd=cloud_dir, check=True, capture_output=True)
        subprocess.run(["git", "push", "origin", "feat/mac-sync"], cwd=cloud_dir, check=True, capture_output=True)

        self.store.enqueue_job(
            {
                "target": "git_sync",
                "task": json.dumps({"action": "pull", "repo": src_dir, "branch": "feat/mac-sync"}),
                "repo": src_dir,
                "branch": "feat/mac-sync",
                "aws_session_id": "s1",
            }
        )
        pull_res = worker.poll_once()
        self.assertIsNotNone(pull_res)
        self.assertEqual(pull_res["status"], "succeeded")
        pull_meta = json.loads(pull_res["result_summary"])
        self.assertTrue(pull_meta["pulled"])
        self.assertTrue(os.path.exists(os.path.join(src_dir, "from_cloud.txt")))

    def test_git_sync_branchless_pull_and_new_push_branch(self) -> None:
        bare_dir = os.path.join(self.tmpdir.name, "remote2.git")
        subprocess.run(["git", "init", "--bare", "-b", "main", bare_dir], check=True, capture_output=True)

        src_dir = os.path.join(self.tmpdir.name, "repo-two")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# repo-two\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "remote", "add", "origin", bare_dir], cwd=src_dir, check=True)
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=src_dir, check=True, capture_output=True)

        cloud_dir = os.path.join(self.tmpdir.name, "cloud-two")
        subprocess.run(["git", "clone", bare_dir, cloud_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "cloud@example.com"], cwd=cloud_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Cloud User"], cwd=cloud_dir, check=True)
        with open(os.path.join(cloud_dir, "new.txt"), "w", encoding="utf-8") as f:
            f.write("from cloud\n")
        subprocess.run(["git", "add", "-A"], cwd=cloud_dir, check=True)
        subprocess.run(["git", "commit", "-m", "cloud commit"], cwd=cloud_dir, check=True, capture_output=True)
        subprocess.run(["git", "push", "origin", "main"], cwd=cloud_dir, check=True, capture_output=True)

        runner = lambda job: default_git_sync_runner(
            job, parent_dir=self.tmpdir.name
        )

        pull_res = runner(
            {
                "task": json.dumps({"action": "pull", "repo": src_dir}),
                "repo": src_dir,
            }
        )
        self.assertEqual(pull_res["status"], "succeeded")
        pull_meta = json.loads(pull_res["result_summary"])
        self.assertTrue(pull_meta["pulled"])
        self.assertEqual(pull_meta["branch"], "main")
        self.assertTrue(os.path.exists(os.path.join(src_dir, "new.txt")))

        push_res = runner(
            {
                "task": json.dumps(
                    {"action": "push", "repo": src_dir, "branch": "feat/new"}
                ),
                "repo": src_dir,
                "branch": "feat/new",
            }
        )
        self.assertEqual(push_res["status"], "succeeded")
        push_meta = json.loads(push_res["result_summary"])
        self.assertEqual(push_meta["branch"], "feat/new")
        ls = subprocess.run(
            ["git", "ls-remote", "--exit-code", bare_dir, "refs/heads/feat/new"],
            capture_output=True,
            check=False,
        )
        self.assertEqual(ls.returncode, 0)

    def test_git_sync_pull_no_upstream_fails(self) -> None:
        src_dir = os.path.join(self.tmpdir.name, "no-upstream")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# no-upstream\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)

        res = default_git_sync_runner(
            {
                "task": json.dumps({"action": "pull", "repo": src_dir}),
                "repo": src_dir,
            },
            parent_dir=self.tmpdir.name,
        )
        self.assertEqual(res["status"], "failed")
        self.assertIn("tracking information", res["error"])

    def test_git_sync_push_branch_colliding_with_tag(self) -> None:
        bare_dir = os.path.join(self.tmpdir.name, "tag-remote.git")
        subprocess.run(["git", "init", "--bare", "-b", "main", bare_dir], check=True, capture_output=True)

        src_dir = os.path.join(self.tmpdir.name, "tag-repo")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# tag-repo\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "remote", "add", "origin", bare_dir], cwd=src_dir, check=True)
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "tag", "v1"], cwd=src_dir, check=True, capture_output=True)

        res = default_git_sync_runner(
            {
                "task": json.dumps(
                    {"action": "push", "repo": src_dir, "branch": "v1"}
                ),
                "repo": src_dir,
                "branch": "v1",
            },
            parent_dir=self.tmpdir.name,
        )
        self.assertEqual(res["status"], "succeeded")
        meta = json.loads(res["result_summary"])
        self.assertEqual(meta["branch"], "v1")

        def git(*args):
            return subprocess.check_output(["git", "-C", src_dir, *args], text=True).strip()

        self.assertEqual(git("symbolic-ref", "HEAD"), "refs/heads/v1")
        self.assertTrue(git("ls-remote", "--exit-code", bare_dir, "refs/heads/v1"))
        branchless = default_git_sync_runner(
            {"task": "push", "repo": src_dir}, parent_dir=self.tmpdir.name
        )
        self.assertEqual(branchless["status"], "succeeded", branchless["error"])
        self.assertEqual(json.loads(branchless["result_summary"])["branch"], "v1")

        branch_tip = git("rev-parse", "HEAD")
        tag_tip = git("commit-tree", "HEAD^{tree}", "-m", "Tag-only commit")
        git("tag", "--force", "v1", tag_tip)
        git("push", "origin", "refs/tags/v1")
        for local_exists in (True, False):
            with self.subTest(local_exists=local_exists):
                git("switch", "main")
                if not local_exists:
                    git("branch", "-D", "v1")
                pull = default_git_sync_runner(
                    {"task": "pull", "repo": src_dir, "branch": "v1"},
                    parent_dir=self.tmpdir.name,
                )
                self.assertEqual(pull["status"], "succeeded", pull["error"])
                self.assertEqual(git("symbolic-ref", "HEAD"), "refs/heads/v1")
                self.assertEqual(git("rev-parse", "HEAD"), branch_tip)

    def _make_tag_collision_repo(self) -> tuple:
        bare_dir = os.path.join(self.tmpdir.name, "tag-collide-remote.git")
        subprocess.run(["git", "init", "--bare", "-b", "main", bare_dir], check=True, capture_output=True)
        src_dir = os.path.join(self.tmpdir.name, "tag-collide-repo")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# tag-collide\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "remote", "add", "origin", bare_dir], cwd=src_dir, check=True)
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=src_dir, check=True, capture_output=True)
        return bare_dir, src_dir

    def test_git_sync_pull_branch_colliding_with_tag(self) -> None:
        bare_dir, src_dir = self._make_tag_collision_repo()
        subprocess.run(["git", "checkout", "-B", "v1"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "push", "-u", "origin", "v1"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "checkout", "main"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "branch", "-D", "v1"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "tag", "v1"], cwd=src_dir, check=True, capture_output=True)

        res = default_git_sync_runner(
            {
                "task": json.dumps(
                    {"action": "pull", "repo": src_dir, "branch": "v1"}
                ),
                "repo": src_dir,
                "branch": "v1",
            },
            parent_dir=self.tmpdir.name,
        )
        self.assertEqual(res["status"], "succeeded")
        meta = json.loads(res["result_summary"])
        self.assertTrue(meta["pulled"])
        self.assertEqual(meta["branch"], "v1")
        ab = subprocess.run(
            ["git", "-C", src_dir, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertIn(ab.stdout.strip(), ("v1", "heads/v1"))

    def test_git_sync_branchless_push_on_tag_named_branch(self) -> None:
        bare_dir, src_dir = self._make_tag_collision_repo()
        subprocess.run(["git", "tag", "v1"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "checkout", "-B", "v1"], cwd=src_dir, check=True, capture_output=True)

        res = default_git_sync_runner(
            {
                "task": json.dumps({"action": "push", "repo": src_dir}),
                "repo": src_dir,
            },
            parent_dir=self.tmpdir.name,
        )
        self.assertEqual(res["status"], "succeeded")
        meta = json.loads(res["result_summary"])
        self.assertEqual(meta["branch"], "v1")
        ls = subprocess.run(
            ["git", "ls-remote", "--exit-code", bare_dir, "refs/heads/v1"],
            capture_output=True,
            check=False,
        )
        self.assertEqual(ls.returncode, 0)
        ab = subprocess.run(
            ["git", "-C", src_dir, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertIn(ab.stdout.strip(), ("v1", "heads/v1"))


class _StubBroker:
    def __init__(self) -> None:
        self.completed = []
        self.posted = []

    def post(self, path, payload, timeout=15.0):
        self.posted.append((path, payload))
        if path == "/v1/worker/complete":
            self.completed.append(payload)
        return 200, {"ok": True}


class LocalMacWorkerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self._saved_env = {
            k: os.environ.get(k)
            for k in (
                "WORKER_STATE_DIR",
                "MAC_WORKER_ALLOWED_ROOTS",
                "DSBOT_HOME",
            )
        }
        for k in ("WORKER_STATE_DIR", "MAC_WORKER_ALLOWED_ROOTS"):
            os.environ.pop(k, None)
        os.environ["DSBOT_HOME"] = os.path.join(self.tmpdir.name, "isolated-dsbot-home")

    def tearDown(self) -> None:
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmpdir.cleanup()

    def test_unauthorized_paths_rejected(self) -> None:
        with self.assertRaises(RuntimeError):
            default_dsbot_runner(
                {"task": "x", "cwd": os.path.expanduser("~/.ssh")},
                "dsh",
                "patch.yml",
                mcp_url="",
            )
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/.ssh")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/.aws")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/Library")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/library/foo")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/.SSH")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/LIBRARY/Preferences")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/.hidden-dir")))
        self.assertFalse(is_authorized_local_path("/etc/passwd"))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~")))
        self.assertTrue(is_authorized_local_path(os.path.expanduser("~/some-project")))
        self.assertTrue(
            is_authorized_local_path(os.path.expanduser("~/some-project/nested/dir"))
        )
        self.assertTrue(
            is_authorized_local_path(os.path.expanduser("~/devin-agent-work/job-1"))
        )
        self.assertTrue(
            is_authorized_local_path(
                os.path.expanduser("~/.gemini/antigravity/scratch/mac-job-worker")
            )
        )

    def test_ensure_local_git_repo_gitfile_is_noop(self) -> None:
        d = os.path.join(self.tmpdir.name, "linked-wt")
        os.makedirs(d)
        gitfile = os.path.join(d, ".git")
        with open(gitfile, "w", encoding="utf-8") as f:
            f.write("gitdir: /private/tmp/real/.git/worktrees/linked-wt\n")
        _ensure_local_git_repo(d, "linked-wt")
        with open(gitfile, "r", encoding="utf-8") as f:
            self.assertTrue(f.read().startswith("gitdir:"))
        self.assertEqual(os.listdir(d), [".git"])

    def test_allowed_roots_env_disables_home_fallback(self) -> None:
        os.environ["MAC_WORKER_ALLOWED_ROOTS"] = self.tmpdir.name
        self.assertTrue(
            is_authorized_local_path(os.path.join(self.tmpdir.name, "proj"))
        )
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/some-project")))
        self.assertFalse(
            is_authorized_local_path(os.path.expanduser("~/devin-agent-work/job-1"))
        )
        self.assertFalse(
            is_authorized_local_path(os.path.expanduser("~/.gemini/antigravity/scratch/x"))
        )

    def test_authorized_local_path_case_insensitive(self) -> None:
        self.assertTrue(is_authorized_local_path(os.path.expanduser("~").upper() + "/some-new-project"))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~/.SSH")))
        self.assertFalse(is_authorized_local_path(os.path.expanduser("~").lower() + "/LIBRARY/foo"))
        os.environ["MAC_WORKER_ALLOWED_ROOTS"] = os.path.expanduser("~").upper() + "/Devin-Agent-Work"
        try:
            self.assertTrue(
                is_authorized_local_path(os.path.expanduser("~").lower() + "/devin-agent-work/job-9")
            )
            self.assertFalse(is_authorized_local_path(os.path.expanduser("~/other-dir")))
        finally:
            os.environ.pop("MAC_WORKER_ALLOWED_ROOTS", None)

    def test_flush_recovers_claim_and_preserves_appends(self) -> None:
        spool = os.path.join(self.tmpdir.name, "decisions.jsonl")
        claim = f"{spool}.flushing"
        with open(claim, "w", encoding="utf-8") as f:
            f.write(json.dumps({"d": "claimed"}) + "\n")
        with open(spool, "w", encoding="utf-8") as f:
            f.write(json.dumps({"d": "spooled"}) + "\n")

        posted: list = []
        appended: list = []

        class AppendBroker(_StubBroker):
            def post(self, path, payload, timeout=15.0):
                if path == "/v1/decisions":
                    posted.append(payload)
                    if not appended:
                        appended.append(True)
                        with open(spool, "a", encoding="utf-8") as af:
                            af.write(json.dumps({"d": "concurrent"}) + "\n")
                return super().post(path, payload, timeout)

        worker = MacJobWorker(
            broker=AppendBroker(),
            worker_id="mac-test",
            state_dir=os.path.join(self.tmpdir.name, "state"),
            dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "ok"},
        )
        n = worker.flush_pending_decisions(spool)
        self.assertEqual(n, 2)
        self.assertEqual(posted, [{"d": "claimed"}, {"d": "spooled"}])
        self.assertFalse(os.path.exists(claim))
        self.assertTrue(os.path.exists(spool))
        with open(spool, "r", encoding="utf-8") as f:
            self.assertEqual(
                [json.loads(ln) for ln in f if ln.strip()], [{"d": "concurrent"}]
            )
        self.assertEqual(worker.flush_pending_decisions(spool), 1)
        self.assertFalse(os.path.exists(spool))

    def test_dir_lock_timeout_and_stale_reclaim(self) -> None:
        lock = os.path.join(self.tmpdir.name, "x.lock")
        os.mkdir(lock)
        with self.assertRaises(TimeoutError):
            _acquire_dir_lock(lock, timeout_sec=0.05, stale_sec=60.0)
        old = time.time() - 120
        os.utime(lock, (old, old))
        _acquire_dir_lock(lock, timeout_sec=1.0, stale_sec=30.0)
        _release_dir_lock(lock)
        self.assertFalse(os.path.exists(lock))

    def test_flush_concurrent_calls_no_loss(self) -> None:
        spool = os.path.join(self.tmpdir.name, "decisions.jsonl")
        claim = f"{spool}.flushing"
        with open(spool, "w", encoding="utf-8") as f:
            f.write(json.dumps({"d": "first"}) + "\n")
            f.write(json.dumps({"d": "second"}) + "\n")

        calls: list = []
        release = threading.Event()

        class FlakyBroker(_StubBroker):
            def post(self, path, payload, timeout=15.0):
                if path == "/v1/decisions":
                    calls.append(payload)
                    if len(calls) == 1:
                        release.wait(5)
                        return 500, {"ok": False}
                return super().post(path, payload, timeout)

        worker = MacJobWorker(
            broker=FlakyBroker(),
            worker_id="mac-test",
            state_dir=os.path.join(self.tmpdir.name, "state"),
            dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "ok"},
        )
        results: list = []
        t1 = threading.Thread(
            target=lambda: results.append(worker.flush_pending_decisions(spool))
        )
        t1.start()
        time.sleep(0.2)
        t2 = threading.Thread(
            target=lambda: results.append(worker.flush_pending_decisions(spool))
        )
        t2.start()
        release.set()
        t1.join(timeout=10)
        t2.join(timeout=20)
        self.assertEqual(sorted(results), [0, 2])
        self.assertEqual(
            calls, [{"d": "first"}, {"d": "first"}, {"d": "second"}]
        )
        self.assertFalse(os.path.exists(claim))
        self.assertFalse(os.path.exists(spool))

    def test_git_sync_push_fails_on_detached_head(self) -> None:
        bare_dir = os.path.join(self.tmpdir.name, "detached-remote.git")
        subprocess.run(["git", "init", "--bare", "-b", "main", bare_dir], check=True, capture_output=True)
        src_dir = os.path.join(self.tmpdir.name, "detached-repo")
        subprocess.run(["git", "init", "-b", "main", src_dir], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=src_dir, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=src_dir, check=True)
        with open(os.path.join(src_dir, "README.md"), "w", encoding="utf-8") as f:
            f.write("# detached\n")
        subprocess.run(["git", "add", "-A"], cwd=src_dir, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=src_dir, check=True, capture_output=True)
        subprocess.run(["git", "remote", "add", "origin", bare_dir], cwd=src_dir, check=True)
        subprocess.run(["git", "checkout", "--detach", "HEAD"], cwd=src_dir, check=True, capture_output=True)

        res = default_git_sync_runner(
            {"task": json.dumps({"action": "push", "repo": src_dir}), "repo": src_dir},
            parent_dir=self.tmpdir.name,
        )
        self.assertEqual(res["status"], "failed")
        self.assertIn("detached HEAD", res["error"])

    def test_git_sync_rejects_invalid_branch_name(self) -> None:
        src_dir = os.path.join(self.tmpdir.name, "invalid-branch-repo")
        os.mkdir(src_dir)
        for bad_branch in ("--evil", "bad..name"):
            with self.subTest(branch=bad_branch):
                res = default_git_sync_runner(
                    {
                        "task": json.dumps({"action": "pull", "repo": src_dir, "branch": bad_branch}),
                        "repo": src_dir,
                        "branch": bad_branch,
                    },
                    parent_dir=self.tmpdir.name,
                )
                self.assertEqual(res["status"], "failed")
                self.assertIn("Invalid Git branch name", res["error"])

    def test_dsbot_runner_local_mcp_bot_and_group_waiting(self) -> None:
        calls: list[tuple[str, dict]] = []
        mode = {"scenario": "bot"}

        class FakeMcpHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def do_POST(self) -> None:
                if self.headers.get("Authorization") != "Bearer test-mcp-tok":
                    self.send_response(401)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                method = req.get("method")
                params = req.get("params") or {}
                tool_name = params.get("name")
                args = params.get("arguments") or {}
                calls.append((tool_name or method, args))

                if tool_name == "list_bots":
                    result = {
                        "bots": [
                            {"id": "helper", "name": "Helper", "main": False, "working": False},
                            {"id": "chief", "name": "Chief", "main": True, "working": False},
                        ]
                    }
                elif tool_name == "send_to_bot":
                    result = {"sent": True, "after": 1000}
                elif tool_name == "send_to_group":
                    result = {"sent": True, "after": 2000}
                elif tool_name == "wait_for_reply":
                    if mode["scenario"] == "bot":
                        result = {
                            "done": True,
                            "working": False,
                            "after": 1500,
                            "messages": [
                                {
                                    "kind": "assistant",
                                    "from": "Chief",
                                    "text": "Opened PR https://github.com/callingforhelp/DS-Bot/pull/99",
                                    "time": 1500,
                                }
                            ],
                        }
                    else:
                        result = {"done": False, "working": True, "after": 2000, "messages": []}
                elif tool_name == "list_waiting":
                    if mode["scenario"] == "group_waiting":
                        result = {
                            "waiting": [
                                {
                                    "kind": "approval",
                                    "bot": "Coder",
                                    "group": "Ops",
                                    "tool": "bash",
                                    "reason": "run deploy",
                                }
                            ],
                            "answerIn": "DS Bot on this computer",
                        }
                    else:
                        result = {"waiting": [], "answerIn": "DS Bot on this computer"}
                else:
                    result = {}

                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(result)}],
                            "structuredContent": result,
                        },
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeMcpHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            mcp_url = f"http://127.0.0.1:{srv.server_address[1]}/mcp"
            with patch("worker.subprocess.run") as sub_run:
                res = default_dsbot_runner(
                    {"task": "check PR", "timeout_sec": 30},
                    "/nonexistent/dsh",
                    "/nonexistent/patch.yml",
                    mcp_url=mcp_url,
                    mcp_token="test-mcp-tok",
                    idle_grace_sec=0,
                )
                sub_run.assert_not_called()
            self.assertEqual(res["status"], "succeeded")
            self.assertEqual(res["pr_url"], "https://github.com/callingforhelp/DS-Bot/pull/99")
            self.assertIn("[Chief] Opened PR", res["result_summary"])
            self.assertEqual([c[0] for c in calls[:3]], ["list_bots", "send_to_bot", "wait_for_reply"])
            self.assertEqual(calls[1][1]["bot"], "Chief")

            calls.clear()
            mode["scenario"] = "group_waiting"
            with patch("worker.subprocess.run") as sub_run:
                res_g = default_dsbot_runner(
                    {"task": "@Coder deploy", "group": "Ops", "timeout_sec": 2},
                    "/nonexistent/dsh",
                    "/nonexistent/patch.yml",
                    mcp_url=mcp_url,
                    mcp_token="test-mcp-tok",
                    poll_sleep_sec=0.05,
                )
                sub_run.assert_not_called()
            self.assertEqual(res_g["status"], "succeeded")
            self.assertIn("[LOCAL_DSBOT_WAITING]", res_g["result_summary"])
            self.assertIn("run deploy", res_g["result_summary"])
            self.assertEqual(calls[0], ("send_to_group", {"group": "Ops", "text": "@Coder deploy"}))
        finally:
            srv.shutdown()
            srv.server_close()

    def test_dsbot_runner_fallback_only_before_send(self) -> None:
        # Unreachable MCP fails before send -> safe fallback to headless CLI
        headless_ok = subprocess.CompletedProcess(
            args=["dsh"], returncode=0, stdout="headless reply", stderr=""
        )
        with patch("worker.subprocess.run", return_value=headless_ok) as sub_run:
            res = default_dsbot_runner(
                {"task": "fallback task", "bot": "Chief", "timeout_sec": 10},
                "/usr/local/bin/dsh",
                "/tmp/patch.yml",
                mcp_url="http://127.0.0.1:1/mcp",
                mcp_token="test-mcp-tok",
            )
            sub_run.assert_called_once()
        self.assertEqual(res["status"], "succeeded")
        self.assertEqual(res["result_summary"], "headless reply")

        # Post-send wait error must NOT fall back to headless CLI (prevents duplicate execution)
        class FailWaitHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                tool_name = (req.get("params") or {}).get("name")
                if tool_name == "send_to_bot":
                    result = {"sent": True, "after": 1000}
                    body = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": req.get("id"),
                            "result": {
                                "content": [{"type": "text", "text": json.dumps(result)}],
                                "structuredContent": result,
                            },
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b"wait failed")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FailWaitHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with patch("worker.subprocess.run") as sub_run:
                res_err = default_dsbot_runner(
                    {"task": "do once", "bot": "Chief", "timeout_sec": 10},
                    "/usr/local/bin/dsh",
                    "/tmp/patch.yml",
                    mcp_url=f"http://127.0.0.1:{srv.server_address[1]}/mcp",
                    mcp_token="test-mcp-tok",
                )
                sub_run.assert_not_called()
            self.assertEqual(res_err["status"], "failed")
            self.assertIn("MCP HTTP 500", res_err["error"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_dsbot_runner_retries_empty_done_during_cold_rollover(self) -> None:
        wait_calls = 0

        class RolloverHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def do_POST(self) -> None:
                nonlocal wait_calls
                length = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                tool_name = (req.get("params") or {}).get("name")
                if tool_name == "send_to_bot":
                    result = {"sent": True, "after": 1000}
                elif tool_name == "wait_for_reply":
                    wait_calls += 1
                    if wait_calls == 1:
                        result = {"done": True, "working": False, "after": 1000, "messages": []}
                    else:
                        result = {
                            "done": True,
                            "working": False,
                            "after": 1600,
                            "messages": [
                                {"kind": "bot", "from": "Chief", "text": "COLD_ROLLOVER_OK", "time": 1600}
                            ],
                        }
                elif tool_name == "read_chat":
                    result = {"working": False, "messages": []}
                elif tool_name == "list_waiting":
                    result = {"waiting": [], "answerIn": "DS Bot on this computer"}
                else:
                    result = {}

                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(result)}],
                            "structuredContent": result,
                        },
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), RolloverHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            res = run_dsbot_via_local_mcp(
                {"task": "hi", "bot": "Chief", "timeout_sec": 10},
                f"http://127.0.0.1:{srv.server_address[1]}/mcp",
                "test-mcp-tok",
                empty_done_grace_sec=5.0,
                idle_grace_sec=0,
                poll_sleep_sec=0.05,
            )
            self.assertEqual(res["status"], "succeeded")
            self.assertIn("COLD_ROLLOVER_OK", res["result_summary"])
            self.assertGreaterEqual(wait_calls, 2)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_dsbot_runner_collects_the_reply_after_an_approval(self) -> None:
        # The first idle reply is the pre-approval note. The pass arrives in a
        # later turn, after the card has been open longer than the idle grace.
        state = {"waits": 0}

        def handle(name: str, args: dict) -> dict:
            if name == "send_to_bot":
                return {"sent": True, "after": 1000}
            if name == "list_waiting":
                if state["waits"] < 4:
                    return {
                        "waiting": [
                            {"kind": "question", "bot": "Chief", "question": "Run it?"}
                        ]
                    }
                return {"waiting": []}
            if name == "wait_for_reply":
                state["waits"] += 1
                after = int(args.get("after") or 0)
                if state["waits"] == 1:
                    msgs = [
                        {
                            "kind": "bot",
                            "from": "Chief",
                            "text": "I'll inspect the launcher",
                            "time": 1100,
                        }
                    ]
                elif state["waits"] < 4:
                    return {"done": True, "working": False, "after": after, "messages": []}
                else:
                    msgs = [
                        {"kind": "bot", "from": "Chief", "text": "It passed", "time": 2000}
                    ]
                fresh = [m for m in msgs if int(m["time"]) > after]
                return {
                    "done": True,
                    "working": False,
                    "after": max([after, *[int(m["time"]) for m in fresh]], default=after),
                    "messages": fresh,
                }
            if name == "read_chat":
                return {"messages": [], "working": False}
            return {}

        srv, mcp_url = self._start_fake_mcp(handle)
        try:
            res = run_dsbot_via_local_mcp(
                {"task": "run the gauge", "bot": "Chief", "timeout_sec": 5},
                mcp_url,
                "tok",
                idle_grace_sec=0.2,
                poll_sleep_sec=0.15,
            )
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(res["status"], "succeeded")
        self.assertIn("I'll inspect the launcher", res["result_summary"])
        self.assertIn("It passed", res["result_summary"])
        self.assertNotIn("LOCAL_DSBOT_WAITING", res["result_summary"])

    def test_worker_advertises_dsbot_git_sync_and_rejects_paradev(self) -> None:
        stub = _StubBroker()
        worker = MacJobWorker(
            broker=stub,
            worker_id="mac-test",
            state_dir=os.path.join(self.tmpdir.name, "state"),
            dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "ok"},
        )
        worker.reconcile()
        worker.poll_once()
        caps = [
            payload.get("capabilities")
            for path, payload in stub.posted
            if path in ("/v1/worker/reconcile", "/v1/worker/claim")
        ]
        self.assertEqual(caps, [["dsbot", "git_sync"], ["dsbot", "git_sync"]])

        payload = worker.execute_job(
            {"job_id": "job-old", "target": "paradev", "task": "legacy"}
        )
        self.assertEqual(payload["status"], "failed")
        self.assertIn("ParaDev removed", payload["error"])

    def test_http_health_probe_and_tunnel_watchdog_recovers(self) -> None:
        healthy = {"ok": False}

        class ReadyHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/ready" and healthy["ok"]:
                    body = b'{"ready":true}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(503)
                    self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), ReadyHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            probe = HttpHealthProbe(
                f"http://127.0.0.1:{srv.server_address[1]}/ready", timeout=2.0
            )
            self.assertFalse(probe())
            healthy["ok"] = True
            self.assertTrue(probe())

            tunnel = SsmTunnelManager(
                broker=None,
                profile="flinter",
                region="us-east-2",
                instance_id="i-test",
                remote_port=8080,
                local_port=8080,
                health_check=probe,
                label="cloud-handoff",
            )
            calls = []
            called_ev = threading.Event()
            orig_ensure = tunnel.ensure_connected

            def tracked_ensure(ev):
                calls.append(tunnel.is_healthy())
                res = orig_ensure(ev)
                called_ev.set()
                return res

            tunnel.ensure_connected = tracked_ensure
            stop_ev = threading.Event()
            wt = start_tunnel_watchdog(tunnel, stop_ev, interval_sec=0.05)
            self.assertTrue(called_ev.wait(timeout=2.0))
            stop_ev.set()
            wt.join(timeout=2.0)
            self.assertFalse(wt.is_alive())
            self.assertTrue(calls and calls[0] is True)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_frame_dsbot_task_marks_probes_without_touching_normal_jobs(self) -> None:
        raw = "Reply with PONG."
        self.assertEqual(
            _frame_dsbot_task({"aws_session_id": "web-chat-42", "role": "worker"}, raw),
            raw,
        )
        framed_e2e = _frame_dsbot_task({"aws_session_id": "e2e-0310"}, raw)
        self.assertTrue(framed_e2e.startswith(_PROBE_BANNER_PREFIX))
        self.assertIn("(session=e2e-0310)", framed_e2e)
        self.assertTrue(framed_e2e.endswith(raw))
        # Role=probe triggers framing even without prefix and never double-frames.
        framed_role = _frame_dsbot_task({"aws_session_id": "custom", "role": "probe"}, raw)
        self.assertTrue(framed_role.startswith(_PROBE_BANNER_PREFIX))
        self.assertEqual(
            _frame_dsbot_task({"aws_session_id": "e2e-0310"}, framed_e2e),
            framed_e2e,
        )

    def test_long_poll_claim_wakes_worker_poll_once(self) -> None:
        from broker import BrokerStore, ThreadingHTTPServer, make_handler

        store = BrokerStore(os.path.join(self.tmpdir.name, "jobs-lp.db"))
        srv = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            make_handler(store, producer_token="prod-tok", worker_token="work-tok"),
        )
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            client = BrokerClient(f"http://127.0.0.1:{srv.server_address[1]}", "work-tok")
            worker = MacJobWorker(
                broker=client,
                worker_id="mac-lp",
                state_dir=os.path.join(self.tmpdir.name, "state-lp"),
                dsbot_runner=lambda job: {"status": "succeeded", "result_summary": "lp-ok"},
                claim_wait_sec=5.0,
            )
            claimed: dict[str, object] = {}

            def run_poll() -> None:
                t0 = time.monotonic()
                claimed["res"] = worker.poll_once()
                claimed["elapsed"] = time.monotonic() - t0

            th = threading.Thread(target=run_poll, daemon=True)
            th.start()
            time.sleep(0.15)
            store.enqueue_job(
                {"target": "dsbot", "task": "ping", "aws_session_id": "lp-1", "bot": "Chief"}
            )
            th.join(timeout=4.0)
            self.assertFalse(th.is_alive())
            self.assertLess(claimed["elapsed"], 2.0)
            self.assertEqual(claimed["res"]["status"], "succeeded")
            self.assertEqual(claimed["res"]["result_summary"], "lp-ok")
        finally:
            srv.shutdown()
            srv.server_close()
            store.close()

    def test_context_mirror_bidirectional_sync_and_dedup(self) -> None:
        from broker import BrokerStore, ThreadingHTTPServer as THS, make_handler as mk_handler

        store = BrokerStore(os.path.join(self.tmpdir.name, "jobs-ctx.db"))
        ec2_team_dir = os.path.join(self.tmpdir.name, "ec2_team_mem")
        os.makedirs(ec2_team_dir, exist_ok=True)
        ec2_srv = THS(
            ("127.0.0.1", 0),
            mk_handler(
                store,
                producer_token="prod-tok",
                worker_token="work-tok",
                team_memory_dir=ec2_team_dir,
            ),
        )
        threading.Thread(target=ec2_srv.serve_forever, daemon=True).start()
        try:
            dsbot_home = os.path.join(self.tmpdir.name, "mac_dsbot")
            team_dir = os.path.join(dsbot_home, "bot", "memory", "team")
            bot_mem_dir = os.path.join(dsbot_home, "bot", "memory", "bots", "b1")
            sum_dir = os.path.join(dsbot_home, "bot", "memory", "summaries")
            os.makedirs(team_dir, exist_ok=True)
            os.makedirs(bot_mem_dir, exist_ok=True)
            os.makedirs(sum_dir, exist_ok=True)
            with open(os.path.join(dsbot_home, "bot", "state.json"), "w", encoding="utf-8") as f:
                json.dump({"bots": {"b1": {"name": "Devin Manager"}}}, f)
            with open(os.path.join(team_dir, "MEMORY.md"), "w", encoding="utf-8") as f:
                f.write("# Memory\n\n## Index\n- [[shared]]\n")
            with open(os.path.join(team_dir, "shared.md"), "w", encoding="utf-8") as f:
                f.write("- User prefers concise reports\n- Bad: xoxb-test-secret123456789012345\n")
            with open(os.path.join(team_dir, "cloud-mirror.md"), "w", encoding="utf-8") as f:
                f.write("SHOULD_NOT_ECHO_BACK\n")
            with open(os.path.join(bot_mem_dir, "notes.md"), "w", encoding="utf-8") as f:
                f.write("- Devin manages DS-Bot PRs\n")
            with open(os.path.join(sum_dir, "2026-11-23.md"), "w", encoding="utf-8") as f:
                f.write("- Upgraded DS-Bot to 0.3.10\n")

            class McpHandler(BaseHTTPRequestHandler):
                def log_message(self, fmt: str, *args) -> None:
                    return

                def do_POST(self) -> None:
                    length = int(self.headers.get("Content-Length") or 0)
                    req = json.loads(self.rfile.read(length).decode("utf-8"))
                    args = (req.get("params") or {}).get("arguments") or {}
                    bot = args.get("bot")
                    res = {
                        "messages": [
                            {"kind": "user", "text": f"Working on repo for {bot}"},
                            {"kind": "bot", "from": bot, "text": f"Ready in {bot} with sk-test-1234567890abcdef1234"},
                        ]
                    }
                    body = json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": req.get("id"),
                            "result": {
                                "content": [{"type": "text", "text": json.dumps(res)}],
                                "structuredContent": res,
                            },
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            mcp_srv = THS(("127.0.0.1", 0), McpHandler)
            threading.Thread(target=mcp_srv.serve_forever, daemon=True).start()
            try:
                client = BrokerClient(
                    f"http://127.0.0.1:{ec2_srv.server_address[1]}", "work-tok"
                )
                sync_mgr = ContextSyncManager(
                    broker=client,
                    dsbot_home=dsbot_home,
                    state_dir=os.path.join(self.tmpdir.name, "sync-state"),
                    mcp_url=f"http://127.0.0.1:{mcp_srv.server_address[1]}/mcp",
                    mcp_token="tok",
                    primary_bots=("Devin Manager",),
                )
                self.assertTrue(sync_mgr.sync_to_ec2())
                self.assertFalse(sync_mgr.sync_to_ec2())  # unchanged hash -> deduped

                with open(os.path.join(ec2_team_dir, "mac-mirror.md"), "r", encoding="utf-8") as f:
                    ec2_mirrored = f.read()
                self.assertIn("User prefers concise reports", ec2_mirrored)
                self.assertIn("Devin Manager", ec2_mirrored)
                self.assertIn("Working on repo for Devin Manager", ec2_mirrored)
                self.assertNotIn("SHOULD_NOT_ECHO_BACK", ec2_mirrored)
                self.assertNotIn("xoxb-test-secret123456789012345", ec2_mirrored)
                self.assertNotIn("sk-test-1234567890abcdef1234", ec2_mirrored)

                # Simulate EC2 /cloud recording a note -> Mac pulls into cloud-mirror.md
                store.add_cloud_note(
                    channel="D0CKFEVJF0X",
                    thread_ts="1700.9",
                    bot_name="Chief",
                    prompt_excerpt="/cloud check CI",
                    reply_excerpt="All checks green on dev",
                )
                pulled = sync_mgr.pull_cloud_notes()
                self.assertEqual(pulled, 1)
                self.assertEqual(sync_mgr.pull_cloud_notes(), 0)
                with open(os.path.join(team_dir, "cloud-mirror.md"), "r", encoding="utf-8") as f:
                    mac_cloud = f.read()
                self.assertIn("All checks green on dev", mac_cloud)
                with open(os.path.join(team_dir, "MEMORY.md"), "r", encoding="utf-8") as f:
                    idx = f.read()
                self.assertIn("- [[shared]]", idx)
                self.assertIn("- [[cloud-mirror]]", idx)
            finally:
                mcp_srv.shutdown()
                mcp_srv.server_close()
        finally:
            ec2_srv.shutdown()
            ec2_srv.server_close()
            store.close()

    def _start_fake_mcp(self, tool_fn, *, expected_token: str = "tok"):
        class FakeMcp(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def do_POST(self) -> None:
                if self.headers.get("Authorization") != f"Bearer {expected_token}":
                    self.send_response(401)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                params = req.get("params") or {}
                tool_name = params.get("name") or ""
                args = params.get("arguments") or {}
                res = tool_fn(tool_name, args)
                body = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(res)}],
                            "structuredContent": res,
                        },
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeMcp)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/mcp"

    @staticmethod
    def _write_state_json(dsbot_home: str, payload: dict) -> str:
        bot_dir = os.path.join(dsbot_home, "bot")
        os.makedirs(bot_dir, exist_ok=True)
        path = os.path.join(bot_dir, "state.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        return path

    def _start_fake_gateway(self, tool_fn, get_fn, *, expected_token: str = "tok"):
        """Fake Unified API Gateway: POST /mcp JSON-RPC plus GET /v1/* JSON."""

        class FakeGateway(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args) -> None:
                return

            def _send_json(self, code: int, payload: dict) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _authorized(self) -> bool:
                return self.headers.get("Authorization") == f"Bearer {expected_token}"

            def do_GET(self) -> None:
                if not self._authorized():
                    self._send_json(401, {"error": "unauthorized"})
                    return
                path = urllib.parse.urlparse(self.path).path
                try:
                    payload = get_fn(path)
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                    return
                self._send_json(200, payload)

            def do_POST(self) -> None:
                if not self._authorized():
                    self._send_json(401, {"error": "unauthorized"})
                    return
                length = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(length).decode("utf-8"))
                params = req.get("params") or {}
                tool_name = params.get("name") or ""
                args = params.get("arguments") or {}
                try:
                    res = tool_fn(tool_name, args)
                    result = {
                        "content": [{"type": "text", "text": json.dumps(res)}],
                        "structuredContent": res,
                    }
                except Exception as exc:
                    msg = str(exc)
                    low = msg.lower()
                    code = (
                        "api/scope-required"
                        if "scope-required" in low or "not available" in low
                        else "api/error"
                    )
                    result = {
                        "isError": True,
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(
                                    {"error": {"code": code, "message": msg}}
                                ),
                            }
                        ],
                    }
                self._send_json(
                    200,
                    {
                        "jsonrpc": "2.0",
                        "id": req.get("id"),
                        "result": result,
                    },
                )

        srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeGateway)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/mcp"

    def test_collect_local_waiting_items_enriches_state_and_scopes_bots(self) -> None:
        with tempfile.TemporaryDirectory() as dsbot_home:
            self._write_state_json(
                dsbot_home,
                {
                    "bots": {
                        "b1": {"id": "b1", "name": "Chief", "sessionId": "s1"},
                        "b2": {"id": "b2", "name": "PrivateBot", "private": True, "sessionId": "s2"},
                        "b3": {"id": "b3", "name": "UnlistedBot", "sessionId": "s3"},
                    },
                    "rooms": {
                        "r1": {"id": "r1", "name": "Ops", "sessions": {"b1": "gs1"}},
                    },
                    "sessions": {
                        "s_alias": {"self": "b1"},
                    },
                    "questions": {
                        "s1": {
                            "id": "q-111",
                            "question": "Deploy to prod?",
                            "detail": "Migration v4 ready",
                            "options": [
                                {"label": "Ship it", "description": "Deploy now"},
                                {"label": "Hold"},
                            ],
                            "multiSelect": False,
                            "allowCustom": False,
                        },
                        "s2": {
                            "id": "q-priv",
                            "question": "Secret question?",
                            "options": [{"label": "Secret"}],
                        },
                    },
                    "views": {
                        "s_alias": {
                            "id": "v-222",
                            "title": "Release gate",
                            "view": {
                                "type": "stack",
                                "children": [
                                    {"type": "text", "text": "All checks green"},
                                    {
                                        "type": "confirm",
                                        "confirmLabel": "Approve Release",
                                        "cancelLabel": "Abort",
                                    },
                                ],
                            },
                        },
                        "s1_issue": {
                            "id": "v-issue",
                            "title": "DS Bot issue draft",
                            "callSessionId": "s1",
                            "issueDraft": {"title": "bug"},
                        },
                        "s2": {
                            "id": "v-priv",
                            "title": "Private View",
                            "view": {"type": "submit", "label": "SecretAction"},
                        },
                        "s3": {
                            "id": "v-unlisted",
                            "title": "Unlisted View",
                            "view": {"type": "submit", "label": "UnlistedAction"},
                        },
                    },
                },
            )

            def handle_tool(name: str, _args: dict) -> dict:
                if name == "list_waiting":
                    return {
                        "waiting": [
                            {"kind": "question", "bot": "Chief", "question": "Deploy to prod?"},
                            {
                                "kind": "approval",
                                "bot": "Chief",
                                "group": "Ops",
                                "tool": "bash",
                                "reason": "restart nginx",
                            },
                        ],
                        "answerIn": "DS Bot on this computer",
                    }
                if name == "list_bots":
                    return {
                        "bots": [
                            {"id": "b1", "name": "Chief", "main": True, "working": False}
                        ]
                    }
                return {}

            srv, mcp_url = self._start_fake_mcp(handle_tool)
            try:
                items = collect_local_waiting_items(mcp_url, "tok", dsbot_home=dsbot_home)
            finally:
                srv.shutdown()
                srv.server_close()

            by_kind = {item["kind"]: item for item in items}
            self.assertEqual(len(items), 3)
            self.assertEqual(set(by_kind.keys()), {"question", "approval", "view"})

            q = by_kind["question"]
            self.assertEqual(q["id"], "q-111")
            self.assertEqual(q["detail"], "Migration v4 ready")
            self.assertEqual(q["options"], ["Ship it", "Hold"])
            self.assertFalse(q["multiSelect"])
            self.assertFalse(q["allowCustom"])
            self.assertEqual(q["idempotency_key"], "dsbot_q:q-111")

            v = by_kind["view"]
            self.assertEqual(v["id"], "v-222")
            self.assertEqual(v["bot"], "Chief")
            self.assertEqual(v["title"], "Release gate")
            self.assertEqual(v["detail"], "All checks green")
            self.assertEqual(v["options"], ["Approve Release", "Abort"])
            self.assertEqual(v["idempotency_key"], "dsbot_v:v-222")

            a = by_kind["approval"]
            expected_a_hash = hashlib.sha1(b"restart nginx").hexdigest()[:12]
            self.assertEqual(a["idempotency_key"], f"dsbot_a:Chief:Ops:bash:{expected_a_hash}")

            # Corrupt state.json gracefully falls back to deterministic question hash key
            corrupt_path = os.path.join(dsbot_home, "bot", "state.json")
            with open(corrupt_path, "w", encoding="utf-8") as f:
                f.write("{broken json")
            srv2, mcp_url2 = self._start_fake_mcp(handle_tool)
            try:
                fallback_items = collect_local_waiting_items(mcp_url2, "tok", dsbot_home=dsbot_home)
            finally:
                srv2.shutdown()
                srv2.server_close()
            q_fb = next(i for i in fallback_items if i["kind"] == "question")
            expected_q_hash = hashlib.sha1(b"Deploy to prod?").hexdigest()[:12]
            self.assertEqual(q_fb["idempotency_key"], f"dsbot_q:Chief:{expected_q_hash}")

    def test_dsbot_runner_formats_waiting_question_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as dsbot_home:
            self._write_state_json(
                dsbot_home,
                {
                    "bots": {"b1": {"id": "b1", "name": "Chief", "sessionId": "s1"}},
                    "questions": {
                        "s1": {
                            "id": "q-fmt",
                            "question": "Choose deploy target?",
                            "detail": "Staging passes smoke suite",
                            "options": [{"label": "Staging"}, {"label": "Production"}],
                        }
                    },
                },
            )

            def handle_tool(name: str, _args: dict) -> dict:
                if name == "send_to_bot":
                    return {"sent": True, "after": 100}
                if name == "wait_for_reply":
                    return {"done": False, "working": True, "after": 100, "messages": []}
                if name == "list_bots":
                    return {"bots": [{"id": "b1", "name": "Chief"}]}
                if name == "list_waiting":
                    return {
                        "waiting": [
                            {
                                "kind": "question",
                                "bot": "Chief",
                                "question": "Choose deploy target?",
                            }
                        ]
                    }
                return {}

            srv, mcp_url = self._start_fake_mcp(handle_tool)
            try:
                res = run_dsbot_via_local_mcp(
                    {"task": "deploy", "bot": "Chief", "timeout_sec": 2},
                    mcp_url,
                    "tok",
                    dsbot_home=dsbot_home,
                    poll_sleep_sec=0.05,
                )
            finally:
                srv.shutdown()
                srv.server_close()

            self.assertEqual(res["status"], "succeeded")
            summary = res["result_summary"]
            self.assertTrue(summary.startswith("[LOCAL_DSBOT_WAITING] "))
            self.assertIn("Choose deploy target?", summary)
            self.assertIn("Staging passes smoke suite", summary)
            self.assertIn("1. Staging", summary)
            self.assertIn("2. Production", summary)
            self.assertIn("q-fmt", summary)
            self.assertNotIn('{"kind":', summary)

    def test_waiting_sync_manager_mirrors_dedups_and_reconciles(self) -> None:
        from broker import BrokerStore, ThreadingHTTPServer as THS, make_handler as mk_handler

        store = BrokerStore(os.path.join(self.tmpdir.name, "jobs-waiting.db"))
        srv = THS(
            ("127.0.0.1", 0),
            mk_handler(store, producer_token="prod-tok", worker_token="work-tok"),
        )
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as dsbot_home:
                state_holder = {
                    "waiting": [
                        {
                            "kind": "question",
                            "id": "q-sync-1",
                            "bot": "Chief",
                            "question": "Use blue-green?",
                            "detail": "Zero downtime rollout",
                            "options": ["Blue-green", "Rolling"],
                        },
                        {
                            "kind": "approval",
                            "id": "a-sync-1",
                            "bot": "Coder",
                            "group": "Ops",
                            "tool": "bash",
                            "reason": "systemctl restart app",
                        },
                        {
                            "kind": "view",
                            "id": "v-sync-1",
                            "bot": "Chief",
                            "title": "Confirm checklist",
                        },
                    ]
                }
                self._write_state_json(
                    dsbot_home,
                    {
                        "bots": {"b1": {"id": "b1", "name": "Chief", "sessionId": "s1"}},
                        "views": {
                            "s1": {
                                "id": "v-sync-1",
                                "title": "Confirm checklist",
                                "view": {
                                    "type": "confirm",
                                    "confirmLabel": "Confirm",
                                    "cancelLabel": "Cancel",
                                },
                            }
                        },
                    },
                )

                def handle_tool(name: str, _args: dict) -> dict:
                    if name == "list_waiting":
                        return {"waiting": list(state_holder["waiting"])}
                    if name == "list_bots":
                        return {"bots": [{"id": "b1", "name": "Chief"}]}
                    return {}

                mcp_srv, mcp_url = self._start_fake_mcp(handle_tool)
                try:
                    raw_client = BrokerClient(
                        f"http://127.0.0.1:{srv.server_address[1]}", "work-tok"
                    )
                    http_calls: list[tuple[str, dict]] = []

                    class CountingBrokerClient:
                        def post(self, path: str, payload: dict, timeout: float = 15.0):
                            http_calls.append((path, payload))
                            return raw_client.post(path, payload, timeout=timeout)

                        def get(self, path: str, timeout: float = 15.0):
                            return raw_client.get(path, timeout=timeout)

                    aws_dec, _ = store.create_decision(
                        {
                            "title": "Unrelated AWS decision",
                            "source_env": "aws",
                            "idempotency_key": "aws-keep-1",
                        }
                    )

                    sync_mgr = WaitingSyncManager(
                        client=CountingBrokerClient(),
                        mcp_url=mcp_url,
                        mcp_token="tok",
                        dsbot_home=dsbot_home,
                    )
                    self.assertTrue(sync_mgr.sync_once())
                    post_paths = [p for p, _ in http_calls]
                    self.assertEqual(post_paths.count("/v1/decisions"), 2)
                    self.assertEqual(post_paths.count("/v1/worker/decisions/native-approval"), 1)
                    self.assertEqual(post_paths.count("/v1/worker/decisions/reconcile"), 1)

                    pending = store.list_decisions(status="pending", limit=20)
                    by_key = {d["idempotency_key"]: d for d in pending}
                    self.assertIn("dsbot_q:q-sync-1", by_key)
                    self.assertIn("dsbot_a:a-sync-1", by_key)
                    self.assertIn("dsbot_v:v-sync-1", by_key)
                    self.assertIn("aws-keep-1", by_key)
                    self.assertEqual(by_key["dsbot_q:q-sync-1"]["kind"], "question")
                    self.assertEqual(by_key["dsbot_q:q-sync-1"]["card_id"], "q-sync-1")
                    self.assertEqual(by_key["dsbot_q:q-sync-1"]["options"], ["Blue-green", "Rolling"])
                    self.assertEqual(by_key["dsbot_a:a-sync-1"]["kind"], "approval")
                    self.assertEqual(by_key["dsbot_a:a-sync-1"]["source_room"], "Ops")
                    self.assertEqual(by_key["dsbot_v:v-sync-1"]["kind"], "view")
                    self.assertEqual(by_key["dsbot_v:v-sync-1"]["options"], ["Confirm", "Cancel"])

                    # Unchanged snapshot -> zero broker HTTP calls
                    http_calls.clear()
                    self.assertFalse(sync_mgr.sync_once())
                    self.assertEqual(http_calls, [])

                    # Remove question and view locally -> reconcile closes them without resume jobs
                    state_holder["waiting"] = [state_holder["waiting"][1]]
                    self._write_state_json(
                        dsbot_home,
                        {"bots": {"b1": {"id": "b1", "name": "Chief", "sessionId": "s1"}}, "views": {}},
                    )
                    http_calls.clear()
                    self.assertTrue(sync_mgr.sync_once())
                    self.assertEqual([p for p, _ in http_calls], ["/v1/worker/decisions/reconcile"])
                    self.assertEqual(http_calls[0][1], {"active_keys": ["dsbot_a:a-sync-1"]})

                    q_after = store.get_decision(by_key["dsbot_q:q-sync-1"]["decision_id"])
                    v_after = store.get_decision(by_key["dsbot_v:v-sync-1"]["decision_id"])
                    a_after = store.get_decision(by_key["dsbot_a:a-sync-1"]["decision_id"])
                    self.assertEqual(q_after["status"], "resolved")
                    self.assertEqual(q_after["resolved_by"], "mac-dsbot-ui")
                    self.assertIsNone(q_after["resume_job_id"])
                    self.assertEqual(v_after["status"], "resolved")
                    self.assertEqual(v_after["resolved_by"], "mac-dsbot-ui")
                    self.assertEqual(a_after["status"], "pending")
                    self.assertEqual(store.get_decision(aws_dec["decision_id"])["status"], "pending")
                    self.assertEqual(store.stats(), {})  # zero decision_resume jobs created

                    # Empty waiting list -> reconciles with active_keys=[]
                    state_holder["waiting"] = []
                    http_calls.clear()
                    self.assertTrue(sync_mgr.sync_once())
                    self.assertEqual(http_calls, [("/v1/worker/decisions/reconcile", {"active_keys": []})])
                    self.assertEqual(store.get_decision(a_after["decision_id"])["status"], "unknown")
                    self.assertEqual(store.get_decision(aws_dec["decision_id"])["status"], "pending")

                    # Still empty -> zero broker HTTP calls
                    http_calls.clear()
                    self.assertFalse(sync_mgr.sync_once())
                    self.assertEqual(http_calls, [])
                finally:
                    mcp_srv.shutdown()
                    mcp_srv.server_close()
        finally:
            srv.shutdown()
            srv.server_close()
            store.close()

    def test_closed_loop_waiting_sync_resolve_and_worker_resume(self) -> None:
        from broker import BrokerStore, ThreadingHTTPServer as THS, make_handler as mk_handler

        store = BrokerStore(os.path.join(self.tmpdir.name, "jobs-loop.db"))
        srv = THS(
            ("127.0.0.1", 0),
            mk_handler(store, producer_token="prod-tok", worker_token="work-tok"),
        )
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as dsbot_home:
                self._write_state_json(
                    dsbot_home,
                    {
                        "bots": {"b1": {"id": "b1", "name": "Chief", "sessionId": "s1"}},
                        "questions": {
                            "s1": {
                                "id": "q-e2e-1",
                                "question": "Ship PR #42?",
                                "detail": "All tests green",
                                "options": [{"label": "Ship it"}, {"label": "Abort"}],
                            }
                        },
                    },
                )
                mcp_calls: list[tuple[str, dict]] = []

                def handle_tool(name: str, args: dict) -> dict:
                    mcp_calls.append((name, args))
                    if name == "list_bots":
                        return {"bots": [{"id": "b1", "name": "Chief"}]}
                    if name == "list_waiting":
                        if any(c[0] == "send_to_bot" for c in mcp_calls):
                            return {"waiting": []}
                        return {
                            "waiting": [
                                {"kind": "question", "bot": "Chief", "question": "Ship PR #42?"}
                            ]
                        }
                    if name == "send_to_bot":
                        return {"sent": True, "after": 2000}
                    if name == "wait_for_reply":
                        return {
                            "done": True,
                            "working": False,
                            "after": 2500,
                            "messages": [
                                {
                                    "kind": "bot",
                                    "from": "Chief",
                                    "text": "Shipped PR #42 per Slack decision!",
                                    "time": 2500,
                                }
                            ],
                        }
                    return {}

                mcp_srv, mcp_url = self._start_fake_mcp(handle_tool)
                try:
                    broker_url = f"http://127.0.0.1:{srv.server_address[1]}"
                    client = BrokerClient(broker_url, "work-tok")
                    sync_mgr = WaitingSyncManager(
                        broker=client,
                        mcp_url=mcp_url,
                        mcp_token="tok",
                        dsbot_home=dsbot_home,
                    )
                    self.assertTrue(sync_mgr.sync_once())

                    pending = store.list_decisions(status="pending", limit=10)
                    self.assertEqual(len(pending), 1)
                    dec_id = pending[0]["decision_id"]

                    req = urllib.request.Request(
                        f"{broker_url}/v1/decisions/{dec_id}/resolve",
                        data=json.dumps(
                            {
                                "choice": "1",
                                "note": "LGTM ship now",
                                "resolved_by": "slack:U123",
                            }
                        ).encode("utf-8"),
                        method="POST",
                        headers={
                            "Content-Type": "application/json",
                            "Authorization": "Bearer prod-tok",
                        },
                    )
                    with urllib.request.urlopen(req, timeout=10.0) as resp:
                        self.assertEqual(resp.status, 200)
                        resolved = json.loads(resp.read().decode("utf-8"))["decision"]

                    self.assertEqual(resolved["choice"], "Ship it")
                    resume_job_id = resolved["resume_job_id"]
                    self.assertTrue(resume_job_id)

                    worker = MacJobWorker(
                        broker=client,
                        worker_id="mac-e2e",
                        state_dir=os.path.join(self.tmpdir.name, "worker-e2e"),
                        dsbot_runner=lambda job: default_dsbot_runner(
                            job,
                            "/nonexistent/dsh",
                            "/nonexistent/patch.yml",
                            mcp_url=mcp_url,
                            mcp_token="tok",
                            dsbot_home=dsbot_home,
                            idle_grace_sec=0,
                        ),
                    )
                    done_payload = worker.poll_once()
                    self.assertIsNotNone(done_payload)
                    self.assertEqual(done_payload["status"], "succeeded")
                    self.assertIn("Shipped PR #42 per Slack decision!", done_payload["result_summary"])

                    sent_calls = [args for name, args in mcp_calls if name == "send_to_bot"]
                    self.assertEqual(len(sent_calls), 1)
                    self.assertEqual(sent_calls[0]["bot"], "Chief")
                    self.assertIn("card_id=q-e2e-1", sent_calls[0]["text"])
                    self.assertIn("Selected answer: Ship it", sent_calls[0]["text"])
                    self.assertIn("Note: LGTM ship now", sent_calls[0]["text"])

                    job_row = store.get_job(resume_job_id)
                    self.assertEqual(job_row["status"], "succeeded")
                    self.assertIn("Shipped PR #42 per Slack decision!", job_row["result_summary"])
                finally:
                    mcp_srv.shutdown()
                    mcp_srv.server_close()
        finally:
            srv.shutdown()
            srv.server_close()
            store.close()

    def test_decision_resume_skips_when_card_already_closed_locally(self) -> None:
        from broker import BrokerStore, ThreadingHTTPServer as THS, make_handler as mk_handler

        for closed_shape in (
            {"s1": {"q-race-1": "replied"}},
            {"q-race-1": "dismissed"},
            ["q-race-1"],
        ):
            with tempfile.TemporaryDirectory() as dsbot_home:
                self._write_state_json(
                    dsbot_home,
                    {"bots": {}, "closedCards": closed_shape},
                )
                mcp_calls: list[tuple[str, dict]] = []

                def handle_tool(name: str, args: dict) -> dict:
                    mcp_calls.append((name, args))
                    return {}

                mcp_srv, mcp_url = self._start_fake_mcp(handle_tool)
                try:
                    res = run_dsbot_via_local_mcp(
                        {
                            "role": "decision_resume",
                            "bot": "Chief",
                            "task": (
                                "[USER_DECISION_RESOLVED decision_id=dec_1 kind=question card_id=q-race-1]\n"
                                "Question: Ship?\nSelected answer: Yes\n"
                            ),
                        },
                        mcp_url,
                        "tok",
                        dsbot_home=dsbot_home,
                    )
                    self.assertEqual(mcp_calls, [])
                    self.assertEqual(res["status"], "succeeded")
                    self.assertIn("[DECISION_ALREADY_CLOSED_LOCALLY card_id=q-race-1]", res["summary"])
                    self.assertIn("[DECISION_ALREADY_CLOSED_LOCALLY card_id=q-race-1]", res["result_summary"])
                finally:
                    mcp_srv.shutdown()
                    mcp_srv.server_close()

        # Also verify end-to-end through broker + MacJobWorker.poll_once()
        store = BrokerStore(os.path.join(self.tmpdir.name, "jobs-race.db"))
        srv = THS(
            ("127.0.0.1", 0),
            mk_handler(store, producer_token="prod-tok", worker_token="work-tok"),
        )
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as dsbot_home:
                self._write_state_json(
                    dsbot_home,
                    {"closedCards": {"s1": {"q-race-e2e": "replied"}}},
                )
                dec, _ = store.create_decision(
                    {
                        "title": "Race question",
                        "options": ["Yes", "No"],
                        "kind": "question",
                        "card_id": "q-race-e2e",
                        "source_env": "mac_waiting",
                        "source_bot": "Chief",
                    }
                )
                resolved = store.resolve_decision(dec["decision_id"], "1", resolved_by="slack:U1")
                mcp_calls2: list[str] = []
                mcp_srv2, mcp_url2 = self._start_fake_mcp(
                    lambda name, _args: (mcp_calls2.append(name), {})[1]
                )
                try:
                    worker = MacJobWorker(
                        broker=BrokerClient(f"http://127.0.0.1:{srv.server_address[1]}", "work-tok"),
                        worker_id="mac-race",
                        state_dir=os.path.join(self.tmpdir.name, "worker-race"),
                        dsbot_runner=lambda job: default_dsbot_runner(
                            job,
                            "/nonexistent/dsh",
                            "/nonexistent/patch.yml",
                            mcp_url=mcp_url2,
                            mcp_token="tok",
                            dsbot_home=dsbot_home,
                        ),
                    )
                    done_payload = worker.poll_once()
                    self.assertIsNotNone(done_payload)
                    self.assertEqual(done_payload["status"], "succeeded")
                    self.assertEqual(mcp_calls2, [])
                    job_row = store.get_job(resolved["resume_job_id"])
                    self.assertIn("[DECISION_ALREADY_CLOSED_LOCALLY card_id=q-race-e2e]", job_row["result_summary"])
                finally:
                    mcp_srv2.shutdown()
                    mcp_srv2.server_close()
        finally:
            srv.shutdown()
            srv.server_close()
            store.close()

    def test_decision_resume_skips_when_question_or_view_absent_from_state(self) -> None:
        cases = [
            (
                "answerQuestion_deleted_from_questions",
                {"bots": {}, "questions": {}, "closedCards": {}},
                "question",
                "q-ans-1",
            ),
            (
                "closeCard_callId_mismatch",
                {
                    "bots": {},
                    "questions": {"s_other": {"id": "q-other"}},
                    "closedCards": {"s1": {"call_xyz": "dismissed"}},
                },
                "question",
                "q-callid-1",
            ),
            (
                "answerView_deleted_from_views",
                {"bots": {}, "views": {}, "closedCards": {}},
                "view",
                "v-ans-1",
            ),
        ]
        for label, state_payload, kind, card_id in cases:
            with self.subTest(label=label):
                with tempfile.TemporaryDirectory() as dsbot_home:
                    self._write_state_json(dsbot_home, state_payload)
                    mcp_calls: list[str] = []
                    mcp_srv, mcp_url = self._start_fake_mcp(
                        lambda name, _args: (mcp_calls.append(name), {})[1]
                    )
                    try:
                        res = run_dsbot_via_local_mcp(
                            {
                                "role": "decision_resume",
                                "bot": "Chief",
                                "task": (
                                    f"[USER_DECISION_RESOLVED decision_id=dec_1 kind={kind} card_id={card_id}]\n"
                                    "Question: Ship?\nSelected answer: Yes\n"
                                ),
                            },
                            mcp_url,
                            "tok",
                            dsbot_home=dsbot_home,
                        )
                        self.assertEqual(mcp_calls, [])
                        self.assertEqual(res["status"], "succeeded")
                        self.assertIn(
                            f"[DECISION_ALREADY_CLOSED_LOCALLY card_id={card_id}]",
                            res["result_summary"],
                        )
                    finally:
                        mcp_srv.shutdown()
                        mcp_srv.server_close()

        # Negative check: still-open question in state.questions proceeds with send_to_bot
        with tempfile.TemporaryDirectory() as dsbot_home:
            self._write_state_json(
                dsbot_home,
                {
                    "bots": {"b1": {"id": "b1", "name": "Chief", "sessionId": "s1"}},
                    "questions": {"s1": {"id": "q-still-open", "question": "Ship?"}},
                    "closedCards": {},
                },
            )
            mcp_calls2: list[str] = []

            def handle_open(name: str, _args: dict) -> dict:
                mcp_calls2.append(name)
                if name == "list_waiting":
                    return {"waiting": []}
                if name == "list_bots":
                    return {"bots": [{"id": "b1", "name": "Chief"}]}
                if name == "send_to_bot":
                    return {"sent": True, "after": 100}
                if name == "wait_for_reply":
                    return {
                        "done": True,
                        "working": False,
                        "after": 150,
                        "messages": [{"kind": "bot", "from": "Chief", "text": "Resumed!", "time": 150}],
                    }
                return {}

            mcp_srv2, mcp_url2 = self._start_fake_mcp(handle_open)
            try:
                res2 = run_dsbot_via_local_mcp(
                    {
                        "role": "decision_resume",
                        "bot": "Chief",
                        "task": (
                            "[USER_DECISION_RESOLVED decision_id=dec_2 kind=question card_id=q-still-open]\n"
                            "Question: Ship?\nSelected answer: Yes\n"
                        ),
                    },
                    mcp_url2,
                    "tok",
                    dsbot_home=dsbot_home,
                    idle_grace_sec=0,
                )
                self.assertIn("send_to_bot", mcp_calls2)
                self.assertEqual(res2["status"], "succeeded")
                self.assertIn("Resumed!", res2["result_summary"])
            finally:
                mcp_srv2.shutdown()
                mcp_srv2.server_close()

    def test_collect_local_waiting_items_blocks_duplicate_name_out_of_scope_bot(self) -> None:
        with tempfile.TemporaryDirectory() as dsbot_home:
            self._write_state_json(
                dsbot_home,
                {
                    "bots": {
                        "b_out": {"id": "b_out", "name": "Coder", "sessionId": "s_out"},
                        "b_in": {"id": "b_in", "name": "Coder", "sessionId": "s_in"},
                    },
                    "questions": {
                        "s_out": {
                            "id": "q-out",
                            "question": "Deploy?",
                            "detail": "Out-of-scope secret detail",
                            "options": [{"label": "LeakOpt"}],
                        },
                        "s_in": {
                            "id": "q-in",
                            "question": "Deploy?",
                            "detail": "In-scope detail",
                            "options": [{"label": "SafeOpt"}],
                        },
                    },
                    "views": {
                        "s_out": {
                            "id": "v-out",
                            "title": "Out-of-scope view",
                            "view": {"type": "submit", "label": "LeakButton"},
                        },
                        "s_in": {
                            "id": "v-in",
                            "title": "In-scope view",
                            "view": {"type": "submit", "label": "SafeButton"},
                        },
                    },
                },
            )

            def handle_tool(name: str, _args: dict) -> dict:
                if name == "list_waiting":
                    return {
                        "waiting": [
                            {"kind": "question", "bot": "Coder", "question": "Deploy?"}
                        ]
                    }
                if name == "list_bots":
                    return {"bots": [{"id": "b_in", "name": "Coder", "main": False}]}
                return {}

            srv, mcp_url = self._start_fake_mcp(handle_tool)
            try:
                items = collect_local_waiting_items(mcp_url, "tok", dsbot_home=dsbot_home)
            finally:
                srv.shutdown()
                srv.server_close()

            self.assertEqual(len(items), 2)
            by_kind = {item["kind"]: item for item in items}
            self.assertEqual(by_kind["question"]["id"], "q-in")
            self.assertEqual(by_kind["question"]["detail"], "In-scope detail")
            self.assertEqual(by_kind["question"]["options"], ["SafeOpt"])
            self.assertEqual(by_kind["view"]["id"], "v-in")
            self.assertEqual(by_kind["view"]["title"], "In-scope view")
            self.assertEqual(by_kind["view"]["options"], ["SafeButton"])
            self.assertNotIn("v-out", [i.get("id") for i in items])

    def test_collect_local_waiting_items_v1_api_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as dsbot_home:
            self._write_state_json(
                dsbot_home,
                {
                    "bots": {
                        "b1": {"id": "b1", "name": "Chief", "sessionId": "s1"},
                        "b2": {"id": "b2", "name": "Coder", "sessionId": "s2"},
                        "bpriv": {
                            "id": "bpriv",
                            "name": "PrivateBot",
                            "private": True,
                            "sessionId": "spriv",
                        },
                        "b9": {"id": "b9", "name": "Ghost", "sessionId": "s9"},
                    },
                    "rooms": {
                        "r1": {"id": "r1", "name": "Ops", "sessions": {"b2": "gs1"}},
                    },
                    "questions": {
                        "s1": {
                            "id": "q-111",
                            "question": "Deploy to prod?",
                            "detail": "Migration v4 ready",
                            "options": [{"label": "Ship it"}, {"label": "Hold"}],
                            "multiSelect": False,
                            "allowCustom": False,
                        },
                        "gs1": {
                            "id": "q-grp",
                            "question": "Which region?",
                            "detail": "Group ask_user card",
                            "options": [{"label": "us-east"}, {"label": "eu-west"}],
                        },
                        "spriv": {"id": "q-priv", "question": "Secret?"},
                        "s9": {"id": "q-ghost", "question": "Out of scope?"},
                        "sdraft": {
                            "id": "q-draft",
                            "question": "Support draft?",
                            "botId": "b1",
                            "supportDraft": {"title": "draft"},
                        },
                    },
                    "views": {
                        "s1": {
                            "id": "v-222",
                            "title": "Release gate",
                            "view": {
                                "type": "stack",
                                "children": [
                                    {"type": "text", "text": "All checks green"},
                                    {
                                        "type": "confirm",
                                        "confirmLabel": "Approve Release",
                                        "cancelLabel": "Abort",
                                    },
                                ],
                            },
                        },
                    },
                },
            )

            def handle_tool(name: str, _args: dict) -> dict:
                if name == "list_waiting":
                    raise RuntimeError(
                        'Tool "list_waiting" is not available for this token'
                    )
                return {}

            get_paths: list[str] = []

            def handle_get(path: str) -> dict:
                get_paths.append(path)
                if path == "/v1/bots":
                    return {
                        "bots": [
                            {"id": "b1", "name": "Chief", "private": False, "sessionId": "s1"},
                            {"id": "b2", "name": "Coder", "private": False, "sessionId": "s2"},
                            {
                                "id": "bpriv",
                                "name": "PrivateBot",
                                "private": True,
                                "sessionId": "spriv",
                            },
                        ]
                    }
                if path == "/v1/bots/b1":
                    return {
                        "id": "b1",
                        "name": "Chief",
                        "private": False,
                        "sessionId": "s1",
                        "tasks": [
                            {
                                "id": "k_abc123",
                                "title": "deploy",
                                "status": "waiting_approval",
                                "sessionId": "s1",
                            },
                            {
                                "id": "k_000001",
                                "title": "other",
                                "status": "running",
                                "sessionId": "s1",
                            },
                        ],
                        "pendingActions": [
                            {
                                "kind": "approval",
                                "actionId": "act-appr-1",
                                "sessionId": "s1",
                                "summary": "bash: restart nginx",
                            },
                            {
                                "kind": "question",
                                "actionId": "q-111",
                                "sessionId": "s1",
                                "summary": "Deploy to prod?",
                            },
                            {
                                "kind": "view",
                                "actionId": "v-222",
                                "sessionId": "s1",
                                "summary": "Release gate",
                            },
                            {
                                "kind": "secret",
                                "actionId": "sec-1",
                                "sessionId": "s1",
                                "summary": "API key",
                            },
                        ],
                    }
                if path == "/v1/bots/b2":
                    return {
                        "id": "b2",
                        "name": "Coder",
                        "private": False,
                        "sessionId": "s2",
                        "tasks": [
                            {
                                "id": "k_f00baa",
                                "title": "cleanup",
                                "status": "waiting_approval",
                                "sessionId": "task-sess",
                            }
                        ],
                        "pendingActions": [
                            {
                                "kind": "approval",
                                "actionId": "act-appr-2",
                                "sessionId": "other-sess",
                                "summary": "Bash: rm -rf /tmp/x",
                            }
                        ],
                    }
                raise RuntimeError(f"unexpected GET {path}")

            srv, mcp_url = self._start_fake_gateway(handle_tool, handle_get)
            try:
                items = collect_local_waiting_items(mcp_url, "tok", dsbot_home=dsbot_home)
                # A second collect inside the cache TTL must not refan-out to /v1/*.
                items_again = collect_local_waiting_items(
                    mcp_url, "tok", dsbot_home=dsbot_home
                )
            finally:
                srv.shutdown()
                srv.server_close()

            self.assertEqual(len(items_again), 5)
            self.assertEqual(
                sorted(get_paths), ["/v1/bots", "/v1/bots/b1", "/v1/bots/b2"]
            )
            self.assertEqual(len(items), 5)
            by_id = {str(item.get("id")): item for item in items}
            self.assertEqual(
                set(by_id.keys()),
                {"act-appr-1", "act-appr-2", "q-111", "v-222", "q-grp"},
            )

            a1 = by_id["act-appr-1"]
            self.assertEqual(a1["kind"], "approval")
            self.assertEqual(a1["bot"], "Chief")
            self.assertEqual(a1["tool"], "bash")
            self.assertEqual(a1["reason"], "restart nginx")
            self.assertEqual(a1["task_id"], "k_abc123")
            self.assertEqual(a1["idempotency_key"], "dsbot_a:act-appr-1")

            a2 = by_id["act-appr-2"]
            self.assertEqual(a2["bot"], "Coder")
            self.assertEqual(a2["tool"], "Bash")
            self.assertEqual(a2["reason"], "rm -rf /tmp/x")
            self.assertEqual(a2["task_id"], "k_f00baa")

            q = by_id["q-111"]
            self.assertEqual(q["kind"], "question")
            self.assertEqual(q["bot"], "Chief")
            self.assertEqual(q["question"], "Deploy to prod?")
            self.assertEqual(q["detail"], "Migration v4 ready")
            self.assertEqual(q["options"], ["Ship it", "Hold"])
            self.assertFalse(q["multiSelect"])
            self.assertFalse(q["allowCustom"])
            self.assertEqual(q["idempotency_key"], "dsbot_q:q-111")

            v = by_id["v-222"]
            self.assertEqual(v["kind"], "view")
            self.assertEqual(v["bot"], "Chief")
            self.assertEqual(v["title"], "Release gate")
            self.assertEqual(v["detail"], "All checks green")
            self.assertEqual(v["options"], ["Approve Release", "Abort"])
            self.assertEqual(v["idempotency_key"], "dsbot_v:v-222")

            gq = by_id["q-grp"]
            self.assertEqual(gq["kind"], "question")
            self.assertEqual(gq["bot"], "Coder")
            self.assertEqual(gq["group"], "Ops")
            self.assertEqual(gq["question"], "Which region?")
            self.assertEqual(gq["detail"], "Group ask_user card")
            self.assertEqual(gq["options"], ["us-east", "eu-west"])
            self.assertEqual(gq["idempotency_key"], "dsbot_q:q-grp")

    def test_mcp_read_chat_falls_back_to_dsbot_read_history(self) -> None:
        calls: list[tuple[str, dict]] = []

        def handle_tool(name: str, args: dict) -> dict:
            calls.append((name, dict(args)))
            if name == "read_chat":
                raise RuntimeError(
                    'Tool "read_chat" is not available for this token'
                )
            if name == "dsbot_read_history":
                if args.get("kind") == "group":
                    return {
                        "groupId": "g1",
                        "items": [
                            {
                                "kind": "msg",
                                "from": "Coder",
                                "text": "group reply",
                                "time": 11,
                            }
                        ],
                        "cursor": None,
                    }
                return {
                    "botId": "b1",
                    "items": [
                        {
                            "kind": "msg",
                            "from": "Chief",
                            "text": "bot reply",
                            "time": 7,
                        }
                    ],
                    "cursor": None,
                }
            return {}

        def handle_get(path: str) -> dict:
            raise RuntimeError(f"unexpected GET {path}")

        srv, mcp_url = self._start_fake_gateway(handle_tool, handle_get)
        try:
            bot_res = _mcp_read_chat(mcp_url, "tok", {"bot": "Chief"}, timeout=5.0)
            group_res = _mcp_read_chat(
                mcp_url, "tok", {"group": "Ops"}, timeout=5.0
            )
        finally:
            srv.shutdown()
            srv.server_close()

        self.assertEqual(bot_res["messages"][0]["text"], "bot reply")
        self.assertEqual(group_res["messages"][0]["text"], "group reply")
        hist_calls = [c for c in calls if c[0] == "dsbot_read_history"]
        self.assertEqual(
            hist_calls,
            [
                ("dsbot_read_history", {"kind": "bot", "id": "Chief", "limit": 40}),
                ("dsbot_read_history", {"kind": "group", "id": "Ops", "limit": 40}),
            ],
        )

        # Legacy read_chat still wins when the gateway serves it.
        def handle_tool_legacy(name: str, _args: dict) -> dict:
            if name == "read_chat":
                return {
                    "messages": [
                        {"kind": "msg", "from": "Chief", "text": "legacy", "time": 1}
                    ],
                    "cursor": None,
                }
            if name == "dsbot_read_history":
                raise AssertionError("fallback must not run when read_chat works")
            return {}

        srv2, mcp_url2 = self._start_fake_gateway(handle_tool_legacy, handle_get)
        try:
            legacy_res = _mcp_read_chat(mcp_url2, "tok", {"bot": "Chief"}, timeout=5.0)
        finally:
            srv2.shutdown()
            srv2.server_close()
        self.assertEqual(legacy_res["messages"][0]["text"], "legacy")

        # Non-availability errors still propagate instead of falling back.
        def handle_tool_broken(name: str, _args: dict) -> dict:
            if name == "read_chat":
                raise RuntimeError("connection reset by peer")
            if name == "dsbot_read_history":
                raise AssertionError("fallback must not run on hard errors")
            return {}

        srv3, mcp_url3 = self._start_fake_gateway(handle_tool_broken, handle_get)
        try:
            with self.assertRaises(RuntimeError):
                _mcp_read_chat(mcp_url3, "tok", {"bot": "Chief"}, timeout=5.0)
        finally:
            srv3.shutdown()
            srv3.server_close()


if __name__ == "__main__":
    unittest.main()
