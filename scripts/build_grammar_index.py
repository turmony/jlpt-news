"""Parse 新完全掌握 N4–N1 Markdown grammar notes into a compact JSON lookup index.

Usage:
    python scripts/build_grammar_index.py \
        --source "D:\\PersonalProject\\jlpt\\新完全掌握N4-N1\\02_语法笔记" \
        --output kanzen_grammar.json

Extracts concrete grammar patterns and particles (skipping pure review summary
tables and essay-level composition chapters), keeping compact fields needed for
live sentence analysis enrichment and Obsidian `grammar-review-log.json` sync.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

LEVELS = ('N4', 'N3', 'N2', 'N1')

# N4 Part 2 concrete grammar/particle lessons (skipping conceptual 2-08, 2-11, 2-13, 2-15).
_N4_P2_KEEP_PREFIXES = (
    '2-01-', '2-02-', '2-03-', '2-04-', '2-05-', '2-06-',
    '2-07-', '2-09-', '2-10-', '2-12-', '2-14-',
)
_N3_SKIP_CODES = {'1C-1', '1C-2'}

_HEADING_RE = re.compile(r'(?m)^#### (.+)$')
_CONN_LINE_RE = re.compile(r'^\s*-\s*<span class="jlpt-conn">接续</span>[：:]\s*(.+)$', re.M)
_MEANING_ZH_RE = re.compile(r'^\s*-\s*\*\*中\*\*[：:]\s*(.+)$', re.M)
_EDITORIAL_TAIL_RE = re.compile(r'(?:（[\*＊]?初学）|\([\*＊]?初学\)|\s*-\s*受身\d.*|\s+[AB]$)')
_QUOTE_USAGE_RE = re.compile(r'^「(.+?)」の使い方$')
_PAREN_RE = re.compile(r'[（(]([^（）()]+)[）)]')
_TILDE_RE = re.compile(r'[〜～~]+')
_ELLIPSIS_RE = re.compile(r'[…\.。、,，]+')

# Common polite-to-plain conversions so N4 textbook headings match news plain-form grammar.
_POLITE_ENDINGS = (
    ('なければなりません', 'なければならない'),
    ('なくてもいいです', 'なくてもいい'),
    ('てはいけません', 'てはいけない'),
    ('てもいいです', 'てもいい'),
    ('かもしれません', 'かもしれない'),
    ('ことができます', 'ことができる'),
    ('ことがあります', 'ことがある'),
    ('ほうがいいです', 'ほうがいい'),
    ('と言っていました', 'と言っていた'),
    ('てしまいます', 'てしまう'),
    ('ておきます', 'ておく'),
    ('てみます', 'てみる'),
    ('ています', 'ている'),
    ('てあります', 'てある'),
    ('てきます', 'てくる'),
    ('ていきます', 'ていく'),
    ('てあげます', 'てあげる'),
    ('てくれます', 'てくれる'),
    ('てもらいます', 'てもらう'),
    ('あげます', 'あげる'),
    ('くれます', 'くれる'),
    ('もらいます', 'もらう'),
    ('くなります', 'くなる'),
    ('になります', 'になる'),
    ('ようになります', 'ようになる'),
    ('くします', 'くする'),
    ('にします', 'にする'),
    ('ことにします', 'ことにする'),
    ('ことになります', 'ことになる'),
    ('と思います', 'と思う'),
    ('がほしいです', 'がほしい'),
    ('がっています', 'がっている'),
    ('がります', 'がる'),
    ('ができます', 'ができる'),
    ('見えます', '見える'),
    ('聞こえます', '聞こえる'),
    ('すぎます', 'すぎる'),
    ('にくいです', 'にくい'),
    ('やすいです', 'やすい'),
    ('たいです', 'たい'),
    ('はずです', 'はずだ'),
    ('ようです', 'ようだ'),
    ('みたいです', 'みたいだ'),
    ('そうです', 'そうだ'),
    ('らしいです', 'らしい'),
    ('つもりです', 'つもりだ'),
    ('ところです', 'ところだ'),
    ('といいです', 'といい'),
    ('からです', 'からだ'),
    ('ませんか', 'ないか'),
    ('ましょう', 'よう'),
    ('します', 'する'),
    ('ます', 'る'),
)

# Common written-form/adnominal conjugations found in news articles for N3–N1 patterns.
_CONJ_EQUIVS = (
    ('に際して', ('に際し', 'に際しての')),
    ('にあたって', ('にあたり', 'にあたっての')),
    ('にわたって', ('にわたり', 'にわたる', 'にわたった')),
    ('に関して', ('に関し', 'に関する', 'に関しての')),
    ('をめぐって', ('をめぐり', 'をめぐる', 'をめぐった')),
    ('に対して', ('に対し', 'に対する', 'に対しての')),
    ('にこたえて', ('にこたえ', 'にこたえる', 'にこたえた')),
    ('をもとに', ('をもとにして', 'をもとにした')),
    ('に基づいて', ('に基づき', 'に基づく', 'に基づいた')),
    ('に沿って', ('に沿い', 'に沿う', 'に沿った')),
    ('に伴って', ('に伴い', 'に伴う', 'に伴った')),
    ('に応じて', ('に応じ', 'に応じる', 'に応じた')),
    ('を通じて', ('を通じ', 'を通して', 'を通し')),
    ('を通して', ('を通し', 'を通じて', 'を通じ')),
    ('によって', ('により', 'による', 'によった')),
    ('について', ('につき', 'についての', 'に関する')),
    ('において', ('におき', 'における', 'においての')),
    ('に先立って', ('に先立ち', 'に先立つ', 'に先立った')),
    ('に加えて', ('に加え', 'に加えた')),
    ('に反して', ('に反し', 'に反する', 'に反した')),
    ('に比べて', ('に比べ', 'に比べると')),
    ('に従って', ('に従い', 'にしたがって', 'にしたがい')),
    ('にしたがって', ('にしたがい', 'に従って', 'に従い')),
    ('をもって', ('をもちまして',)),
    ('をはじめ', ('をはじめとして', 'をはじめとする')),
    ('を皮切りに', ('を皮切りとして', 'を皮切りにして')),
    ('をきっかけに', ('をきっかけとして', 'をきっかけにして')),
    ('を契機に', ('を契機として', 'を契機にして')),
    ('を問わず', ('を問わずに',)),
    ('にかかわらず', ('にかかわりなく', 'に関わらず')),
    ('にもかかわらず', ('にも関わらず',)),
    ('にとどまらず', ('に留まらず',)),
    ('に限らず', ('にかぎらず',)),
    ('に限って', ('にかぎって',)),
    ('に限り', ('にかぎり',)),
    ('に限る', ('にかぎる',)),
    ('恐れがある', ('おそれがある',)),
    ('おそれがある', ('恐れがある',)),
    ('得る', ('うる', 'える')),
    ('得ない', ('えない',)),
    ('ざるを得ない', ('ざるをえない',)),
    ('に違いない', ('にちがいない',)),
    ('に過ぎない', ('にすぎない',)),
    ('わけがない', ('訳がない',)),
    ('わけではない', ('訳ではない',)),
    ('わけにはいかない', ('訳にはいかない',)),
    ('どころではない', ('どころじゃない',)),
    ('にほかならない', ('に他ならない',)),
    ('かねない', ('兼ねない',)),
    ('かねる', ('兼ねる',)),
    ('がたい', ('難い',)),
    ('つつある', ('つつあります',)),
    ('一方だ', ('いっぽうだ',)),
    ('一方で', ('いっぽうで',)),
    ('最中だ', ('さいちゅうだ', '最中に')),
    ('次第だ', ('しだいだ',)),
    ('次第', ('しだい',)),
    ('上は', ('うえは',)),
    ('上で', ('うえで',)),
    ('上に', ('うえに',)),
    ('末に', ('すえに', 'すえ')),
    ('末', ('すえ',)),
    ('あげく', ('挙げ句', '挙げ句に', 'あげくに')),
    ('あまり', ('余り', 'あまりに')),
    ('おかげだ', ('おかげで', '御陰で')),
    ('せいだ', ('せいで', '所為で')),
    ('ためだ', ('ために', 'ため')),
    ('ものの', ('とはいうものの',)),
    ('ながら', ('ながらも',)),
    ('つつ', ('つつも',)),
    ('くせに', ('癖に',)),
    ('わりには', ('わりに', '割に', '割には')),
    ('たびに', ('度に',)),
    ('とおりだ', ('とおりに', 'とおり', '通りに', '通り')),
    ('どおりだ', ('どおりに', 'どおり', '通りに', '通り')),
    ('かわりに', ('代わりに', 'かわって', '代わって')),
    ('反面', ('はんめん',)),
    ('以上は', ('いじょうは', '以上')),
    ('からには', ('からは',)),
    ('抜きにしては', ('ぬきにしては', '抜きにして', '抜きで')),
    ('を抜きにしては', ('をぬきにしては', 'を抜きにして')),
    ('をよそに', ('を余所に',)),
    ('に至るまで', ('にいたるまで', 'に至る', 'に至って')),
    ('を限りに', ('をかぎりに',)),
    ('にあって', ('にあっても',)),
    ('ずにはいられない', ('ないではいられない',)),
    ('ないではいられない', ('ずにはいられない',)),
    ('てたまらない', ('てしょうがない', 'てしかたがない')),
    ('てならない', ('てしかたがない',)),
)


def normalize_grammar_key(raw: str) -> str:
    """Canonical lookup form: NFKC, strip whitespace/brackets/leading-trailing tildes/ellipses."""
    if not isinstance(raw, str):
        return ''
    s = unicodedata.normalize('NFKC', raw).strip()
    s = s.replace('「', '').replace('」', '').replace('『', '').replace('』', '')
    s = re.sub(r'\s+', '', s)
    s = _TILDE_RE.sub('～', s)
    # Remove leading/trailing tildes and ellipses, keep internal ～ for paired frames (e.g. さえ～ば).
    s = re.sub(r'^[～…\.。、,，]+', '', s)
    s = re.sub(r'[～…\.。、,，]+$', '', s)
    s = re.sub(r'～+', '～', s)
    return s


def strip_copula(norm: str) -> str:
    for suffix in ('です', 'だ'):
        if len(norm) > len(suffix) + 1 and norm.endswith(suffix):
            return norm[:-len(suffix)]
    return norm


def _expand_parens(variant: str) -> set[str]:
    """Expand optional parentheses like `際（に）` -> {'際に', '際'} (capped to avoid explosion)."""
    results = {variant}
    for _ in range(3):
        next_results = set()
        changed = False
        for item in results:
            m = _PAREN_RE.search(item)
            if not m:
                next_results.add(item)
                continue
            changed = True
            inner = m.group(1)
            # Skip non-optional editorial notes like (去だ) or (去ます)
            if any(k in inner for k in ('去', '初学', '例外', '助詞', '名', '動', '形', '受身', '使役', '禁止', '命令')):
                next_results.add(item[:m.start()] + item[m.end():])
            else:
                next_results.add(item[:m.start()] + inner + item[m.end():])
                next_results.add(item[:m.start()] + item[m.end():])
        results = next_results
        if not changed or len(results) > 32:
            break
    return results


def _clean_display_form(level: str, code: str, raw_title: str) -> str:
    s = raw_title.strip()
    s = _EDITORIAL_TAIL_RE.sub('', s).strip()
    m = _QUOTE_USAGE_RE.match(s)
    if m:
        inner = m.group(1).strip()
        return inner if inner.startswith(('～', '〜')) else f'～{inner}'
    return s


def _should_include(level: str, code: str, raw_title: str, body: str) -> tuple[bool, int]:
    """Return (include, priority) where priority 1 is core Part 1 pattern and 2 is secondary."""
    if '既出语法汇总' in raw_title or '既出' in raw_title:
        return False, 9
    if level == 'N4':
        if code.startswith('1-'):
            return True, 1
        if code.startswith(_N4_P2_KEEP_PREFIXES):
            return True, 2
        return False, 9
    if level == 'N3':
        if code in _N3_SKIP_CODES:
            return False, 9
        if code.startswith('1-'):
            return True, 1
        if re.match(r'^1[A-H]-', code):
            return True, 1
        if re.match(r'^1[I-Z]-', code):
            return True, 2
        return False, 9
    # N2 / N1
    if code.startswith('1-'):
        return True, 1
    if re.match(r'^1[A-Z]-', code):
        if raw_title.startswith(('～', '〜')) or '初学' in raw_title or 'jlpt-conn' in body:
            return True, 1
    return False, 9


def _parse_summary_tables(text: str) -> dict[str, dict[str, str]]:
    """Parse top 速查总表 rows into {code: {'connection': ..., 'brief': ...}}."""
    out: dict[str, dict[str, str]] = {}
    in_summary = False
    for line in text.splitlines():
        if line.startswith('## 语法速查总表'):
            in_summary = True
            continue
        if in_summary and line.startswith('## ') and '速查' not in line:
            break
        if not in_summary or not line.startswith('|'):
            continue
        if '---' in line or '编号' in line:
            continue
        cells = [c.strip() for c in re.split(r'(?<!\\)\|', line.strip().strip('|'))]
        if len(cells) == 5:
            code = cells[0]
            conn = _clean_markdown(cells[2])
            brief = _clean_markdown(cells[3])
            out[code] = {'connection': conn, 'brief': brief}
        elif len(cells) == 4:
            code = cells[0]
            brief = _clean_markdown(cells[2])
            out[code] = {'connection': '', 'brief': brief}
    return out


def _clean_markdown(text: str) -> str:
    s = text.strip().replace('\\|', '|')
    s = s.replace('`', '')
    s = re.sub(r'\*\*(.+?)\*\*', r'\1', s)
    s = re.sub(r'\[\[[^|\]]+\|([^\]]+)\]\]', r'\1', s)
    s = re.sub(r'\[\[([^\]]+)\]\]', r'\1', s)
    s = re.sub(r'<[^>]+>', '', s)
    s = re.sub(r'\s+', ' ', s).strip()
    return s


def _extract_body_connection(body: str) -> str:
    matches = _CONN_LINE_RE.findall(body)
    if not matches:
        return ''
    cleaned = []
    for raw in matches:
        c = _clean_markdown(raw)
        if c and c not in cleaned:
            cleaned.append(c)
    return ' ／ '.join(cleaned)


def _extract_body_meaning(body: str) -> str:
    idx = body.find('**意味**')
    if idx >= 0:
        sub = body[idx:idx + 600]
        m = _MEANING_ZH_RE.search(sub)
        if m:
            return _clean_markdown(m.group(1))
    idx = body.find('**原书解说')
    if idx >= 0:
        sub = body[idx:idx + 800]
        m = _MEANING_ZH_RE.search(sub)
        if m:
            return _clean_markdown(m.group(1))
    return ''


def _extract_aliases(display_form: str, connection: str) -> list[str]:
    candidates: set[str] = set()
    # Split multi-variant titles on ・ / ／ / /
    base = re.sub(r'（[^）]*?誤印[^）]*?）', '', display_form)
    # Remove leading labels like "命令（しろ）／禁止（～な）" -> keep parenthesized forms too
    if '命令（' in base or '禁止（' in base:
        for m in _PAREN_RE.findall(base):
            candidates.add(m)
    raw_parts = re.split(r'[・／/]', base)
    for part in raw_parts:
        part = _EDITORIAL_TAIL_RE.sub('', part).strip()
        if not part:
            continue
        for expanded in _expand_parens(part):
            norm = normalize_grammar_key(expanded)
            if norm:
                candidates.add(norm)

    # Extract explicit `+ pattern` variants from connection formula (e.g. `名 + に関する + 名`).
    if connection:
        for seg in re.split(r'[／/]', connection):
            m = re.search(r'\+\s*([^+（(]+?)(?:\s*\+\s*名|\s*$)', seg)
            if m:
                for p in re.split(r'[・／/]', m.group(1)):
                    for expanded in _expand_parens(p.strip()):
                        norm = normalize_grammar_key(expanded)
                        if norm and len(norm) >= 2 and not any(x in norm for x in ('普通形', '辞書形', 'ない形', 'た形', 'て形', '名', '動', '形')):
                            candidates.add(norm)

    # Expand polite -> plain and common news conjugation equivalents.
    expanded_all = set(candidates)
    for item in list(candidates):
        for polite, plain in _POLITE_ENDINGS:
            if item.endswith(polite):
                alt = item[:-len(polite)] + plain
                if alt:
                    expanded_all.add(alt)
        for src, targets in _CONJ_EQUIVS:
            if item == src or item.endswith(src):
                prefix = item[:-len(src)]
                for tgt in targets:
                    expanded_all.add(prefix + tgt)

    # Final cleanup & deterministic order (drop empty or overly broad single-char markers except real particles).
    valid_single = {'は', 'が', 'を', 'に', 'で', 'と', 'も', 'の', 'へ', 'や', 'か', 'し'}
    cleaned = sorted({
        normalize_grammar_key(x) for x in expanded_all
        if normalize_grammar_key(x) and (len(normalize_grammar_key(x)) >= 2 or normalize_grammar_key(x) in valid_single)
    })
    return cleaned


def parse_level_file(path: Path, level: str) -> list[dict]:
    text = path.read_text(encoding='utf-8')
    summary = _parse_summary_tables(text)
    rel_file = f'02_语法笔记/{level}_新完全掌握语法总整理.md'

    matches = list(_HEADING_RE.finditer(text))
    entries = []
    for idx, match in enumerate(matches):
        heading = match.group(1).strip()
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        body = text[start:end]

        parts = heading.split(None, 1)
        if len(parts) < 2:
            continue
        code, raw_title = parts[0].strip(), parts[1].strip()
        keep, priority = _should_include(level, code, raw_title, body)
        if not keep:
            continue

        display_form = _clean_display_form(level, code, raw_title)
        sum_row = summary.get(code) or {}
        connection = _extract_body_connection(body) or sum_row.get('connection', '')
        brief = sum_row.get('brief', '') or _extract_body_meaning(body)
        aliases = _extract_aliases(display_form, connection)
        if not aliases:
            continue

        entries.append({
            'key': f'{level}:{code}',
            'level': level,
            'code': code,
            'heading': heading,
            'file': rel_file,
            'form': display_form,
            'aliases': aliases,
            'brief': brief,
            'connection': connection,
            'priority': priority,
        })
    return entries


def build_index(source_dir: Path) -> dict:
    all_entries = []
    counts = {}
    for level in LEVELS:
        fp = source_dir / f'{level}_新完全掌握语法总整理.md'
        if not fp.is_file():
            raise FileNotFoundError(f'Missing grammar note file: {fp}')
        level_entries = parse_level_file(fp, level)
        counts[level] = len(level_entries)
        all_entries.extend(level_entries)
    return {
        'schema_version': 1,
        'source': '新完全掌握日语能力考试 N4–N1 语法',
        'counts': counts,
        'entries': all_entries,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Build Kanzen N4–N1 JSON grammar index.')
    parser.add_argument('--source', required=True, help='Path to 02_语法笔记 directory')
    parser.add_argument('--output', required=True, help='Output JSON path (e.g. kanzen_grammar.json)')
    args = parser.parse_args(argv)

    index = build_index(Path(args.source))
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    total = len(index['entries'])
    print(f'Built Kanzen grammar index -> {out_path} ({total} entries: {index["counts"]})')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
