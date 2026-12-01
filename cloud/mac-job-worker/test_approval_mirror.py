"""Exercise the worker and actual broker handlers without opening sockets."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'mac-job-broker'))
from broker import BrokerStore, make_handler
import worker


class ApprovalMirror(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / 'broker.db'
        self.open_store()
        self.addCleanup(lambda: self.store.close())
        self.sync = self.manager()
        self.card = dict(kind='approval', id='477c7228-5638-486a-9ac4-0abd38494c45',
                         bot='Chief', group='Synthetic room', taskId='k_6dece5',
                         tool='synthetic-receipt-only', reason='No executable operation')
        self.sibling = dict(self.card, id='9af45845-6e44-4503-880e-8c0adcbc07a5', taskId='k_23bb07')

    def open_store(self):
        self.store = BrokerStore(str(self.db))
        self.handler = make_handler(self.store, 'test-test-test-test-test-test-test-synthetic-producer', 'test-synthetic-worker')

    def request(self, endpoint, body=None, token='test-synthetic-worker'):
        handler = self.handler.__new__(self.handler)
        handler.path = endpoint
        handler.headers = {'Authorization': f'Bearer {token}'}
        # Serialized round trips mimic the HTTP endpoint boundary, without sockets.
        handler._read_json = lambda: json.loads(json.dumps(body))
        result = []
        handler._send_json = lambda code, payload: result.append((code, json.loads(json.dumps(payload))))
        (handler.do_GET if body is None else handler.do_POST)()
        return result[0]

    def manager(self):
        test = self

        class InProcessBroker:
            def post(self, path, body, **kwargs):
                return test.request(path, body)

        return worker.WaitingSyncManager(InProcessBroker(), 'in-process', 'synthetic', self.tmp.name)

    def snapshot(self, *cards, **extra):
        with patch.object(worker, '_mcp_call_tool', return_value={'waiting': list(cards), **extra}) as call:
            changed = self.sync.sync_once()
        self.assertEqual([args.args[2] for args in call.call_args_list], ['list_waiting'])
        return changed

    def rows(self, query=''):
        status, data = self.request(f'/v1/decisions{query}', token='test-test-test-test-test-test-test-synthetic-producer')
        self.assertEqual(status, 200)
        return {row['card_id']: row for row in data['decisions']}

    def test_scoped_task_ids_survive_absence_and_restart_without_outcomes(self):
        self.assertTrue(self.snapshot(self.card, self.sibling))
        rows = self.rows()
        for card in (self.card, self.sibling):
            self.assertEqual(rows[card['id']]['task_id'], card['taskId'])
            self.assertEqual(rows[card['id']]['status'], 'pending')
        origin = rows[self.card['id']]
        self.assertEqual(self.request(f"/v1/decisions/{origin['decision_id']}/resolve", {'choice': 'Allow'})[0], 409)
        receipt = {'id': self.card['id'], 'taskId': self.card['taskId'], 'outcome': 'allowed-once'}
        self.assertTrue(self.snapshot(self.sibling, receipts=[receipt]))
        self.store.close()
        self.open_store()
        self.sync = self.manager()
        self.assertTrue(self.snapshot(self.sibling))
        rows = self.rows()
        self.assertEqual(rows[self.card['id']]['task_id'], self.card['taskId'])
        self.assertEqual(rows[self.card['id']]['status'], 'unknown')
        for key in ('choice', 'resolved_by', 'resolved_at', 'resume_job_id'):
            self.assertIsNone(rows[self.card['id']][key])
        self.assertEqual(self.rows('?status=resolved'), {})
        self.assertEqual(list(self.rows('?status=pending')), [self.sibling['id']])
        self.assertEqual(self.request(f"/v1/decisions/{origin['decision_id']}/resolve", {'choice': 'Allow'})[0], 409)
        self.assertTrue(self.snapshot(self.card, self.sibling))
        self.assertEqual(self.rows()[self.card['id']]['status'], 'pending')
        self.assertEqual(self.rows()[self.card['id']]['decision_id'], origin['decision_id'])
        self.assertEqual(self.store.stats(), {})

    def test_forged_identity_cannot_create_or_rebind_host_association(self):
        key = f"dsbot_a:{self.card['id']}"
        bogus = dict(title='Forged', source_env='mac_waiting', kind='approval',
                     card_id=self.card['id'], idempotency_key=key, source_bot='Chief',
                     source_room=self.card['group'], task_id=self.sibling['taskId'],
                     native_outcome='approved', status='resolved', choice='Approved')
        path = '/v1/worker/decisions/native-approval'
        self.assertEqual(self.request(path, bogus, token='test-test-test-test-test-test-test-synthetic-producer')[0], 403)
        # The general decision route is also used by the worker's ordinary offline spool.
        self.assertEqual(self.request('/v1/decisions', bogus)[0], 400)
        self.assertEqual(self.request('/v1/decisions', dict(bogus, source_env='aws', kind='decision'),
                                      token='test-test-test-test-test-test-test-synthetic-producer')[0], 400)
        self.assertTrue(self.snapshot(self.card))
        self.assertEqual(self.request(path, bogus, token='test-test-test-test-test-test-test-synthetic-producer')[0], 403)
        self.assertEqual(self.request(path, dict(bogus, source_room='Other room'))[0], 409)
        self.assertEqual(self.request(path, bogus)[0], 409)
        self.assertEqual(self.request(path, dict(bogus, kind='question'))[0], 400)
        self.assertEqual(self.request(path, dict(bogus, task_id=self.card['taskId']))[0], 200)
        self.assertEqual(self.request(path, dict(bogus, task_id=None))[0], 200)
        row = self.rows()[self.card['id']]
        self.assertEqual(row['task_id'], self.card['taskId'])
        self.assertEqual(row['status'], 'pending')
        self.assertIsNone(row['choice'])
        self.assertEqual(self.store.stats(), {})

    def test_identity_conflict_does_not_block_an_ordinary_waiting_card(self):
        self.snapshot(self.card)
        renamed = dict(self.card, group='Different scope label')
        color = dict(kind='question', id='ordinary-color', bot='Chief',
                     question='Which color for the mock status badge?', options=['Blue', 'Green'])
        self.assertTrue(self.snapshot(renamed, color))
        rows = self.rows('?status=pending')
        self.assertEqual(rows[self.card['id']]['source_room'], self.card['group'])
        self.assertEqual(rows[color['id']]['options'], ['Blue', 'Green'])

    def test_task_id_is_not_inferred_for_a_legacy_approval(self):
        legacy = {key: value for key, value in self.card.items() if key != 'taskId'}
        self.snapshot(legacy, self.sibling)
        row = self.rows()[self.card['id']]
        self.assertIsNone(row['task_id'])
        self.snapshot(self.card, self.sibling)
        bound = self.rows()[self.card['id']]
        self.assertEqual(bound['decision_id'], row['decision_id'])
        self.assertEqual(bound['task_id'], self.card['taskId'])

    def test_legacy_absence_marker_is_not_an_answer_after_upgrade(self):
        self.snapshot(self.card)
        with self.store.conn:
            self.store.conn.execute("""UPDATE decisions SET status='resolved',
                choice='(answered in DS Bot.app)', note='Closed locally in DS Bot desktop UI',
                resolved_by='mac-dsbot-ui', resolved_at=1 WHERE card_id=?""", (self.card['id'],))
        self.store.close()
        self.open_store()
        row = self.rows()[self.card['id']]
        self.assertEqual(row['status'], 'unknown')
        self.assertIsNone(row['choice'])
        self.assertIsNone(row['resolved_by'])

    def test_ordinary_color_decision_still_delivers_one_informational_message(self):
        payload = dict(title='Which color for the mock status badge?', options=['Blue', 'Green'],
                       source_env='aws', source_bot='Chief', task_id=self.card['taskId'])
        code, first = self.request('/v1/decisions', payload, token='test-test-test-test-test-test-test-synthetic-producer')
        self.assertEqual(code, 201)
        self.assertNotIn('task_id', first['decision'])
        route = f"/v1/decisions/{first['decision']['decision_id']}/resolve"
        code, first = self.request(route, {'choice': '1'}, token='test-test-test-test-test-test-test-synthetic-producer')
        self.assertEqual(code, 200)
        _, duplicate = self.request(route, {'choice': '2'}, token='test-test-test-test-test-test-test-synthetic-producer')
        self.assertEqual(first['decision']['resume_job_id'], duplicate['decision']['resume_job_id'])
        self.assertEqual(duplicate['decision']['choice'], 'Blue')
        job = self.store.claim_next_job('test-synthetic-worker')
        self.assertEqual(job['role'], 'decision_resume')
        calls = []

        def mcp(_url, _token, name, args, **kwargs):
            calls.append((name, dict(args)))
            return {'send_to_bot': {'sent': True, 'after': 100},
                    'wait_for_reply': {'done': True, 'after': 120, 'messages': [
                        {'kind': 'bot', 'text': 'Recorded the blue preference.', 'time': 120}]},
                    'list_waiting': {'waiting': []}}[name]

        with patch.object(worker, '_mcp_call_tool', side_effect=mcp):
            result = worker.run_dsbot_via_local_mcp(job, 'in-process', 'synthetic', dsbot_home=self.tmp.name, idle_grace_sec=0)
        self.assertEqual([name for name, _ in calls], ['send_to_bot', 'wait_for_reply', 'list_waiting', 'list_waiting'])
        self.assertIn('Selected answer: Blue', calls[0][1]['text'])
        self.assertEqual(result['status'], 'succeeded')
        self.assertIsNone(self.store.claim_next_job('test-synthetic-worker'))
