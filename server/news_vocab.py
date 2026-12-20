"""Bridge from jlpt-news to jlpt-vocab-pwa (vocab.turmony.site).

Reuses jlpt-vocab-pwa's existing Bearer-protected `/data/*` and `/api/sync` endpoints with zero
changes to jlpt-vocab-pwa:
- Caches the static JLPT N5-N1 dictionary index (~10.6k words) and an incremental `word_state`
  mirror in `<state>/news/vocab.sqlite`.
- Matches tapped news tokens (handling UniDic orthBase / lemma / lForm / kana / POS) against
  existing N5-N1 dictionary entries only.
- Applies `forget` and `undo` transitions matching jlpt-vocab-pwa's state machine while refusing
  to modify ignored words (`status == 3`).
"""
import contextlib
import json
import re
import sqlite3
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from .news_errors import NewsError

STATUS_UNSEEN = 0
STATUS_MISTAKE = 1
STATUS_MASTERED = 2
STATUS_IGNORED = 3

LEVEL_RANK = {'N5': 0, 'N4': 1, 'N3': 2, 'N2': 3, 'N1': 4}
MANIFEST_TTL = 3600
PULL_TTL = 10
PULL_LIMIT = 2000
MAX_SYNC_PAGES = 100
MAX_CANDIDATES = 8
DEFAULT_TIMEOUT = 10
DEFAULT_STREAK_TARGET = 3

_KANJI_RE = re.compile(r'[\u4e00-\u9fff々〆ヵヶ]')
_KATAKANA_ONLY_RE = re.compile(r'^[ァ-ヶー・]+$')
_HIRAGANA_ONLY_RE = re.compile(r'^[ぁ-ゖー]+$')
_KANJI_SPLIT_RE = re.compile(r'[・、，,/／]+')
_TRAILING_PAREN_RE = re.compile(r'[（(][^）)]+[）)]$')

# UniDic pos1 -> substrings that appear in 5mdld/anki-jlpt-decks `pos` strings (e.g. '他動2', '名・自動3', 'イ形').
_POS_MARKERS = {
    '名詞': ('名',),
    '代名詞': ('代', '名'),
    '動詞': ('動',),
    '形容詞': ('イ形', '形'),
    '形状詞': ('ナ形', '形動'),
    '副詞': ('副',),
    '連体詞': ('連体',),
    '接続詞': ('接続', '接'),
    '感動詞': ('感', '嘆'),
    '助詞': ('助',),
    '助動詞': ('助動', '助'),
    '接頭辞': ('接頭',),
    '接尾辞': ('接尾', '造'),
}


def normalize_text(text):
    """NFKC + strip + lowercase + katakana-to-hiragana (mirrors jlpt-vocab-pwa normalizeQuery)."""
    if not isinstance(text, str):
        return ''
    nfkc = unicodedata.normalize('NFKC', text.strip()).lower()
    if not nfkc:
        return ''
    return ''.join(chr(ord(ch) - 0x60) if 0x30A1 <= ord(ch) <= 0x30F6 else ch for ch in nfkc)


def _nfkc_lower(text):
    if not isinstance(text, str):
        return ''
    return unicodedata.normalize('NFKC', text.strip()).lower()


def _has_kanji(text):
    return bool(text and _KANJI_RE.search(text))


def _is_katakana_only(text):
    s = unicodedata.normalize('NFKC', (text or '').strip())
    return bool(s) and bool(_KATAKANA_ONLY_RE.fullmatch(s))


def _pos_matches(unidic_pos, deck_pos):
    markers = _POS_MARKERS.get(unidic_pos or '')
    if not markers or not deck_pos:
        return False
    # Keep 形容詞 ('イ形'/'形') distinct from 形状詞 ('ナ形'/'形動') when deck marks them explicitly.
    if unidic_pos == '形容詞' and ('ナ形' in deck_pos or '形動' in deck_pos) and 'イ形' not in deck_pos:
        return False
    if unidic_pos == '接続詞' and ('接頭' in deck_pos or '接尾' in deck_pos) and '接続' not in deck_pos:
        return False
    if unidic_pos == '助詞' and '助動' in deck_pos and deck_pos.replace('助動', '').find('助') < 0:
        return False
    return any(m in deck_pos for m in markers)


