import importlib.util
import unittest

HAVE_FUGASHI = importlib.util.find_spec('fugashi') is not None
if not HAVE_FUGASHI:
    print('test_news_text: skipped, fugashi is not installed (install dependencies: requirements.txt)')


@unittest.skipUnless(HAVE_FUGASHI, 'fugashi is not installed')
class NewsTextTests(unittest.TestCase):
    def setUp(self):
        from server.news_text import split_sentences, tokenize, to_sentences
        self.split_sentences, self.tokenize, self.to_sentences = split_sentences, tokenize, to_sentences

    def test_split_keeps_quotes_whole(self):
        self.assertEqual(self.split_sentences('彼は「明日行く。必ず。」と言った。次だ'),
                         ['彼は「明日行く。必ず。」と言った。', '次だ'])

    def test_split_on_newline_and_drops_blank_sentences(self):
        self.assertEqual(self.split_sentences('一つ目\n\n  \n二つ目！？三つ目'), ['一つ目', '二つ目！？', '三つ目'])

    def test_unclosed_quote_does_not_swallow_following_lines(self):
        self.assertEqual(self.split_sentences('「閉じない。\n次の行。'), ['「閉じない。', '次の行。'])

    def test_tokens_carry_reading_lemma_and_tappable(self):
        toks = self.tokenize('台風は強い勢力で接近し、10日に到着。')
        by = {t['s']: t for t in toks}
        self.assertEqual(by['勢力']['r'], 'せいりょく')
        self.assertTrue(by['勢力']['t'])
        self.assertEqual(by['勢力']['p'], '名詞')
        self.assertEqual(by['接近']['l'], '接近')
        self.assertFalse(by['、']['t'])
        self.assertFalse(by['10']['t'])
        self.assertTrue(by['は']['t'])  # particles are tappable

    def test_tokens_carry_the_pitch_accent_number_when_known(self):
        by = {t['s']: t for t in self.tokenize('台風は強い勢力で島に接近する。')}
        self.assertEqual({s: by[s].get('a') for s in ('台風', '強い', '勢力', '島', '接近')},
                         {'台風': '3', '強い': '2', '勢力': '1', '島': '2', '接近': '0'})
        self.assertNotIn('a', by['は'])  # particles have none
        self.assertNotIn('a', by['。'])
        # An inflected word carries the accent of its dictionary form.
        verb = {t['l']: t for t in self.tokenize('ご飯を食べました')}['食べる']
        self.assertEqual(verb['a'], '2')
        # Two accents are kept together, as text.
        self.assertEqual({t['s']: t.get('a') for t in self.tokenize('明日会議を開く')}['明日'], '2,0')
        for t in self.tokenize('台風は強い勢力で島に接近する。ぴよぴよ XYZ123'):
            self.assertTrue(all(part.isdigit() for part in t.get('a', '0').split(',')), t)

    def test_symbols_and_fullwidth_digits_are_not_tappable(self):
        by = {t['s']: t for t in self.tokenize('割合は３．５％だった')}
        for s in ('３', '．', '５', '％'):
            self.assertFalse(by[s]['t'], s)
        self.assertTrue(by['割合']['t'])

    def test_whitespace_survives_as_untappable_tokens(self):
        text = 'A社は 発表した'
        toks = self.tokenize(text)
        self.assertEqual(''.join(t['s'] for t in toks), text)
        space = [t for t in toks if t['s'].isspace()]
        self.assertEqual(len(space), 1)
        self.assertFalse(space[0]['t'])

    def test_every_token_has_all_fields(self):
        for t in self.tokenize('ぴよぴよ XYZ123 ほげふがうー'):
            self.assertEqual(set(t) - {'a', 'ob', 'lr'}, {'s', 'r', 'l', 'p', 't'})
            self.assertTrue(all(isinstance(t[k], str) for k in 'srlp'))
            self.assertIsInstance(t['t'], bool)

    def test_inflected_and_kana_tokens_carry_orth_base_and_lemma_reading(self):
        by = {t['s']: t for t in self.tokenize('速く走った。ご飯を食べました。責任感にかける発言だ。')}
        self.assertEqual(by['走っ'].get('lr'), 'はしる')
        self.assertEqual(by['食べ'].get('lr'), 'たべる')
        self.assertEqual(by['速く'].get('ob'), '速い')
        self.assertEqual(by['ご飯'].get('ob'), 'ご飯')
        self.assertEqual(by['かける'].get('ob'), 'かける')

    def test_tokens_reassemble_original_text(self):
        text = '首相は「検討する」と述べた\n見出しに句点なし'
        joined = ''.join(t['s'] for s in self.to_sentences(text, 0) for t in s['tokens'])
        self.assertEqual(joined.replace('\n', ''), text.replace('\n', ''))

    def test_sentence_ids_continue_from_start(self):
        self.assertEqual([s['id'] for s in self.to_sentences('一。二。', 5)], [5, 6])

    def test_tokenize_auto_merges_unidic_split_compounds_from_dictionary(self):
        from server.news_vocab import _DictIndex
        idx = _DictIndex('v1', [
            {'id': '1', 'level': 'N2', 'order': 1, 'word': '不可能', 'reading': 'ふかのう', 'pos': 'ナ形'},
            {'id': '2', 'level': 'N3', 'order': 2, 'word': '可能性', 'reading': 'かのうせい', 'pos': '名'},
            {'id': '3', 'level': 'N5', 'order': 3, 'word': '月曜日', 'reading': 'げつようび', 'pos': '名'},
            {'id': '4', 'level': 'N5', 'order': 4, 'word': 'お願い', 'reading': 'おねがい', 'pos': '名・他動3'},
            {'id': '5', 'level': 'N2', 'order': 5, 'word': '積極的', 'reading': 'せっきょくてき', 'pos': 'ナ形'},
            {'id': '6', 'level': 'N3', 'order': 6, 'word': '接近する', 'reading': 'せっきんする', 'pos': '自動3'},
        ])
        text = '月曜日に積極的なお願いをするのは不可能だが、可能性は残る。台風は10日に接近する。'
        toks = self.tokenize(text, compound_matcher=idx.match_compound)
        self.assertEqual(''.join(t['s'] for t in toks), text)
        by = {t['s']: t for t in toks}
        self.assertEqual((by['月曜日']['r'], by['月曜日']['p']), ('げつようび', '名詞'))
        self.assertEqual((by['積極的']['r'], by['積極的']['p']), ('せっきょくてき', '形状詞'))
        self.assertEqual((by['お願い']['r'], by['お願い']['l'], by['お願い']['p']), ('おねがい', 'お願い', '名詞'))
        self.assertEqual((by['不可能']['r'], by['不可能']['p']), ('ふかのう', '形状詞'))
        self.assertEqual((by['可能性']['r'], by['可能性']['p']), ('かのうせい', '名詞'))
        # Light verb する and ASCII digits stay separate.
        self.assertIn('接近', by)
        self.assertIn('する', by)
        self.assertNotIn('接近する', by)
        self.assertFalse(by['10']['t'])


