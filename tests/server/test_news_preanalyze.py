"""Full-article background pre-analysis tests: concurrency, cache warming, locking, retry,
throttling, fatal aborts, model-switch auto-cancel and in-flight deduplication."""
import http.client
import json
import threading
import time
import unittest

from tests.server import test_news_http as base

OK_XML = '<analysis><translation>是句子。</translation><breakdown><chunk><phrase>文です</phrase><role>谓语</role><note>是句子</note></chunk></breakdown></analysis>'
SITE = 'https://news.example'
SITES = [{'name': '测试新闻', 'origin': SITE, 'match': SITE + '/a/*', 'path': '^/a/[0-9]+$', 'parts': ['h1']}]


def article_payload(title='测试新闻', sentences=None):
    sentences = sentences or [
        '第一句です。',
        '第二句です。',
        '第三句です。',
        '第四句です。',
    ]
    paragraphs = [sentences[0] + sentences[1], ''.join(sentences[2:])] if len(sentences) >= 3 else [''.join(sentences)]
    items = []
    for sent in sentences:
        idx = 0 if sent in paragraphs[0] else 1
        items.append({'p': idx, 's': sent})
    return {'title': title, 'paragraphs': paragraphs, 'items': items}


class PreanalyzeTests(base.NewsHTTPBase):
    def use(self, script=None, models=None, select='DeepSeek-Flash', hub=True, **hub_kw):
        svc = super().use(script=script, models=models, select=select, hub=hub, **hub_kw)
        # Keep retry backoff fast in unit tests while still exercising backoff & throttle paths.
        svc.preanalyze.retry_backoffs = (0.02, 0.04)
        return svc

    def wait_status(self, payload, predicate, timeout=5.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = self.json('/api/news/preanalyze/status', payload)
            if predicate(last):
                return last
            time.sleep(0.02)
        self.fail(f'preanalyze status did not satisfy predicate in {timeout}s; last={last}')

    def test_full_article_runs_in_background_with_max_2_concurrency_and_warms_cache(self):
        self.use(script=[('chunks', [OK_XML], 0.06)], first_timeout=5, total_timeout=10)
        self.login()
        payload = article_payload()
        # Add an intentional duplicate sentence to verify deduplication.
        payload['items'].append(dict(payload['items'][0]))

        started = self.json('/api/news/preanalyze/start', payload)
        self.assertEqual(started['total'], 4)
        self.assertEqual(started['cached'], 0)
        self.assertEqual(started['task']['status'], 'running')
        self.assertTrue(started['task']['same_article'])

        # Idempotent second /start on the same article returns the running task without error.
        again = self.json('/api/news/preanalyze/start', payload)
        self.assertEqual(again['task']['id'], started['task']['id'])

        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual(done['cached'], 4)
        self.assertEqual(done['task']['completed'], 4)
        self.assertEqual(done['task']['failed'], 0)
        self.assertEqual(len(self.fake.requests), 4)
        self.assertLessEqual(self.fake.max_concurrent, 2)

        # Every sentence now hits analysis_cache instantaneously with zero new hub calls
        # when interactive /analyze passes the same article paragraphs + paragraph_index.
        for item in payload['items'][:4]:
            para = payload['paragraphs'][item['p']]
            events = self.sse('/api/news/analyze', {
                'paragraph': para,
                'tokens': list(item['s']),
                'start': None,
                'end': None,
                'paragraphs': payload['paragraphs'],
                'paragraph_index': item['p'],
            })
            self.assertEqual(dict(events)['translation']['text'], '是句子。')
            self.assertNotIn('progress', [n for n, _ in events])
        self.assertEqual(len(self.fake.requests), 4)
        # All 4 preanalyze prompts received the identical full-article context prefix.
        ctxs = [req['messages'][-1]['content'] for req in self.fake.requests]
        for msg in ctxs:
            self.assertIn('<context>', msg)
            self.assertIn('第一句です。第二句です。\n第三句です。第四句です。', msg)

    def test_skips_cached_sentences_and_completes_immediately_when_all_cached(self):
        self.use(script=[('chunks', [OK_XML], 0)])
        self.login()
        payload = article_payload()

        # Pre-cache 2 sentences via normal /analyze with article paragraphs.
        for item in payload['items'][:2]:
            self.sse('/api/news/analyze', {
                'paragraph': payload['paragraphs'][item['p']],
                'tokens': list(item['s']),
                'start': None,
                'end': None,
                'paragraphs': payload['paragraphs'],
                'paragraph_index': item['p'],
            })
        self.assertEqual(len(self.fake.requests), 2)

        st = self.json('/api/news/preanalyze/status', payload)
        self.assertEqual((st['total'], st['cached'], st['task']), (4, 2, None))

        self.json('/api/news/preanalyze/start', payload)
        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual((done['cached'], done['task']['completed']), (4, 4))
        self.assertEqual(len(self.fake.requests), 4)

        # Starting again when everything is already cached sends 0 hub requests.
        res = self.json('/api/news/preanalyze/start', payload)
        self.assertEqual(res['task']['status'], 'done')
        self.assertEqual(res['cached'], 4)
        self.assertEqual(len(self.fake.requests), 4)

    def test_single_article_lock_and_cross_article_cancel(self):
        self.use(script=[('chunks', [OK_XML] * 20, 0.08)], first_timeout=5, total_timeout=15)
        self.login()
        article_a = article_payload('文章A', ['甲一です。', '甲二です。', '甲三です。'])
        article_b = article_payload('文章B', ['乙一です。', '乙二です。'])

        started_a = self.json('/api/news/preanalyze/start', article_a)
        self.assertTrue(self.fake.wait_requests(1))

        # From article B: status shows article A's running task with same_article=False.
        st_b = self.json('/api/news/preanalyze/status', article_b)
        self.assertEqual(st_b['task']['status'], 'running')
        self.assertFalse(st_b['task']['same_article'])
        self.assertEqual(st_b['task']['title'], '文章A')

        # Attempting to start article B while A is running is rejected.
        err = self.json('/api/news/preanalyze/start', article_b, status=400)['error']
        self.assertEqual(err['stage'], 'client')
        self.assertIn('另一篇文章正在预分析', err['reason'])

        # Cancel article A directly from article B using its task_id.
        self.json('/api/news/preanalyze/cancel', {'task_id': started_a['task']['id'], **article_b})
        self.assertTrue(self.fake.wait_disconnect(timeout=3.0))

        # Now article B can start and finish cleanly.
        self.fake.script = [('chunks', [OK_XML], 0)]
        self.fake._served = 0
        self.json('/api/news/preanalyze/start', article_b)
        done_b = self.wait_status(article_b, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertTrue(done_b['task']['same_article'])
        self.assertEqual(done_b['cached'], 2)

    def test_rate_limit_throttles_to_serial_and_auto_retries(self):
        self.use(script=[
            ('status', 429, {'error': {'message': 'rate limited'}}),
            ('sse', ['data: {"error": {"code": 10605, "message": "queue"}}\n\n']),
            ('chunks', [OK_XML], 0.02),
            ('chunks', [OK_XML], 0.02),
            ('chunks', [OK_XML], 0.02),
            ('chunks', [OK_XML], 0.02),
        ], first_timeout=5, total_timeout=10)
        self.login()
        payload = article_payload('限流测试', ['一です。', '二です。', '三です。'])

        self.json('/api/news/preanalyze/start', payload)
        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertTrue(done['task']['throttled'])
        self.assertEqual(done['task']['concurrency'], 1)
        self.assertEqual(done['task']['completed'], 3)
        self.assertEqual(done['task']['failed'], 0)
        self.assertEqual(done['cached'], 3)

    def test_persistent_failure_skips_sentence_and_retry_runs_only_failed(self):
        # Single-worker deterministic order so we know which sentence fails all 3 attempts.
        self.use(script=[
            ('chunks', ['没有标签'], 0),
            ('chunks', ['没有标签'], 0),
            ('chunks', ['没有标签'], 0),
            ('chunks', [OK_XML], 0),
            ('chunks', [OK_XML], 0),
        ])
        self.svc.preanalyze.max_concurrency = 1
        self.svc.preanalyze.retry_backoffs = (0.0, 0.0)
        self.login()
        payload = article_payload('重试测试', ['坏句です。', '好句一です。', '好句二です。'])

        self.json('/api/news/preanalyze/start', payload)
        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual((done['cached'], done['task']['completed'], done['task']['failed']), (2, 2, 1))
        self.assertEqual(done['task']['retryable_failed'], 1)
        self.assertEqual(done['task']['error']['stage'], 'format')
        before_retry = len(self.fake.requests)

        # Now make the hub return valid XML and retry failed sentences only.
        self.fake.script = [('chunks', [OK_XML], 0)]
        self.fake._served = 0
        self.json('/api/news/preanalyze/retry', {'task_id': done['task']['id']})
        retried = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual((retried['cached'], retried['task']['completed'], retried['task']['failed']), (3, 3, 0))
        self.assertEqual(len(self.fake.requests) - before_retry, 1)

    def test_fatal_errors_abort_batch_immediately(self):
        for status_code, body in (
            (401, {'error': {'message': 'bad api key'}}),
            (403, {'error': {'code': 11158, 'message': 'not allowed for user type'}}),
        ):
            with self.subTest(status=status_code):
                self.use(script=[('status', status_code, body)])
                self.svc.preanalyze.max_concurrency = 1
                self.login()
                payload = article_payload('致命错误', ['一です。', '二です。', '三です。', '四です。'])
                self.json('/api/news/preanalyze/start', payload)
                failed = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'failed')
                self.assertEqual(failed['task']['completed'], 0)
                self.assertIsNotNone(failed['task']['error'])
                self.assertEqual(len(self.fake.requests), 1)

    def test_switching_model_or_effort_auto_cancels_running_preanalyze(self):
        self.use(script=[('chunks', [OK_XML] * 30, 0.08)], first_timeout=5, total_timeout=15)
        self.login()
        payload = article_payload('切换模型', ['一です。', '二です。', '三です。'])

        # 1) Switching effort cancels running pre-analysis.
        self.json('/api/news/preanalyze/start', payload)
        self.assertTrue(self.fake.wait_requests(1))
        self.json('/api/news/settings', {'effort': 'high'})
        self.assertTrue(self.fake.wait_disconnect(timeout=3.0))
        st_high = self.json('/api/news/preanalyze/status', payload)
        self.assertIsNone(st_high['task'])
        self.assertEqual(st_high['effort'], 'high')

        # 2) Switching model cancels running pre-analysis too.
        self.json('/api/news/preanalyze/start', payload)
        self.assertTrue(self.fake.wait_requests(2))
        self.json('/api/news/settings', {'model': 'DeepSeek-V4-Pro'})
        self.assertTrue(self.fake.wait_disconnect(count=2, timeout=3.0))
        st_pro = self.json('/api/news/preanalyze/status', payload)
        self.assertIsNone(st_pro['task'])
        self.assertEqual(st_pro['model'], 'DeepSeek-V4-Pro')

    def test_interactive_analyze_deduplicates_inflight_preanalyze_and_gets_slot_headroom(self):
        self.use(script=[
            ('chunks', ['<analysis><translation>共享译文</translation><breakdown><chunk><phrase>一</phrase><role>主语</role><note>一</note></chunk></breakdown>', '</analysis>'], 0.25),
            ('chunks', ['<analysis><translation>共享译文</translation><breakdown><chunk><phrase>二</phrase><role>主语</role><note>二</note></chunk></breakdown>', '</analysis>'], 0.25),
            ('chunks', ['<analysis><translation>实时译文</translation><breakdown><chunk><phrase>三</phrase><role>主语</role><note>三</note></chunk></breakdown></analysis>'], 0),
        ], first_timeout=5, total_timeout=10)
        self.login()
        payload = article_payload('去重测试', ['第一句です。', '第二句です。'])

        self.json('/api/news/preanalyze/start', payload)
        self.assertTrue(self.fake.wait_requests(2))

        # Requesting an already in-flight sentence interactively joins the running pre-analysis
        # instead of firing a duplicate upstream call.
        para = payload['paragraphs'][0]
        live_same = self.sse('/api/news/analyze', {
            'paragraph': para,
            'tokens': list('第一句です。'),
            'start': None,
            'end': None,
            'paragraphs': payload['paragraphs'],
            'paragraph_index': 0,
        })
        self.assertEqual(dict(live_same)['translation']['text'], '共享译文')

        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual(done['cached'], 2)
        self.assertEqual(len(self.fake.requests), 2)

        # Also verify slot headroom: while 2 pre-analysis workers hold 2 of 3 slots, an interactive
        # request on a different sentence runs immediately without queueing.
        self.fake.script = [
            ('chunks', ['<analysis><translation>后台</translation><breakdown><chunk><phrase>甲</phrase><role>主语</role><note>甲</note></chunk></breakdown>', '</analysis>'], 0.35),
            ('chunks', ['<analysis><translation>后台</translation><breakdown><chunk><phrase>乙</phrase><role>主语</role><note>乙</note></chunk></breakdown>', '</analysis>'], 0.35),
            ('chunks', ['<analysis><translation>不排队</translation><breakdown><chunk><phrase>丙</phrase><role>主语</role><note>丙</note></chunk></breakdown></analysis>'], 0),
        ]
        self.fake._served = 0
        payload2 = article_payload('槽位优先', ['甲です。', '乙です。'])
        self.json('/api/news/preanalyze/start', payload2)
        self.assertTrue(self.fake.wait_requests(4))
        live_other = self.sse('/api/news/analyze', {'paragraph': '丙です。', 'tokens': list('丙です。'), 'start': None, 'end': None})
        self.assertEqual(dict(live_other)['translation']['text'], '不排队')
        self.assertNotIn(('progress', {'stage': 'model', 'text': '排队中…'}), live_other)
        self.wait_status(payload2, lambda s: s['task'] and s['task']['status'] == 'done')

    def test_preanalyze_rejects_reply_missing_breakdown_and_retries(self):
        no_bd = '<analysis><grammar><item><form>〜です</form><level>N5</level><brief>敬体</brief><connection>名+です</connection><usage>结句</usage></item></grammar></analysis>'
        self.use(script=[
            ('chunks', [no_bd], 0),
            ('chunks', [OK_XML], 0),
        ])
        self.svc.preanalyze.max_concurrency = 1
        self.svc.preanalyze.retry_backoffs = (0.0, 0.0)
        self.login()
        payload = article_payload('缺拆解重试', ['一です。'])

        self.json('/api/news/preanalyze/start', payload)
        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual((done['cached'], done['task']['completed'], done['task']['failed']), (1, 1, 0))
        self.assertEqual(len(self.fake.requests), 2)

    def test_force_repreanalyze_clears_cache_and_tracks_credits_remaining_and_used(self):
        bal = [820.0]
        self.use(script=[
            ('chunks', ['<analysis><translation>旧译文一</translation><breakdown><chunk><phrase>一</phrase><role>主语</role><note>一</note></chunk></breakdown></analysis>'], 0, 0.04),
            ('chunks', ['<analysis><translation>旧译文二</translation><breakdown><chunk><phrase>二</phrase><role>主语</role><note>二</note></chunk></breakdown></analysis>'], 0, 0.06),
            ('chunks', ['<analysis><translation>新译文一</translation><breakdown><chunk><phrase>一</phrase><role>主语</role><note>一</note></chunk></breakdown></analysis>'], 0, 0.05),
            ('chunks', ['<analysis><translation>新译文二</translation><breakdown><chunk><phrase>二</phrase><role>主语</role><note>二</note></chunk></breakdown></analysis>'], 0, 0.07),
        ])
        self.fake.credits = lambda: {
            'total_credits': bal[0], 'total_used': 0.0, 'total_available': bal[0], 'scope': 'global',
        }
        self.svc.preanalyze.max_concurrency = 1
        self.login()
        payload = article_payload('重算与积分', ['第一句です。', '第二句です。'])

        # 1) Initial status reports remaining credits.
        st0 = self.json('/api/news/preanalyze/status', payload)
        self.assertEqual(st0['credits']['available'], 820.0)
        self.assertEqual(st0['credits']['scope'], 'global')

        # 2) First full preanalyze records exact sum of usage.credit (0.04 + 0.06 = 0.10).
        self.json('/api/news/preanalyze/start', payload)
        done1 = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual(done1['cached'], 2)
        self.assertTrue(done1['task']['credit_known'])
        self.assertAlmostEqual(done1['task']['credit_used'], 0.10, places=4)
        self.assertEqual(done1['task']['credit_measured_calls'], 2)

        # Invalid force value is rejected as 400.
        self.assertEqual(
            self.json('/api/news/preanalyze/start', {**payload, 'force': 'yes'}, status=400)['error']['stage'],
            'client',
        )

        # 3) Force re-preanalyze clears cached entries, re-runs all sentences and resets credit_used.
        bal[0] = 819.78
        restarted = self.json('/api/news/preanalyze/start', {**payload, 'force': True})
        self.assertEqual(restarted['cached'], 0)
        self.assertEqual(restarted['task']['status'], 'running')
        done2 = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual(done2['cached'], 2)
        self.assertEqual(len(self.fake.requests), 4)
        self.assertAlmostEqual(done2['task']['credit_used'], 0.12, places=4)
        self.assertEqual(done2['credits']['available'], 819.78)

        # Interactive /analyze now serves the refreshed breakdown from cache.
        ev = self.sse('/api/news/analyze', {
            'paragraph': payload['paragraphs'][0],
            'tokens': list('第一句です。'),
            'start': None,
            'end': None,
            'paragraphs': payload['paragraphs'],
            'paragraph_index': 0,
        })
        self.assertEqual(dict(ev)['translation']['text'], '新译文一')
        self.assertEqual(len(self.fake.requests), 4)

    def test_status_handles_missing_model_gracefully_and_cors_works_for_listed_origin(self):
        self.config['news_sites'] = SITES
        self.use(select=None)
        self.login()
        payload = article_payload('无模型', ['一です。'])

        # Status stays 200 with model_ready=False so page load never errors; start returns 502.
        st = self.json('/api/news/preanalyze/status', payload)
        self.assertFalse(st['model_ready'])
        self.assertEqual(st['model_error']['stage'], 'model')
        err = self.json('/api/news/preanalyze/start', payload, status=502)['error']
        self.assertEqual(err['stage'], 'model')

        # Listed news origin works without session cookie via CORS.
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        self.addCleanup(conn.close)
        conn.request('POST', '/api/news/preanalyze/status', json.dumps(payload),
                     {'Origin': SITE, 'Content-Type': 'application/json'})
        resp = conn.getresponse()
        body = json.loads(resp.read())
        self.assertEqual(resp.status, 200, body)
        self.assertEqual(resp.getheader('Access-Control-Allow-Origin'), SITE)
        self.assertEqual(body['total'], 1)

    def test_separate_analysis_model_persists_caches_and_isolates_from_default_model(self):
        models = [
            {'id': 'Auto', 'name': 'Auto'},
            {'id': 'DeepSeek-Flash', 'name': 'DeepSeek-Flash', 'reasoning_supported_efforts': ['low', 'high']},
            {'id': 'DeepSeek-V4-Pro', 'name': 'DeepSeek-V4-Pro', 'reasoning_supported_efforts': ['low', 'high', 'max']},
        ]
        self.use(
            script=[('chunks', [OK_XML], 0.05)],
            models=models,
            select='DeepSeek-Flash',
            first_timeout=5,
            total_timeout=10,
        )
        self.login()

        # Initially analysis follows default model.
        m0 = self.json('/api/news/models')
        self.assertEqual(m0['selected'], 'DeepSeek-Flash')
        self.assertEqual(m0['analysis']['follow_default'], True)
        self.assertIsNone(m0['analysis']['selected'])
        self.assertEqual(m0['analysis']['effective'], 'DeepSeek-Flash')

        # Validation errors on analysis scope.
        self.assertEqual(self.json('/api/news/settings', {'scope': 'bad', 'model': 'Auto'}, status=400)['error']['stage'], 'client')
        self.assertEqual(self.json('/api/news/settings', {'scope': 'analysis', 'effort': 'high'}, status=400)['error']['stage'], 'client')
        self.assertEqual(self.json('/api/news/settings', {'scope': 'analysis', 'model': 'Gone'}, status=502)['error']['stage'], 'model')

        # Configure independent expensive analysis model + high effort.
        saved = self.json('/api/news/settings', {'scope': 'analysis', 'model': 'DeepSeek-V4-Pro', 'effort': 'high'})
        self.assertEqual(saved, {
            'scope': 'analysis',
            'follow_default': False,
            'selected': 'DeepSeek-V4-Pro',
            'effective': 'DeepSeek-V4-Pro',
            'effort': 'high',
        })
        m1 = self.json('/api/news/models')
        self.assertEqual(m1['selected'], 'DeepSeek-Flash')
        self.assertEqual(m1['analysis']['follow_default'], False)
        self.assertEqual(m1['analysis']['selected'], 'DeepSeek-V4-Pro')
        self.assertEqual(m1['analysis']['effective'], 'DeepSeek-V4-Pro')
        self.assertEqual(m1['analysis']['effort'], 'high')

        # Start pre-analysis -> runs on DeepSeek-V4-Pro (high).
        payload = article_payload('独立模型测试', ['第一句です。', '第二句です。', '第三句です。'])
        self.json('/api/news/preanalyze/start', payload)
        self.assertTrue(self.fake.wait_requests(1))

        # Switching the default model while pre-analysis runs must NOT cancel pre-analysis.
        self.json('/api/news/settings', {'model': 'Auto'})
        done = self.wait_status(payload, lambda s: s['task'] and s['task']['status'] == 'done')
        self.assertEqual(done['cached'], 3)
        self.assertEqual(done['model'], 'DeepSeek-V4-Pro')
        self.assertEqual(done['effort'], 'high')
        self.assertEqual(len(self.fake.requests), 3)
        for req in self.fake.requests:
            self.assertEqual(req['model'], 'DeepSeek-V4-Pro')
            self.assertEqual(req['reasoning_effort'], 'high')

        # Clicking a pre-analyzed sentence hits cache with ZERO new upstream calls despite default model being Auto.
        ev = self.sse('/api/news/analyze', {
            'paragraph': payload['paragraphs'][0],
            'tokens': list('第一句です。'),
            'start': None,
            'end': None,
            'paragraphs': payload['paragraphs'],
            'paragraph_index': 0,
        })
        self.assertEqual(dict(ev)['translation']['text'], '是句子。')
        self.assertEqual(len(self.fake.requests), 3)

        # Follow-up ask, full-article chat and gloss all use default model (Auto), never the expensive analysis model.
        self.fake.script = [
            ('chunks', ['<meaning>词义</meaning>'], 0),
            ('chunks', ['追问回答'], 0),
            ('chunks', ['全文对话回答'], 0),
            ('chunks', [OK_XML], 0),
        ]
        self.fake._served = 0
        self.assertEqual(self.json('/api/news/gloss', {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}), {'meaning': '词义'})
        self.assertEqual(self.fake.requests[-1]['model'], 'Auto')

        ask_ev = self.sse('/api/news/ask', {
            'paragraph': payload['paragraphs'][0],
            'tokens': list('第一句です。'),
            'start': None,
            'end': None,
            'analysis': OK_XML,
            'history': [],
            'question': '什么意思？',
        })
        self.assertEqual(dict(ask_ev)['delta']['text'], '追问回答')
        self.assertEqual(self.fake.requests[-1]['model'], 'Auto')

        chat_ev = self.sse('/api/news/chat', {
            'title': '独立模型测试',
            'paragraphs': payload['paragraphs'],
            'history': [],
            'question': '总结一下',
        })
        self.assertEqual(dict(chat_ev)['delta']['text'], '全文对话回答')
        self.assertEqual(self.fake.requests[-1]['model'], 'Auto')

        # Uncached single-sentence /analyze uses the configured analysis model (DeepSeek-V4-Pro, high).
        uncached_ev = self.sse('/api/news/analyze', {
            'paragraph': '新しい文です。',
            'tokens': list('新しい文です。'),
            'start': None,
            'end': None,
        })
        self.assertEqual(dict(uncached_ev)['translation']['text'], '是句子。')
        self.assertEqual(self.fake.requests[-1]['model'], 'DeepSeek-V4-Pro')
        self.assertEqual(self.fake.requests[-1]['reasoning_effort'], 'high')

        # Changing the analysis effort auto-cancels a running pre-analysis task.
        self.fake.script = [('chunks', [OK_XML] * 20, 0.08)]
        self.fake._served = 0
        payload2 = article_payload('分析模型变更取消', ['甲一です。', '甲二です。'])
        self.json('/api/news/preanalyze/start', payload2)
        self.assertTrue(self.fake.wait_requests(len(self.fake.requests)))
        before_disc = len(self.fake.requests)
        self.json('/api/news/settings', {'scope': 'analysis', 'effort': 'max'})
        self.assertTrue(self.fake.wait_disconnect(timeout=3.0))
        st_max = self.json('/api/news/preanalyze/status', payload2)
        self.assertIsNone(st_max['task'])
        self.assertEqual((st_max['model'], st_max['effort']), ('DeepSeek-V4-Pro', 'max'))
        self.assertGreaterEqual(before_disc, 7)

        # Resetting analysis model to null restores follow_default=True (inherits Auto).
        reset = self.json('/api/news/settings', {'scope': 'analysis', 'model': None})
        self.assertEqual(reset, {
            'scope': 'analysis',
            'follow_default': True,
            'selected': None,
            'effective': 'Auto',
            'effort': None,
        })
        st_follow = self.json('/api/news/preanalyze/status', payload)
        self.assertEqual(st_follow['model'], 'Auto')
        self.assertEqual(st_follow['cached'], 0)

    def test_invalid_payloads_return_400(self):
        self.use()
        self.login()
        for bad in (
            {'paragraphs': ['今日は晴れ。'], 'items': []},
            {'paragraphs': ['今日は晴れ。'], 'items': [{'p': 0, 's': '別の文。'}]},
            {'paragraphs': ['今日は晴れ。'], 'items': [{'p': 1, 's': '今日は晴れ。'}]},
            {'paragraphs': ['今日は晴れ。'], 'items': [{'p': True, 's': '今日は晴れ。'}]},
            {'paragraphs': 'not-a-list', 'items': []},
        ):
            err = self.json('/api/news/preanalyze/start', bad, status=400)['error']
            self.assertEqual(err['stage'], 'client', bad)


if __name__ == '__main__':
    unittest.main()