def _default_state():
    return {
        'status': STATUS_UNSEEN,
        'lapse_count': 0,
        'streak': 0,
        'last_reviewed_at': None,
        'last_scored_at': None,
        'updated_at': 0,
    }


def _client_error(reason):
    return NewsError('client', reason, retryable=False)


class _DictIndex:
    """In-memory inverted lookup index built from jlpt-vocab-pwa dict-index JSON."""

    def __init__(self, version, entries):
        self.version = version
        self.entries = entries
        self.by_id = {}
        self.by_word = {}
        self.by_kanji = {}
        self.by_alt = {}
        self.by_raw_word = {}
        self.by_raw_alt = {}
        self.by_reading = {}

        for entry in entries:
            if not isinstance(entry, dict) or not entry.get('id'):
                continue
            eid = entry['id']
            self.by_id[eid] = entry
            w = entry.get('word') or ''
            r = entry.get('reading') or ''
            k = entry.get('kanji') or ''
            alts = entry.get('alt') or []

            nw = normalize_text(w)
            if nw:
                self.by_word.setdefault(nw, []).append(entry)
                bare = normalize_text(_TRAILING_PAREN_RE.sub('', w))
                if bare and bare != nw:
                    self.by_word.setdefault(bare, []).append(entry)
            rw = _nfkc_lower(w)
            if rw:
                self.by_raw_word.setdefault(rw, []).append(entry)
            if k:
                for part in _KANJI_SPLIT_RE.split(k):
                    nk = normalize_text(part)
                    if nk:
                        self.by_kanji.setdefault(nk, []).append(entry)
            for alt in alts:
                na = normalize_text(alt)
                if na:
                    self.by_alt.setdefault(na, []).append(entry)
                ra = _nfkc_lower(alt)
                if ra:
                    self.by_raw_alt.setdefault(ra, []).append(entry)
            nr = normalize_text(r)
            if nr:
                self.by_reading.setdefault(nr, []).append(entry)

    def _collect_forms(self, form_norm):
        seen = set()
        out = []
        for bucket in (self.by_word, self.by_kanji, self.by_alt):
            for entry in bucket.get(form_norm, ()):
                eid = entry['id']
                if eid not in seen:
                    seen.add(eid)
                    out.append(entry)
        return out

    def match(self, lemma, reading='', surface='', orth_base='', lemma_reading='', pos=''):
        """Return matching JLPT dictionary entries ranked by rule specificity (max MAX_CANDIDATES)."""
        primary_form = (orth_base or lemma or surface or '').strip()
        lemma_form = (lemma or '').strip()
        surface_form = (surface or '').strip()
        n_primary = normalize_text(primary_form)
        n_lemma = normalize_text(lemma_form)
        n_surface = normalize_text(surface_form)
        n_lread = normalize_text(lemma_reading or reading)
        n_read = normalize_text(reading)
        read_targets = {x for x in (n_lread, n_read) if x}

        if not any((n_primary, n_lemma, n_surface, n_lread, n_read)):
            return []

        has_kanji = _has_kanji(surface_form) or _has_kanji(orth_base) or (
            not orth_base and not surface_form and _has_kanji(lemma_form)
        )
        is_katakana = not has_kanji and (
            _is_katakana_only(orth_base) or _is_katakana_only(surface_form) or _is_katakana_only(lemma_form)
        )

        candidates = []

        if has_kanji:
            # Prefer exact orthographic form from the article (e.g. 速い / ご飯) over UniDic's canonical
            # lemma (早い / 御飯), falling back to lemma and surface if needed.
            tried = []
            for form in (n_primary, n_lemma, n_surface):
                if form and form not in tried:
                    tried.append(form)
                    hits = self._collect_forms(form)
                    if hits:
                        candidates = hits
                        break
            if len(candidates) > 1 and read_targets:
                by_read = [c for c in candidates if normalize_text(c.get('reading', '')) in read_targets]
                if by_read:
                    candidates = by_read
        elif is_katakana:
            seen = set()
            for raw_q in (_nfkc_lower(primary_form), _nfkc_lower(lemma_form), _nfkc_lower(surface_form)):
                if not raw_q:
                    continue
                for bucket in (self.by_raw_word, self.by_raw_alt):
                    for entry in bucket.get(raw_q, ()):
                        if entry['id'] not in seen:
                            seen.add(entry['id'])
                            candidates.append(entry)
                if candidates:
                    break
            if not candidates:
                for form in (n_primary, n_lemma, n_surface):
                    if form:
                        hits = self._collect_forms(form)
                        if hits:
                            candidates = hits
                            break
        else:
            # Kana-only word in the article (e.g. かける, する, いる, あれ):
            # Gather all entries sharing its lemma reading / kana form so homophones like
            # 掛ける / 駆ける / 欠ける all surface for context disambiguation.
            seen = set()
            read_key = n_lread or n_primary or n_read
            for key in (read_key, n_primary, n_surface):
                if not key:
                    continue
                for bucket in (self.by_word, self.by_alt, self.by_reading):
                    for entry in bucket.get(key, ()):
                        if entry['id'] not in seen:
                            seen.add(entry['id'])
                            candidates.append(entry)
                if candidates:
                    break

        if not candidates:
            return []

        # Soft POS narrowing: only apply when it keeps at least one match.
        if len(candidates) > 1 and pos:
            pos_hits = [c for c in candidates if _pos_matches(pos, c.get('pos', ''))]
            if pos_hits:
                candidates = pos_hits

        def sort_key(entry):
            w = entry.get('word', '')
            nw = normalize_text(w)
            nr = normalize_text(entry.get('reading', ''))
            exact_word = 0 if (nw and nw == n_primary) else 1
            exact_read = 0 if (nr and nr in read_targets) else 1
            pos_fit = 0 if (pos and _pos_matches(pos, entry.get('pos', ''))) else 1
            level_rank = LEVEL_RANK.get(entry.get('level', ''), 9)
            order = entry.get('order', 999999)
            return (exact_word, exact_read, pos_fit, level_rank, order)

        candidates.sort(key=sort_key)
        return candidates[:MAX_CANDIDATES]

    def match_compound(self, forms, kana_only=False):
        """Return the best exact written-headword entry for a merged compound span, or None.

        Only searches written forms (`by_word`, `by_kanji`, `by_alt`) — never `by_reading` —
        so random kana sequences cannot collide with unrelated kanji words.
        """
        tried = set()
        hits = []
        for raw in forms:
            form = normalize_text(raw)
            if not form or form in tried:
                continue
            tried.add(form)
            if kana_only:
                if len(form) < 3:
                    continue
                seen = set()
                matched = []
                for bucket in (self.by_word, self.by_alt):
                    for entry in bucket.get(form, ()):
                        if entry['id'] in seen:
                            continue
                        w = entry.get('word') or ''
                        if _has_kanji(w):
                            # Accept kana-only alt only if that alt itself is kana-only and matched.
                            alts = [a for a in (entry.get('alt') or ()) if not _has_kanji(a) and normalize_text(a) == form]
                            if not alts:
                                continue
                        seen.add(entry['id'])
                        matched.append(entry)
                if matched:
                    hits = matched
                    break
            else:
                matched = self._collect_forms(form)
                if matched:
                    hits = matched
                    break
        if not hits:
            return None
        hits.sort(key=lambda e: (LEVEL_RANK.get(e.get('level', ''), 9), e.get('order', 999999)))
        return hits[0]


