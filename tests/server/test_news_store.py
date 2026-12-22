import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from server.news_store import ANALYSIS_MAX_ENTRIES, ANALYSIS_TTL, BLOCKED_MODEL_TTL, GLOSS_TTL, NewsStore


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clock = Clock()
        self.store = NewsStore(Path(self.tmp.name), now=self.clock)

    def test_glossary_expires_after_7_days_and_is_keyed_by_model(self):
        self.assertEqual(GLOSS_TTL, 7 * 86400)
        self.store.glossary_put('m1', '走る', '動詞', 'run')
        self.store.glossary_put('m2', '走る', '動詞', 'dash')
        self.assertEqual(self.store.glossary_get('m1', '走る', '動詞'), 'run')
        self.assertEqual(self.store.glossary_get('m2', '走る', '動詞'), 'dash')
        self.assertIsNone(self.store.glossary_get('m3', '走る', '動詞'))
        self.assertIsNone(self.store.glossary_get('m1', '走る', '名詞'))
        self.clock.t += GLOSS_TTL - 1
        self.assertEqual(self.store.glossary_get('m1', '走る', '動詞'), 'run')
        self.clock.t += 2
        self.assertIsNone(self.store.glossary_get('m1', '走る', '動詞'))
        self.store.glossary_put('m2', '走る', '動詞', 'fresh')
        self.store.cleanup()
        self.assertEqual(self.store.glossary_get('m2', '走る', '動詞'), 'fresh')
        self.assertIsNone(self.store.glossary_get('m1', '走る', '動詞'))

    def test_analysis_cache_expires_after_7_days_caps_entries_and_checks_batches(self):
        self.assertEqual(ANALYSIS_TTL, 7 * 86400)
        self.assertEqual(ANALYSIS_MAX_ENTRIES, 5000)
        self.store.analysis_put('k1', '<analysis><translation>译文1</translation></analysis>')
        self.assertEqual(self.store.analysis_get('k1'), '<analysis><translation>译文1</translation></analysis>')
        self.assertIsNone(self.store.analysis_get('missing'))
        self.assertEqual(self.store.analysis_cached_keys(['k1', 'missing', 'k1']), {'k1'})
        self.clock.t += ANALYSIS_TTL - 1
        self.assertEqual(self.store.analysis_get('k1'), '<analysis><translation>译文1</translation></analysis>')
        self.assertEqual(self.store.analysis_cached_keys(['k1']), {'k1'})
        self.clock.t += 2
        self.assertIsNone(self.store.analysis_get('k1'))
        self.assertEqual(self.store.analysis_cached_keys(['k1']), set())
        self.store.analysis_put('k2', '<analysis><translation>译文2</translation></analysis>')
        self.store.cleanup()
        self.assertIsNone(self.store.analysis_get('k1'))
        self.assertEqual(self.store.analysis_get('k2'), '<analysis><translation>译文2</translation></analysis>')

        # Batch lookup > 500 keys handles SQLite variable chunking cleanly.
        many = [f'bulk-{i}' for i in range(600)]
        self.store.analysis_put('bulk-0', '<translation>0</translation>')
        self.store.analysis_put('bulk-599', '<translation>599</translation>')
        self.assertEqual(self.store.analysis_cached_keys(many), {'bulk-0', 'bulk-599'})

        with mock.patch('server.news_store.ANALYSIS_MAX_ENTRIES', 3):
            for i in range(1, 6):
                self.clock.t += 10
                self.store.analysis_put(f'cap-{i}', f'<translation>{i}</translation>')
        self.assertIsNone(self.store.analysis_get('k2'))
        self.assertIsNone(self.store.analysis_get('cap-1'))
        self.assertIsNone(self.store.analysis_get('cap-2'))
        for i in (3, 4, 5):
            self.assertEqual(self.store.analysis_get(f'cap-{i}'), f'<translation>{i}</translation>')

    def test_cleanup_removes_legacy_article_dirs_and_keeps_settings(self):
        news = Path(self.tmp.name) / 'news'
        legacy = news / 'b2c3d4e5f6a70819' / 'images'
        legacy.mkdir(parents=True)
        os.utime(legacy.parent, (self.clock.t, self.clock.t))  # young: removed anyway
        self.store.save_settings({'model': 'M'})
        self.store.cleanup()
        self.assertFalse(legacy.parent.exists())
        self.assertEqual(self.store.settings()['model'], 'M')
        self.assertTrue((news / 'glossary.sqlite').exists())

    def test_settings_default_and_roundtrip(self):
        self.assertEqual(
            self.store.settings(),
            {'provider': 'codebuddy', 'models': {}, 'efforts': {}, 'analysis_models': {}, 'analysis_efforts': {}, 'model': None},
        )
        self.store.save_settings({
            'provider': 'codebuddy',
            'models': {'codebuddy': 'global:glm-5.3-flash'},
            'efforts': {'codebuddy': {'global:glm-5.3-flash': 'max', 'global:hy4flash-free': 'on'}},
            'analysis_models': {'codebuddy': 'global:claude-opus'},
            'analysis_efforts': {'codebuddy': {'global:claude-opus': 'high'}},
        })
        expected = {
            'provider': 'codebuddy',
            'models': {'codebuddy': 'global:glm-5.3-flash'},
            'efforts': {'codebuddy': {'global:glm-5.3-flash': 'max', 'global:hy4flash-free': 'on'}},
            'analysis_models': {'codebuddy': 'global:claude-opus'},
            'analysis_efforts': {'codebuddy': {'global:claude-opus': 'high'}},
            'model': None,
        }
        self.assertEqual(self.store.settings(), expected)
        self.assertEqual(NewsStore(Path(self.tmp.name)).settings(), expected)
        # Legacy single-model file reads back safely with codebuddy default provider and empty analysis overrides.
        self.store.save_settings({'model': 'DeepSeek-Flash'})
        self.assertEqual(
            self.store.settings(),
            {'provider': 'codebuddy', 'models': {}, 'efforts': {}, 'analysis_models': {}, 'analysis_efforts': {}, 'model': 'DeepSeek-Flash'},
        )

    def test_blocked_models_persist_expire_and_clear(self):
        self.assertEqual(BLOCKED_MODEL_TTL, 7 * 86400)
        self.assertEqual(self.store.blocked_models_get('codebuddy'), set())
        self.store.blocked_model_put('codebuddy', 'global:gpt-6-luna', 'tier blocked')
        self.store.blocked_model_put('other', 'm1', 'unavailable')
        self.assertEqual(self.store.blocked_models_get('codebuddy'), {'global:gpt-6-luna'})
        self.clock.t += BLOCKED_MODEL_TTL - 1
        self.assertEqual(self.store.blocked_models_get('codebuddy'), {'global:gpt-6-luna'})
        self.clock.t += 2
        self.assertEqual(self.store.blocked_models_get('codebuddy'), set())
        self.store.blocked_model_put('codebuddy', 'global:gemini-4-hydrogen', 'tier blocked')
        self.store.cleanup()
        self.assertEqual(self.store.blocked_models_get('codebuddy'), {'global:gemini-4-hydrogen'})
        self.store.blocked_models_clear('codebuddy')
        self.assertEqual(self.store.blocked_models_get('codebuddy'), set())

    def test_concurrent_access_is_safe(self):
        errors = []

        def work(n):
            try:
                for i in range(30):
                    self.store.glossary_put('m', 'w%d' % n, 'p', str(i))
                    self.store.glossary_get('m', 'w%d' % n, 'p')
                    self.store.analysis_put('k%d' % n, '<translation>%d</translation>' % i)
                    self.store.analysis_get('k%d' % n)
                    self.store.cleanup()
            except Exception as e:  # pragma: no cover
                errors.append(e)

        ts = [threading.Thread(target=work, args=(n,)) for n in range(4)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(errors, [])


if __name__ == '__main__':
    unittest.main()
