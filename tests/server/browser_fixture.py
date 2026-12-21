import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from server.app import Application, create_server
from server.auth import Auth
from server.llm import Hub
from server.news import NewsService
import server.news as news_module
from server.news_text import split_sentences
from tests.server.fake_hub import FakeHub

base = Path(sys.argv[1])
app = Application({
    'state': str(base),
    'static': str(Path('dist').resolve()),
    'origin': 'http://127.0.0.1',
    'secure_cookie': False,
    'password_hash': Auth.hash_password('browser-test-password'),
    **({'news_debug': True} if os.environ.get('NEWS_DEBUG') in ('1', 'true', 'True') else {}),
})


# Readings for the words the browser tests tap; everything else is cut by character class.
WORDS = {
    '台風': ('たいふう', '名詞', '台風', '3'), 'は': ('は', '助詞'), '強い': ('つよい', '形容詞', '強い', '2'), '勢力': ('せいりょく', '名詞', '勢力', '1'),
    'で': ('で', '助詞'), '島': ('しま', '名詞'), 'に': ('に', '助詞'), '接近': ('せっきん', '名詞', '接近', '0'),
    'する': ('する', '動詞', 'する', '0'), 'おそれ': ('おそれ', '名詞'), 'が': ('が', '助詞'), 'あり': ('あり', '動詞', 'ある'),
    'ます': ('ます', '助動詞'), '気象庁': ('きしょうちょう', '名詞'), '早め': ('はやめ', '名詞'), 'の': ('の', '助詞'),
    '準備': ('じゅんび', '名詞'), 'を': ('を', '助詞'), '呼びかけ': ('よびかけ', '動詞', '呼びかける', '4'),
    'まし': ('まし', '助動詞', 'ます'), 'た': ('た', '助動詞'), '港': ('みなと', '名詞'), '並ぶ': ('ならぶ', '動詞'),
    '船': ('ふね', '名詞'), '日': ('にち', '名詞', '日', '1,2'), 'から': ('から', '助詞'), 'にかけて': ('にかけて', '助詞'),
    '雨': ('あめ', '名詞'), '降り': ('ふり', '動詞', '降る'), '最後': ('さいご', '名詞'), '段落': ('だんらく', '名詞'),
    '文': ('ぶん', '名詞'), 'です': ('です', '助動詞'),
}


def _kind(ch):
    if ch.isdigit():
        return 'digit'
    if '\u3041' <= ch <= '\u309f':
        return 'hiragana'
    if '\u30a0' <= ch <= '\u30ff':
        return 'katakana'
    if '\u4e00' <= ch <= '\u9fff' or ch in '々〆':
        return 'kanji'
    if ch.isalpha():
        return 'latin'
    return 'punct'


def fixture_tokenize(sentence):
    """Deterministic stand-in for fugashi: fixture words first (longest match), otherwise runs
    of one character class. Digits and punctuation untappable."""
    tokens, i, n = [], 0, len(sentence)

    def word_at(i):
        return next((w for w in sorted(WORDS, key=len, reverse=True) if sentence.startswith(w, i)), None)
    while i < n:
        word = word_at(i)
        if word:
            entry = WORDS[word]
            token = {'s': word, 'r': entry[0], 'l': entry[2] if len(entry) > 2 else word, 'p': entry[1], 't': True}
            if len(entry) > 3:
                token['a'] = entry[3]  # pitch accent, as the real tokenizer gives it
            tokens.append(token)
            i += len(word)
            continue
        kind, j = _kind(sentence[i]), i + 1
        while j < n and _kind(sentence[j]) == kind and not word_at(j):
            j += 1
        surface = sentence[i:j]
        pos = {'digit': '名詞', 'punct': '補助記号'}.get(kind, '名詞')
        tokens.append({'s': surface, 'r': '', 'l': surface, 'p': pos, 't': kind not in ('digit', 'punct')})
        i = j
    return tokens


MISFIT = '〓'  # never on the sample page


def fixture_sentences(text, start_id):
    """fixture_tokenize per sentence. A paragraph containing ズレ gets a first word one character
    longer than the text (MISFIT appended), so the userscript cannot fit the tokens to it."""
    sentences = [{'id': start_id + i, 'tokens': fixture_tokenize(s)} for i, s in enumerate(split_sentences(text))]
    if 'ズレ' in text and sentences:
        first = sentences[0]['tokens'][0]
        first['s'] += MISFIT
    return sentences


