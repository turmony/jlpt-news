"""Tests for jlpt-vocab-pwa bridge: dictionary matching, incremental sync, forget/undo, ranking and HTTP."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from server.news_errors import NewsError
from server.news_vocab import (
    STATUS_IGNORED,
    STATUS_MASTERED,
    STATUS_MISTAKE,
    STATUS_UNSEEN,
    VocabBridge,
)
from tests.server import test_news_http as base

PASSCODE = 'vocab-secret-pass-42'
SAMPLE_DICT = [
    {'id': 'id-zetsubou', 'level': 'N1', 'order': 10, 'word': '絶望', 'reading': 'ぜつぼう', 'pitch': '⓪', 'pos': '名・自動3', 'brief': '绝望'},
    {'id': 'id-ushinau', 'level': 'N2', 'order': 20, 'word': '失う', 'reading': 'うしなう', 'pitch': '⓪', 'pos': '他動1', 'brief': '失去，丧失'},
    {'id': 'id-gohan', 'level': 'N5', 'order': 30, 'word': 'ご飯', 'reading': 'ごはん', 'pitch': '①', 'pos': '名', 'brief': '米饭；饭'},
    {'id': 'id-hayai-fast', 'level': 'N5', 'order': 31, 'word': '速い', 'reading': 'はやい', 'pitch': '②', 'pos': 'イ形', 'brief': '快，迅速'},
    {'id': 'id-hayai-early', 'level': 'N5', 'order': 32, 'word': '早い', 'reading': 'はやい', 'pitch': '②', 'pos': 'イ形', 'brief': '早'},
    {'id': 'id-ashita', 'level': 'N5', 'order': 33, 'word': '明日', 'reading': 'あした', 'pitch': '③', 'pos': '名', 'brief': '明天'},
    {'id': 'id-asu', 'level': 'N3', 'order': 34, 'word': '明日', 'reading': 'あす', 'pitch': '②', 'pos': '名', 'brief': '明日，明天'},
    {'id': 'id-hiraku', 'level': 'N5', 'order': 35, 'word': '開く', 'reading': 'ひらく', 'pitch': '②', 'pos': '自他動1', 'brief': '打开；召开'},
    {'id': 'id-aku', 'level': 'N4', 'order': 36, 'word': '開く', 'reading': 'あく', 'pitch': '⓪', 'pos': '自動1', 'brief': '开着；空着'},
    {'id': 'id-kakeru-hang', 'level': 'N5', 'order': 40, 'word': '掛ける', 'reading': 'かける', 'pitch': '②', 'pos': '他動2', 'brief': '挂；戴上；打（电话）'},
    {'id': 'id-kakeru-run', 'level': 'N3', 'order': 41, 'word': '駆ける', 'reading': 'かける', 'pitch': '②', 'pos': '自動2', 'brief': '快跑，飞奔'},
    {'id': 'id-kakeru-lack', 'level': 'N2', 'order': 42, 'word': '欠ける', 'reading': 'かける', 'pitch': '⓪', 'pos': '自動2', 'brief': '缺口；缺少，欠缺'},
    {'id': 'id-home-plat', 'level': 'N4', 'order': 50, 'word': 'ホーム', 'reading': 'ホーム', 'pitch': '①', 'pos': '名', 'brief': '站台，月台'},
    {'id': 'id-home-house', 'level': 'N4', 'order': 51, 'word': 'ホーム', 'reading': 'ホーム', 'pitch': '①', 'pos': '名', 'brief': '家；疗养院，招待所'},
    {'id': 'id-oji', 'level': 'N5', 'order': 60, 'word': 'おじ', 'reading': 'おじ', 'kanji': '伯父・叔父', 'pitch': '⓪', 'pos': '名', 'brief': '伯父，叔父'},
    {'id': 'id-are-interj', 'level': 'N5', 'order': 70, 'word': 'あれ', 'reading': 'あれ', 'pitch': '⓪', 'pos': '感', 'brief': '哎呀'},
    {'id': 'id-are-pron', 'level': 'N5', 'order': 71, 'word': 'あれ', 'reading': 'あれ', 'pitch': '⓪', 'pos': '代', 'brief': '那个'},
    {'id': 'id-suru', 'level': 'N5', 'order': 80, 'word': 'する', 'reading': 'する', 'pitch': '⓪', 'pos': '自他動3', 'brief': '做，干'},
]


class FakeVocabServer:
    """In-memory mock of jlpt-vocab-pwa's Worker (/data/* and /api/sync with Bearer auth & LWW)."""

    def __init__(self, passcode=PASSCODE, entries=None, word_states=None, streak_target=4, page_size=2000):
        self.passcode = passcode
        self.dict_version = 'v1'
        self.entries = list(SAMPLE_DICT if entries is None else entries)
        self.word_states = {}
        self.review_logs = []
        self.cursor_seq = 0
        self.page_size = page_size
        self.requests = []
        self.app_kv = {}
        self.set_setting_streak(streak_target)
        for ws in (word_states or []):
            self.seed_state(ws)

        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def _send(self, status, body):
                raw = json.dumps(body, ensure_ascii=False).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _authed(self):
                ua = self.headers.get('User-Agent') or ''
                if ua.startswith('Python-urllib') or not ua:
                    self._send(403, {'error': 'CF_1010_BAD_UA'})
                    return False
                if self.headers.get('Authorization') != f'Bearer {parent.passcode}':
                    self._send(401, {'error': 'UNAUTHORIZED'})
                    return False
                return True

            def do_GET(self):
                parent.requests.append(('GET', self.path))
                if not self._authed():
                    return
                if self.path == '/data/dict-manifest.json':
                    return self._send(200, {
                        'schemaVersion': 1,
                        'dictVersion': parent.dict_version,
                        'indexFile': f'/data/dict-index.{parent.dict_version}.json',
                    })
                if self.path == f'/data/dict-index.{parent.dict_version}.json':
                    return self._send(200, parent.entries)
                return self._send(404, {'error': 'NOT_FOUND'})

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or '0')
                body = json.loads(self.rfile.read(length)) if length else {}
                parent.requests.append(('POST', self.path, body))
                if not self._authed():
                    return
                if self.path != '/api/sync':
                    return self._send(404, {'error': 'NOT_FOUND'})
                cursor = body.get('cursor', 0)
                pull_limit = min(body.get('pullLimit', 2000), parent.page_size)
                push = body.get('push') or {}
                acked_ws, acked_rl = [], []
                for ws in push.get('wordStates') or []:
                    guid = ws['note_guid']
                    acked_ws.append(guid)
                    old = parent.word_states.get(guid)
                    if old is None or ws['updated_at'] > old['updated_at']:
                        parent.cursor_seq += 1
                        saved = dict(ws, server_updated_at=parent.cursor_seq)
                        parent.word_states[guid] = saved
                seen_logs = {l['id'] for l in parent.review_logs}
                for rl in push.get('reviewLogs') or []:
                    acked_rl.append(rl['id'])
                    if rl['id'] not in seen_logs:
                        seen_logs.add(rl['id'])
                        parent.review_logs.append(rl)

                ws_rows = sorted(
                    (row for row in parent.word_states.values() if row['server_updated_at'] > cursor),
                    key=lambda r: (r['server_updated_at'], r['note_guid']),
                )
                kv_rows = sorted(
                    (row for row in parent.app_kv.values() if row['server_updated_at'] > cursor),
                    key=lambda r: (r['server_updated_at'], r['key']),
                )
                has_more = len(ws_rows) > pull_limit
                page_ws = ws_rows[:pull_limit] if has_more else ws_rows
                if has_more:
                    page_max = page_ws[-1]['server_updated_at']
                    page_kv = [r for r in kv_rows if r['server_updated_at'] <= page_max]
                    next_cursor = page_max
                else:
                    page_kv = kv_rows
                    max_ws = page_ws[-1]['server_updated_at'] if page_ws else 0
                    max_kv = page_kv[-1]['server_updated_at'] if page_kv else 0
                    next_cursor = max(cursor, max_ws, max_kv)
                self._send(200, {
                    'serverTime': int(time.time() * 1000),
                    'acked': {'wordStateGuids': acked_ws, 'reviewLogIds': acked_rl, 'appKvKeys': []},
                    'pull': {
                        'wordStates': page_ws,
                        'appKv': page_kv,
                        'nextCursor': next_cursor,
                        'hasMore': has_more,
                    },
                })

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.base_url = f'http://127.0.0.1:{self.server.server_port}'
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()

    def set_setting_streak(self, n):
        self.cursor_seq += 1
        self.app_kv['settings'] = {
            'key': 'settings',
            'value_json': json.dumps({'streakTarget': n, 'cooldownEnabled': True}),
            'updated_at': int(time.time() * 1000),
            'server_updated_at': self.cursor_seq,
        }

    def seed_state(self, ws):
        self.cursor_seq += 1
        row = {
            'note_guid': ws['note_guid'],
            'status': ws['status'],
            'lapse_count': ws.get('lapse_count', 0),
            'streak': ws.get('streak', 0),
            'last_reviewed_at': ws.get('last_reviewed_at'),
            'last_scored_at': ws.get('last_scored_at'),
            'updated_at': ws.get('updated_at', 1000),
            'server_updated_at': self.cursor_seq,
        }
        self.word_states[row['note_guid']] = row
        return row

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class VocabBridgeUnitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now_val = [1_797_750_000.0]

    def _bridge(self, fake, **kw):
        return VocabBridge(fake.base_url, PASSCODE, Path(self.tmp.name), now=lambda: self.now_val[0], **kw)

    def test_unconfigured_bridge_returns_configured_false(self):
        bridge = VocabBridge('', '', Path(self.tmp.name))
        self.assertFalse(bridge.configured)
        self.assertEqual(bridge.lookup('絶望'), {'configured': False, 'candidates': []})
        with self.assertRaises(NewsError) as ctx:
            bridge.forget('id-zetsubou')
        self.assertEqual(ctx.exception.stage, 'vocab')

    def test_matching_handles_kanji_orthbase_reading_kana_katakana_and_out_of_dict(self):
        fake = FakeVocabServer()
        self.addCleanup(fake.close)
        bridge = self._bridge(fake)

        # Single kanji match
        r = bridge.lookup(lemma='絶望', reading='ぜつぼう', surface='絶望', pos='名詞')
        self.assertTrue(r['configured'])
        self.assertEqual([c['id'] for c in r['candidates']], ['id-zetsubou'])

        # OrthBase wins over UniDic archaic/variant lemma (ご飯 vs 御飯; 速い vs 早い)
        r = bridge.lookup(lemma='御飯', orth_base='ご飯', reading='ごはん', surface='ご飯', pos='名詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-gohan'])
        r = bridge.lookup(lemma='早い', orth_base='速い', reading='はやく', lemma_reading='はやい', surface='速く', pos='形容詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-hayai-fast'])

        # Homograph kanji narrowed by lemma reading (明日 あす vs あした; 開く ひらく vs あく)
        r = bridge.lookup(lemma='明日', reading='あす', lemma_reading='あす', surface='明日', pos='名詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-asu'])
        r = bridge.lookup(lemma='開く', reading='ひらく', lemma_reading='ひらく', surface='開く', pos='動詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-hiraku'])

        # Multi-kanji delimiter in deck `kanji` field (`伯父・叔父`)
        r = bridge.lookup(lemma='叔父', reading='おじ', surface='叔父', pos='名詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-oji'])

        # Kana-only verb surfaces all homophones even when UniDic guessed lemma='掛ける'
        r = bridge.lookup(lemma='掛ける', orth_base='かける', reading='かける', lemma_reading='かける', surface='かける', pos='動詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-kakeru-hang', 'id-kakeru-run', 'id-kakeru-lack'])

        # Katakana word surfaces both homonym entries
        r = bridge.lookup(lemma='ホーム', orth_base='ホーム', reading='ホーム', surface='ホーム', pos='名詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-home-plat', 'id-home-house'])

        # Soft POS filter distinguishes あれ (代名詞 vs 感動詞)
        r = bridge.lookup(lemma='あれ', reading='あれ', surface='あれ', pos='代名詞')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-are-pron'])

        # Out-of-dictionary news word
        r = bridge.lookup(lemma='冤罪', reading='えんざい', surface='冤罪', pos='名詞')
        self.assertEqual(r, {'configured': True, 'candidates': []})

        # Unconfigured bridge has no compound matcher; configured bridge serves matcher from local DB without HTTP.
        self.assertIsNone(VocabBridge('', '', Path(self.tmp.name)).compound_matcher())
        fake_c = FakeVocabServer(entries=[
            {'id': 'id-fukanou', 'level': 'N2', 'order': 1, 'word': '不可能', 'reading': 'ふかのう', 'pos': 'ナ形', 'brief': '不可能'},
            {'id': 'id-mousugu', 'level': 'N5', 'order': 2, 'word': 'もうすぐ', 'reading': 'もうすぐ', 'pos': '副', 'brief': '马上'},
        ])
        self.addCleanup(fake_c.close)
        bridge_c = self._bridge(fake_c)
        bridge_c.lookup(lemma='不可能', surface='不可能')  # populates local SQLite dict_json
        bridge_c2 = self._bridge(fake_c)  # fresh instance loads dict_json from SQLite with zero HTTP calls
        matcher = bridge_c2.compound_matcher()
        self.assertIsNotNone(matcher)
        self.assertEqual(matcher(['不可能'])['id'], 'id-fukanou')
        # Kana-only query must NOT match kanji word via reading alone.
        self.assertIsNone(matcher(['ふかのう'], kana_only=True))
        # Kana-only word of length >= 3 matches cleanly.
        self.assertEqual(matcher(['もうすぐ'], kana_only=True)['id'], 'id-mousugu')

    def test_four_status_transitions_and_lossless_undo(self):
        fake = FakeVocabServer(word_states=[
            {'note_guid': 'id-ushinau', 'status': STATUS_MASTERED, 'lapse_count': 2, 'streak': 0,
             'last_reviewed_at': 5000, 'last_scored_at': 4000, 'updated_at': 5000},
            {'note_guid': 'id-gohan', 'status': STATUS_MISTAKE, 'lapse_count': 3, 'streak': 2,
             'last_reviewed_at': 6000, 'last_scored_at': 6000, 'updated_at': 6000},
            {'note_guid': 'id-hayai-fast', 'status': STATUS_IGNORED, 'lapse_count': 4, 'streak': 1,
             'last_reviewed_at': 7000, 'last_scored_at': 7000, 'updated_at': 7000},
        ], streak_target=5)
        self.addCleanup(fake.close)
        bridge = self._bridge(fake)

        # 1. UNSEEN (0) -> MISTAKE (1), lapse=1, streak=0, then undo restores UNSEEN (0)
        res = bridge.forget('id-zetsubou', tz='Asia/Shanghai', tz_offset_min=480)
        self.assertFalse(res['ignored'])
        self.assertEqual(res['state']['status'], STATUS_MISTAKE)
        self.assertEqual(res['state']['lapse_count'], 1)
        self.assertEqual(res['state']['streak'], 0)
        self.assertEqual(fake.word_states['id-zetsubou']['status'], STATUS_MISTAKE)
        log = fake.review_logs[-1]
        self.assertEqual((log['note_guid'], log['action'], log['source_mode']), ('id-zetsubou', 'forget', 'search'))
        meta = json.loads(log['meta_json'])
        self.assertEqual(meta['origin'], 'jlpt-news')
        self.assertEqual(meta['tz'], 'Asia/Shanghai')
        self.assertEqual(meta['tz_offset_min'], 480)
        self.assertEqual(meta['threshold_n'], 5)

        u = res['undo']
        undone = bridge.undo(u['note_guid'], u['target_log_id'], u['action_updated_at'], u['prev'],
                             tz='Asia/Shanghai', tz_offset_min=480)
        self.assertFalse(undone['ignored'])
        self.assertEqual(undone['state']['status'], STATUS_UNSEEN)
        self.assertEqual(undone['state']['lapse_count'], 0)
        self.assertIsNone(undone['state']['last_reviewed_at'])
        self.assertGreater(undone['state']['updated_at'], u['action_updated_at'])
        undo_log = fake.review_logs[-1]
        self.assertEqual(undo_log['action'], 'undo')
        self.assertEqual(json.loads(undo_log['meta_json'])['target_id'], u['target_log_id'])

        # 2. MASTERED (2) -> MISTAKE (1), lapse 2 -> 3, streak=0, then undo restores exact 5 fields
        res = bridge.forget('id-ushinau')
        self.assertEqual(res['state']['status'], STATUS_MISTAKE)
        self.assertEqual(res['state']['lapse_count'], 3)
        self.assertEqual(res['state']['streak'], 0)
        u = res['undo']
        undone = bridge.undo(u['note_guid'], u['target_log_id'], u['action_updated_at'], u['prev'])
        self.assertEqual(undone['state']['status'], STATUS_MASTERED)
        self.assertEqual(undone['state']['lapse_count'], 2)
        self.assertEqual(undone['state']['last_reviewed_at'], 5000)
        self.assertEqual(undone['state']['last_scored_at'], 4000)

        # 3. MISTAKE (1) -> MISTAKE (1), lapse 3 -> 4, streak 2 -> 0
        res = bridge.forget('id-gohan')
        self.assertEqual(res['state']['status'], STATUS_MISTAKE)
        self.assertEqual(res['state']['lapse_count'], 4)
        self.assertEqual(res['state']['streak'], 0)

        # 4. IGNORED (3) -> NOT modified, zero push to remote D1!
        logs_before = len(fake.review_logs)
        res = bridge.forget('id-hayai-fast')
        self.assertTrue(res['ignored'])
        self.assertEqual(res['state']['status'], STATUS_IGNORED)
        self.assertEqual(res['state']['lapse_count'], 4)
        self.assertEqual(fake.word_states['id-hayai-fast']['status'], STATUS_IGNORED)
        self.assertEqual(len(fake.review_logs), logs_before)

    def test_forget_pulls_fresh_remote_state_before_writing(self):
        fake = FakeVocabServer()
        self.addCleanup(fake.close)
        bridge = self._bridge(fake)
        # Initial lookup caches UNSEEN state.
        r = bridge.lookup(lemma='絶望', reading='ぜつぼう', surface='絶望')
        self.assertEqual(r['candidates'][0]['state']['status'], STATUS_UNSEEN)

        # Meanwhile user ignores the word on their phone PWA!
        fake.seed_state({'note_guid': 'id-zetsubou', 'status': STATUS_IGNORED, 'lapse_count': 2, 'streak': 0, 'updated_at': 9999})
        res = bridge.forget('id-zetsubou')
        self.assertTrue(res['ignored'])
        self.assertEqual(res['state']['status'], STATUS_IGNORED)
        self.assertEqual(fake.word_states['id-zetsubou']['status'], STATUS_IGNORED)

    def test_paginated_sync_and_dict_version_refresh(self):
        fake = FakeVocabServer(
            word_states=[
                {'note_guid': 'id-zetsubou', 'status': STATUS_MISTAKE, 'lapse_count': 1, 'updated_at': 100},
                {'note_guid': 'id-ushinau', 'status': STATUS_MASTERED, 'lapse_count': 0, 'updated_at': 200},
                {'note_guid': 'id-gohan', 'status': STATUS_IGNORED, 'lapse_count': 2, 'updated_at': 300},
            ],
            page_size=1,
        )
        self.addCleanup(fake.close)
        bridge = self._bridge(fake, manifest_ttl=10, pull_ttl=10)
        r = bridge.lookup(lemma='ご飯', reading='ごはん', surface='ご飯')
        self.assertEqual(r['candidates'][0]['state']['status'], STATUS_IGNORED)

        # Simulate dictionary update on vocab.turmony.site
        fake.dict_version = 'v2'
        fake.entries.append({'id': 'id-enzai', 'level': 'N1', 'order': 99, 'word': '冤罪', 'reading': 'えんざい', 'pitch': '⓪', 'pos': '名', 'brief': '冤罪'})
        self.now_val[0] += 20
        r = bridge.lookup(lemma='冤罪', reading='えんざい', surface='冤罪')
        self.assertEqual([c['id'] for c in r['candidates']], ['id-enzai'])

    def test_invalid_passcode_and_unknown_guid_fail_cleanly(self):
        fake = FakeVocabServer(passcode='real-secret')
        self.addCleanup(fake.close)
        bridge = VocabBridge(fake.base_url, 'wrong-secret-xyz', Path(self.tmp.name))
        with self.assertRaises(NewsError) as ctx:
            bridge.lookup(lemma='絶望')
        self.assertEqual(ctx.exception.stage, 'vocab')
        self.assertFalse(ctx.exception.retryable)
        self.assertNotIn('wrong-secret-xyz', ctx.exception.reason)

        good = VocabBridge(fake.base_url, 'real-secret', Path(self.tmp.name))
        with self.assertRaises(NewsError) as ctx:
            good.forget('not-in-dict-guid')
        self.assertEqual(ctx.exception.stage, 'client')