class VocabBridge:
    """Thread-safe bridge syncing JLPT dictionary & word states with jlpt-vocab-pwa."""

    def __init__(self, base_url, passcode, state_dir, timeout=DEFAULT_TIMEOUT, now=time.time,
                 manifest_ttl=MANIFEST_TTL, pull_ttl=PULL_TTL):
        self.base_url = (base_url or '').strip().rstrip('/')
        self.passcode = (passcode or '').strip()
        self.timeout = timeout
        self.now = now
        self.manifest_ttl = manifest_ttl
        self.pull_ttl = pull_ttl
        self._dir = Path(state_dir) / 'news'
        self._dir.mkdir(parents=True, exist_ok=True)
        self._db_path = self._dir / 'vocab.sqlite'
        self._lock = threading.RLock()
        self._dict = None
        self._last_manifest_check = 0.0
        self._last_pull_check = 0.0
        self._init_db()

    @property
    def configured(self):
        return bool(self.base_url and self.passcode)

    @contextlib.contextmanager
    def _db(self):
        with self._lock:
            conn = sqlite3.connect(str(self._db_path), timeout=10)
            try:
                with conn:
                    yield conn
            finally:
                conn.close()

    def _init_db(self):
        with self._db() as db:
            db.execute('CREATE TABLE IF NOT EXISTS vocab_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
            db.execute(
                'CREATE TABLE IF NOT EXISTS vocab_word_state ('
                'note_guid TEXT PRIMARY KEY, '
                'status INTEGER NOT NULL, '
                'lapse_count INTEGER NOT NULL, '
                'streak INTEGER NOT NULL, '
                'last_reviewed_at INTEGER, '
                'last_scored_at INTEGER, '
                'updated_at INTEGER NOT NULL, '
                'server_updated_at INTEGER NOT NULL)'
            )
            saved_url = self._meta_get(db, 'base_url')
            if self.base_url and saved_url and saved_url != self.base_url:
                db.execute('DELETE FROM vocab_word_state')
                db.execute('DELETE FROM vocab_meta')
            if self.base_url:
                self._meta_set(db, 'base_url', self.base_url)

    @staticmethod
    def _meta_get(db, key, default=None):
        row = db.execute('SELECT value FROM vocab_meta WHERE key=?', (key,)).fetchone()
        return row[0] if row is not None else default

    @staticmethod
    def _meta_set(db, key, value):
        db.execute('INSERT OR REPLACE INTO vocab_meta (key, value) VALUES (?, ?)', (key, str(value)))

    # -- HTTP transport ------------------------------------------------------
    def _http_json(self, method, path, payload=None):
        if not self.configured:
            raise NewsError('vocab', '未配置背词本连接', retryable=False)
        url = self.base_url + path
        headers = {
            'Authorization': 'Bearer ' + self.passcode,
            'Accept': 'application/json',
            'User-Agent': 'jlpt-news/1.0',
        }
        body = None
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as error:
            if error.code == 401:
                raise NewsError('vocab', '背词本口令无效', retryable=False) from None
            retryable = error.code >= 500 or error.code == 429
            raise NewsError('vocab', '背词本返回 %d' % error.code, retryable=retryable) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise NewsError('vocab', '无法连接背词本', retryable=True) from None
        try:
            return json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, ValueError):
            raise NewsError('vocab', '背词本回应格式不对', retryable=True) from None

    # -- dictionary cache ----------------------------------------------------
    def _load_dict_from_db(self):
        with self._db() as db:
            ver = self._meta_get(db, 'dict_version')
            raw = self._meta_get(db, 'dict_json')
        if not ver or not raw:
            return None
        try:
            entries = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(entries, list):
            return None
        return _DictIndex(ver, entries)

    def compound_matcher(self):
        """Non-blocking compound lookup callable for NewsService.tokenize(), or None if unavailable."""
        if not self.configured:
            return None
        with self._lock:
            if self._dict is None:
                self._dict = self._load_dict_from_db()
            index = self._dict
            if index is not None:
                return index.match_compound
            if not getattr(self, '_warming_dict', False):
                self._warming_dict = True

                def warm():
                    try:
                        self._ensure_dict()
                    except Exception:
                        pass
                    finally:
                        with self._lock:
                            self._warming_dict = False

                threading.Thread(target=warm, name='vocab-dict-warm', daemon=True).start()
            return None

    def _ensure_dict(self):
        with self._lock:
            if self._dict is None:
                self._dict = self._load_dict_from_db()
            now_ts = self.now()
            if self._dict is not None and (now_ts - self._last_manifest_check) < self.manifest_ttl:
                return self._dict
            try:
                manifest = self._http_json('GET', '/data/dict-manifest.json')
            except NewsError:
                if self._dict is not None:
                    # Keep serving cached dictionary if manifest check fails transiently.
                    self._last_manifest_check = now_ts - self.manifest_ttl + 60
                    return self._dict
                raise
            version = manifest.get('dictVersion') if isinstance(manifest, dict) else None
            index_file = manifest.get('indexFile') if isinstance(manifest, dict) else None
            if not isinstance(version, str) or not version or not isinstance(index_file, str) or not index_file.startswith('/data/'):
                if self._dict is not None:
                    return self._dict
                raise NewsError('vocab', '背词本词库清单格式不对', retryable=True)
            if self._dict is not None and self._dict.version == version:
                self._last_manifest_check = now_ts
                return self._dict
            entries = self._http_json('GET', index_file)
            if not isinstance(entries, list):
                if self._dict is not None:
                    return self._dict
                raise NewsError('vocab', '背词本词库格式不对', retryable=True)
            index = _DictIndex(version, entries)
            with self._db() as db:
                self._meta_set(db, 'dict_version', version)
                self._meta_set(db, 'dict_json', json.dumps(entries, ensure_ascii=False))
            self._dict = index
            self._last_manifest_check = now_ts
            return self._dict

    # -- incremental /api/sync mirror ----------------------------------------
    def _apply_pull(self, db, pull):
        word_states = pull.get('wordStates') if isinstance(pull, dict) else None
        if isinstance(word_states, list):
            for ws in word_states:
                if not isinstance(ws, dict) or not ws.get('note_guid'):
                    continue
                db.execute(
                    'INSERT INTO vocab_word_state ('
                    'note_guid, status, lapse_count, streak, last_reviewed_at, last_scored_at, '
                    'updated_at, server_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
                    'ON CONFLICT(note_guid) DO UPDATE SET '
                    'status=excluded.status, lapse_count=excluded.lapse_count, streak=excluded.streak, '
                    'last_reviewed_at=excluded.last_reviewed_at, last_scored_at=excluded.last_scored_at, '
                    'updated_at=excluded.updated_at, server_updated_at=excluded.server_updated_at '
                    'WHERE excluded.updated_at >= vocab_word_state.updated_at '
                    'OR excluded.server_updated_at > vocab_word_state.server_updated_at',
                    (
                        ws['note_guid'],
                        int(ws['status']),
                        int(ws['lapse_count']),
                        int(ws['streak']),
                        ws.get('last_reviewed_at'),
                        ws.get('last_scored_at'),
                        int(ws['updated_at']),
                        int(ws.get('server_updated_at') or 0),
                    ),
                )
        app_kv = pull.get('appKv') if isinstance(pull, dict) else None
        if isinstance(app_kv, list):
            for row in app_kv:
                if isinstance(row, dict) and row.get('key') == 'settings':
                    try:
                        parsed = json.loads(row.get('value_json') or '{}')
                        target = parsed.get('streakTarget')
                        if isinstance(target, int) and 1 <= target <= 10:
                            self._meta_set(db, 'streak_target', target)
                    except ValueError:
                        pass
        next_cursor = pull.get('nextCursor') if isinstance(pull, dict) else None
        if isinstance(next_cursor, int) and next_cursor >= 0:
            self._meta_set(db, 'sync_cursor', next_cursor)

    def _sync_roundtrip(self, push_word_states=None, push_review_logs=None):
        """Run push+pull against POST /api/sync, draining pagination until caught up."""
        with self._lock:
            ws_push = list(push_word_states or [])
            rl_push = list(push_review_logs or [])
            for _page in range(MAX_SYNC_PAGES):
                with self._db() as db:
                    cursor = int(self._meta_get(db, 'sync_cursor', '0'))
                payload = {
                    'cursor': cursor,
                    'pullLimit': PULL_LIMIT,
                    'push': {
                        'wordStates': ws_push,
                        'reviewLogs': rl_push,
                        'appKv': [],
                    },
                }
                data = self._http_json('POST', '/api/sync', payload)
                pull = data.get('pull') if isinstance(data, dict) else None
                if not isinstance(pull, dict):
                    raise NewsError('vocab', '背词本同步回应格式不对', retryable=True)
                with self._db() as db:
                    self._apply_pull(db, pull)
                # Only push on the first page; subsequent pages drain remaining pull cursor.
                ws_push = []
                rl_push = []
                next_cursor = pull.get('nextCursor', cursor)
                has_more = bool(pull.get('hasMore')) and isinstance(next_cursor, int) and next_cursor > cursor
                if not has_more:
                    break
            self._last_pull_check = self.now()

    def _ensure_fresh_state(self, force=False):
        with self._lock:
            if not force and (self.now() - self._last_pull_check) < self.pull_ttl:
                return
            self._sync_roundtrip()

    def _get_state(self, note_guid):
        with self._db() as db:
            row = db.execute(
                'SELECT status, lapse_count, streak, last_reviewed_at, last_scored_at, updated_at '
                'FROM vocab_word_state WHERE note_guid=?',
                (note_guid,),
            ).fetchone()
        if row is None:
            return _default_state()
        return {
            'status': row[0],
            'lapse_count': row[1],
            'streak': row[2],
            'last_reviewed_at': row[3],
            'last_scored_at': row[4],
            'updated_at': row[5],
        }

    def _streak_target(self):
        with self._db() as db:
            raw = self._meta_get(db, 'streak_target', str(DEFAULT_STREAK_TARGET))
        try:
            val = int(raw)
            return val if 1 <= val <= 10 else DEFAULT_STREAK_TARGET
        except ValueError:
            return DEFAULT_STREAK_TARGET

    # -- public operations ---------------------------------------------------
    def lookup(self, lemma, reading='', surface='', orth_base='', lemma_reading='', pos=''):
        """Return {'configured': bool, 'candidates': [...]} with each candidate's live word_state."""
        if not self.configured:
            return {'configured': False, 'candidates': []}
        with self._lock:
            index = self._ensure_dict()
            matched = index.match(
                lemma=lemma,
                reading=reading,
                surface=surface,
                orth_base=orth_base,
                lemma_reading=lemma_reading,
                pos=pos,
            )
            if not matched:
                return {'configured': True, 'candidates': []}
            self._ensure_fresh_state(force=False)
            out = []
            for entry in matched:
                out.append({
                    'id': entry['id'],
                    'level': entry.get('level', ''),
                    'word': entry.get('word', ''),
                    'reading': entry.get('reading', ''),
                    'pitch': entry.get('pitch', ''),
                    'pos': entry.get('pos', ''),
                    'brief': entry.get('brief', ''),
                    'state': self._get_state(entry['id']),
                })
            return {'configured': True, 'candidates': out}

    def forget(self, note_guid, tz='', tz_offset_min=None):
        """Mark an N5-N1 word as forgotten (status=1, lapse_count+1, streak=0).
        Ignored words (status=3) are never modified."""
        if not self.configured:
            raise NewsError('vocab', '未配置背词本连接', retryable=False)
        if not isinstance(note_guid, str) or not note_guid.strip() or len(note_guid) > 256:
            raise _client_error('词条编号无效')
        with self._lock:
            index = self._ensure_dict()
            if note_guid not in index.by_id:
                raise _client_error('词条不在 N5–N1 词库中')
            self._ensure_fresh_state(force=True)
            prev = self._get_state(note_guid)
            if prev['status'] == STATUS_IGNORED:
                return {'note_guid': note_guid, 'ignored': True, 'state': prev}

            now_ms = int(self.now() * 1000)
            updated_at = max(now_ms, prev['updated_at'] + 1) if prev['updated_at'] > 0 else now_ms
            next_state = {
                'note_guid': note_guid,
                'status': STATUS_MISTAKE,
                'lapse_count': prev['lapse_count'] + 1,
                'streak': 0,
                'last_reviewed_at': now_ms,
                'last_scored_at': now_ms,
                'updated_at': updated_at,
            }
            log_id = str(uuid.uuid4())
            meta = {
                'origin': 'jlpt-news',
                'was_cooldown': False,
                'threshold_n': self._streak_target(),
            }
            if isinstance(tz, str) and tz.strip() and len(tz) <= 100:
                meta['tz'] = tz.strip()
            if type(tz_offset_min) is int and -840 <= tz_offset_min <= 840:
                meta['tz_offset_min'] = tz_offset_min
            review_log = {
                'id': log_id,
                'note_guid': note_guid,
                'action': 'forget',
                'source_mode': 'search',
                'reviewed_at': now_ms,
                'meta_json': json.dumps(meta, ensure_ascii=False),
            }
            self._sync_roundtrip(push_word_states=[next_state], push_review_logs=[review_log])
            persisted = self._get_state(note_guid)
            return {
                'note_guid': note_guid,
                'ignored': False,
                'state': persisted,
                'undo': {
                    'note_guid': note_guid,
                    'target_log_id': log_id,
                    'action_updated_at': updated_at,
                    'prev': {
                        'status': prev['status'],
                        'lapse_count': prev['lapse_count'],
                        'streak': prev['streak'],
                        'last_reviewed_at': prev['last_reviewed_at'],
                        'last_scored_at': prev['last_scored_at'],
                    },
                },
            }

    def undo(self, note_guid, target_log_id, action_updated_at, prev, tz='', tz_offset_min=None):
        """Restore the exact 5 pre-action fields with monotonic updated_at and append an undo log."""
        if not self.configured:
            raise NewsError('vocab', '未配置背词本连接', retryable=False)
        if not isinstance(note_guid, str) or not note_guid.strip() or len(note_guid) > 256:
            raise _client_error('词条编号无效')
        if not isinstance(target_log_id, str) or not target_log_id.strip() or len(target_log_id) > 128:
            raise _client_error('撤销记录编号无效')
        if type(action_updated_at) is not int or action_updated_at < 0:
            raise _client_error('撤销时间戳无效')
        if not isinstance(prev, dict):
            raise _client_error('撤销快照无效')
        prev_status = prev.get('status')
        prev_lapse = prev.get('lapse_count')
        prev_streak = prev.get('streak')
        prev_rev = prev.get('last_reviewed_at')
        prev_scored = prev.get('last_scored_at')
        if prev_status not in (STATUS_UNSEEN, STATUS_MISTAKE, STATUS_MASTERED):
            raise _client_error('撤销状态无效')
        if type(prev_lapse) is not int or prev_lapse < 0 or type(prev_streak) is not int or prev_streak < 0:
            raise _client_error('撤销计数无效')
        if prev_rev is not None and (type(prev_rev) is not int or prev_rev < 0):
            raise _client_error('撤销复习时间无效')
        if prev_scored is not None and (type(prev_scored) is not int or prev_scored < 0):
            raise _client_error('撤销计分时间无效')

        with self._lock:
            index = self._ensure_dict()
            if note_guid not in index.by_id:
                raise _client_error('词条不在 N5–N1 词库中')
            self._ensure_fresh_state(force=True)
            current = self._get_state(note_guid)
            if current['status'] == STATUS_IGNORED:
                return {'note_guid': note_guid, 'ignored': True, 'state': current}

            now_ms = int(self.now() * 1000)
            updated_at = max(now_ms, action_updated_at + 1, current['updated_at'] + 1)
            restored_state = {
                'note_guid': note_guid,
                'status': prev_status,
                'lapse_count': prev_lapse,
                'streak': prev_streak,
                'last_reviewed_at': prev_rev,
                'last_scored_at': prev_scored,
                'updated_at': updated_at,
            }
            meta = {'origin': 'jlpt-news', 'target_id': target_log_id}
            if isinstance(tz, str) and tz.strip() and len(tz) <= 100:
                meta['tz'] = tz.strip()
            if type(tz_offset_min) is int and -840 <= tz_offset_min <= 840:
                meta['tz_offset_min'] = tz_offset_min
            review_log = {
                'id': str(uuid.uuid4()),
                'note_guid': note_guid,
                'action': 'undo',
                'source_mode': 'search',
                'reviewed_at': now_ms,
                'meta_json': json.dumps(meta, ensure_ascii=False),
            }
            self._sync_roundtrip(push_word_states=[restored_state], push_review_logs=[review_log])
            return {'note_guid': note_guid, 'ignored': False, 'state': self._get_state(note_guid)}
