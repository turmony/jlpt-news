// Aligns <breakdown><chunk> phrases onto the original sentence for single-solid-underline
// rendering with numbered color-matched note rows.

const PALETTE_SIZE = 5;

function overlapsAny(placed, start, end) {
  return placed.some(item => start < item.end && end > item.start);
}

function findIgnoringSpaces(haystack, needle, from) {
  const compact = needle.replace(/\s+/g, '');
  if (!compact) return null;
  for (let i = from; i < haystack.length; i++) {
    if (haystack[i] !== compact[0]) continue;
    let hi = i;
    let ni = 0;
    while (hi < haystack.length && ni < compact.length) {
      if (/\s/.test(haystack[hi])) {
        hi++;
        continue;
      }
      if (haystack[hi] !== compact[ni]) break;
      hi++;
      ni++;
    }
    if (ni === compact.length) return {start: i, end: hi};
  }
  return null;
}

function locateChunk(sentence, rawPhrase, cursor, placed) {
  const phrase = (rawPhrase || '').trim();
  if (!sentence || !phrase) return null;
  // Strip outer Japanese quotes or trailing ellipsis that models occasionally wrap around phrases.
  const stripped = phrase.replace(/^[「『（(]+/, '').replace(/[」』）)…\.。、]+$/, '').trim();
  const candidates = stripped && stripped !== phrase ? [phrase, stripped] : [phrase];

  // 1) Forward scan from cursor (preserves reading order for repeated substrings).
  for (const text of candidates) {
    let at = sentence.indexOf(text, cursor);
    while (at >= 0) {
      if (!overlapsAny(placed, at, at + text.length)) return {start: at, end: at + text.length};
      at = sentence.indexOf(text, at + 1);
    }
  }

  // 2) Whitespace-tolerant forward scan.
  for (const text of candidates) {
    let scan = cursor;
    while (scan < sentence.length) {
      const fuzzy = findIgnoringSpaces(sentence, text, scan);
      if (!fuzzy) break;
      if (!overlapsAny(placed, fuzzy.start, fuzzy.end)) return fuzzy;
      scan = fuzzy.start + 1;
    }
  }

  // 3) Anywhere unoccupied if chunks arrived slightly out of sentence order.
  for (const text of candidates) {
    let at = sentence.indexOf(text, 0);
    while (at >= 0) {
      if (!overlapsAny(placed, at, at + text.length)) return {start: at, end: at + text.length};
      at = sentence.indexOf(text, at + 1);
    }
    let scan = 0;
    while (scan < sentence.length) {
      const fuzzy = findIgnoringSpaces(sentence, text, scan);
      if (!fuzzy) break;
      if (!overlapsAny(placed, fuzzy.start, fuzzy.end)) return fuzzy;
      scan = fuzzy.start + 1;
    }
  }
  return null;
}

// -> {items, spans, hasInline}:
//   items: every non-empty chunk with stable {id, num, color, phrase, role, note, start, end, matched}
//   spans: matched items sorted by start ascending for left-to-right sentence rendering
export function alignBreakdownChunks(sentence, rawChunks) {
  if (!Array.isArray(rawChunks) || !rawChunks.length) {
    return {items: [], spans: [], hasInline: false};
  }
  const placed = [];
  const items = [];
  let cursor = 0;

  rawChunks.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const phrase = typeof raw.phrase === 'string' ? raw.phrase.trim() : '';
    const role = typeof raw.role === 'string' ? raw.role.trim() : '';
    const note = typeof raw.note === 'string' ? raw.note.trim() : '';
    if (!phrase && !role && !note) return;

    const range = locateChunk(sentence, phrase, cursor, placed);
    const matched = Boolean(range && range.end > range.start);
    const entry = {
      id: idx,
      num: 0,
      color: 0,
      phrase,
      role,
      note,
      start: matched ? range.start : -1,
      end: matched ? range.end : -1,
      matched,
    };
    if (matched) {
      placed.push(entry);
      if (range.start >= cursor) cursor = range.end;
    }
    items.push(entry);
  });

  // Number items in reading order (matched chunks first by sentence position, then any unmatched tail).
  const ordered = [
    ...items.filter(i => i.matched).sort((a, b) => a.start - b.start),
    ...items.filter(i => !i.matched),
  ];
  ordered.forEach((item, n) => {
    item.num = n + 1;
    item.color = n % PALETTE_SIZE;
  });

  const spans = ordered.filter(i => i.matched);
  return {items: ordered, spans, hasInline: spans.length > 0};
}