class VocabHTTPEndpointTests(base.NewsHTTPBase):
    SITE = 'https://news.yahoo.co.jp'

    def setUp(self):
        super().setUp()
        self.fake_vocab = FakeVocabServer()
        self.addCleanup(self.fake_vocab.close)
        self.config['vocab'] = {'base_url': self.fake_vocab.base_url, 'passcode': PASSCODE}
        self.config['news_sites'] = [
            {'name': '雅虎新闻', 'origin': self.SITE, 'match': self.SITE + '/articles/*',
             'path': '^/articles/[0-9a-f]+$', 'parts': ['h1']}
        ]

    def _cors_post(self, path, data, origin=SITE):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        self.addCleanup(conn.close)
        conn.request('POST', path, json.dumps(data).encode('utf-8'),
                     {'Content-Type': 'application/json', 'Origin': origin})
        resp = conn.getresponse()
        return resp.status, resp, json.loads(resp.read())

    def test_lookup_rank_forget_undo_over_cors_http(self):
        rank_xml = '<rank><best>3</best><order>3,1,2</order></rank>'
        self.use(script=[('chunks', [rank_xml], 0)])

        # Lookup multi-candidate word without login cookie (listed news origin)
        status, resp, body = self._cors_post('/api/news/vocab/lookup', {
            'surface': 'かける', 'lemma': '掛ける', 'orth_base': 'かける',
            'reading': 'かける', 'lemma_reading': 'かける', 'pos': '動詞',
        })
        self.assertEqual(status, 200, body)
        self.assertEqual(resp.getheader('Access-Control-Allow-Origin'), self.SITE)
        self.assertEqual([c['id'] for c in body['candidates']], ['id-kakeru-hang', 'id-kakeru-run', 'id-kakeru-lack'])

        # Rank with sentence context
        status, _resp, ranked = self._cors_post('/api/news/vocab/rank', {
            'sentence': '責任感にかける発言だ。',
            'surface': 'かける',
            'pos': '動詞',
            'candidates': body['candidates'],
        })
        self.assertEqual(status, 200, ranked)
        self.assertEqual(ranked['best_id'], 'id-kakeru-lack')
        self.assertEqual(ranked['order'], ['id-kakeru-lack', 'id-kakeru-hang', 'id-kakeru-run'])

        # Forget + Undo
        status, _resp, forgot = self._cors_post('/api/news/vocab/forget', {
            'note_guid': 'id-kakeru-lack', 'tz': 'Asia/Shanghai', 'tz_offset_min': 480,
        })
        self.assertEqual(status, 200, forgot)
        self.assertEqual(forgot['state']['status'], STATUS_MISTAKE)
        self.assertEqual(forgot['state']['lapse_count'], 1)

        status, _resp, undone = self._cors_post('/api/news/vocab/undo', {
            **forgot['undo'], 'tz': 'Asia/Shanghai', 'tz_offset_min': 480,
        })
        self.assertEqual(status, 200, undone)
        self.assertEqual(undone['state']['status'], STATUS_UNSEEN)

        # Unlisted origin blocked with 403
        status, _resp, _err = self._cors_post('/api/news/vocab/forget',
                                              {'note_guid': 'id-kakeru-lack'}, origin='https://evil.example')
        self.assertEqual(status, 403)

    def test_configure_server_saves_and_preserves_vocab_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(__file__).resolve().parents[2] / 'scripts' / 'configure_server.py'
            env = dict(os.environ, JLPT_VOCAB_PASSCODE='my-pass-123')
            r1 = subprocess.run(
                [sys.executable, str(script), '--base', tmp, '--origin', 'https://news.example',
                 '--vocab-base-url', 'https://vocab.turmony.site/'],
                env=env, capture_output=True, text=True, check=True,
            )
            self.assertNotIn('my-pass-123', r1.stdout + r1.stderr)
            cfg = json.loads((Path(tmp) / 'state' / 'config.json').read_text(encoding='utf-8'))
            self.assertEqual(cfg['vocab'], {'base_url': 'https://vocab.turmony.site', 'passcode': 'my-pass-123'})

            # Re-run without vocab env/flags keeps stored vocab config intact
            env2 = {k: v for k, v in os.environ.items() if k != 'JLPT_VOCAB_PASSCODE'}
            subprocess.run(
                [sys.executable, str(script), '--base', tmp, '--origin', 'https://news.example'],
                env=env2, capture_output=True, text=True, check=True,
            )
            cfg2 = json.loads((Path(tmp) / 'state' / 'config.json').read_text(encoding='utf-8'))
            self.assertEqual(cfg2['vocab'], {'base_url': 'https://vocab.turmony.site', 'passcode': 'my-pass-123'})


if __name__ == '__main__':
    unittest.main()