class _Recorded(list):
    """A request list mirrored to a JSON file after every append (requests arrive on several threads)."""
    def __init__(self, path):
        super().__init__()
        self.path = path
        self._lock = threading.Lock()

    def append(self, item):
        with self._lock:
            super().append(item)
            part = self.path.with_suffix('.part')
            part.write_text(json.dumps(self, ensure_ascii=False), 'utf-8')
            part.replace(self.path)


class RecordingHub(FakeHub):
    """FakeHub whose requests and disconnect count are visible to the browser tests as files."""
    def __init__(self, base, script=None, models=None, name=''):
        suffix = f'-{name}' if name else ''
        self._disconnects_file = base / f'news-hub{suffix}-disconnects'
        super().__init__(script, models)
        self.requests = _Recorded(base / f'news-hub{suffix}-requests.json')

    @property
    def disconnects(self):
        return getattr(self, '_disconnects', 0)

    @disconnects.setter
    def disconnects(self, value):
        self._disconnects = value
        self._disconnects_file.write_text(str(value))


def news_wiring(base):
    """A FakeHub behind the news service; nothing here touches the network."""
    spec = {}
    if os.environ.get('NEWS_HUB_SCRIPT'):
        spec = json.loads(Path(os.environ['NEWS_HUB_SCRIPT']).read_text('utf-8'))
    if isinstance(spec, list):
        spec = {'script': spec}
    if isinstance(spec, dict) and 'codebuddy' in spec:
        cb_spec = spec.get('codebuddy') or {}
        if cb_spec:
            cb_hub = RecordingHub(base, cb_spec.get('script'), cb_spec.get('models'), name='codebuddy')
            app.config['codebuddy'] = {'base_url': cb_hub.base_url, 'api_key': 'cb-fixture-key'}
        news_module.to_sentences = fixture_sentences
        service = NewsService(app.config, base)
    else:
        hub_server = RecordingHub(base, spec.get('script'), spec.get('models'))
        news_module.to_sentences = fixture_sentences
        service = NewsService(app.config, base, hub=Hub(hub_server.base_url, 'fixture-key'))
    tokenize_log = _Recorded(base / 'news-tokenize-requests.json')
    tokenize = service.tokenize

    def logged_tokenize(data):
        paragraphs = data.get('paragraphs') if isinstance(data, dict) else None
        if isinstance(paragraphs, list):
            texts = [p for p in paragraphs if isinstance(p, str)]
            tokenize_log.append({'paragraphs': len(paragraphs), 'chars': sum(len(p) for p in texts)})
        return tokenize(data)
    service.tokenize = logged_tokenize
    if os.environ.get('NEWS_SELECTED_MODEL'):
        service.store.save_settings({'model': os.environ['NEWS_SELECTED_MODEL']})
    app.news = service


ARTICLE = Path(__file__).with_name('news_site') / 'article.html'


class SampleSite(BaseHTTPRequestHandler):
    """A Yahoo-like news site on its own port: every /articles/<hex>[/...] path serves article.html.
    /early/<hex> serves it too, and /hang answers after 6 s."""
    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/hang':
            time.sleep(6)
            self.send_response(204)
            self.end_headers()
            return
        if not re.fullmatch(r'/(articles|early)/[0-9a-f]+(/images/\d+)?', path):
            self.send_error(404)
            return
        body = ARTICLE.read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


sample = ThreadingHTTPServer(('127.0.0.1', 0), SampleSite)
threading.Thread(target=sample.serve_forever, daemon=True).start()
site_origin = f'http://127.0.0.1:{sample.server_port}'
app.config['news_sites'] = [
    {'name': '样例新闻', 'origin': site_origin, 'match': site_origin + '/articles/*',
     'path': '^/articles/[0-9a-f]+$', 'parts': ['h1', '.article_body']},
    {'name': '样例新闻（早包词）', 'origin': site_origin, 'match': site_origin + '/early/*',
     'path': '^/early/[0-9a-f]+$', 'parts': ['h1', '.article_body'], 'wrap': 'parsed'},
]
news_wiring(base)
server = create_server(app, ('127.0.0.1', 0))
app.config['origin'] = f'http://127.0.0.1:{server.server_port}'
print(f"{app.config['origin']} {site_origin}", flush=True)
server.serve_forever()
