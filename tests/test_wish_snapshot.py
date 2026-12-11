import sys, pathlib, unittest, json, tempfile
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'engine'))
import wish_snapshot as ws

import datetime as dt
NOW = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')
FUTURE = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=1)).replace(microsecond=0).isoformat().replace('+00:00', 'Z')
def snap(count, observed=NOW):
    return {'version': 1, 'count': count, 'observedAt': observed}

class SnapshotValidation(unittest.TestCase):
    def test_worker_count_and_observed_time(self):
        out = ws.normalize_worker({'count': 0, 'updatedAt': '2020-01-01T00:00:00Z'}, now=NOW)
        self.assertEqual(out, snap(0))
        self.assertNotIn('updatedAt', out)
        self.assertEqual(ws.normalize_worker({'count': 12860}, now=NOW)['count'], 12860)

    def test_rejects_invalid_counts_and_dates(self):
        for value in (-1, 1.5, True, '12', None, 2**53):
            with self.subTest(value=value):
                with self.assertRaises(ws.SnapshotError):
                    ws.normalize_worker({'count': value}, now=NOW)
        for payload in ({'version': 2, 'count': 1, 'observedAt': NOW},
                        {'version': True, 'count': 1, 'observedAt': NOW},
                        {'version': 1.0, 'count': 1, 'observedAt': NOW},
                        {'version': 1, 'count': 1, 'observedAt': 'not-a-date'},
                        {'version': 1, 'count': 1, 'observedAt': FUTURE},
                        {'version': 1, 'count': 1}):
            with self.assertRaises(ws.SnapshotError):
                ws.validate_published(payload, now=NOW)

    def test_file_roundtrip_and_explicit_missing(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / 'wish.json'
            ws.write_snapshot(p, snap(84))
            self.assertEqual(ws.read_snapshot(p, now=NOW), snap(84))
            p.unlink()
            with self.assertRaises(FileNotFoundError):
                ws.read_snapshot(p, now=NOW)

class ReleasePlan(unittest.TestCase):
    def plan(self, event='schedule', old=None, new=None, old_error=None, new_error=None,
             current_sha='abc', published_sha='abc', old_source='published'):
        return ws.make_plan(event=event, old=old, new=new, old_error=old_error,
                            new_error=new_error, now=NOW, current_sha=current_sha,
                            published_sha=published_sha, old_source=old_source)

    def test_same_count_schedule_skips(self):
        p = self.plan(old=snap(100), new=snap(100))
        self.assertFalse(p['release'])
        self.assertEqual(p['reason'], 'unchanged')

    def test_increase_and_first_snapshot_publish(self):
        p = self.plan(old=snap(100), new=snap(101))
        self.assertTrue(p['release'])
        self.assertEqual(p['snapshot']['count'], 101)
        first = self.plan(old_error=ws.NotFound('404'), new=snap(0))
        self.assertTrue(first['release'])
        self.assertEqual(first['snapshot']['count'], 0)

    def test_normal_release_not_blocked_by_same_count(self):
        p = self.plan(event='workflow_dispatch', old=snap(100), new=snap(100))
        self.assertTrue(p['release'])
        self.assertEqual(p['reason'], 'normal-release')

    def test_schedule_publishes_when_site_code_behind(self):
        p = self.plan(old=snap(100), new=snap(100), current_sha='new', published_sha='old')
        self.assertTrue(p['release'])
        self.assertEqual(p['reason'], 'code-behind')
        unknown = self.plan(old=snap(100), new=snap(100), published_sha=None)
        self.assertTrue(unknown['release'])

    def test_worker_failure_preserves_old_for_normal_and_skips_schedule(self):
        normal = self.plan(event='push', old=snap(84, '2026-12-11T00:00:00Z'),
                            new_error=ws.SnapshotError('timeout'))
        self.assertTrue(normal['release'])
        self.assertEqual(normal['snapshot']['count'], 84)
        self.assertEqual(normal['snapshot']['observedAt'], '2026-12-11T00:00:00Z')
        scheduled = self.plan(old=snap(84), new_error=ws.SnapshotError('timeout'))
        self.assertFalse(scheduled['release'])

    def test_first_404_allows_normal_without_snapshot_but_not_schedule(self):
        normal = self.plan(event='push', old_error=ws.NotFound('404'),
                           new_error=ws.SnapshotError('down'))
        self.assertTrue(normal['release'])
        self.assertIsNone(normal['snapshot'])
        scheduled = self.plan(old_error=ws.NotFound('404'), new_error=ws.SnapshotError('down'))
        self.assertFalse(scheduled['release'])

    def test_first_404_unknown_revision_does_not_publish_empty_schedule(self):
        p = self.plan(old_error=ws.NotFound('404'), new_error=ws.SnapshotError('down'),
                      current_sha='new', published_sha=None)
        self.assertFalse(p['release'])
        self.assertEqual(p['reason'], 'snapshot-unavailable')

    def test_unreadable_old_snapshot_blocks_normal(self):
        with self.assertRaises(ws.SnapshotError):
            self.plan(event='push', old_error=ws.SnapshotError('network'), new=snap(1))

    def test_unreadable_old_snapshot_schedule_skips_without_empty_release(self):
        p = self.plan(event='schedule', old_error=ws.SnapshotError('network'), new=snap(1))
        self.assertFalse(p['release'])
        self.assertIsNone(p['snapshot'])
        self.assertEqual(p['reason'], 'old-snapshot-unverified')

    def test_artifact_fallback_preserves_count_and_does_not_feign_code_behind(self):
        old = dict(snap(100), sourceSha='old-sha')
        p = self.plan(event='schedule', old=old, new=snap(100),
                      current_sha='new-sha', published_sha='new-sha', old_source='artifact')
        self.assertFalse(p['release'], 'same count after recovered artifact is unchanged')
        normal = self.plan(event='push', old=old, new_error=ws.SnapshotError('down'),
                           current_sha='new-sha', published_sha='new-sha', old_source='artifact')
        self.assertTrue(normal['release'])
        self.assertEqual(normal['snapshot']['count'], 100)
        self.assertEqual(normal['reason'], 'restored-artifact')

    def test_schedule_requires_count_increase_when_current_revision_known(self):
        same = self.plan(old=snap(100), new=snap(100), current_sha='abc', published_sha='abc')
        self.assertFalse(same['release'])
        increase = self.plan(old=snap(100), new=snap(101), current_sha='abc', published_sha='abc')
        self.assertTrue(increase['release'])
        self.assertEqual(increase['reason'], 'count-increase')

    def test_concurrent_publish_queue_uses_one_decision_and_same_sha(self):
        # The workflow has one concurrency group and non-cancelling queue. A
        # later run re-reads the now-published sourceSha; equal count skips.
        first = self.plan(event='schedule', old=snap(100), new=snap(101),
                          current_sha='sha-2', published_sha='sha-1')
        self.assertTrue(first['release'])
        published = dict(first['snapshot'], sourceSha='sha-2')
        queued = self.plan(event='workflow_run', old=published, new=snap(101),
                           current_sha='sha-2', published_sha='sha-2')
        self.assertTrue(queued['release'], 'content/CI publish is never skipped by count')
        queued_schedule = self.plan(event='schedule', old=published, new=snap(101),
                                    current_sha='sha-2', published_sha='sha-2')
        self.assertFalse(queued_schedule['release'])

    def test_regression_keeps_old_and_never_resets(self):
        p = self.plan(event='push', old=snap(100), new=snap(99))
        self.assertTrue(p['release'])
        self.assertEqual(p['snapshot']['count'], 100)
        self.assertEqual(p['reason'], 'count-regression')
        scheduled = self.plan(old=snap(100), new=snap(99))
        self.assertFalse(scheduled['release'])

class DecisionCli(unittest.TestCase):
    def test_unverified_old_emits_decision_success_for_workflow_fallback(self):
        import io, contextlib
        with tempfile.TemporaryDirectory() as d:
            decision = pathlib.Path(d) / 'decision.json'
            out = pathlib.Path(d) / 'snapshot.json'
            argv = ['--snapshot-url', 'https://count.example.com/count.json',
                    '--published-url', 'https://pages.example.com/wish-snapshot.json',
                    '--snapshot-file', str(out), '--decision-file', str(decision),
                    '--event', 'workflow_run', '--now', NOW]
            from unittest.mock import patch
            with patch.object(ws, 'fetch_with_retry', side_effect=[ws.SnapshotError('HTTP 500'), snap(100)]), \
                 contextlib.redirect_stdout(io.StringIO()):
                rc = ws.main(argv)
            self.assertEqual(rc, 0)
            plan = json.loads(decision.read_text())
            self.assertFalse(plan['release'])
            self.assertEqual(plan['reason'], 'old-snapshot-unverified')
            self.assertFalse(out.exists())


class BuildInjection(unittest.TestCase):
    def test_build_uses_explicit_snapshot_for_both_views_and_json(self):
        import os, tempfile
        from unittest.mock import patch
        from engine import build
        with tempfile.TemporaryDirectory() as d:
            snap_path = pathlib.Path(d) / 'snap.json'
            # Validation compares against real UTC, so derive a current timestamp.
            import datetime as _dt
            past = (_dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(minutes=1)).replace(microsecond=0).isoformat().replace('+00:00', 'Z')
            snap_path.write_text(json.dumps(snap(12860, past)))
            env = {'WISH_SNAPSHOT_FILE': str(snap_path), 'WISH_SOURCE_SHA': 'abc'}
            with patch.dict(os.environ, env, clear=False):
                build.build()
            dist = pathlib.Path(build.ROOT / 'dist')
            public = json.loads((dist / 'wish-snapshot.json').read_text())
            self.assertEqual(public['count'], 12860)
            self.assertEqual(public['sourceSha'], 'abc')
            for rel in ('index.html', 'professional/index.html', 'status.json'):
                text = (dist / rel).read_text()
                self.assertIn('12860', text, rel)
            status = json.loads((dist / 'status.json').read_text())
            self.assertEqual(status['wishSnapshot']['count'], 12860)
            self.assertNotIn('lastPublished', status['wishSnapshot'])

class FetchRetry(unittest.TestCase):
    def test_transient_retries_once_and_success_returns(self):
        calls = []
        def fetch(url, **kwargs):
            calls.append(url)
            if len(calls) == 1: raise ws.SnapshotError('snapshot request failed: timeout')
            return {'count': 7}
        sleeps = []
        out = ws.fetch_with_retry('https://count.example.com/count.json', fetch_impl=fetch, sleep=sleeps.append)
        self.assertEqual(out['count'], 7)
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(sleeps), 1)

    def test_404_and_invalid_data_are_not_retried(self):
        for error in (ws.NotFound('404'), ws.SnapshotError('invalid snapshot JSON'), ws.SnapshotError('snapshot HTTP 400')):
            calls = []
            def fetch(url, **kwargs): calls.append(1); raise error
            with self.assertRaises(type(error)):
                ws.fetch_with_retry('https://count.example.com/count.json', fetch_impl=fetch, sleep=lambda _: None)
            self.assertEqual(len(calls), 1)

    def test_persistent_server_error_has_one_extra_attempt(self):
        calls = []
        def fetch(url, **kwargs): calls.append(1); raise ws.SnapshotError('snapshot HTTP 503')
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_with_retry('https://count.example.com/count.json', fetch_impl=fetch, sleep=lambda _: None)
        self.assertEqual(len(calls), 2)


