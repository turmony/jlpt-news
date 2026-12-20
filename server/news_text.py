"""Sentence splitting and morphological tokenizing for the news reader.

Text is cut into sentences first, then each sentence into tokens with fugashi
(unidic-lite). Tokens always reassemble to the sentence they came from:
whitespace the tagger drops is emitted back as untappable tokens.
"""
import threading

TERMINATORS = '。！？'
OPEN_QUOTES = '「『'
CLOSE_QUOTES = '」』'
# Parts of speech (UniDic pos1) that are never worth a dictionary lookup.
UNTAPPABLE_POS = {'補助記号', '記号', '空白'}
# Parts of speech eligible for automatic lexical compound merging (excludes particles, auxiliaries,
# demonstratives, conjunctions and punctuation so clause boundaries stay intact).
COMPOUND_POS = {'名詞', '接頭辞', '接尾辞', '動詞', '形容詞', '形状詞', '副詞'}
COMPOUND_MAX_TOKENS = 4
_LIGHT_VERBS = {'する', '為る', 'できる', '出来る', 'なる', '成る'}
_ADJ_INFLECTED_ENDINGS = ('い', 'く', 'かっ', 'けれ')

_tagger = None
_lock = threading.Lock()


class TokenizerUnavailable(Exception):
    """fugashi or its dictionary is not installed."""


def split_sentences(text):
    """Split on 。！？ and newlines; 「」『』 keep their content in one sentence.

    Runs of terminators stay with their sentence. A newline always ends a
    sentence (and resets quote depth, so an unclosed quote cannot swallow the
    rest of the article). Blank sentences are dropped.
    """
    sentences = []
    buf = []
    depth = 0

    def flush():
        sentence = ''.join(buf).strip()
        buf.clear()
        if sentence:
            sentences.append(sentence)

    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch in '\r\n':
            flush()
            depth = 0
        elif ch in OPEN_QUOTES:
            depth += 1
            buf.append(ch)
        elif ch in CLOSE_QUOTES:
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch in TERMINATORS:
            buf.append(ch)
            if depth == 0:
                while i + 1 < n and text[i + 1] in TERMINATORS:
                    i += 1
                    buf.append(text[i])
                flush()
        else:
            buf.append(ch)
        i += 1
    flush()
    return sentences


def _get_tagger():
    global _tagger
    if _tagger is not None:
        return _tagger
    with _lock:
        if _tagger is None:
            try:
                import fugashi
                _tagger = fugashi.Tagger()
            except Exception as error:  # ImportError, or RuntimeError for a missing dictionary
                raise TokenizerUnavailable(f'{type(error).__name__}: {error}') from error
    return _tagger


def _hiragana(kana):
    return ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in kana)


def _field(feature, name):
    value = getattr(feature, name, None)
    return '' if value in (None, '*') else value


def _lemma(feature, surface):
    lemma = _field(feature, 'lemma')
    if not lemma:
        return surface
    # UniDic appends a gloss after a hyphen ("テン-ten"); keep the head only.
    head = lemma.split('-', 1)[0]
    return head or lemma


def _accent(feature):
    """UniDic aType: the pitch-accent number(s) of the dictionary form, e.g. '3' or '2,0' ('' when unknown).
    For an inflected word it is the accent of the lemma, not of the surface form."""
    numbers = [n.strip() for n in _field(feature, 'aType').split(',')]
    return ','.join(numbers) if numbers and all(n.isdigit() for n in numbers) else ''


def _tappable(surface, pos1, pos2):
    if pos1 in UNTAPPABLE_POS or pos2 == '数詞':
        return False
    if surface.isspace() or surface.isdigit():
        return False
    return any(c.isalnum() for c in surface)


def _orth_base(feature, lemma):
    ob = _field(feature, 'orthBase')
    if not ob or ob == lemma:
        return ''
    return ob


def _lemma_reading(feature, reading):
    lf = _hiragana(_field(feature, 'lForm'))
    if not lf or lf == reading:
        return ''
    return lf


def _has_kanji_or_katakana(text):
    return any(
        ('\u4e00' <= c <= '\u9fff') or c in '々〆ヵヶ' or ('ァ' <= c <= 'ヶ')
        for c in text
    )


def _pos_from_deck(deck_pos, fallback):
    if not deck_pos:
        return fallback
    if 'ナ形' in deck_pos or '形動' in deck_pos:
        return '形状詞'
    if 'イ形' in deck_pos:
        return '形容詞'
    if '名' in deck_pos:
        return '名詞'
    if '動' in deck_pos:
        return '動詞'
    if '副' in deck_pos:
        return '副詞'
    return fallback


def _can_merge_span(span):
    if len(span) < 2:
        return False
    for tok in span:
        surface = tok.get('s') or ''
        if not surface or surface.isspace() or surface.isdigit():
            return False
        if tok.get('p') not in COMPOUND_POS:
            return False
    if span[0]['p'] == '接尾辞' or span[-1]['p'] == '接頭辞':
        return False
    # Never glue Noun/Adjectival + light verb (e.g. 接近 + する, 可能 + なる).
    last_lemma = span[-1].get('ob') or span[-1].get('l') or span[-1]['s']
    if last_lemma in _LIGHT_VERBS and span[-2]['p'] in ('名詞', '形状詞', '副詞'):
        return False
    # Never glue an inflected i-adjective (e.g. 強い + 勢力) as a non-final stem.
    for tok in span[:-1]:
        if tok['p'] == '形容詞' and tok['s'].endswith(_ADJ_INFLECTED_ENDINGS):
            return False
    return True


