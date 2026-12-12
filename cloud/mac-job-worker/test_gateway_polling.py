"""Exercise actual MCP/v1 request accounting without a socket or real sleeps."""
import io
import json
import threading
import unittest
import urllib.error
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from email.utils import formatdate
from unittest.mock import Mock, patch

import worker


URL = "http://fixture/mcp"


class Polling(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.size = 2
        self.calls = []
        self.active = True
        self.legacy = False
        self.fault = None
        for mock in (patch.object(worker, "_GATEWAYS", {}),
                     patch.object(worker, "time", self),
                     patch.object(worker.urllib.request, "urlopen", self.open)):
            mock.start()
            self.addCleanup(mock.stop)
        self.broker = Mock()
        self.broker.post.return_value = (200, {"ok": True})
        self.manager = worker.WaitingSyncManager(self.broker, URL, "fixture", "")

    def monotonic(self):
        return self.now

    def time(self):
        return 1700000000 + self.now

    def sleep(self, seconds):
        self.now += seconds

    def open(self, req, timeout):
        name = json.loads(req.data)["params"]["name"] if req.data else req.selector
        self.calls.append((self.now, name))
        result = self.fault(name) if self.fault else None
        if result is None:
            if name == "list_waiting":
                if not self.legacy:
                    return self.response({"error": {"message": "Unknown tool"}})
                result = {"waiting": []}
            elif name == "/v1/bots":
                result = {"bots": [{"id": str(i), "name": f"Bot{i}"} for i in range(self.size)]
                          + [{"id": "hidden", "private": True}]}
            elif name.startswith("/v1/bots/"):
                bid = name.split("/")[-1]
                self.assertNotEqual(bid, "hidden")
                actions = []
                if self.active and bid == str(self.size - 1):
                    actions.append(dict(kind="approval", actionId="last", sessionId="s", summary="check: confirm"))
                result = {"id": bid, "pendingActions": actions, "tasks": [
                    dict(id="k_abc123", sessionId="s", status="waiting_approval")]}
            elif name in ("send_to_bot", "send_to_group"):
                result = {"sent": True, "after": 10}
            elif name == "wait_for_reply":
                result = {"done": True, "after": 20, "messages": [{"text": "preliminary"}]}
            else:
                self.fail(f"unexpected request {name}")
        if req.data:
            result = {"result": {"structuredContent": result}}
        return self.response(result)

    @staticmethod
    def response(data):
        stream = io.BytesIO(json.dumps(data).encode())
        stream.status = 200
        return stream

    @staticmethod
    def throttle(delay):
        raise urllib.error.HTTPError(URL, 429, "limited", {"Retry-After": delay}, io.BytesIO())

    def collect(self, url=URL, key="fixture"):
        return worker.collect_local_waiting_items(url, key, dsbot_home="")

    def counts(self):
        return Counter(name for _, name in self.calls)

    def test_rolling_windows_and_last_card(self):
        for size in (36, 40, 165):
            with self.subTest(size=size), patch.object(worker, "_GATEWAYS", {}):
                self.calls.clear()
                self.size = size
                manager = worker.WaitingSyncManager(self.broker, URL, "fixture", "")
                self.broker.reset_mock()
                for self.now in range(0, 300, 5):
                    manager.sync_once()
                    if not manager._initialized:
                        self.broker.post.assert_not_called()
                    self.assertLessEqual(sum(t > self.now - 60 for t, _ in self.calls), 60)
                first = sum(t < 60 for t, _ in self.calls)
                self.assertEqual(first, min(size + 2, 60))
                self.assertEqual(self.counts()["list_waiting"], 1)
                self.assertEqual(manager._last_active_keys, ("dsbot_a:last",))
                self.assertEqual(self.broker.post.call_count, 2)
                self.assertEqual(self.broker.post.call_args_list[0].args[1]["task_id"], "k_abc123")
                self.assertEqual(self.broker.post.call_args.args[1], {"active_keys": ["dsbot_a:last"]})
                print(f"{size} public bots: {first} requests in first minute; last card preserved")

    def test_concurrent_refresh_and_isolated_capability_cache(self):
        start = threading.Barrier(8)

        def collect(i):
            start.wait(timeout=5)
            return self.collect(URL + ("/" if i % 2 else ""))

        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(collect, range(8)))
        self.assertTrue(all(items[0]["id"] == "last" for items in results))
        self.assertEqual(len(self.calls), 4)
        self.legacy = True
        self.assertEqual(self.collect(key="other"), [])
        self.assertEqual(self.collect("http://other/mcp"), [])
        self.now = 300
        self.assertEqual(self.collect(), [])
        self.assertEqual(self.counts()["list_waiting"], 4)
        self.assertEqual(self.counts()["/v1/bots"], 1)

    def test_concurrent_mcp_and_scan_budget_reserves_sends(self):
        self.size = 150

        def request(i):
            try:
                if i % 3 == 0:
                    self.collect()
                elif i % 3 == 1:
                    worker._mcp_call_tool(URL, "fixture", "wait_for_reply")
                else:
                    worker._mcp_call_tool(URL, "fixture", "send_to_group")
            except worker._WindowFull:
                pass

        with ThreadPoolExecutor(10) as pool:
            for self.now in (0, 59, 60, 119, 120):
                list(pool.map(request, range(150)))
                window = Counter(name for t, name in self.calls if t > self.now - 60)
                self.assertLessEqual(sum(window.values()), 108)
                self.assertEqual(window["wait_for_reply"], 40)
                self.assertEqual(window["send_to_group"], 8)
        self.assertEqual(self.collect()[0]["id"], "last")

    def test_throttle_discards_partial_refresh_and_recovers(self):
        self.manager.sync_once()
        self.broker.reset_mock()
        self.now = 20
        self.active = False
        self.fault = lambda name: self.throttle("17") if name == "/v1/bots/1" else None
        with self.assertRaises(worker._Deferred):
            self.manager.sync_once(force=True)
        self.assertEqual(self.manager._last_active_keys, ("dsbot_a:last",))
        self.assertIsNone(worker._gateway(URL, "fixture").snapshot)
        calls = len(self.calls)
        self.now = 36
        with self.assertRaises(worker._Deferred):
            worker._mcp_call_tool(URL, "fixture", "wait_for_reply")
        with self.assertRaises(worker._Deferred):
            self.manager.sync_once()
        self.assertEqual(len(self.calls), calls)
        self.broker.post.assert_not_called()
        self.now = 37
        self.fault = None
        self.assertTrue(self.manager.sync_once())
        self.assertEqual(self.counts()["/v1/bots/0"], 3)
        self.broker.post.assert_called_once_with("/v1/worker/decisions/reconcile", {"active_keys": []}, timeout=10.0)

    def test_incomplete_or_errored_responses_never_publish(self):
        for path, invalid in [("/v1/bots", {}), ("/v1/bots", {"bots": [], "partial": True}),
                              ("/v1/bots", {"bots": [None]}), ("/v1/bots/1", {"tasks": [], "id": "1"}),
                              ("/v1/bots/1", {"tasks": [], "id": "1", "pendingActions": [{}]}),
                              ("/v1/bots/1", {"tasks": [], "id": "1", "pendingActions": [], "error": "failed"}),
                              ("list_waiting", {}), ("list_waiting", {"waiting": [None]})]:
            with self.subTest(invalid=invalid), patch.object(worker, "_GATEWAYS", {}):
                self.fault = lambda name: invalid if name == path else None
                with self.assertRaises(RuntimeError):
                    self.manager.sync_once()
                self.broker.post.assert_not_called()
                self.assertIsNone(worker._gateway(URL, "fixture").snapshot)
                self.fault = None
                self.now += 5
                self.assertEqual(self.collect()[0]["id"], "last")

    def test_date_backoff_and_no_replay_after_send(self):
        delays = iter((formatdate(self.time() + 12, usegmt=True), "bad", ""))
        self.fault = lambda name: self.throttle(next(delays))
        with patch.object(worker.subprocess, "run") as fallback:
            result = worker.default_dsbot_runner({"task": "once", "bot": "Bot1"}, "unused", "unused", URL, "fixture")
            self.assertEqual(result["status"], "failed")
            fallback.assert_not_called()
        for expected in (12, 22, 42):
            self.assertEqual(worker._gateway(URL, "fixture").cooldown, expected)
            self.now = expected - 1
            with self.assertRaises(worker._Deferred):
                self.collect()
            self.now = expected
            if expected != 42:
                with self.assertRaises(worker._Deferred):
                    self.collect()
        self.assertEqual(self.counts()["send_to_bot"], 1)
        self.assertEqual(len(self.calls), 3)

    def run_job(self, timeout=12, grace=0):
        return worker.run_dsbot_via_local_mcp(
            {"task": "once", "bot": "Bot1", "timeout_sec": timeout}, URL, "fixture",
            dsbot_home="", idle_grace_sec=grace)

    def test_waiting_outage_does_not_complete_preliminary_reply(self):
        def fault(name):
            if name == "list_waiting":
                if self.now == 0:
                    return {"waiting": [{"bot": "Bot1", "kind": "question", "question": "Continue?"}]}
                if self.now < 7:
                    self.throttle("6")
                return {"waiting": []}
            if name == "wait_for_reply" and self.now >= 7:
                return {"done": True, "messages": [{"text": "final"}]}

        self.fault = fault
        result = self.run_job()
        self.assertIn("final", result["result_summary"])
        self.assertEqual(self.counts()["send_to_bot"], 1)
        self.assertFalse(any(1 < t < 7 for t, _ in self.calls))

    def test_missing_state_cannot_reconcile_away_a_group_question(self):
        self.active = False
        self.manager.dsbot_home = '/synthetic-home'
        state = {
            'bots': {'1': {'id': '1', 'name': 'Bot1', 'sessionId': 's1'}},
            'rooms': {'r': {'id': 'r', 'name': 'Ops', 'sessions': {'1': 'gs'}}},
            'questions': {'gs': {'id': 'q-grp', 'question': 'Which region?'}},
            'views': {},
        }
        with patch.object(worker.os.path, 'isfile', return_value=True), \
                patch('builtins.open', return_value=io.StringIO(json.dumps(state))):
            self.manager.sync_once()
        self.assertEqual(self.manager._last_active_keys, ('dsbot_q:q-grp',))
        self.broker.reset_mock()
        self.now = 5
        with patch.object(worker.os.path, 'isfile', return_value=False):
            with self.assertRaisesRegex(RuntimeError, 'state unavailable'):
                self.manager.sync_once()
        self.broker.post.assert_not_called()
        self.assertEqual(self.manager._last_active_keys, ('dsbot_q:q-grp',))
        self.now = 10
        state['questions'].clear()
        with patch.object(worker.os.path, 'isfile', return_value=True), \
                patch('builtins.open', return_value=io.StringIO(json.dumps(state))):
            self.assertTrue(self.manager.sync_once())
        self.broker.post.assert_called_once_with('/v1/worker/decisions/reconcile', {'active_keys': []}, timeout=10.0)

    def test_legacy_api_only_is_optional_until_local_state_contributes(self):
        self.manager.dsbot_home = '/synthetic-home'
        self.legacy = True
        self.fault = lambda name: {'bots': [{'id': '1', 'name': 'Bot1'}]} if name == 'list_bots' else None
        with patch.object(worker.os.path, 'isfile', return_value=False):
            self.assertTrue(self.manager.sync_once())
        state = {'bots': {'1': {'id': '1', 'name': 'Bot1', 'sessionId': 's1'}},
                 'views': {'s1': {'id': 'v1', 'title': 'Check'}}}
        with patch.object(worker.os.path, 'isfile', return_value=True), \
                patch('builtins.open', return_value=io.StringIO(json.dumps(state))):
            self.assertTrue(self.manager.sync_once())
        self.assertTrue(self.manager._last_active_keys)
        self.broker.reset_mock()
        with patch.object(worker.os.path, 'isfile', return_value=False):
            with self.assertRaisesRegex(RuntimeError, 'state unavailable'):
                self.manager.sync_once()
        self.broker.post.assert_not_called()

    def test_working_timeout_never_returns_a_preliminary_reply_as_complete(self):
        self.active = False
        self.fault = lambda name: ({'done': False, 'messages': [{'text': 'preliminary'}]}
                                   if name == 'wait_for_reply' else None)
        result = self.run_job(timeout=3)
        self.assertEqual(result['status'], 'failed')
        self.assertNotIn('preliminary', result['result_summary'])
        self.assertEqual(self.counts()['send_to_bot'], 1)

    def test_late_approval_supersedes_an_empty_post_send_scan(self):
        self.active = False

        def fault(name):
            if name == 'wait_for_reply':
                if not self.now:
                    return {'done': False, 'messages': [{'text': 'preliminary'}], 'after': 20}
                self.active = True
                return {'done': True, 'messages': [], 'after': 20}

        self.fault = fault
        result = self.run_job(timeout=8, grace=2)
        self.assertIn('LOCAL_DSBOT_WAITING', result['result_summary'])
        self.assertEqual(self.now, 8)
        self.assertEqual(self.counts()['send_to_bot'], 1)
        self.assertEqual(self.counts()['/v1/bots'], 2)

    def test_budget_exhaustion_cannot_confirm_a_cached_preliminary_reply(self):
        self.size = 40
        self.active = False

        def fault(name):
            if name == 'wait_for_reply' and self.now:
                return {'done': True, 'messages': []}

        self.fault = fault
        result = self.run_job(timeout=8, grace=2)
        self.assertEqual(result['status'], 'failed')
        self.assertNotIn('preliminary', result['result_summary'])
        self.assertEqual(self.counts()['send_to_bot'], 1)
        self.assertEqual(self.now, 8)

    def test_terminal_confirmation_can_resume_over_multiple_windows(self):
        self.size = 75
        self.active = False

        def fault(name):
            if name == 'wait_for_reply' and self.now:
                return {'done': True, 'messages': []}

        self.fault = fault
        result = self.run_job(timeout=210, grace=2)
        self.assertEqual(result['status'], 'succeeded')
        self.assertLess(self.now, 210)
        self.assertEqual(self.counts()['send_to_bot'], 1)
        self.assertGreaterEqual(self.counts()['/v1/bots/1'], 2)

    def test_cached_empty_scan_from_before_send_cannot_finish_a_job(self):
        self.active = False
        self.assertEqual(self.collect(), [])
        self.now = 1
        self.active = True
        result = self.run_job(3)
        self.assertIn("LOCAL_DSBOT_WAITING", result["result_summary"])
        self.assertEqual(self.counts()["/v1/bots"], 2)
        self.assertEqual(self.now, 4)

    def test_idle_grace_can_finish_across_a_local_polling_window(self):
        self.legacy = True
        self.fault = lambda name: {"done": True, "messages": []} if (
            name == "wait_for_reply" and self.now > 0) else None
        result = self.run_job(100, grace=45)
        self.assertEqual(result["status"], "succeeded")
        self.assertGreaterEqual(self.now, 45)
        self.assertLess(self.now, 100)
        self.assertEqual(self.counts()["send_to_bot"], 1)

    def test_failed_last_detail_does_not_restart_for_every_consumer(self):
        def fail(name):
            if name == "/v1/bots/1":
                raise OSError("lost response")

        self.fault = fail
        with self.assertRaises(OSError):
            self.manager.sync_once()
        with self.assertRaises(worker._Deferred):
            self.collect()
        self.assertEqual(self.counts()["/v1/bots"], 1)
        self.broker.post.assert_not_called()
        self.now = 5
        self.fault = None
        self.assertTrue(self.manager.sync_once())
        self.assertEqual(self.counts()["/v1/bots/0"], 2)

    def test_access_change_discards_in_progress_scan(self):
        self.size = 65
        self.assertFalse(self.manager.sync_once())
        self.now = 60
        self.size = 64
        with self.assertRaisesRegex(RuntimeError, "roster changed"):
            self.manager.sync_once()
        self.broker.post.assert_not_called()
        self.now = 120
        self.assertFalse(self.manager.sync_once())
        self.now = 180
        self.assertTrue(self.manager.sync_once())
        self.assertEqual(self.manager._last_active_keys, ("dsbot_a:last",))

    def test_legacy_scope_error_does_not_allow_local_enrichment(self):
        self.legacy = True
        state = {"views": {"s": {"id": "local", "title": "scoped"}}}
        self.fault = lambda name: {"error": "unavailable"} if name == "list_bots" else None
        with patch.object(worker, "_read_dsbot_state_readonly", return_value=state):
            with self.assertRaisesRegex(RuntimeError, "Incomplete DS Bot bots"):
                self.manager.sync_once()
        self.broker.post.assert_not_called()

    def test_throttled_final_check_recovers_without_a_second_send(self):
        self.legacy = True

        def fault(name):
            if name == "list_waiting" and self.counts()[name] == 2:
                self.throttle("3")

        self.fault = fault
        self.assertEqual(self.run_job()["status"], "succeeded")
        self.assertEqual(self.now, 3)
        self.assertEqual(self.counts()["send_to_bot"], 1)

    def test_last_observed_card_survives_a_waiting_timeout(self):
        def fault(name):
            if name == "list_waiting":
                if self.now:
                    self.throttle("20")
                return {"waiting": [{"kind": "question", "bot": "Bot1", "question": "Still open?"}]}

        self.fault = fault
        result = self.run_job(5)
        self.assertEqual(result["status"], "failed")
        self.assertIn("Still open?", result["result_summary"])
        self.assertNotIn("preliminary", result["result_summary"])
        self.assertEqual(self.now, 5)

    def test_unknown_at_timeout_is_not_a_success(self):
        self.fault = lambda name: {} if name == "list_waiting" else None
        result = self.run_job(4)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(self.now, 4)
        self.assertEqual(self.counts()["send_to_bot"], 1)
