"""News reader HTTP routes, SSE streaming and per-stage errors (Task 6)."""
import http.client
import importlib.util
import io
import json
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from server.app import Application, create_server
from server.auth import Auth
from server.llm import Hub
from server.news import NewsService, start_cleanup
from server.news_store import ANALYSIS_TTL
from server import news_text
from server.news_text import TokenizerUnavailable, split_sentences
from tests.server.fake_hub import FakeHub

HAVE_FUGASHI = importlib.util.find_spec('fugashi') is not None
ORIGIN = 'http://test.local'
KEY = 'sk-news-secret-999'
PASSWORD_HASH = Auth.hash_password('secret')
ANALYSIS = ['<analysis><transla', 'tion>视频之前的正文。</translation><breakdown>',
            '<chunk><phrase>動画の前の</phrase>', '<role>定语 → 本文</role><note>视频之前的。</note></chunk></breakdown>',
            '<grammar><item><form>〜おそれがある</form><level>N2</level><brief>可能</brief>',
            '<connection>名词+の</connection><usage>表示担心</usage></item>',
            '<item><form>〜ている</form><level>N5</level><brief>持续</brief><connection>て形</connection><usage>状态</usage></item></grammar></analysis>']


def fake_sentences(text, start_id):
    """One token per character: lets everything but real tokenizing run without fugashi."""
    return [{'id': start_id + i, 'tokens': [{'s': c, 'r': c, 'l': c, 'p': '名詞', 't': True} for c in s]}
            for i, s in enumerate(split_sentences(text))]


class NewsHTTPBase(unittest.TestCase):
    patch_tokens = True

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.static = root / 'static'
        self.static.mkdir(parents=True)
        (self.static / 'index.html').write_text('private home')
        self.config = {'state': str(root), 'static': str(self.static),
                       'origin': ORIGIN, 'secure_cookie': False,
                       'password_hash': PASSWORD_HASH}
        self.app = Application(self.config)
        self.server = create_server(self.app, ('127.0.0.1', 0))
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port
        self.url = f'http://127.0.0.1:{self.port}'
        self.cookie = ''
        if self.patch_tokens:
            p = mock.patch('server.news.to_sentences', fake_sentences)
            p.start()
            self.addCleanup(p.stop)
        self.stderr = io.StringIO()
        p = mock.patch('server.news.sys.stderr', self.stderr)
        p.start()
        self.addCleanup(p.stop)

    # -- wiring --------------------------------------------------------------
    def use(self, script=None, models=None, select='DeepSeek-Flash', hub=True, **hub_kw):
        self.fake = None
        h = None
        if hub:
            self.fake = FakeHub(script, models)
            self.addCleanup(self.fake.close)
            kw = {'first_timeout': 0.5, 'total_timeout': 2}
            kw.update(hub_kw)
            h = Hub(self.fake.base_url, KEY, **kw)
        self.svc = NewsService(self.config, Path(self.config['state']), hub=h)
        self.app.news = self.svc
        self.svc.jobs.grace = 0.3  # a stream nobody follows any more is abandoned quickly
        if select:
            self.svc.store.save_settings({'model': select})
        return self.svc

    def login(self):
        response = self.request('/api/login', {'password': 'secret'})
        self.assertEqual(response.status, 200)
        self.cookie = response.headers['Set-Cookie'].split(';')[0]

    def request(self, path, data=None, origin=ORIGIN):
        headers = {'Cookie': self.cookie}
        if data is not None:
            headers.update({'Content-Type': 'application/json', 'Origin': origin})
        req = urllib.request.Request(self.url + path, data=None if data is None else json.dumps(data).encode(),
                                     headers=headers)
        try:
            return urllib.request.urlopen(req, timeout=10)
        except urllib.error.HTTPError as error:
            return error

    def json(self, path, data=None, status=200):
        resp = self.request(path, data)
        body = json.loads(resp.read())
        self.assertEqual(resp.status, status, body)
        return body

    @staticmethod
    def parse_events(raw):
        events = []
        for frame in raw.decode('utf-8').split('\n\n'):
            name, data = None, []
            for line in frame.split('\n'):
                if line.startswith('event: '):
                    name = line[7:]
                elif line.startswith('data: '):
                    data.append(line[6:])
            if name:
                events.append((name, json.loads('\n'.join(data))))
        return events

    def sse_response(self, path, body):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=15)
        self.addCleanup(conn.close)
        conn.request('POST', path, json.dumps(body), {'Cookie': self.cookie, 'Origin': ORIGIN,
                                                     'Content-Type': 'application/json'})
        return conn.getresponse()

    def sse(self, path, body):
        resp = self.sse_response(path, body)
        raw = resp.read()
        self.assertEqual(resp.status, 200, raw)
        return self.parse_events(raw)

    PARAGRAPH = '昨日は雨だった。動画の前の本文。'
    SENTENCE = '動画の前の本文。'

    def analyze_body(self, start=None, end=None, paragraph=None, tokens=None):
        """A sentence as the userscript sends it: its paragraph, the sentence's token surfaces
        (one per character here) and the selected token range."""
        return {'paragraph': self.PARAGRAPH if paragraph is None else paragraph,
                'tokens': list(self.SENTENCE) if tokens is None else tokens, 'start': start, 'end': end}


class AccessTests(NewsHTTPBase):
    def test_news_endpoints_need_login_and_same_origin(self):
        self.use()
        for path in ('/api/news/models', '/api/news/client.js'):
            self.assertEqual(self.request(path).status, 401)
        for path in ('/api/news/tokenize', '/api/news/analyze', '/api/news/gloss', '/api/news/settings'):
            self.assertEqual(self.request(path, {}).status, 401)
        self.login()
        for path in ('/api/news/tokenize', '/api/news/analyze', '/api/news/ask', '/api/news/chat', '/api/news/settings'):
            self.assertEqual(self.request(path, {}, origin='https://evil.example').status, 403)
        self.assertEqual(self.json('/api/news/models')['selected'], 'DeepSeek-Flash')

    def test_application_without_llm_reports_gateway_not_configured(self):
        self.login()
        self.assertNotIn('llm', self.config)
        err = self.json('/api/news/models', status=502)['error']
        self.assertEqual((err['stage'], err['reason']), ('gateway', '未配置 CodeBuddy 网关'))
        err_q = self.json('/api/news/models?provider=qoder', status=400)['error']
        self.assertEqual((err_q['stage'], err_q['reason']), ('client', '模型来源无效'))
        err = self.json('/api/news/gloss', {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}, status=502)['error']
        self.assertEqual(err['stage'], 'gateway')

    def test_removed_routes_are_404(self):
        self.use()
        self.login()
        self.assertEqual(self.request('/api/news/feeds?cat=domestic').status, 404)
        self.assertEqual(self.request('/api/news/open', {}).status, 404)
        self.assertEqual(self.request('/api/news/image/abcdef12/0').status, 404)

    def test_unknown_news_path_is_404(self):
        self.use()
        self.login()
        self.assertEqual(self.request('/api/news/nothing').status, 404)