class HttpValidation(unittest.TestCase):
    def test_rejects_plain_http_and_unexpected_host(self):
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_json('http://count.example.com/count.json')
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_json('https://count.example.com/count.json', expected_host='other.example.com')

    def test_response_type_size_json_and_404(self):
        import io, urllib.error
        class Headers:
            def __init__(self, content_type): self.content_type = content_type
            def get_content_type(self): return self.content_type
        class Response(io.BytesIO):
            status = 200
            def __init__(self, body, content_type='application/json'):
                super().__init__(body)
                self.headers = Headers(content_type)
            def __enter__(self): return self
            def __exit__(self, *args): self.close()
        class Opener:
            def __init__(self, response=None, error=None): self.response, self.error = response, error
            def open(self, request, timeout):
                if self.error: raise self.error
                return self.response
        url = 'https://count.example.com/count.json'
        good = Response(b'{"count":7}')
        self.assertEqual(ws.fetch_json(url, opener=Opener(good)), {'count': 7})
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_json(url, opener=Opener(Response(b'{"count":7}', 'text/html')))
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_json(url, opener=Opener(Response(b'x' * 65537)))
        with self.assertRaises(ws.SnapshotError):
            ws.fetch_json(url, opener=Opener(Response(b'{bad')))
        not_found = urllib.error.HTTPError(url, 404, 'missing', {}, None)
        with self.assertRaises(ws.NotFound):
            ws.fetch_json(url, opener=Opener(error=not_found))

if __name__ == '__main__':
    unittest.main()
