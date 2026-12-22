"""Glossary, analysis cache and settings storage for the news reader, with expiry cleanup."""
import contextlib
import json
import os
import re
import shutil
import sqlite3
import threading
import time
from pathlib import Path

GLOSS_TTL = 7 * 86400
ANALYSIS_TTL = 7 * 86400
BLOCKED_MODEL_TTL = 7 * 86400
ANALYSIS_MAX_ENTRIES = 5000

ID_RE = re.compile(r'[0-9a-f]{8,64}')   # names of the article folders older versions kept
DEFAULT_PROVIDER = 'codebuddy'
DEFAULT_SETTINGS = {
    'provider': DEFAULT_PROVIDER,
    'models': {},
    'efforts': {},
    'analysis_models': {},
    'analysis_efforts': {},
    'model': None,
}


class NewsStore:
    def __init__(self, root, now=time.time):
        self.root = Path(root)
        self.dir = self.root / 'news'
        self.now = now
        self.dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db_path = self.dir / 'glossary.sqlite'
        with self._db() as db:
            db.execute('CREATE TABLE IF NOT EXISTS glossary ('
                       'model TEXT NOT NULL, lemma TEXT NOT NULL, pos TEXT NOT NULL, '
                       'meaning TEXT NOT NULL, ts REAL NOT NULL, PRIMARY KEY (model, lemma, pos))')
            db.execute('CREATE TABLE IF NOT EXISTS analysis_cache ('
                       'cache_key TEXT PRIMARY KEY, analysis_text TEXT NOT NULL, ts REAL NOT NULL)')
            db.execute('CREATE INDEX IF NOT EXISTS idx_analysis_cache_ts ON analysis_cache (ts)')
            db.execute('CREATE TABLE IF NOT EXISTS blocked_models ('
                       'provider TEXT NOT NULL, model TEXT NOT NULL, reason TEXT NOT NULL, '
                       'ts REAL NOT NULL, PRIMARY KEY (provider, model))')

    # --- helpers -------------------------------------------------------
    @contextlib.contextmanager
    def _db(self):
        with self._lock:
            conn = sqlite3.connect(str(self._db_path), timeout=10)
            try:
                with conn:
                    yield conn
            finally:
                conn.close()

    def _atomic_write(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name('%s.%d.%d.tmp' % (path.name, os.getpid(), threading.get_ident()))
        try:
            tmp.write_bytes(data)
            os.replace(tmp, path)
        finally:
            if tmp.exists():
                tmp.unlink()

    # --- glossary ------------------------------------------------------
    def glossary_get(self, model, lemma, pos):
        with self._db() as db:
            row = db.execute('SELECT meaning, ts FROM glossary WHERE model=? AND lemma=? AND pos=?',
                             (model, lemma, pos)).fetchone()
        if row is None or self.now() - row[1] > GLOSS_TTL:
            return None
        return row[0]

    def glossary_put(self, model, lemma, pos, meaning):
        with self._db() as db:
            db.execute('INSERT OR REPLACE INTO glossary (model, lemma, pos, meaning, ts) '
                       'VALUES (?, ?, ?, ?, ?)', (model, lemma, pos, meaning, self.now()))

    # --- analysis cache ------------------------------------------------
    def analysis_get(self, cache_key):
        with self._db() as db:
            row = db.execute('SELECT analysis_text, ts FROM analysis_cache WHERE cache_key=?',
                             (cache_key,)).fetchone()
        if row is None or self.now() - row[1] > ANALYSIS_TTL:
            return None
        return row[0]

    def analysis_cached_keys(self, cache_keys):
        keys = list(dict.fromkeys(k for k in cache_keys if isinstance(k, str) and k))
        if not keys:
            return set()
        cutoff = self.now() - ANALYSIS_TTL
        found = set()
        with self._db() as db:
            for i in range(0, len(keys), 500):
                chunk = keys[i:i + 500]
                placeholders = ','.join('?' * len(chunk))
                rows = db.execute(
                    f'SELECT cache_key FROM analysis_cache WHERE cache_key IN ({placeholders}) AND ts >= ?',
                    (*chunk, cutoff),
                ).fetchall()
                found.update(row[0] for row in rows)
        return found

    def analysis_delete_keys(self, cache_keys):
        keys = list(dict.fromkeys(k for k in cache_keys if isinstance(k, str) and k))
        if not keys:
            return 0
        deleted = 0
        with self._db() as db:
            for i in range(0, len(keys), 500):
                chunk = keys[i:i + 500]
                placeholders = ','.join('?' * len(chunk))
                cur = db.execute(
                    f'DELETE FROM analysis_cache WHERE cache_key IN ({placeholders})',
                    chunk,
                )
                deleted += cur.rowcount or 0
        return deleted

    def analysis_put(self, cache_key, analysis_text):
        now = self.now()
        with self._db() as db:
            db.execute('INSERT OR REPLACE INTO analysis_cache (cache_key, analysis_text, ts) '
                       'VALUES (?, ?, ?)', (cache_key, analysis_text, now))
            count = db.execute('SELECT COUNT(*) FROM analysis_cache').fetchone()[0]
            if count > ANALYSIS_MAX_ENTRIES:
                db.execute('DELETE FROM analysis_cache WHERE ts < ?', (now - ANALYSIS_TTL,))
                count = db.execute('SELECT COUNT(*) FROM analysis_cache').fetchone()[0]
                if count > ANALYSIS_MAX_ENTRIES:
                    overflow = count - ANALYSIS_MAX_ENTRIES
                    db.execute(
                        'DELETE FROM analysis_cache WHERE cache_key IN ('
                        'SELECT cache_key FROM analysis_cache ORDER BY ts ASC LIMIT ?)',
                        (overflow,),
                    )

    # --- blocked models ------------------------------------------------
    def blocked_models_get(self, provider):
        cutoff = self.now() - BLOCKED_MODEL_TTL
        with self._db() as db:
            rows = db.execute(
                'SELECT model FROM blocked_models WHERE provider=? AND ts >= ?',
                (provider, cutoff),
            ).fetchall()
        return {row[0] for row in rows}

    def blocked_model_put(self, provider, model, reason=''):
        if not provider or not model:
            return
        with self._db() as db:
            db.execute(
                'INSERT OR REPLACE INTO blocked_models (provider, model, reason, ts) VALUES (?, ?, ?, ?)',
                (provider, model, str(reason or ''), self.now()),
            )

    def blocked_models_clear(self, provider=None):
        with self._db() as db:
            if provider is None:
                db.execute('DELETE FROM blocked_models')
            else:
                db.execute('DELETE FROM blocked_models WHERE provider=?', (provider,))

    # --- settings ------------------------------------------------------
    def settings(self):
        with self._lock:
            try:
                data = json.loads((self.dir / 'settings.json').read_text(encoding='utf-8'))
            except (FileNotFoundError, ValueError):
                data = {}
        out = {
            'provider': DEFAULT_PROVIDER,
            'models': {},
            'efforts': {},
            'analysis_models': {},
            'analysis_efforts': {},
            'model': None,
        }
        if isinstance(data, dict):
            if isinstance(data.get('provider'), str) and data['provider']:
                out['provider'] = data['provider']
            if isinstance(data.get('models'), dict):
                out['models'] = {
                    str(k): v for k, v in data['models'].items()
                    if isinstance(k, str) and k and isinstance(v, str) and v
                }
            if isinstance(data.get('efforts'), dict):
                efforts = {}
                for pid, inner in data['efforts'].items():
                    if isinstance(pid, str) and pid and isinstance(inner, dict):
                        cleaned = {
                            mid: eff for mid, eff in inner.items()
                            if isinstance(mid, str) and mid and isinstance(eff, str) and eff
                        }
                        if cleaned:
                            efforts[pid] = cleaned
                out['efforts'] = efforts
            if isinstance(data.get('analysis_models'), dict):
                out['analysis_models'] = {
                    str(k): v for k, v in data['analysis_models'].items()
                    if isinstance(k, str) and k and isinstance(v, str) and v
                }
            if isinstance(data.get('analysis_efforts'), dict):
                analysis_efforts = {}
                for pid, inner in data['analysis_efforts'].items():
                    if isinstance(pid, str) and pid and isinstance(inner, dict):
                        cleaned = {
                            mid: eff for mid, eff in inner.items()
                            if isinstance(mid, str) and mid and isinstance(eff, str) and eff
                        }
                        if cleaned:
                            analysis_efforts[pid] = cleaned
                out['analysis_efforts'] = analysis_efforts
            if isinstance(data.get('model'), str) and data['model']:
                out['model'] = data['model']
        return out

    def save_settings(self, settings):
        with self._lock:
            self._atomic_write(self.dir / 'settings.json',
                               json.dumps(settings, ensure_ascii=False).encode('utf-8'))

    # --- cleanup -------------------------------------------------------
    def cleanup(self):
        """Delete the article folders older versions left under news/, then expire old cache entries."""
        now = self.now()
        with self._lock:
            for entry in self.dir.iterdir():
                if entry.is_dir() and ID_RE.fullmatch(entry.name):
                    shutil.rmtree(entry, ignore_errors=True)
            with self._db() as db:
                db.execute('DELETE FROM glossary WHERE ts < ?', (now - GLOSS_TTL,))
                db.execute('DELETE FROM analysis_cache WHERE ts < ?', (now - ANALYSIS_TTL,))
                db.execute('DELETE FROM blocked_models WHERE ts < ?', (now - BLOCKED_MODEL_TTL,))