class ModelTests(NewsHTTPBase):
    def test_models_and_settings(self):
        self.use(select=None)
        self.login()
        body = self.json('/api/news/models')
        self.assertIsNone(body['selected'])
        self.assertEqual([m['id'] for m in body['models']], ['Auto', 'DeepSeek-Flash', 'DeepSeek-V4-Pro'])
        self.assertEqual(self.json('/api/news/settings', {'model': 'DeepSeek-V4-Pro'})['selected'], 'DeepSeek-V4-Pro')
        self.assertEqual(self.json('/api/news/models')['selected'], 'DeepSeek-V4-Pro')
        err = self.json('/api/news/settings', {'model': 'Gone'}, status=502)['error']
        self.assertEqual((err['stage'], err['reason']), ('model', '当前模型不可用，请重新选择'))
        self.assertEqual(self.json('/api/news/settings', {'model': 7}, status=400)['error']['stage'], 'client')


class CodeBuddyProviderTests(NewsHTTPBase):
    def _wire_codebuddy(self, cb_script, cb_models=None, saved_settings=None):
        cb_models = cb_models if cb_models is not None else [
            {'id': 'Auto', 'name': 'Auto', 'credits': 'x0.15'},
            {'id': 'global:hy4flash-free', 'name': 'Hy4 flash', 'credits': 'x0.00',
             'reasoning_supported_efforts': ['high']},
            {'id': 'global:deepseek-v4.1-flash-sg', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.11'},
        ]
        self.cb_fake = FakeHub(cb_script, cb_models)
        self.addCleanup(self.cb_fake.close)
        cfg = dict(self.config,
                   codebuddy={'base_url': self.cb_fake.base_url, 'api_key': 'cb-key'})
        self.svc = NewsService(cfg, Path(cfg['state']))
        self.app.news = self.svc
        if saved_settings is not None:
            self.svc.store.save_settings(saved_settings)

    def test_only_codebuddy_is_offered_and_qoder_is_rejected_with_safe_fallback(self):
        self._wire_codebuddy(
            cb_script=[('chunks', ['<meaning>CB免费</meaning>'], 0), ('chunks', ['<meaning>CB-Auto</meaning>'], 0)],
            saved_settings={'provider': 'qoder', 'models': {'qoder': 'DeepSeek-Flash'}},
        )
        self.login()

        # Saved legacy 'qoder' provider falls back cleanly to codebuddy and auto-selects global:hy4flash-free.
        body = self.json('/api/news/models')
        self.assertEqual(body['provider'], 'codebuddy')
        self.assertEqual([p['id'] for p in body['providers']], ['codebuddy'])
        self.assertTrue(body['providers'][0]['configured'])
        self.assertEqual(body['selected'], 'global:hy4flash-free')
        self.assertEqual(body['effort'], 'off')
        self.assertEqual(self.json('/api/news/gloss', {'lemma': '山', 'reading': 'やま', 'pos': '名詞'}),
                         {'meaning': 'CB免费'})
        self.assertEqual(self.cb_fake.requests[0]['model'], 'global:hy4flash-free')
        self.assertEqual(self.cb_fake.requests[0]['reasoning_effort'], 'none')

        # Selecting another CodeBuddy model works and keeps provider-scoped cache keys.
        self.json('/api/news/settings', {'provider': 'codebuddy', 'model': 'Auto'})
        self.assertEqual(self.json('/api/news/gloss', {'lemma': '水', 'reading': 'みず', 'pos': '名詞'}),
                         {'meaning': 'CB-Auto'})
        self.assertEqual(self.svc.store.glossary_get('codebuddy:Auto', '水', '名詞'), 'CB-Auto')

        # Qoder and unknown providers are rejected as client errors.
        for bad in ('qoder', 'bad'):
            self.assertEqual(self.json(f'/api/news/models?provider={bad}', status=400)['error']['stage'], 'client')
            self.assertEqual(self.json('/api/news/settings', {'provider': bad}, status=400)['error']['stage'], 'client')

    def test_thinking_effort_settings_per_model_and_validation(self):
        cb_models = [
            {'id': 'global:hy4flash-free', 'name': 'Hy4 flash', 'credits': 'x0.00',
             'reasoning_supported_efforts': ['high']},
            {'id': 'global:glm-5.3-flash', 'name': 'GLM-5.3-Flash', 'credits': 'x0.08',
             'reasoning_supported_efforts': ['low', 'high', 'max']},
            {'id': 'global:max-model', 'name': 'Max', 'credits': 'x1.33',
             'reasoning_supported_efforts': ['high']},
        ]
        self._wire_codebuddy(
            cb_script=[('chunks', ['<meaning>词义</meaning>'], 0)] * 4,
            cb_models=cb_models,
        )
        self.login()

        # Toggle hy4flash-free from default 'off' to 'on' -> sends 'high'.
        self.assertEqual(self.json('/api/news/settings', {'effort': 'on'}),
                         {'selected': 'global:hy4flash-free', 'effort': 'on'})
        self.json('/api/news/gloss', {'lemma': '空', 'reading': 'そら', 'pos': '名詞'})
        self.assertEqual(self.cb_fake.requests[-1]['reasoning_effort'], 'high')

        # Switch to multi-tier model: defaults to 'low', does not accept 'off', accepts 'max'.
        self.assertEqual(self.json('/api/news/settings', {'model': 'global:glm-5.3-flash'}),
                         {'selected': 'global:glm-5.3-flash', 'effort': 'low'})
        self.assertEqual(self.json('/api/news/settings', {'effort': 'off'}, status=400)['error']['stage'], 'client')
        self.assertEqual(self.json('/api/news/settings', {'effort': 'max'}),
                         {'selected': 'global:glm-5.3-flash', 'effort': 'max'})
        self.json('/api/news/gloss', {'lemma': '海', 'reading': 'うみ', 'pos': '名詞'})
        self.assertEqual(self.cb_fake.requests[-1]['reasoning_effort'], 'max')

        # Switching back to hy4flash-free restores saved 'on'; switching to fixed Max rejects changing effort.
        self.assertEqual(self.json('/api/news/settings', {'model': 'global:hy4flash-free'}),
                         {'selected': 'global:hy4flash-free', 'effort': 'on'})
        self.assertEqual(self.json('/api/news/settings', {'model': 'global:max-model'}),
                         {'selected': 'global:max-model', 'effort': 'high'})
        self.assertEqual(self.json('/api/news/settings', {'effort': 'off'}, status=400)['error']['stage'], 'client')
        self.json('/api/news/gloss', {'lemma': '山', 'reading': 'やま', 'pos': '名詞'})
        self.assertEqual(self.cb_fake.requests[-1]['reasoning_effort'], 'high')

    def test_11158_tier_blocked_auto_hides_model_until_refresh(self):
        err_11158 = (
            '{"error":{"code":"no_healthy_account","message":'
            '"{\\"code\\":11158,\\"msg\\":\\"model [gpt-6-luna] is not allowed for user type [personal_free_user]\\"}"}}'
        )
        cb_models = [
            {'id': 'global:hy4flash-free', 'name': 'Hy4 flash', 'credits': 'x0.00'},
            {'id': 'global:gpt-6-luna', 'name': 'GPT-6-Luna', 'credits': 'x0.07'},
        ]
        self._wire_codebuddy(
            cb_script=[('status', 503, err_11158), ('chunks', ['<meaning>OK</meaning>'], 0)],
            cb_models=cb_models,
        )
        self.login()
        self.assertEqual(
            [m['id'] for m in self.json('/api/news/models')['models']],
            ['global:hy4flash-free', 'global:gpt-6-luna'],
        )
        self.json('/api/news/settings', {'model': 'global:gpt-6-luna'})
        err = self.json('/api/news/gloss', {'lemma': '山', 'reading': 'やま', 'pos': '名詞'}, status=502)['error']
        self.assertEqual((err['stage'], err['reason'], err['retryable']),
                         ('model', '当前账号类型暂不支持该模型，请换选其他模型', False))
        # Model is now hidden from /api/news/models and cannot be re-selected until refreshed.
        self.assertEqual([m['id'] for m in self.json('/api/news/models')['models']], ['global:hy4flash-free'])
        self.assertEqual(self.json('/api/news/settings', {'model': 'global:gpt-6-luna'}, status=502)['error']['reason'],
                         '当前模型不可用，请重新选择')
        # Explicit ?refresh=1 clears cached runtime blocks and re-fetches from gateway.
        self.assertEqual(
            [m['id'] for m in self.json('/api/news/models?refresh=1')['models']],
            ['global:hy4flash-free', 'global:gpt-6-luna'],
        )

    def test_gloss_cached_second_call_hits_no_hub(self):
        self.use(script=[('chunks', ['<gloss><meaning>', '书；书本</meaning></gloss>'], 0)])
        self.login()
        word = {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}
        self.assertEqual(self.json('/api/news/gloss', word), {'meaning': '书；书本'})
        self.assertEqual(self.json('/api/news/gloss', word), {'meaning': '书；书本'})
        self.assertEqual(len(self.fake.requests), 1)
        self.assertEqual(self.fake.requests[0]['reasoning_effort'], 'low')
        self.assertEqual(self.fake.requests[0]['model'], 'DeepSeek-Flash')

    def test_gloss_bad_format_is_not_cached(self):
        self.use(script=[('chunks', ['只是文字'], 0), ('chunks', ['<meaning>书</meaning>'], 0)])
        self.login()
        word = {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}
        err = self.json('/api/news/gloss', word, status=502)['error']
        self.assertEqual((err['stage'], err['location']), ('format', '查词：本'))
        self.assertEqual(self.json('/api/news/gloss', word), {'meaning': '书'})
        self.assertEqual(len(self.fake.requests), 2)

    def test_gloss_rejects_bad_body(self):
        self.use()
        self.login()
        for body in ({'lemma': '', 'reading': '', 'pos': ''}, {'lemma': 1, 'reading': 'a', 'pos': 'b'},
                     {'lemma': 'x' * 200, 'reading': 'a', 'pos': 'b'}):
            self.assertEqual(self.json('/api/news/gloss', body, status=400)['error']['stage'], 'client')
        resp = self.request('/api/news/gloss', None)
        self.assertEqual(resp.status, 404)  # GET is not a route

    def test_no_model_selected_reports_model_stage(self):
        self.use(select=None)
        self.login()
        err = self.sse('/api/news/analyze', self.analyze_body())[-1]
        self.assertEqual(err[0], 'error')
        self.assertEqual((err[1]['stage'], err[1]['reason'], err[1]['retryable']),
                         ('model', '请先点右下角按钮，在菜单里选择模型', False))
        err = self.json('/api/news/gloss', {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}, status=502)['error']
        self.assertEqual(err['reason'], '请先点右下角按钮，在菜单里选择模型')
        self.assertEqual(self.fake.requests, [])

    def test_selected_model_gone_reports_unavailable(self):
        self.use(select='Retired')
        self.login()
        err = self.sse('/api/news/analyze', self.analyze_body())[-1][1]
        self.assertEqual((err['stage'], err['reason'], err['retryable']), ('model', '当前模型不可用，请重新选择', False))
        self.assertEqual(self.fake.requests, [])

    def test_stale_model_cache_refreshes_once_before_reporting_unavailable(self):
        self.use(script=[('chunks', ['<meaning>恢复</meaning>'], 0)], select='Recovered-Model')
        self.login()
        # Prime cache with default FakeHub models (does not yet contain Recovered-Model).
        self.json('/api/news/models')
        # Now upstream offers Recovered-Model; /gloss auto-refreshes stale cache and succeeds.
        self.fake.models = list(self.fake.models) + [{'id': 'Recovered-Model', 'name': 'Recovered'}]
        self.assertEqual(
            self.json('/api/news/gloss', {'lemma': '山', 'reading': 'やま', 'pos': '名詞'}),
            {'meaning': '恢复'},
        )
        self.assertEqual(self.fake.requests[-1]['model'], 'Recovered-Model')

    def test_gloss_newer_seq_cancels_inflight_older_request_and_frees_slot(self):
        self.use(script=[('silent', 5), ('chunks', ['<meaning>三字词</meaning>'], 0)], first_timeout=5, total_timeout=10)
        self.svc.slots = threading.BoundedSemaphore(1)
        self.login()
        first_res = []

        def call_old():
            resp = self.request('/api/news/gloss', {
                'lemma': 'あ', 'reading': 'あ', 'pos': '名詞', 'cancel_key': 'tab-1', 'seq': 1,
            })
            first_res.append((resp.status, resp.read()))

        t = threading.Thread(target=call_old)
        t.start()
        self.assertTrue(self.fake.wait_requests(1, timeout=2))

        # Newer seq for same cancel_key must abort seq=1, free the single slot, and succeed.
        body = self.json('/api/news/gloss', {
            'lemma': 'あいう', 'reading': 'あいう', 'pos': '名詞', 'cancel_key': 'tab-1', 'seq': 2,
        })
        self.assertEqual(body, {'meaning': '三字词'})
        t.join(2)
        self.assertEqual(first_res[0][0], 499)
        self.assertTrue(self.fake.wait_disconnect(timeout=2))

    def test_gloss_cancel_endpoint_is_scoped_and_rejects_stale_seq(self):
        self.use(script=[('silent', 5), ('chunks', ['<meaning>其他词</meaning>'], 0)], first_timeout=5, total_timeout=10)
        self.login()
        res_a = []

        def call_a():
            resp = self.request('/api/news/gloss', {
                'lemma': 'あ', 'reading': 'あ', 'pos': '名詞', 'cancel_key': 'tab-a', 'seq': 2,
            })
            res_a.append(resp.status)

        t = threading.Thread(target=call_a)
        t.start()
        self.assertTrue(self.fake.wait_requests(1, timeout=2))

        # Cancelling a different cancel_key or an older seq must not touch tab-a seq=2.
        self.assertEqual(self.json('/api/news/cancel', {'cancel_key': 'tab-b', 'seq': 99}), {})
        self.assertEqual(self.json('/api/news/cancel', {'cancel_key': 'tab-a', 'seq': 1}), {})
        self.assertTrue(t.is_alive())

        # Cancelling tab-a seq=2 aborts it cleanly.
        self.assertEqual(self.json('/api/news/cancel', {'cancel_key': 'tab-a', 'seq': 2}), {})
        t.join(2)
        self.assertEqual(res_a, [499])
        self.assertTrue(self.fake.wait_disconnect(timeout=2))

        # Stale seq=1 sent afterwards is rejected immediately without contacting hub.
        before = len(self.fake.requests)
        self.assertEqual(
            self.json('/api/news/gloss', {
                'lemma': 'い', 'reading': 'い', 'pos': '名詞', 'cancel_key': 'tab-a', 'seq': 1,
            }, status=499)['error']['reason'],
            '查询已取消',
        )
        self.assertEqual(len(self.fake.requests), before)

    def test_gloss_retries_once_on_transient_model_error_and_stops_when_cancelled(self):
        self.use(script=[
            ('status', 429, '{"error":{"code":10605}}'),
            ('chunks', ['<meaning>重试成功</meaning>'], 0),
        ])
        self.svc.gloss_retry_backoff = 0.01
        self.svc.gloss_retry_queue_backoff = 0.01
        self.login()
        self.assertEqual(
            self.json('/api/news/gloss', {'lemma': '本', 'reading': 'ほん', 'pos': '名詞'}),
            {'meaning': '重试成功'},
        )
        self.assertEqual(len(self.fake.requests), 2)

        # Cancelled during retry backoff must not fire a second upstream call.
        self.use(script=[('status', 429, '{"error":{"code":10605}}'), ('chunks', ['<meaning>不应调用</meaning>'], 0)])
        self.svc.gloss_retry_queue_backoff = 5.0
        self.login()
        out = []

        def call_slow_retry():
            resp = self.request('/api/news/gloss', {
                'lemma': '空', 'reading': 'そら', 'pos': '名詞', 'cancel_key': 'tab-r', 'seq': 1,
            })
            out.append(resp.status)

        t = threading.Thread(target=call_slow_retry)
        t.start()
        self.assertTrue(self.fake.wait_requests(1, timeout=2))
        import time
        time.sleep(0.05)
        self.assertEqual(self.json('/api/news/cancel', {'cancel_key': 'tab-r', 'seq': 1}), {})
        t.join(2)
        self.assertEqual(out, [499])
        self.assertEqual(len(self.fake.requests), 1)

    def test_gloss_deduplicates_concurrent_identical_lookups_and_isolates_waiter_cancel(self):
        self.use(script=[('chunks', ['<meaning>共有</meaning>'], 0.3)])
        self.login()
        res_a, res_b = [], []

        def call(ckey, seq, bucket):
            resp = self.request('/api/news/gloss', {
                'lemma': '山', 'reading': 'やま', 'pos': '名詞', 'cancel_key': ckey, 'seq': seq,
            })
            bucket.append((resp.status, json.loads(resp.read())))

        ta = threading.Thread(target=call, args=('tab-a', 1, res_a))
        tb = threading.Thread(target=call, args=('tab-b', 1, res_b))
        ta.start()
        self.assertTrue(self.fake.wait_requests(1, timeout=2))
        tb.start()
        import time
        time.sleep(0.05)
        self.assertEqual(self.json('/api/news/cancel', {'cancel_key': 'tab-a', 'seq': 1}), {})
        ta.join(2)
        tb.join(2)
        self.assertEqual(res_a[0][0], 499)
        self.assertEqual(res_b[0], (200, {'meaning': '共有'}))
        self.assertEqual(len(self.fake.requests), 1)

    def test_vocab_rank_rejects_stale_seq_without_calling_hub(self):
        self.use(script=[('chunks', ['<meaning>新词</meaning>'], 0)])
        self.login()
        self.assertEqual(
            self.json('/api/news/gloss', {
                'lemma': 'あいう', 'reading': 'あいう', 'pos': '名詞', 'cancel_key': 'tab-v', 'seq': 2,
            }),
            {'meaning': '新词'},
        )
        before = len(self.fake.requests)
        self.json('/api/news/vocab/rank', {
            'sentence': 'あいう。',
            'surface': 'あ',
            'pos': '名詞',
            'cancel_key': 'tab-v',
            'seq': 1,
            'candidates': [
                {'id': 'c1', 'level': 'N2', 'word': 'あ', 'reading': 'あ', 'pos': '名', 'brief': '1'},
                {'id': 'c2', 'level': 'N1', 'word': 'あ', 'reading': 'あ', 'pos': '名', 'brief': '2'},
            ],
        }, status=499)
        self.assertEqual(len(self.fake.requests), before)


class TokenizeTests(NewsHTTPBase):
    def test_tokenize_returns_sentences_per_paragraph(self):
        self.use()
        self.login()
        paragraphs = ['今日は晴れ。明日は雨。', '「はい。」と言った。']
        body = self.json('/api/news/tokenize', {'paragraphs': paragraphs})
        self.assertEqual([len(p) for p in body['paragraphs']], [2, 1])
        for text, sentences in zip(paragraphs, body['paragraphs']):
            for sentence in sentences:
                self.assertEqual(list(sentence), ['tokens'])  # no sentence ids
                self.assertEqual(set(sentence['tokens'][0]) - {'a'}, {'s', 'r', 'l', 'p', 't'})
            self.assertEqual(''.join(t['s'] for s in sentences for t in s['tokens']), text)
        self.assertEqual(''.join(t['s'] for t in body['paragraphs'][0][1]['tokens']), '明日は雨。')

    def test_tokenize_limits(self):
        self.use()
        self.login()
        too_many = {'paragraphs': ['あ'] * 201}
        too_long = {'paragraphs': ['あ' * 10000, 'あ' * 10001]}
        for body in (too_many, too_long):
            err = self.json('/api/news/tokenize', body, status=400)['error']
            self.assertEqual((err['stage'], err['reason']), ('client', '分词请求超过 200 段或 2 万字'))
        self.assertEqual(len(self.json('/api/news/tokenize', {'paragraphs': ['あ'] * 200})['paragraphs']), 200)
        for body in ({'paragraphs': [1]}, {'paragraphs': ['あ', None]}, {'paragraphs': 'あ'}, {}):
            err = self.json('/api/news/tokenize', body, status=400)['error']
            self.assertEqual((err['stage'], err['reason']), ('client', '分词请求格式不对'), body)

    def test_tokenize_unavailable_names_the_paragraph(self):
        self.use()
        self.login()
        with mock.patch('server.news.to_sentences', side_effect=TokenizerUnavailable('ImportError: fugashi')):
            err = self.json('/api/news/tokenize', {'paragraphs': ['今日は晴れ。']}, status=502)['error']
        self.assertEqual((err['stage'], err['location'], err['retryable']), ('tokenize', '第 1 段', False))
        self.assertRegex(err['request_id'], r'^n-\d{8}-[0-9a-f]{4}$')

    @unittest.skipUnless(HAVE_FUGASHI, 'fugashi not installed')
    def test_tokenize_with_the_real_tokenizer(self):
        self.use()
        self.login()
        paragraphs = ['今日は晴れ。\n明日は雨。']
        with mock.patch('server.news.to_sentences', news_text.to_sentences):
            body = self.json('/api/news/tokenize', {'paragraphs': paragraphs})
        # A line break is a sentence boundary and is not part of either sentence.
        self.assertEqual([''.join(t['s'] for t in s['tokens']) for s in body['paragraphs'][0]],
                         ['今日は晴れ。', '明日は雨。'])


class AnalyzeTests(NewsHTTPBase):
    def test_analyze_streams_sections(self):
        self.use(script=[('chunks', ANALYSIS, 0)])
        self.login()
        events = self.sse('/api/news/analyze', self.analyze_body())
        names = [e for e, _ in events]
        self.assertEqual([n for n in names if n != 'progress'], ['translation', 'chunk', 'grammar', 'done'])
        ev = dict((n, d) for n, d in events if n in ('translation', 'chunk', 'done'))
        self.assertEqual(ev['translation'], {'text': '视频之前的正文。'})
        self.assertEqual(ev['chunk']['role'], '定语 → 本文')
        grammar = [d for n, d in events if n == 'grammar']
        self.assertEqual(len(grammar), 1)
        self.assertEqual(grammar[0]['form'], '〜おそれがある')
        self.assertEqual(ev['done']['analysis_text'], ''.join(ANALYSIS))
        req = self.fake.requests[0]
        self.assertEqual(req['reasoning_effort'], 'low')
        user = req['messages'][-1]['content']
        self.assertIn('動画の前の本文。', user)
        self.assertNotIn('选中部分', user)

    def test_analyze_takes_sentence_from_body(self):
        self.use(script=[('chunks', ['<analysis><translation>昨晚下雨了。</translation><breakdown><chunk><phrase>雨だった</phrase><role>谓语</role><note>下雨了</note></chunk></breakdown></analysis>'], 0)])
        self.login()
        paragraph = '第一句。\n「ゆうべは雨だった」と彼は言った。'
        tokens = ['「', 'ゆうべ', 'は', '雨', 'だった', '」']
        events = self.sse('/api/news/analyze', {'paragraph': paragraph, 'tokens': tokens, 'start': 1, 'end': 2})
        self.assertEqual(events[-1][0], 'done', events)
        user = self.fake.requests[0]['messages'][-1]['content']
        self.assertIn(paragraph, user)
        self.assertIn('原句：\n「ゆうべは雨だった」', user)
        self.assertIn('选中部分：\nゆうべは', user)

    def test_analyze_whole_sentence_has_no_selection(self):
        self.use(script=[('chunks', ['<analysis><translation>图片说明。</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0)])
        self.login()
        events = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual([n for n, _ in events if n != 'progress'], ['translation', 'chunk', 'done'])
        user = self.fake.requests[0]['messages'][-1]['content']
        self.assertIn('動画の前の本文。', user)
        self.assertNotIn('选中部分', user)

    def test_unparsable_reply_reports_format_after_raw_text(self):
        self.use(script=[('chunks', ['完全没有标签的回答'], 0)])
        self.login()
        events = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(events[-2], ('extra', {'text': '完全没有标签的回答'}))
        self.assertEqual(events[-1][1]['stage'], 'format')

    def test_missing_translation_or_breakdown_is_format_error_not_cached_and_broken_cache_replays_miss(self):
        no_tr = '<analysis><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'
        no_bd = '<analysis><translation>仅有译文</translation><grammar><item related="false"><form>〜ている</form><level>N4</level><brief>持续</brief><connection>Vて</connection><usage>持续</usage></item></grammar></analysis>'
        self.use(script=[
            ('chunks', [no_tr], 0),
            ('chunks', [no_bd], 0),
            ('chunks', ['<analysis><translation>正确译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
            ('chunks', ['<analysis><translation>修复译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
        ])
        self.login()
        events_no_tr = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(events_no_tr[-1][0], 'error')
        self.assertEqual((events_no_tr[-1][1]['stage'], events_no_tr[-1][1]['reason']), ('format', '回复缺少译文'))

        events_no_bd = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(events_no_bd[-1][0], 'error')
        self.assertEqual((events_no_bd[-1][1]['stage'], events_no_bd[-1][1]['reason']), ('format', '回复缺少句式拆解'))

        ok = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(dict(ok)['translation']['text'], '正确译文')
        self.assertEqual(len(self.fake.requests), 3)

        # Simulate a legacy broken cache entry lacking <breakdown>: replay misses and re-fetches.
        cache_key = self.svc._analysis_cache_key('codebuddy', 'DeepSeek-Flash', 'low', self.PARAGRAPH, self.SENTENCE, '')
        self.svc.store.analysis_put(cache_key, no_bd)
        repaired = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(dict(repaired)['translation']['text'], '修复译文')
        self.assertEqual(len(self.fake.requests), 4)

    def test_whole_sentence_caches_breakdown_and_replays_cleanly(self):
        body_xml = '<analysis><translation>完整译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'
        self.use(script=[('chunks', [body_xml], 0)])
        self.login()
        live = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual([n for n, _ in live if n != 'progress'], ['translation', 'chunk', 'done'])
        self.assertEqual(dict(live)['translation']['text'], '完整译文')

        cached = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual([n for n, _ in cached], ['translation', 'chunk', 'done'])
        self.assertEqual(dict(cached)['translation']['text'], '完整译文')
        self.assertEqual(len(self.fake.requests), 1)

    def test_article_context_two_tier_builder_and_validation(self):
        from server.news import MAX_CONTEXT_CHARS, build_article_context

        self.assertEqual(build_article_context(['只有一段。'], 0), '')
        short = ['主标题', '第一段导语。', '小标题', '第二段正文。']
        c0 = build_article_context(short, 0)
        c3 = build_article_context(short, 3)
        self.assertEqual(c0, '\n'.join(short))
        self.assertEqual(c0, c3)

        # Long article (> MAX_CONTEXT_CHARS): heading gets forward-biased window including downstream body.
        long_paras = ['主标题：松田好花の記事'] + [f'导语第{i}段' + 'あ' * 180 + '。' for i in range(1, 10)]
        sub_idx = len(long_paras)
        long_paras.append('疲れ切った夫「踏切に…」と心配に')
        for j in range(1, 15):
            marker = '踏切に飛び込んだのでは……' if j == 4 else ''
            long_paras.append(f'小节第{j}段{marker}' + 'い' * 160 + '。')
        sub_ctx = build_article_context(long_paras, sub_idx)
        self.assertLessEqual(len(sub_ctx), MAX_CONTEXT_CHARS)
        self.assertIn('主标题：松田好花の記事', sub_ctx)
        self.assertIn('疲れ切った夫「踏切に…」と心配に', sub_ctx)
        self.assertIn('踏切に飛び込んだのでは……', sub_ctx)
        self.assertIn('……', sub_ctx)

        # HTTP validation & propagation on /analyze and /ask.
        self.use(script=[
            ('chunks', ['<analysis><translation>谢谢好花</translation><breakdown><chunk><phrase>このちゃん、ありがとう</phrase><role>感叹</role><note>谢谢好花</note></chunk></breakdown></analysis>'], 0),
            ('chunks', ['这是松田好花的昵称。'], 0),
        ])
        self.login()
        headline = 'このちゃん、ありがとう'
        paras = [headline, '日向坂46の松田好花さんのことだ。']
        body = {'paragraph': headline, 'tokens': list(headline), 'start': None, 'end': None,
                'paragraphs': paras, 'paragraph_index': 0}
        ev = self.sse('/api/news/analyze', body)
        self.assertEqual(dict(ev)['translation']['text'], '谢谢好花')
        user = self.fake.requests[0]['messages'][-1]['content']
        self.assertIn('<context>', user)
        self.assertIn('日向坂46の松田好花さんのことだ。', user)

        ask_ev = self.sse('/api/news/ask', {**body, 'analysis': '<translation>谢谢好花</translation>',
                                            'history': [], 'question': 'このちゃん是谁？'})
        self.assertEqual(ask_ev[-1][0], 'done')
        self.assertIn('日向坂46の松田好花さんのことだ。', self.fake.requests[1]['messages'][0]['content'])

        for bad in (
            {**body, 'paragraph_index': None},
            {**body, 'paragraph_index': 1},
            {**body, 'paragraph_index': 9},
            {**body, 'paragraphs': []},
        ):
            self.assertEqual(self.json('/api/news/analyze', bad, status=400)['error']['stage'], 'client', bad)

    def test_analyze_cached_second_call_hits_no_hub_and_keys_by_model_effort_and_selection(self):
        models = [
            {'id': 'DeepSeek-Flash', 'name': 'DeepSeek-Flash', 'reasoning_supported_efforts': ['low', 'high']},
            {'id': 'DeepSeek-V4-Pro', 'name': 'DeepSeek-V4-Pro'},
        ]
        self.use(script=[
            ('chunks', ANALYSIS, 0),
            ('chunks', ['<analysis><translation>整句译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
            ('chunks', ['<analysis><translation>高思考译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
            ('chunks', ['<analysis><translation>Pro模型译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
        ], models=models)
        self.login()

        # First call hits the hub; second identical call hits cache with zero extra hub calls.
        first = self.sse('/api/news/analyze', self.analyze_body(0, 1))
        second = self.sse('/api/news/analyze', self.analyze_body(0, 1))
        self.assertEqual(len(self.fake.requests), 1)
        self.assertEqual([e for e in first if e[0] != 'progress'], second)
        self.assertNotIn('progress', [n for n, _ in second])

        # Different selection (whole sentence) misses cache.
        whole = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(len(self.fake.requests), 2)
        self.assertEqual(dict(whole)['translation']['text'], '整句译文')

        # Changing thinking effort misses cache.
        self.json('/api/news/settings', {'effort': 'high'})
        high = self.sse('/api/news/analyze', self.analyze_body(0, 1))
        self.assertEqual(len(self.fake.requests), 3)
        self.assertEqual(dict(high)['translation']['text'], '高思考译文')

        # Changing model misses cache.
        self.json('/api/news/settings', {'model': 'DeepSeek-V4-Pro'})
        pro = self.sse('/api/news/analyze', self.analyze_body(0, 1))
        self.assertEqual(len(self.fake.requests), 4)
        self.assertEqual(dict(pro)['translation']['text'], 'Pro模型译文')

    def test_analyze_failures_are_not_cached_and_cache_expires_after_7_days(self):
        now = [1_800_000_000.0]
        self.use(script=[
            ('chunks', ['完全没有标签的回答'], 0),
            ('cut_after', ['<analysis><translation>半截'], 0),
            ('chunks', ['<analysis><translation>第一天译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
            ('chunks', ['<analysis><translation>第八天译文</translation><breakdown><chunk><phrase>本文</phrase><role>核心</role><note>正文</note></chunk></breakdown></analysis>'], 0),
        ])
        self.svc.store.now = lambda: now[0]
        self.login()

        err1 = self.sse('/api/news/analyze', self.analyze_body())[-1]
        self.assertEqual((err1[0], err1[1]['stage']), ('error', 'format'))
        err2 = self.sse('/api/news/analyze', self.analyze_body())[-1]
        self.assertEqual((err2[0], err2[1]['stage']), ('error', 'stream'))

        day1 = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(dict(day1)['translation']['text'], '第一天译文')
        self.assertEqual(len(self.fake.requests), 3)

        # Within 7 days: served from cache.
        now[0] += ANALYSIS_TTL - 10
        cached = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(dict(cached)['translation']['text'], '第一天译文')
        self.assertEqual(len(self.fake.requests), 3)

        # After 7 days: cache expired, calls hub again.
        now[0] += 20
        day8 = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(dict(day8)['translation']['text'], '第八天译文')
        self.assertEqual(len(self.fake.requests), 4)

    def test_bad_selection_bodies_are_400(self):
        self.use()
        self.login()
        bad = [self.analyze_body(0, None), self.analyze_body(2, 1), self.analyze_body(-1, 0),
               self.analyze_body(0, 99), self.analyze_body(True, True), self.analyze_body(0.0, 1.0),
               self.analyze_body(0, 8)]
        for body in bad:
            err = self.json('/api/news/analyze', body, status=400)['error']
            self.assertEqual(err['stage'], 'client', body)
        ask = {**self.analyze_body(), 'analysis': '', 'history': [], 'question': 'x' * 501}
        self.assertEqual(self.json('/api/news/ask', ask, status=400)['error']['stage'], 'client')
        for history in ([{'q': 'a'}], [{'q': 1, 'a': 'b'}], 'no', [None]):
            body = {**ask, 'question': '为什么？', 'history': history}
            self.assertEqual(self.json('/api/news/ask', body, status=400)['error']['stage'], 'client', history)
        self.assertEqual(self.fake.requests, [])

    def test_bad_sentence_bodies_are_400(self):
        self.use()
        self.login()
        cases = [
            (self.analyze_body(tokens=['全然', '違う']), '句子不在段落中'),
            (self.analyze_body(tokens=['あ'] * 401, paragraph='あ' * 500), None),
            (self.analyze_body(paragraph='あ' * 4001, tokens=['あ']), None),
            (self.analyze_body(0, 8), '选中范围超出句子'),
            (self.analyze_body(tokens=['あ' * 101], paragraph='あ' * 101), None),
            (self.analyze_body(tokens=[]), None),
            (self.analyze_body(paragraph=''), None),
            (self.analyze_body(tokens='動画'), None),
            (self.analyze_body(tokens=['動画', 1]), None),
            (self.analyze_body(tokens=['']), '句子无效'),
            (self.analyze_body(tokens=['動画', '', 'の']), '句子无效'),
            (self.analyze_body(paragraph=5), None),
            ({'tokens': ['動画']}, None),
        ]
        for body, reason in cases:
            err = self.json('/api/news/analyze', body, status=400)['error']
            self.assertEqual(err['stage'], 'client', body)
            if reason:
                self.assertEqual(err['reason'], reason)
        empty = {**self.analyze_body(tokens=['動画', '']), 'analysis': '', 'history': [], 'question': '为什么？'}
        self.assertEqual(self.json('/api/news/ask', empty, status=400)['error']['reason'], '句子无效')
        # The limits themselves are allowed.
        ok = self.analyze_body(paragraph='あ' * 4000, tokens=['あ'] * 400)
        self.use(script=[('chunks', ['<analysis><translation>啊</translation><breakdown><chunk><phrase>あ</phrase><role>核心</role><note>啊</note></chunk></breakdown></analysis>'], 0)])
        self.assertEqual(self.sse('/api/news/analyze', ok)[-1][0], 'done')
        self.assertEqual(self.json('/api/news/ask', {**ok, 'analysis': '', 'history': [], 'question': 'x' * 501},
                                   status=400)['error']['stage'], 'client')


class AskTests(NewsHTTPBase):
    def ask_body(self, question='为什么用这个形式？', history=None):
        return {**self.analyze_body(0, 1), 'analysis': '<translation>x</translation>',
                'history': history or [], 'question': question}

    def test_ask_streams_deltas_and_sends_last_six_rounds(self):
        self.use(script=[('chunks', ['因为', '是持续。'], 0)])
        self.login()
        history = [{'q': 'q%d' % i, 'a': 'a%d' % i} for i in range(8)]
        events = self.sse('/api/news/ask', self.ask_body(history=history))
        self.assertEqual([(n, d) for n, d in events if n != 'progress'],
                         [('delta', {'text': '因为'}), ('delta', {'text': '是持续。'}), ('done', {})])
        msgs = self.fake.requests[0]['messages']
        self.assertEqual([m['content'] for m in msgs if m['role'] == 'user'][:-1], ['q%d' % i for i in range(2, 8)])
        self.assertEqual(msgs[-1]['content'], '为什么用这个形式？')
        self.assertIn('動画', msgs[0]['content'])

    def test_at_most_three_model_requests_at_once(self):
        self.use(script=[('chunks', ['a', 'b'], 0.4)], first_timeout=5)
        self.login()
        # Count open upstream streams on our side too: exact, unlike the hub's count, which lags
        # a moment behind a finished answer.
        lock, active, peak = threading.Lock(), [0], [0]
        stream = self.svc.hub.stream

        def counting(*args, **kwargs):
            with lock:
                active[0] += 1
                peak[0] = max(peak[0], active[0])
            try:
                yield from stream(*args, **kwargs)
            finally:
                with lock:
                    active[0] -= 1
        self.svc.hub.stream = counting
        results = []

        def one():
            results.append(self.sse('/api/news/ask', self.ask_body()))
        threads = [threading.Thread(target=one) for _ in range(5)]
        for t in threads:
            t.start()
        self.assertTrue(self.fake.wait_requests(3))
        time.sleep(0.2)  # the other two are queued, not sent
        self.assertEqual((len(self.fake.requests), self.fake.max_concurrent), (3, 3))
        for t in threads:
            t.join(15)
        self.assertEqual(len(results), 5)
        self.assertEqual(len(self.fake.requests), 5)
        self.assertEqual(peak[0], 3)
        self.assertTrue(all(r[-1][0] == 'done' for r in results), results)
        queued = [r for r in results if ('progress', {'stage': 'model', 'text': '排队中…'}) in r]
        self.assertEqual(len(queued), 2)

    def test_client_disconnect_cancels_upstream(self):
        self.use(script=[('chunks', ['字'] * 60, 0.05), ('chunks', ['ok'], 0)])
        self.login()
        sock = socket.create_connection(('127.0.0.1', self.port), timeout=10)
        body = json.dumps(self.ask_body()).encode()
        sock.sendall(('POST /api/news/ask HTTP/1.1\r\nHost: x\r\nOrigin: %s\r\nCookie: %s\r\n'
                      'Content-Type: application/json\r\nContent-Length: %d\r\n\r\n'
                      % (ORIGIN, self.cookie, len(body))).encode() + body)
        got = b''
        while b'event: delta' not in got:
            chunk = sock.recv(4096)
            self.assertTrue(chunk)
            got += chunk
        sock.close()
        self.assertTrue(self.fake.wait_disconnect(timeout=5))
        # The slot was released: three more requests can still run at once.
        events = self.sse('/api/news/ask', self.ask_body())
        self.assertEqual(events[-1][0], 'done')
        deadline = time.time() + 2
        while self.svc.slots._value != 3 and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.svc.slots._value, 3)


class ReasoningHTTPTests(NewsHTTPBase):
    """A model that thinks before answering: thinking keeps the request alive and lets the server
    notice a browser that went away."""

    def test_analysis_after_long_thinking_succeeds(self):
        self.use(script=[('reasoning', 0.8, ANALYSIS)])  # first_timeout 0.5
        self.login()
        events = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(events[-1], ('done', {'analysis_text': ''.join(ANALYSIS)}), events)
        self.assertNotIn('思考', json.dumps(events, ensure_ascii=False))

    def test_ask_after_thinking_sends_no_empty_deltas(self):
        self.use(script=[('reasoning', 0.8, ['因为', '是持续。'])])
        self.login()
        body = {**self.analyze_body(0, 1), 'analysis': '', 'history': [], 'question': '为什么？'}
        events = self.sse('/api/news/ask', body)
        self.assertEqual([(n, d) for n, d in events if n != 'progress'],
                         [('delta', {'text': '因为'}), ('delta', {'text': '是持续。'}), ('done', {})])

    def test_client_gone_while_model_thinks_is_noticed_and_frees_the_slot(self):
        self.use(script=[('reasoning', 10, ['never']), ('chunks', ANALYSIS, 0)],
                 first_timeout=5, total_timeout=20)
        self.svc.slots = threading.BoundedSemaphore(1)  # a leaked slot would queue the next request
        self.login()
        sock = socket.create_connection(('127.0.0.1', self.port), timeout=10)
        body = json.dumps(self.analyze_body()).encode()
        sock.sendall(('POST /api/news/analyze HTTP/1.1\r\nHost: x\r\nOrigin: %s\r\nCookie: %s\r\n'
                      'Content-Type: application/json\r\nContent-Length: %d\r\n\r\n'
                      % (ORIGIN, self.cookie, len(body))).encode() + body)
        self.assertTrue(self.fake.wait_requests(1))
        time.sleep(0.3)  # the model is thinking
        sock.close()
        self.assertTrue(self.fake.wait_disconnect(timeout=3))
        events = self.sse('/api/news/analyze', self.analyze_body())
        self.assertEqual(events[-1][0], 'done', events)
        self.assertNotIn(('progress', {'stage': 'model', 'text': '排队中…'}), events)


class StageErrorTests(NewsHTTPBase):
    def test_every_stage_error_has_request_id_and_location(self):
        self.login()
        errors = []

        # Tokenizer missing.
        self.use()
        with mock.patch('server.news.to_sentences', side_effect=TokenizerUnavailable('ImportError: fugashi')):
            errors.append(('tokenize', self.json('/api/news/tokenize', {'paragraphs': ['今日は晴れ。']}, status=502)['error']))

        # Model-side failures, all through sentence analysis.
        cases = [
            ('model', [('status', 429, {'error': {'message': 'rate limited'}})], {}),
            ('model', [('status', 404, {'error': {'message': 'model not found'}})], {}),
            ('model', [('sse', ['data: {"error": {"code": 10605, "message": "queue"}}\n\n'])], {}),
            ('stream', [('cut_after', ['<translation>半'], 0)], {}),
            ('model', [('silent', 2)], {}),
            ('format', [('chunks', ['没有标签'], 0)], {}),
        ]
        for stage, script, kw in cases:
            self.use(script=script, **kw)
            errors.append((stage, self.sse('/api/news/analyze', self.analyze_body())[-1][1]))
        # Gateway stopped.
        self.use()
        self.fake.close()
        errors.append(('gateway', self.sse('/api/news/analyze', self.analyze_body())[-1][1]))

        # The hub cut off mid-answer: told apart from the browser's own network drop (回答中断).
        self.assertEqual([e['reason'] for s, e in errors if s == 'stream'], ['CodeBuddy 网关 中途断开'])
        for stage, err in errors:
            self.assertEqual(err['stage'], stage, err)
            self.assertRegex(err['request_id'], r'^n-\d{8}-[0-9a-f]{4}$')
            self.assertTrue(err['location'], err)
            self.assertTrue(err['reason'])
        log = self.stderr.getvalue()
        for _stage, err in errors:
            self.assertIn(err['request_id'], log)
        self.assertNotIn(KEY, log)
        line = next(l for l in log.splitlines() if errors[0][1]['request_id'] in l)
        self.assertIn('tokenize', line)
        self.assertIn('/api/news/tokenize', line)

    def test_tokenize_unavailable_via_real_splitter(self):
        self.use()
        self.login()
        # The real splitter with a tokenizer that reports the component missing.
        with mock.patch('server.news.to_sentences', news_text.to_sentences), \
                mock.patch('server.news_text.tokenize', side_effect=TokenizerUnavailable('ImportError')):
            err = self.json('/api/news/tokenize', {'paragraphs': ['今日は晴れ。']}, status=502)['error']
        self.assertEqual((err['stage'], err['retryable']), ('tokenize', False))


class UnitTests(unittest.TestCase):
    def test_construction_cleans_up_once(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch('server.news.NewsStore.cleanup') as cleanup:
            NewsService({'state': tmp, 'static': tmp, 'llm': {'base_url': 'http://127.0.0.1:9', 'api_key': 'k'}},
                        Path(tmp))
            self.assertEqual(cleanup.call_count, 1)

    def test_start_cleanup_runs_periodically(self):
        calls = []

        class Store:
            def cleanup(self):
                calls.append(1)
                if len(calls) == 1:
                    raise OSError('busy')
        svc = mock.Mock(store=Store())
        stop = threading.Event()
        with mock.patch('server.news.sys.stderr', io.StringIO()):
            thread = start_cleanup(svc, interval=0.01, stop=stop)
            self.assertTrue(thread.daemon)
            deadline = time.time() + 2
            while len(calls) < 3 and time.time() < deadline:
                time.sleep(0.01)
            stop.set()
            thread.join(1)
        self.assertGreaterEqual(len(calls), 3)


class ArticleChatTests(NewsHTTPBase):
    def test_article_chat_streams_full_article_context_and_multi_turn_history(self):
        self.use(script=[
            ('chunks', ['第一段讲了', '春天的散步。'], 0),
            ('chunks', ['当然可以继续聊。'], 0),
        ])
        self.login()
        body = {
            'title': '（窓）春の風',
            'paragraphs': ['第一段落の内容です。', '第二段落の詳しい話です。'],
            'history': [],
            'question': '总结一下这篇文章',
        }
        events = self.sse('/api/news/chat', body)
        self.assertEqual([d['text'] for n, d in events if n == 'delta'], ['第一段讲了', '春天的散步。'])
        self.assertEqual(events[-1], ('done', {}))

        sent = self.fake.requests[0]['messages']
        self.assertEqual(sent[0]['role'], 'system')
        self.assertIn('（窓）春の風', sent[0]['content'])
        self.assertIn('<article>\n第一段落の内容です。\n第二段落の詳しい話です。\n</article>', sent[0]['content'])
        self.assertNotIn('日语老师', sent[0]['content'])
        self.assertEqual(sent[-1], {'role': 'user', 'content': '总结一下这篇文章'})

        # Multi-turn history caps at 12 rounds (keeping the latest 12).
        long_history = [{'q': f'Q{i}', 'a': f'A{i}'} for i in range(15)]
        events2 = self.sse('/api/news/chat', {
            'title': '（窓）春の風',
            'paragraphs': ['第一段落の内容です。'],
            'history': long_history,
            'question': '最新问题',
        })
        self.assertEqual([d['text'] for n, d in events2 if n == 'delta'], ['当然可以继续聊。'])
        sent2 = self.fake.requests[1]['messages']
        # system + 12*(user+assistant) + current user = 26 messages
        self.assertEqual(len(sent2), 26)
        self.assertEqual(sent2[1], {'role': 'user', 'content': 'Q3'})
        self.assertEqual(sent2[-1], {'role': 'user', 'content': '最新问题'})

    def test_article_chat_validation_and_cors(self):
        site = 'https://news.yahoo.co.jp'
        self.config['news_sites'] = [
            {'name': '雅虎新闻', 'origin': site, 'match': site + '/articles/*',
             'path': '^/articles/[0-9a-f]+$', 'parts': ['h1']},
        ]
        self.use(script=[('chunks', ['CORS OK'], 0)])
        self.login()

        bad_bodies = [
            {'paragraphs': [], 'question': '你好'},
            {'paragraphs': ['   '], 'question': '你好'},
            {'paragraphs': ['a' * 30001], 'question': '你好'},
            {'paragraphs': ['正文'], 'question': '   '},
            {'paragraphs': ['正文'], 'question': 'q' * 2001},
            {'title': 't' * 201, 'paragraphs': ['正文'], 'question': '你好'},
            {'paragraphs': ['正文'], 'history': [{'q': 1, 'a': 'ok'}], 'question': '你好'},
        ]
        for bad in bad_bodies:
            err = self.json('/api/news/chat', bad, status=400)['error']
            self.assertEqual(err['stage'], 'client', bad)

        # Listed news origin can call /api/news/chat without cookie via CORS.
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        self.addCleanup(conn.close)
        conn.request(
            'POST', '/api/news/chat',
            json.dumps({'title': 'T', 'paragraphs': ['本文'], 'history': [], 'question': 'Hi'}),
            {'Content-Type': 'application/json', 'Origin': site},
        )
        resp = conn.getresponse()
        raw = resp.read()
        self.assertEqual(resp.status, 200, raw)
        self.assertEqual(resp.getheader('Access-Control-Allow-Origin'), site)
        events = self.parse_events(raw)
        self.assertEqual([d['text'] for n, d in events if n == 'delta'], ['CORS OK'])


if __name__ == '__main__':
    unittest.main()