class CompoundMergeUnitTests(unittest.TestCase):
    """Pure unit tests for merge_compounds (run even without fugashi installed)."""

    def test_merges_affix_and_compound_tokens_losslessly_and_respects_guards(self):
        from server.news_text import merge_compounds
        from server.news_vocab import _DictIndex

        idx = _DictIndex('v1', [
            {'id': '1', 'level': 'N2', 'order': 1, 'word': '不可能', 'reading': 'ふかのう', 'pos': 'ナ形'},
            {'id': '2', 'level': 'N3', 'order': 2, 'word': '可能性', 'reading': 'かのうせい', 'pos': '名'},
            {'id': '3', 'level': 'N2', 'order': 3, 'word': '引き受ける', 'reading': 'ひきうける', 'pos': '他動2'},
            {'id': '4', 'level': 'N5', 'order': 4, 'word': 'お子さん', 'reading': 'おこさん', 'pos': '名'},
            {'id': '5', 'level': 'N5', 'order': 5, 'word': 'もうすぐ', 'reading': 'もうすぐ', 'pos': '副'},
            {'id': '6', 'level': 'N3', 'order': 6, 'word': '中には', 'reading': 'なかには', 'pos': '連語'},
            {'id': '7', 'level': 'N3', 'order': 7, 'word': '接近する', 'reading': 'せっきんする', 'pos': '自動3'},
        ])

        tokens = [
            {'s': 'お', 'r': 'お', 'l': 'お', 'p': '接頭辞', 't': True},
            {'s': '子', 'r': 'こ', 'l': '子', 'p': '名詞', 't': True},
            {'s': 'さん', 'r': 'さん', 'l': 'さん', 'p': '接尾辞', 't': True},
            {'s': 'は', 'r': 'は', 'l': 'は', 'p': '助詞', 't': True},
            {'s': 'もう', 'r': 'もう', 'l': 'もう', 'p': '副詞', 't': True},
            {'s': 'すぐ', 'r': 'すぐ', 'l': 'すぐ', 'p': '副詞', 't': True},
            {'s': '引き', 'r': 'ひき', 'l': '引く', 'p': '動詞', 't': True},
            {'s': '受け', 'r': 'うけ', 'l': '受ける', 'p': '動詞', 't': True},
            {'s': '、', 'r': '', 'l': '、', 'p': '補助記号', 't': False},
            {'s': '中', 'r': 'なか', 'l': '中', 'p': '名詞', 't': True},
            {'s': 'に', 'r': 'に', 'l': 'に', 'p': '助詞', 't': True},
            {'s': 'は', 'r': 'は', 'l': 'は', 'p': '助詞', 't': True},
            {'s': '不', 'r': 'ふ', 'l': '不', 'p': '接頭辞', 't': True},
            {'s': '可能', 'r': 'かのう', 'l': '可能', 'p': '形状詞', 't': True},
            {'s': 'と', 'r': 'と', 'l': 'と', 'p': '助詞', 't': True},
            {'s': '接近', 'r': 'せっきん', 'l': '接近', 'p': '名詞', 't': True},
            {'s': 'する', 'r': 'する', 'l': '為る', 'ob': 'する', 'p': '動詞', 't': True},
        ]
        merged = merge_compounds(tokens, idx.match_compound)
        self.assertEqual(''.join(t['s'] for t in merged), ''.join(t['s'] for t in tokens))
        surfaces = [t['s'] for t in merged]
        self.assertEqual(surfaces, ['お子さん', 'は', 'もうすぐ', '引き受け', '、', '中', 'に', 'は', '不可能', 'と', '接近', 'する'])

        by = {t['s']: t for t in merged}
        self.assertEqual((by['お子さん']['r'], by['お子さん']['p']), ('おこさん', '名詞'))
        self.assertEqual((by['引き受け']['r'], by['引き受け']['l'], by['引き受け']['lr'], by['引き受け']['p']),
                         ('ひきうけ', '引き受ける', 'ひきうける', '動詞'))
        self.assertEqual((by['不可能']['r'], by['不可能']['p']), ('ふかのう', '形状詞'))
        self.assertEqual(by['もうすぐ']['p'], '副詞')


class TokenizerUnavailableTests(unittest.TestCase):
    def test_tokenize_raises_when_fugashi_missing(self):
        import sys
        from unittest import mock
        from server import news_text
        with mock.patch.object(news_text, '_tagger', None), \
                mock.patch.dict(sys.modules, {'fugashi': None}):
            with self.assertRaises(news_text.TokenizerUnavailable):
                news_text.tokenize('テスト')


if __name__ == '__main__':
    unittest.main()
