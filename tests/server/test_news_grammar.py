"""Tests for Kanzen N4–N1 grammar indexing, analysis enrichment, and jlpt.turmony.site sync."""
import copy
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from scripts.build_grammar_index import build_index
from server.app import Application, create_server
from server.auth import Auth
from server.llm import Hub
from server.news import NewsService
from server.news_errors import NewsError
from server.news_grammar import GrammarBridge, KanzenIndex, recompute_review_item_stats
from tests.server.fake_hub import FakeHub

TOKEN = 'test-grammar-bearer-token'


class FakeGrammarGateway:
    """In-process mock of jlpt.turmony.site (Cloudflare Worker /api/sync)."""

    def __init__(self, initial_bundle=None, conflict_once=False):
        self.lock = threading.Lock()
        self.rev = 1
        self.conflict_once = conflict_once
        self.requests = []
        self.bundle = copy.deepcopy(initial_bundle) if initial_bundle else {
            'schemaVersion': 1,
            'updatedAt': '2026-12-12T12:00:00+08:00',
            'lastDevice': 'Obsidian-PC',
            'commitLog': [],
            'reviewLog': {'schemaVersion': 1, 'updatedAt': '2026-12-12T12:00:00+08:00', 'items': {}, 'tombstones': {}},
            'board': {'overview': {'N2': {'completed': '10/48', 'targetDate': '', 'status': '进行中', 'updatedAt': '2026-12-10T10:00:00+08:00'}}, 'lessons': {}, 'exams': {}},
            'mistakes': {'03_错题与复习/test.md': {'content': '# note', 'sha256': 'abc', 'updatedAt': '2026-12-10T10:00:00+08:00', 'baseSha256': None, 'deleted': False, 'deletedAt': None, 'device': 'PC'}},
            'preferences': {'updatedAt': '2026-12-10T10:00:00+08:00', 'values': {'masteryThreshold': 3, 'undoWindowSec': 5, 'forgetCooldownSec': 10}},
            'bookmarks': {'updatedAt': None, 'sha256': None, 'data': {'items': ['b1']}},
            'extraGrammar': {'schemaVersion': 1, 'updatedAt': None, 'items': {}, 'tombstones': {}},
        }

        gw = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _reply(self, status, body):
                raw = json.dumps(body, ensure_ascii=False).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _auth(self):
                if self.headers.get('Authorization') != f'Bearer {TOKEN}':
                    self._reply(401, {'ok': False, 'error': 'Unauthorized'})
                    return False
                return True

            def do_GET(self):
                if not self._auth():
                    return
                with gw.lock:
                    gw.requests.append(('GET', self.path, self.headers.get('User-Agent', ''), None))
                    if self.path == '/api/sync':
                        return self._reply(200, {
                            'ok': True,
                            'meta': {'headRevisionId': f'rev-{gw.rev}'},
                            'data': copy.deepcopy(gw.bundle),
                        })
                self._reply(404, {'ok': False})

            def do_POST(self):
                if not self._auth():
                    return
                length = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(length).decode('utf-8'))
                with gw.lock:
                    gw.requests.append(('POST', self.path, self.headers.get('User-Agent', ''), body))
                    if self.path != '/api/sync':
                        return self._reply(404, {'ok': False})
                    mode = body.get('mode', 'merge')
                    expected = body.get('expectedHeadRevisionId')
                    if gw.conflict_once and mode == 'commit':
                        gw.conflict_once = False
                        gw.rev += 1
                        return self._reply(409, {
                            'ok': False,
                            'error': 'HEAD_REVISION_MISMATCH',
                            'currentMeta': {'headRevisionId': f'rev-{gw.rev}'},
                            'currentData': copy.deepcopy(gw.bundle),
                        })
                    if expected and expected != f'rev-{gw.rev}':
                        return self._reply(409, {
                            'ok': False,
                            'error': 'HEAD_REVISION_MISMATCH',
                            'currentMeta': {'headRevisionId': f'rev-{gw.rev}'},
                            'currentData': copy.deepcopy(gw.bundle),
                        })
                    if mode == 'merge':
                        incoming_items = ((body.get('data') or {}).get('reviewLog') or {}).get('items') or {}
                        items = gw.bundle['reviewLog']['items']
                        for k, c_item in incoming_items.items():
                            r_item = items.get(k)
                            combined = (r_item.get('history', []) if r_item else []) + (c_item.get('history') or [])
                            meta = {
                                'key': k,
                                'level': c_item.get('level') or (r_item or {}).get('level'),
                                'code': c_item.get('code') or (r_item or {}).get('code'),
                                'heading': c_item.get('heading') or (r_item or {}).get('heading'),
                                'file': c_item.get('file') or (r_item or {}).get('file'),
                            }
                            if r_item and r_item.get('examMissCount'):
                                meta['examMissCount'] = r_item['examMissCount']
                            items[k] = recompute_review_item_stats(meta, combined)
                        incoming_eg = ((body.get('data') or {}).get('extraGrammar') or {}).get('items') or {}
                        eg = gw.bundle.setdefault('extraGrammar', {'schemaVersion': 1, 'updatedAt': None, 'items': {}, 'tombstones': {}})
                        eg_items = eg.setdefault('items', {})
                        for k, c_item in incoming_eg.items():
                            r_item = eg_items.get(k)
                            combined_ex = list(r_item.get('examples', []) if r_item else []) + list(c_item.get('examples') or [])
                            deduped = {}
                            for ex in combined_ex:
                                s = (ex.get('sentence') or '').strip()
                                if s and s not in deduped:
                                    deduped[s] = ex
                            merged_item = copy.deepcopy(r_item) if r_item else copy.deepcopy(c_item)
                            for fld in ('key', 'form', 'level', 'brief', 'connection'):
                                if c_item.get(fld) and not merged_item.get(fld):
                                    merged_item[fld] = c_item[fld]
                            merged_item['examples'] = list(deduped.values())
                            merged_item['updatedAt'] = c_item.get('updatedAt') or merged_item.get('updatedAt')
                            eg_items[k] = merged_item
                        gw.rev += 1
                        return self._reply(200, {
                            'ok': True,
                            'written': True,
                            'meta': {'headRevisionId': f'rev-{gw.rev}'},
                            'data': copy.deepcopy(gw.bundle),
                        })
                    if mode == 'commit':
                        gw.bundle = copy.deepcopy(body['data'])
                        gw.rev += 1
                        return self._reply(200, {
                            'ok': True,
                            'written': True,
                            'meta': {'headRevisionId': f'rev-{gw.rev}'},
                            'data': copy.deepcopy(gw.bundle),
                        })
                    self._reply(400, {'ok': False})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.base_url = f'http://127.0.0.1:{self.server.server_port}'
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