def _build_merged_token(span, entry):
    surface = ''.join(t['s'] for t in span)
    prefix_surface = ''.join(t['s'] for t in span[:-1])
    last = span[-1]
    last_orth = last.get('ob') or last.get('l') or last['s']
    last_lemma = last.get('l') or last['s']
    cand_orth = prefix_surface + last_orth
    cand_lemma = prefix_surface + last_lemma

    dict_word = (entry.get('word') or '').strip() if isinstance(entry, dict) else ''
    dict_read = _hiragana((entry.get('reading') or '').strip()) if isinstance(entry, dict) else ''
    dict_pos = (entry.get('pos') or '').strip() if isinstance(entry, dict) else ''

    inflected = surface != cand_orth and surface != cand_lemma and surface != dict_word
    raw_reading = ''.join(t.get('r') or t['s'] for t in span)
    raw_lemma_reading = ''.join(t.get('r') or t['s'] for t in span[:-1]) + (last.get('lr') or last.get('r') or last['s'])

    if not inflected and dict_read:
        reading = dict_read
    else:
        reading = raw_reading

    if dict_word and dict_word == surface:
        lemma = dict_word
    elif dict_word and dict_word in (cand_orth, cand_lemma):
        lemma = dict_word
    else:
        lemma = cand_orth or dict_word or surface

    if last['p'] == '接尾辞':
        pos1 = _pos_from_deck(dict_pos, '名詞')
    elif span[0]['p'] == '接頭辞' and last['p'] == '動詞' and '名' in dict_pos:
        pos1 = '名詞'
    else:
        pos1 = last['p']

    token = {
        's': surface,
        'r': reading,
        'l': lemma,
        'p': pos1,
        't': True,
    }
    if inflected and cand_orth and cand_orth != lemma:
        token['ob'] = cand_orth
    lemma_reading = dict_read or raw_lemma_reading
    if lemma_reading and lemma_reading != reading:
        token['lr'] = lemma_reading
    return token


def merge_compounds(tokens, compound_matcher):
    """Merge adjacent UniDic short-unit tokens that form a known lexical compound word.

    Greedy longest-match-first (up to COMPOUND_MAX_TOKENS). Lossless: concatenating `s`
    across the returned tokens always equals the original sentence.
    """
    if not compound_matcher or len(tokens) < 2:
        return tokens
    out = []
    i = 0
    n = len(tokens)
    while i < n:
        merged = None
        max_len = min(COMPOUND_MAX_TOKENS, n - i)
        for length in range(max_len, 1, -1):
            span = tokens[i:i + length]
            if not _can_merge_span(span):
                continue
            surface = ''.join(t['s'] for t in span)
            prefix = ''.join(t['s'] for t in span[:-1])
            last = span[-1]
            cand_orth = prefix + (last.get('ob') or last.get('l') or last['s'])
            cand_lemma = prefix + (last.get('l') or last['s'])
            forms = []
            for f in (cand_orth, cand_lemma, surface):
                if f and f not in forms:
                    forms.append(f)
            kana_only = not any(_has_kanji_or_katakana(f) for f in forms)
            entry = compound_matcher(forms, kana_only=kana_only)
            if entry is not None:
                merged = (_build_merged_token(span, entry), length)
                break
        if merged is not None:
            out.append(merged[0])
            i += merged[1]
        else:
            out.append(tokens[i])
            i += 1
    return out


def tokenize(sentence, compound_matcher=None):
    """Return [{'s','r','l','p','t'}]: surface, hiragana reading, lemma, pos1, tappable. A token whose
    pitch accent is known also has 'a' (the number as text, '2,0' when the dictionary gives two).
    Optional 'ob' (orthBase when different from lemma) and 'lr' (hiragana lForm when different from r)
    help match inflected or kana-written words against a JLPT dictionary."""
    tagger = _get_tagger()
    with _lock:  # a MeCab tagger is not documented as thread-safe
        words = [(w.surface, w.feature) for w in tagger(sentence)]
    tokens = []
    pos = 0

    def gap(end):
        nonlocal pos
        if end > pos:
            tokens.append({'s': sentence[pos:end], 'r': '', 'l': '', 'p': '空白', 't': False})
            pos = end

    for surface, feature in words:
        start = sentence.find(surface, pos)
        if start < 0:  # should not happen; stay lossless regardless
            start = pos
        gap(start)
        pos = start + len(surface)
        pos1, pos2 = _field(feature, 'pos1'), _field(feature, 'pos2')
        reading = _hiragana(_field(feature, 'kana'))
        lemma = _lemma(feature, surface)
        token = {
            's': surface,
            'r': reading,
            'l': lemma,
            'p': pos1,
            't': _tappable(surface, pos1, pos2),
        }
        accent = _accent(feature)
        if accent:
            token['a'] = accent
        orth_base = _orth_base(feature, lemma)
        if orth_base:
            token['ob'] = orth_base
        lemma_reading = _lemma_reading(feature, reading)
        if lemma_reading:
            token['lr'] = lemma_reading
        tokens.append(token)
    gap(len(sentence))
    return merge_compounds(tokens, compound_matcher)


def to_sentences(text, start_id, compound_matcher=None):
    """Split text and tokenize each sentence: [{'id': start_id + i, 'tokens': [...]}]."""
    return [{'id': start_id + i, 'tokens': tokenize(s, compound_matcher=compound_matcher)} for i, s in enumerate(split_sentences(text))]