SAMPLE_NOTES = {
    'N4': """# N4
## 语法速查总表
| 编号 | 语法条目（点击跳转） | 接续 | 核心释义 | 原书页码 |
| :--- | :--- | :--- | :--- | :--- |
| 1-02-1 | [[#1-02-1 ～ながら\\|～ながら]] | `動（去ます）+ ながら` | 表示一边……一边…… | p.32 |
| 2-01-1 | [[#2-01-1 「で」の使い方\\|「で」の使い方]] | 场所、手段、范围、原因 | p.136 |
| 2-09-1 | [[#2-09-1 「～ています」の使い方\\|「～ています」の使い方]] | 表示进行中或结果存续 | p.168 |

## 正文
#### 1-02-1 ～ながら
- <span class="jlpt-conn">接续</span>：`動（去ます）+ ながら`
#### 2-01-1 「で」の使い方
- **原书解说**：
  - **中**：表示手段或状态。
#### 2-08-1 他動詞·自動詞
- 概念专题，跳过。
#### 2-09-1 「～ています」の使い方
- <span class="jlpt-conn">接续</span>：`動て形 + います`
""",
    'N3': """# N3
## 语法速查总表
| 编号 | 语法条目（点击跳转） | 接续 | 核心释义 | 原书页码 |
| :--- | :--- | :--- | :--- | :--- |
| 1-05-2 | [[#1-05-2 ～によって…・～による\\|～によって…・～による]] | `名 + によって ／ 名 + による + 名` | 因～而…／以～的方式… | p.22 |

## 正文
#### 1-05-2 ～によって…・～による
- <span class="jlpt-conn">接续</span>：`名 + によって ／ 名 + による + 名`
#### 1C-1 「こと」だけを使う場合（「の」は使わない）
- 跳过规则。
#### 3-01-1 ポイント1：始めと終わりの対応
- 跳过篇章。
""",
    'N2': """# N2
## 语法速查总表
| 编号 | 语法条目（点击跳转） | 接续 | 核心释义 | 原书页码 |
| :--- | :--- | :--- | :--- | :--- |
| 1-01-2 | [[#1-01-2 ～に際して・～にあたって\\|～に際して・～にあたって]] | `名・動辞書形 + に際して・にあたって` | 在……之际／当……之时 | p.8 |
| 1-16-1 | [[#1-16-1 ～によって\\|～によって]] | `名 + によって ／ 名 + による + 名` | 由于……原因或通过……手段 | p.74 |

## 正文
#### 1-01-2 ～に際して・～にあたって
- <span class="jlpt-conn">接续</span>：`名・動辞書形 + に際して・にあたって`
#### 1-16-1 ～によって
- <span class="jlpt-conn">接续</span>：`名 + によって ／ 名 + による + 名`
#### 1A-1 元の言葉に着目（既出语法汇总）
- 跳过汇总。
#### 1A-2 ～において（＊初学）
- <span class="jlpt-conn">接续</span>：`名 + において ／ 名 + における + 名`
- **意味**：
  - **中**：在……（时间、地点、领域，书面语）
""",
    'N1': """# N1
## 语法速查总表
| 编号 | 语法条目（点击跳转） | 接续 | 核心释义 | 原书页码 |
| :--- | :--- | :--- | :--- | :--- |
| 1-02-1 | [[#1-02-1 ～を皮切りに（して）\\|～を皮切りに（して）]] | `名 + を皮切りに（して）` | 以……为开端接连不断地…… | p.12 |

## 正文
#### 1-02-1 ～を皮切りに（して）
- <span class="jlpt-conn">接续</span>：`名 + を皮切りに（して）`
#### 2-01-1 後に否定の言い方が来るもの
- 跳过汇总。
""",
}


class GrammarBuilderAndMatcherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        notes_dir = Path(self.tmp.name) / 'notes'
        notes_dir.mkdir()
        for lvl, content in SAMPLE_NOTES.items():
            (notes_dir / f'{lvl}_新完全掌握语法总整理.md').write_text(content, encoding='utf-8')
        self.built = build_index(notes_dir)
        self.index = KanzenIndex(self.built['entries'])

    def test_builder_filters_summaries_and_extracts_clean_fields(self):
        keys = [e['key'] for e in self.built['entries']]
        self.assertIn('N4:1-02-1', keys)
        self.assertIn('N4:2-01-1', keys)
        self.assertIn('N4:2-09-1', keys)
        self.assertIn('N3:1-05-2', keys)
        self.assertIn('N2:1-01-2', keys)
        self.assertIn('N2:1-16-1', keys)
        self.assertIn('N2:1A-2', keys)
        self.assertIn('N1:1-02-1', keys)
        # Conceptual / summary / essay chapters skipped
        for skipped in ('N4:2-08-1', 'N3:1C-1', 'N3:3-01-1', 'N2:1A-1', 'N1:2-01-1'):
            self.assertNotIn(skipped, keys)
        e_n2 = self.index.by_key['N2:1-01-2']
        self.assertEqual(e_n2['connection'], '名・動辞書形 + に際して・にあたって')
        self.assertEqual(e_n2['brief'], '在……之际／当……之时')
        self.assertEqual(self.index.by_key['N2:1A-2']['form'], '～において')

    def test_matcher_handles_conjugations_polite_plain_level_tiebreak_and_misses(self):
        # Conjugated form in news matches N2 entry
        self.assertEqual(self.index.match('〜にあたり', 'N2')['key'], 'N2:1-01-2')
        self.assertEqual(self.index.match('〜における', 'N2')['key'], 'N2:1A-2')
        # Polite textbook entry N4 ～ています matches news plain ～ている
        self.assertEqual(self.index.match('〜ている', 'N4')['key'], 'N4:2-09-1')
        # Optional parens expanded
        self.assertEqual(self.index.match('〜を皮切りに', 'N1')['key'], 'N1:1-02-1')
        self.assertEqual(self.index.match('〜を皮切りにして', 'N1')['key'], 'N1:1-02-1')
        # Multi-level tie-breaking respects LLM level hint
        self.assertEqual(self.index.match('〜によって', 'N3')['key'], 'N3:1-05-2')
        self.assertEqual(self.index.match('〜によって', 'N2')['key'], 'N2:1-16-1')
        # Non-existent grammar misses cleanly
        self.assertIsNone(self.index.match('〜おそれがある', 'N3'))


class GrammarBridgeSyncAndHTTPTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        notes_dir = self.root / 'notes'
        notes_dir.mkdir()
        for lvl, content in SAMPLE_NOTES.items():
            (notes_dir / f'{lvl}_新完全掌握语法总整理.md').write_text(content, encoding='utf-8')
        self.index_path = self.root / 'news' / 'kanzen_grammar.json'
        self.index_path.parent.mkdir(parents=True, exist_ok=True)
        self.index_path.write_text(json.dumps(build_index(notes_dir), ensure_ascii=False), encoding='utf-8')
        self.now_val = [1_800_000_000.0]

    def test_forget_merge_preserves_other_categories_and_undo_retries_on_409(self):
        gw = FakeGrammarGateway(initial_bundle={
            'schemaVersion': 1,
            'updatedAt': '2026-12-10T10:00:00+08:00',
            'lastDevice': 'Obsidian-PC',
            'commitLog': [],
            'reviewLog': {
                'schemaVersion': 1,
                'updatedAt': '2026-12-10T10:00:00+08:00',
                'items': {
                    'N2:1-01-2': {
                        'key': 'N2:1-01-2',
                        'level': 'N2',
                        'code': '1-01-2',
                        'heading': '1-01-2 ～に際して・～にあたって',
                        'file': '02_语法笔记/N2_新完全掌握语法总整理.md',
                        'forgetCount': 0,
                        'rememberCount': 2,
                        'rememberStreak': 2,
                        'lastRememberDate': '2026-12-10',
                        'lastAction': 'remembered',
                        'lastReviewedAt': '2026-12-10T10:00:00+08:00',
                        'history': [
                            {'at': '2026-12-09T10:00:00+08:00', 'action': 'remembered'},
                            {'at': '2026-12-10T10:00:00+08:00', 'action': 'remembered'},
                        ],
                    },
                },
                'tombstones': {},
            },
            'board': {'overview': {'N2': {'completed': '10/48', 'targetDate': '', 'status': '进行中', 'updatedAt': '2026-12-10T10:00:00+08:00'}}, 'lessons': {}, 'exams': {}},
            'mistakes': {'03_错题与复习/keep.md': {'content': 'keep me', 'sha256': 'aaa', 'updatedAt': '2026-12-10T10:00:00+08:00', 'baseSha256': None, 'deleted': False, 'deletedAt': None, 'device': 'PC'}},
            'preferences': {'updatedAt': '2026-12-10T10:00:00+08:00', 'values': {'masteryThreshold': 4, 'undoWindowSec': 5, 'forgetCooldownSec': 10}},
            'bookmarks': {'updatedAt': None, 'sha256': None, 'data': {'items': ['bm1']}},
        }, conflict_once=True)
        self.addCleanup(gw.close)

        bridge = GrammarBridge(gw.base_url, TOKEN, self.root, index_path=self.index_path, now=lambda: self.now_val[0])
        st = bridge.states(['N2:1-01-2', 'N1:1-02-1'])
        self.assertTrue(st['configured'])
        self.assertEqual(st['states']['N2:1-01-2']['remember_streak'], 2)
        self.assertEqual(st['states']['N1:1-02-1']['forget_count'], 0)
        # Non-urllib User-Agent verified
        self.assertEqual(gw.requests[0][2], 'jlpt-news/1.0')

        # Forget N2:1-01-2 -> streak resets to 0, forget_count becomes 1, board/mistakes/prefs/bookmarks untouched
        forgot = bridge.forget('N2:1-01-2', tz_offset_min=480)
        self.assertEqual(forgot['state']['forget_count'], 1)
        self.assertEqual(forgot['state']['remember_streak'], 0)
        self.assertEqual(forgot['state']['last_action'], 'forgot')
        self.assertIn('03_错题与复习/keep.md', gw.bundle['mistakes'])
        self.assertEqual(gw.bundle['preferences']['values']['masteryThreshold'], 4)
        self.assertEqual(gw.bundle['bookmarks']['data'], {'items': ['bm1']})

        # Undo hits simulated 409 conflict once and succeeds on retry, restoring rememberStreak=2!
        undone = bridge.undo(forgot['undo']['key'], forgot['undo']['at'])
        self.assertEqual(undone['state']['forget_count'], 0)
        self.assertEqual(undone['state']['remember_streak'], 2)
        self.assertEqual(undone['state']['last_action'], 'remembered')
        self.assertIn('03_错题与复习/keep.md', gw.bundle['mistakes'])

        # Forget brand-new item N1:1-02-1, then undo removes it cleanly when history becomes empty
        f2 = bridge.forget('N1:1-02-1', tz_offset_min=480)
        self.assertEqual(f2['state']['forget_count'], 1)
        u2 = bridge.undo(f2['undo']['key'], f2['undo']['at'])
        self.assertEqual(u2['state']['forget_count'], 0)
        self.assertNotIn('N1:1-02-1', gw.bundle['reviewLog']['items'])

    def test_analyze_enriches_matched_grammar_and_http_routes_enforce_cors(self):
        gw = FakeGrammarGateway()
        self.addCleanup(gw.close)
        static = self.root / 'static'
        static.mkdir()
        (static / 'index.html').write_text('home')
        xml_hit = [
            '<analysis><translation>发表了讲话。</translation><breakdown><chunk><phrase>挨拶した</phrase><role>谓语</role><note>发表讲话</note></chunk></breakdown><grammar>',
            '<item related="true"><form>〜にあたり</form><level>N2</level><brief>大模型简介</brief>'
            '<connection>大模型接续</connection><usage>表示在开幕之际</usage><confusable>不要显示</confusable></item>',
            '<item related="false"><form>〜ている</form><level>N5</level><brief>多余第二条</brief>'
            '<connection>て形</connection><usage>应被截断</usage></item>',
            '</grammar></analysis>',
        ]
        xml_miss = [
            '<analysis><translation>可能下雨。</translation><breakdown><chunk><phrase>雨が降る</phrase><role>主谓</role><note>下雨</note></chunk></breakdown><grammar>',
            '<item related="false"><form>〜おそれがある</form><level>N3</level><brief>有…的可能</brief>'
            '<connection>动辞书形+おそれがある</connection><usage>原样保留</usage><confusable>〜かもしれない</confusable></item>',
            '</grammar></analysis>',
        ]
        fake_hub = FakeHub(script=[('chunks', xml_hit, 0), ('chunks', xml_miss, 0)])
        self.addCleanup(fake_hub.close)
        cfg = {
            'state': str(self.root),
            'static': str(static),
            'origin': 'https://news.example',
            'secure_cookie': False,
            'password_hash': Auth.hash_password('pw'),
            'grammar': {'base_url': gw.base_url, 'token': TOKEN, 'index_path': str(self.index_path)},
        }
        app = Application(cfg)
        hub = Hub(fake_hub.base_url, 'k', first_timeout=2, total_timeout=5)
        app.news = NewsService(cfg, self.root, hub=hub)
        app.news.store.save_settings({'model': 'DeepSeek-Flash'})
        server = create_server(app, ('127.0.0.1', 0))
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        port = server.server_port

        def post(path, body, origin='https://news.yahoo.co.jp'):
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
            conn.request('POST', path, json.dumps(body), {'Origin': origin, 'Content-Type': 'application/json'})
            resp = conn.getresponse()
            raw = resp.read()
            conn.close()
            return resp.status, raw

        # Live analyze enriches N2:1-01-2 and leaves unmatched N3 item untouched
        analyze_req = {'paragraph': '開幕にあたり発言した。', 'tokens': list('開幕にあたり発言した。'), 'start': None, 'end': None}
        status, raw = post('/api/news/analyze', analyze_req)
        self.assertEqual(status, 200)
        events = []
        for frame in raw.decode('utf-8').split('\n\n'):
            name, data = None, []
            for line in frame.splitlines():
                if line.startswith('event: '):
                    name = line[7:]
                elif line.startswith('data: '):
                    data.append(line[6:])
            if name:
                events.append((name, json.loads('\n'.join(data))))
        grammars = [d for n, d in events if n == 'grammar']
        self.assertEqual(len(grammars), 1)
        g_hit = grammars[0]
        self.assertEqual(g_hit['source'], 'kanzen')
        self.assertEqual(g_hit['kanzen']['key'], 'N2:1-01-2')
        self.assertTrue(g_hit['kanzen']['sync_configured'])
        self.assertEqual(g_hit['connection'], '名・動辞書形 + に際して・にあたって')
        self.assertEqual(g_hit['usage'], '表示在开幕之际')
        self.assertEqual(g_hit['confusable'], '')

        # Unmatched grammar on another sentence passes through untouched.
        status_m, raw_m = post('/api/news/analyze', {'paragraph': '雨が降るおそれがある。', 'tokens': list('雨が降るおそれがある。'), 'start': None, 'end': None})
        self.assertEqual(status_m, 200)
        events_m = []
        for frame in raw_m.decode('utf-8').split('\n\n'):
            name, data = None, []
            for line in frame.splitlines():
                if line.startswith('event: '):
                    name = line[7:]
                elif line.startswith('data: '):
                    data.append(line[6:])
            if name:
                events_m.append((name, json.loads('\n'.join(data))))
        g_miss = [d for n, d in events_m if n == 'grammar'][0]
        self.assertNotIn('source', g_miss)
        self.assertEqual(g_miss['confusable'], '〜かもしれない')
        self.assertEqual(g_miss['extra']['key'], 'おそれがある')
        self.assertFalse(g_miss['extra']['saved'])
        self.assertTrue(g_miss['extra']['sync_configured'])

        # Save unmatched extra grammar + check states + append second sentence + undo both via CORS HTTP routes
        st_es, raw_es = post('/api/news/grammar/extra/save', {
            'form': '〜おそれがある',
            'level': 'N3',
            'brief': '有…的可能',
            'connection': '动辞书形+おそれがある',
            'sentence': '雨が降るおそれがある。',
            'translation': '有可能下雨。',
            'tz_offset_min': 480,
        })
        self.assertEqual(st_es, 200)
        es1 = json.loads(raw_es)
        self.assertEqual(es1['action'], 'create_item')
        self.assertTrue(es1['state']['saved'])
        self.assertTrue(es1['state']['has_sentence'])
        self.assertEqual(es1['state']['example_count'], 1)
        self.assertEqual(gw.bundle['extraGrammar']['items']['おそれがある']['form'], '～おそれがある')

        # Duplicate save on same sentence is a no-op
        st_dup, raw_dup = post('/api/news/grammar/extra/save', {
            'form': '〜おそれがある',
            'level': 'N3',
            'brief': '有…的可能',
            'connection': '动辞书形+おそれがある',
            'sentence': '雨が降るおそれがある。',
            'translation': '有可能下雨。',
            'tz_offset_min': 480,
        })
        self.assertEqual(st_dup, 200)
        self.assertEqual(json.loads(raw_dup)['action'], 'noop')

        # Query states for a new sentence shows saved=True, has_sentence=False
        st_q, raw_q = post('/api/news/grammar/extra/states', {
            'items': [{'key': 'おそれがある', 'sentence': '大雪になるおそれがある。'}],
        })
        self.assertEqual(st_q, 200)
        q_state = json.loads(raw_q)['states']['おそれがある']
        self.assertTrue(q_state['saved'])
        self.assertFalse(q_state['has_sentence'])
        self.assertEqual(q_state['example_count'], 1)

        # Append second sentence then undo only the second sentence
        st_ap, raw_ap = post('/api/news/grammar/extra/save', {
            'form': '〜おそれがある',
            'level': 'N2',
            'brief': '有…的可能',
            'connection': '动辞书形+おそれがある',
            'sentence': '大雪になるおそれがある。',
            'translation': '有可能下大雪。',
            'tz_offset_min': 480,
        })
        self.assertEqual(st_ap, 200)
        ap = json.loads(raw_ap)
        self.assertEqual(ap['action'], 'append_example')
        self.assertEqual(ap['state']['example_count'], 2)

        st_u1, raw_u1 = post('/api/news/grammar/extra/undo', ap['undo'])
        self.assertEqual(st_u1, 200)
        u1 = json.loads(raw_u1)
        self.assertTrue(u1['state']['saved'])
        self.assertFalse(u1['state']['has_sentence'])
        self.assertEqual(u1['state']['example_count'], 1)

        # Undo initial creation removes the item cleanly
        st_u2, raw_u2 = post('/api/news/grammar/extra/undo', es1['undo'])
        self.assertEqual(st_u2, 200)
        u2 = json.loads(raw_u2)
        self.assertFalse(u2['state']['saved'])
        self.assertNotIn('おそれがある', gw.bundle['extraGrammar']['items'])

        # Unlisted origin rejected with 403
        st_ebad, _ = post('/api/news/grammar/extra/save', {'form': '〜おそれがある', 'sentence': '例文。'}, origin='https://evil.example')
        self.assertEqual(st_ebad, 403)

        # Forget + states + undo via CORS HTTP routes
        st, body = post('/api/news/grammar/forget', {'key': 'N2:1-01-2', 'tz_offset_min': 480})
        self.assertEqual(st, 200)
        forgot = json.loads(body)
        self.assertEqual(forgot['state']['forget_count'], 1)

        # Cached analyze replay also reflects updated forget_count and keeps 1-item cap!
        status2, raw2 = post('/api/news/analyze', analyze_req)
        self.assertEqual(status2, 200)
        self.assertEqual(len(fake_hub.requests), 2, 'second analyze served from cache')
        events2 = []
        for frame in raw2.decode('utf-8').split('\n\n'):
            name, data = None, []
            for line in frame.splitlines():
                if line.startswith('event: '):
                    name = line[7:]
                elif line.startswith('data: '):
                    data.append(line[6:])
            if name:
                events2.append((name, json.loads('\n'.join(data))))
        grammars2 = [d for n, d in events2 if n == 'grammar']
        self.assertEqual(len(grammars2), 1)
        self.assertEqual(grammars2[0]['kanzen']['forget_count'], 1)

        st, body = post('/api/news/grammar/undo', forgot['undo'])
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(body)['state']['forget_count'], 0)

        # Unlisted origin rejected with 403
        st_bad, _ = post('/api/news/grammar/forget', {'key': 'N2:1-01-2'}, origin='https://evil.example')
        self.assertEqual(st_bad, 403)

    def test_configure_server_saves_and_preserves_grammar_config(self):
        script = Path(__file__).resolve().parents[2] / 'scripts' / 'configure_server.py'
        env = dict(os.environ, JLPT_GRAMMAR_TOKEN='secret-gram-token')
        r1 = subprocess.run(
            [sys.executable, str(script), '--base', str(self.root / 'cfg'), '--origin', 'https://news.example',
             '--grammar-base-url', 'https://jlpt.turmony.site/'],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertNotIn('secret-gram-token', r1.stdout + r1.stderr)
        cfg = json.loads((self.root / 'cfg' / 'state' / 'config.json').read_text(encoding='utf-8'))
        self.assertEqual(cfg['grammar'], {'base_url': 'https://jlpt.turmony.site', 'token': 'secret-gram-token'})

        env2 = {k: v for k, v in os.environ.items() if k != 'JLPT_GRAMMAR_TOKEN'}
        subprocess.run(
            [sys.executable, str(script), '--base', str(self.root / 'cfg'), '--origin', 'https://news.example'],
            env=env2, capture_output=True, text=True, check=True,
        )
        cfg2 = json.loads((self.root / 'cfg' / 'state' / 'config.json').read_text(encoding='utf-8'))
        self.assertEqual(cfg2['grammar'], {'base_url': 'https://jlpt.turmony.site', 'token': 'secret-gram-token'})


if __name__ == '__main__':
    unittest.main()
