// The word card shown next to a tapped word: surface and reading on the first line, with the pitch
// accent number right behind the reading (せいりょく[1]; behind the word itself when no reading is shown),
// then the part of speech, the 原形, the model's meaning (progress while loading, an error line on
// failure, with 重试 when it can be retried), the JLPT vocab-book section (matching N5-N1 deck
// entries with status, context-ranked multi-candidate picker and in-place undo), and 「分析整句」,
// which fires jlpt:select-sentence {sentenceId} on document (hitting whole-sentence pre-analysis cache).
// Only one card exists, in the <jlpt-news> shadow root's layer, fixed at the word's viewport
// position; its × button, tapping elsewhere, Escape or scrolling the page closes it.
// Rapid taps: lookups are sent LOOKUP_DELAY ms after the tap, so a word tapped over within that
// time is never asked for, and a newer tap aborts older requests so only the last word's answer is shown.
import {clientInfo, errorLine, NewsFailure, postJSON} from './api.mjs';
import {removeAnimated} from './chat-ui.mjs';

export const LOOKUP_DELAY = 150;
export const EXPAND_LOOKUP_DELAY = 400;

function makeCancelKey() {
  try {
    if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  } catch {}
  return `wc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const CANCEL_KEY = makeCancelKey();
let lookupSeq = 0;

function cancelRemoteLookup(seq) {
  if (!seq) return;
  try {
    postJSON('/api/news/cancel', {cancel_key: CANCEL_KEY, seq}, {keepalive: true}).catch(() => {});
  } catch {}
}

const POS = {
  '名詞': '名词', '代名詞': '代词', '動詞': '动词', '形容詞': '形容词', '形状詞': '形容动词', '副詞': '副词',
  '連体詞': '连体词', '接続詞': '接续词', '感動詞': '感叹词', '助詞': '助词', '助動詞': '助动词',
  '接頭辞': '接头词', '接尾辞': '接尾词', '補助記号': '符号', '記号': '符号',
};

const STATUS_UNSEEN = 0;
const STATUS_MISTAKE = 1;
const STATUS_MASTERED = 2;
const STATUS_IGNORED = 3;
const EDGE_POS = new Set(['補助記号', '記号', '空白']);
const PREDICATE_POS = new Set(['動詞', '形容詞', '形状詞']);
const INFLECTION_PARTICLES = new Set(['て', 'で', 'ば', 'たり', 'だり', 'つつ', 'ながら', 'ちゃ', 'じゃ', 'って']);
const MAX_EXPAND_TOKENS = 6;

let layer = null;
let current = null; // {root, tokenEl, token, tokens, originIndex, start, end, history, sentenceId, index, sentenceText, ...}

function canExpandToken(tok) {
  return Boolean(tok && !EDGE_POS.has(tok.p) && typeof tok.s === 'string' && tok.s.trim());
}

function isTrailingInflection(tok, prev) {
  if (!tok) return false;
  if (tok.p === '助動詞') return true;
  if (tok.p === '助詞' && (INFLECTION_PARTICLES.has(tok.s) || INFLECTION_PARTICLES.has(tok.l))) return true;
  // UniDic tags auxiliary ない (as in 面白くなかった) as 形容詞 with l='無い'/ob='ない'.
  if (tok.p === '形容詞' && (tok.l === '無い' || tok.ob === 'ない' || tok.s === 'ない' || tok.s === 'なかっ')
      && prev && (prev.p === '形容詞' || prev.p === '動詞')) {
    return true;
  }
  return false;
}

function stripTrailingInflections(slice) {
  let end = slice.length - 1;
  while (end > 0 && isTrailingInflection(slice[end], slice[end - 1])) {
    end -= 1;
  }
  if (end < slice.length - 1 && PREDICATE_POS.has(slice[end].p)) {
    return slice.slice(0, end + 1);
  }
  return slice;
}

function inferMergedPos(slice) {
  const last = slice[slice.length - 1];
  if (last.p === '動詞' || last.p === '形容詞' || last.p === '形状詞' || last.p === '副詞') return last.p;
  if (last.p === '接尾辞') return last.s === '的' ? '形状詞' : '名詞';
  if (last.p === '助詞' || last.p === '助動詞') {
    const content = slice.find(t => t.p && t.p !== '接頭辞' && t.p !== '助詞' && t.p !== '助動詞');
    return content?.p || '名詞';
  }
  return slice.some(t => t.p === '名詞') ? '名詞' : (last.p || '');
}

function mergeTokens(tokens, start, end) {
  if (!Array.isArray(tokens) || start === end) return tokens?.[start] || null;
  const slice = tokens.slice(start, end + 1);
  const surface = slice.map(t => t.s).join('');
  const hasReading = slice.some(t => t.r || t.lr);
  const reading = hasReading ? slice.map(t => t.r || t.s).join('') : '';

  const core = stripTrailingInflections(slice);
  let lemma;
  let orthBase = '';
  let lemmaReading = '';
  let accent = '';
  if (core.length === 1 && core.length < slice.length) {
    const base = core[0];
    lemma = base.l || base.ob || base.s;
    if (base.ob && base.ob !== lemma) orthBase = base.ob;
    lemmaReading = base.lr || base.r || '';
    if (base.a) accent = base.a;
  } else {
    const prefix = core.slice(0, -1).map(t => t.s).join('');
    const last = core[core.length - 1];
    const lastOrth = last.ob || last.l || last.s;
    const lastLemma = last.l || last.s;
    lemma = prefix + lastOrth;
    if (lastLemma !== lastOrth) orthBase = prefix + lastLemma;
    lemmaReading = hasReading
      ? core.slice(0, -1).map(t => t.r || t.s).join('') + (last.lr || last.r || last.s)
      : '';
  }

  const merged = {
    s: surface,
    r: reading,
    l: lemma,
    p: inferMergedPos(core),
    t: true,
  };
  if (accent) merged.a = accent;
  if (orthBase) merged.ob = orthBase;
  if (lemmaReading && lemmaReading !== reading) merged.lr = lemmaReading;
  return merged;
}

function shortLabel(text) {
  return text.length > 6 ? `${text.slice(0, 5)}…` : text;
}

function clearMergeHighlight() {
  if (typeof document?.querySelectorAll !== 'function') return;
  for (const el of document.querySelectorAll('.jlpt-card-merge')) el.classList?.remove('jlpt-card-merge');
}

function paintMergeHighlight(state) {
  clearMergeHighlight();
  if (!state || !Number.isInteger(state.start) || !Number.isInteger(state.end)
      || state.start > state.end || typeof document?.querySelectorAll !== 'function') return;
  for (let i = state.start; i <= state.end; i++) {
    for (const el of document.querySelectorAll(`.jlpt-t[data-s="${state.sentenceId}"][data-i="${i}"]`)) {
      el.classList?.add('jlpt-card-merge');
    }
  }
}

function meaningSkeleton() {
  const wrap = node('div', 'news-meaning-skeleton');
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-label', '正在查询释义');
  wrap.append(
    node('span', 'news-skeleton-line is-wide'),
    node('span', 'news-skeleton-line is-short'),
  );
  return wrap;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// The pitch accent from the tokenizer as text ("3", or "2,0" when there are two): "[3]" / "[2]/[0]". For an
// inflected word it is the number of its dictionary form.
function accentText(token) {
  return token.a ? String(token.a).split(',').map(n => `[${n}]`).join('/') : '';
}

function clientTimeZone() {
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {}
  const offset = -new Date().getTimezoneOffset();
  return {tz, tz_offset_min: Number.isInteger(offset) ? offset : null};
}

export function closeWordCard({immediate = false} = {}) {
  if (!current) return;
  const closing = current;
  current = null;
  clearTimeout(closing.timer);
  const cancelSeq = closing.inflightSeq;
  closing.inflightSeq = 0;
  closing.pendingRank = false;
  closing.controller.abort();
  closing.vocabController.abort();
  closing.rankController.abort();
  if (cancelSeq) cancelRemoteLookup(cancelSeq);
  clearMergeHighlight();
  removeAnimated(closing.root, {immediate});
}

// After a re-render the tapped piece is gone but the word comes back with the same sentence id
// and index: the card follows its new piece. Only a word that is no longer on the page closes it.
function anchor(state) {
  if (state.tokenEl.isConnected) return true;
  const piece = document.querySelector(`.jlpt-t[data-s="${state.sentenceId}"][data-i="${state.index}"]`);
  if (piece) state.tokenEl = piece;
  return !!piece;
}

// Below the word when it fits, otherwise above it; always inside the viewport.
function place(state) {
  if (!anchor(state)) return closeWordCard();
  const rect = state.tokenEl.getClientRects()[0] || state.tokenEl.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  const height = window.innerHeight;
  const margin = 8;
  const gap = 6;
  const cardWidth = state.root.offsetWidth;
  const cardHeight = state.root.offsetHeight;
  let top = rect.bottom + gap;
  let placedAbove = false;
  if (top + cardHeight > height - margin && rect.top - gap - cardHeight >= margin) {
    top = rect.top - gap - cardHeight;
    placedAbove = true;
  }
  top = Math.max(margin, Math.min(top, height - margin - cardHeight));
  const left = Math.max(margin, Math.min(rect.left, width - margin - cardWidth));
  if (state.root.dataset) state.root.dataset.placement = placedAbove ? 'top' : 'bottom';
  state.root.style.left = `${left}px`;
  state.root.style.top = `${top}px`;
}

function failureInfo(error, path = '/api/news/gloss') {
  if (error instanceof NewsFailure) return error.info;
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

function lookupGloss(state, meaning, seq = ++lookupSeq) {
  state.controller.abort();
  if (state.inflightSeq && state.inflightSeq !== seq) cancelRemoteLookup(state.inflightSeq);
  state.seq = seq;
  state.inflightSeq = seq;
  state.glossPending = true;
  state.glossDone = false;
  const controller = state.controller = new AbortController();
  meaning.replaceChildren(meaningSkeleton());
  place(state);
  const {token} = state;
  const reading = token.lr || token.r || '';
  const body = {
    lemma: (token.l || token.s).slice(0, 50),
    reading: reading.slice(0, 100),
    pos: (token.p || '').slice(0, 50),
    cancel_key: CANCEL_KEY,
    seq,
  };
  (async () => {
    let shown;
    try {
      const data = await postJSON('/api/news/gloss', body, {signal: controller.signal});
      shown = () => { meaning.replaceChildren(node('span', 'news-card-meaning-text', data.meaning)); };
    } catch (error) {
      shown = () => meaning.replaceChildren(errorLine(failureInfo(error, '/api/news/gloss'), () => lookupGloss(state, meaning)));
    } finally {
      if (!controller.signal.aborted && current === state && state.seq === seq) {
        state.glossPending = false;
        state.glossDone = true;
        if (!state.rankPending && state.inflightSeq === seq) state.inflightSeq = 0;
      }
    }
    if (controller.signal.aborted || current !== state || state.seq !== seq) return;
    shown();
    place(state);
    if (state.pendingRank) {
      state.pendingRank = false;
      rankCandidates(state, seq);
    }
  })();
}

// ---- JLPT vocab-book integration (jlpt-vocab-pwa via /api/news/vocab/*) ----

function singleCandidateTag(item, token) {
  const diffWord = item.word && item.word !== token?.s;
  return diffWord ? `${item.word} · ${item.level}` : item.level;
}

function singleActionLabel(item, token) {
  const status = item.state?.status ?? STATUS_UNSEEN;
  const lapse = item.state?.lapse_count ?? 0;
  const tag = singleCandidateTag(item, token);
  if (status === STATUS_MASTERED) return `已掌握 (${tag}) · 改为错词`;
  if (status === STATUS_MISTAKE) return `已在错词 (${tag} ✕${lapse}) · 再记一次忘`;
  return `加入错词 · ${tag}`;
}

function compactActionLabel(item) {
  const status = item.state?.status ?? STATUS_UNSEEN;
  if (status === STATUS_MASTERED) return '改为错词';
  if (status === STATUS_MISTAKE) return '再记忘';
  return '加入错词';
}

function statusText(item) {
  const status = item.state?.status ?? STATUS_UNSEEN;
  const lapse = item.state?.lapse_count ?? 0;
  if (status === STATUS_MISTAKE) return `已在错词 · ✕${lapse}`;
  if (status === STATUS_MASTERED) return '已掌握';
  if (status === STATUS_IGNORED) return '已忽略';
  return '';
}

function announce(state, message) {
  if (current !== state || !state.vocabLive) return;
  state.vocabLive.textContent = '';
  state.vocabLive.textContent = message;
}

async function commitForget(state, item) {
  if (current !== state || item.busy) return;
  item.busy = true;
  item.error = null;
  renderVocab(state);
  try {
    const res = await postJSON('/api/news/vocab/forget', {note_guid: item.id, ...clientTimeZone()});
    if (current !== state) return;
    item.state = res.state || item.state;
    if (res.ignored) {
      item.undo = null;
      announce(state, `${item.word} 在忽略池中，未修改`);
    } else {
      item.undo = res.undo || null;
      const lapse = item.state?.lapse_count ?? 1;
      announce(state, `已将 ${item.word} 记为错词，累计忘 ${lapse} 次`);
    }
  } catch (error) {
    if (current !== state) return;
    item.error = failureInfo(error, '/api/news/vocab/forget');
    announce(state, `记入错词失败：${item.error.reason}`);
  } finally {
    if (current === state) {
      item.busy = false;
      renderVocab(state);
    }
  }
}

async function commitUndo(state, item) {
  if (current !== state || item.busy || !item.undo) return;
  item.busy = true;
  item.error = null;
  renderVocab(state);
  try {
    const res = await postJSON('/api/news/vocab/undo', {...item.undo, ...clientTimeZone()});
    if (current !== state) return;
    item.state = res.state || item.state;
    item.undo = null;
    announce(state, `已撤销 ${item.word} 的错词记录`);
  } catch (error) {
    if (current !== state) return;
    item.error = failureInfo(error, '/api/news/vocab/undo');
    announce(state, `撤销失败：${item.error.reason}`);
  } finally {
    if (current === state) {
      item.busy = false;
      renderVocab(state);
    }
  }
}

function renderSingleCandidate(state, item) {
  const wrap = node('div', 'news-vocab-single');
  const status = item.state?.status ?? STATUS_UNSEEN;
  const tag = singleCandidateTag(item, state.token);

  if (status === STATUS_IGNORED) {
    wrap.append(node('div', 'news-vocab-muted', `已忽略 · ${tag}（忽略池，不修改）`));
  } else if (item.undo) {
    const row = node('div', 'news-vocab-done');
    const lapse = item.state?.lapse_count ?? 1;
    const prevStatus = item.undo.prev?.status;
    const label = prevStatus === STATUS_MISTAKE ? `已再记忘 · ${tag} ✕${lapse}` : `已加入错词 · ${tag} ✕${lapse}`;
    row.append(node('span', 'news-vocab-done-text', label));
    const undoBtn = node('button', 'news-vocab-undo', item.busy ? '撤销中…' : '撤销');
    undoBtn.type = 'button';
    undoBtn.disabled = !!item.busy;
    undoBtn.setAttribute('aria-label', `撤销 ${item.word} ${item.level}`);
    undoBtn.addEventListener('click', () => commitUndo(state, item));
    row.append(undoBtn);
    wrap.append(row);
  } else {
    const btn = node('button', status === STATUS_MISTAKE ? 'news-vocab-btn is-mistake' : 'news-vocab-btn',
      item.busy ? '同步中…' : singleActionLabel(item, state.token));
    btn.type = 'button';
    btn.disabled = !!item.busy;
    btn.addEventListener('click', () => commitForget(state, item));
    wrap.append(btn);
  }

  if (item.error) {
    wrap.append(errorLine(item.error, () => (item.undo ? commitUndo(state, item) : commitForget(state, item))));
  }
  return wrap;
}

function renderCandidateRow(state, item, isBest) {
  const li = node('li', isBest ? 'news-vocab-item is-best' : 'news-vocab-item');
  const info = node('div', 'news-vocab-info');
  const head = node('div', 'news-vocab-item-head');
  head.append(node('span', 'news-vocab-level', item.level));
  const w = node('span', 'news-vocab-word', item.word);
  w.lang = 'ja';
  head.append(w);
  if (item.reading && item.reading !== item.word) {
    const r = node('span', 'news-vocab-reading', item.reading);
    r.lang = 'ja';
    head.append(r);
  }
  if (isBest) head.append(node('span', 'news-vocab-best', '最贴合本句'));
  info.append(head);
  if (item.brief) info.append(node('div', 'news-vocab-brief', item.brief));
  const st = statusText(item);
  if (st && !item.undo) info.append(node('div', 'news-vocab-status', st));
  if (item.error) {
    info.append(errorLine(item.error, () => (item.undo ? commitUndo(state, item) : commitForget(state, item))));
  }

  const action = node('div', 'news-vocab-action');
  const status = item.state?.status ?? STATUS_UNSEEN;
  if (status === STATUS_IGNORED) {
    action.append(node('span', 'news-vocab-ignored', '已忽略'));
  } else if (item.undo) {
    const lapse = item.state?.lapse_count ?? 1;
    action.append(node('span', 'news-vocab-done-badge', `✕${lapse}`));
    const undoBtn = node('button', 'news-vocab-undo', item.busy ? '…' : '撤销');
    undoBtn.type = 'button';
    undoBtn.disabled = !!item.busy;
    undoBtn.setAttribute('aria-label', `撤销 ${item.word} ${item.level}`);
    undoBtn.addEventListener('click', () => commitUndo(state, item));
    action.append(undoBtn);
  } else {
    const label = compactActionLabel(item);
    const btn = node('button', status === STATUS_MISTAKE ? 'news-vocab-pick is-mistake' : 'news-vocab-pick',
      item.busy ? '…' : label);
    btn.type = 'button';
    btn.disabled = !!item.busy;
    btn.setAttribute('aria-label', `${label} ${item.word} ${item.level}`);
    btn.addEventListener('click', () => commitForget(state, item));
    action.append(btn);
  }

  li.append(info, action);
  return li;
}

function renderVocab(state) {
  const box = state.vocabBox;
  const v = state.vocab;
  if (!box) return;
  if (v.phase === 'hidden') {
    box.hidden = true;
    box.replaceChildren();
    place(state);
    return;
  }
  box.hidden = false;
  if (v.phase === 'loading') {
    box.replaceChildren(node('div', 'news-vocab-muted', '正在检查词库…'));
  } else if (v.phase === 'error') {
    box.replaceChildren(errorLine(v.error, () => lookupVocab(state, true)));
  } else if (!v.candidates.length) {
    box.replaceChildren(node('div', 'news-vocab-muted', '不在 N5–N1 词库中'));
  } else if (v.candidates.length === 1) {
    box.replaceChildren(renderSingleCandidate(state, v.candidates[0]));
  } else {
    const frag = document.createDocumentFragment();
    const bar = node('div', 'news-vocab-bar');
    bar.append(node('span', 'news-vocab-count', `词库匹配 ${v.candidates.length} 项`));
    if (v.ranking) bar.append(node('span', 'news-vocab-ranking', '按本句排序中…'));
    frag.append(bar);
    const list = node('ul', 'news-vocab-list');
    list.setAttribute('role', 'list');
    for (const item of v.candidates) {
      list.append(renderCandidateRow(state, item, v.bestId === item.id));
    }
    frag.append(list);
    box.replaceChildren(frag);
  }
  place(state);
}

function rankCandidates(state, seq = state.seq) {
  const v = state.vocab;
  if (!state.sentenceText || v.candidates.length < 2) return;
  state.rankController.abort();
  const controller = state.rankController = new AbortController();
  state.rankPending = true;
  state.inflightSeq = seq;
  v.ranking = true;
  renderVocab(state);
  const payload = {
    sentence: state.sentenceText.slice(0, 4000),
    surface: (state.token.s || state.token.l || '').slice(0, 50),
    pos: (state.token.p || '').slice(0, 50),
    cancel_key: CANCEL_KEY,
    seq,
    candidates: v.candidates.map(c => ({
      id: c.id,
      level: c.level || '',
      word: c.word || '',
      reading: c.reading || '',
      pos: c.pos || '',
      brief: (c.brief || '').slice(0, 300),
    })),
  };
  (async () => {
    try {
      const data = await postJSON('/api/news/vocab/rank', payload, {signal: controller.signal});
      if (controller.signal.aborted || current !== state || state.seq !== seq) return;
      const byId = new Map(v.candidates.map(c => [c.id, c]));
      const ordered = [];
      for (const id of Array.isArray(data.order) ? data.order : []) {
        const hit = byId.get(id);
        if (hit && !ordered.includes(hit)) ordered.push(hit);
      }
      for (const item of v.candidates) {
        if (!ordered.includes(item)) ordered.push(item);
      }
      v.candidates = ordered;
      if (typeof data.best_id === 'string' && byId.has(data.best_id)) v.bestId = data.best_id;
    } catch {
      // Context ranking is an enhancement: if the model is unavailable or times out, keep rule order.
    } finally {
      if (!controller.signal.aborted && current === state && state.seq === seq) {
        state.rankPending = false;
        if (!state.glossPending && state.inflightSeq === seq) state.inflightSeq = 0;
        v.ranking = false;
        renderVocab(state);
      }
    }
  })();
}

function lookupVocab(state, showLoading = false, seq = state.seq) {
  state.vocabController.abort();
  state.rankController.abort();
  state.rankPending = false;
  state.pendingRank = false;
  const controller = state.vocabController = new AbortController();
  state.vocab = {phase: showLoading ? 'loading' : 'hidden', candidates: [], bestId: null, ranking: false, error: null};
  renderVocab(state);
  const {token} = state;
  const body = {
    surface: (token.s || '').slice(0, 50),
    lemma: (token.l || token.s || '').slice(0, 50),
    orth_base: (token.ob || '').slice(0, 50),
    reading: (token.r || '').slice(0, 100),
    lemma_reading: (token.lr || token.r || '').slice(0, 100),
    pos: (token.p || '').slice(0, 50),
  };
  (async () => {
    try {
      const data = await postJSON('/api/news/vocab/lookup', body, {signal: controller.signal});
      if (controller.signal.aborted || current !== state || state.seq !== seq) return;
      if (!data || data.configured === false) {
        state.vocab = {phase: 'hidden', candidates: [], bestId: null, ranking: false, error: null};
        renderVocab(state);
        return;
      }
      const list = Array.isArray(data.candidates)
        ? data.candidates.map(c => ({...c, busy: false, undo: null, error: null}))
        : [];
      state.vocab = {phase: 'ready', candidates: list, bestId: null, ranking: false, error: null};
      renderVocab(state);
      if (list.length > 1) {
        // Defer context ranking until gloss settles so gloss and rank never compete for model slots.
        if (state.glossDone) rankCandidates(state, seq);
        else state.pendingRank = true;
      }
    } catch (error) {
      if (controller.signal.aborted || current !== state || state.seq !== seq) return;
      state.vocab = {phase: 'error', candidates: [], bestId: null, ranking: false, error: failureInfo(error, '/api/news/vocab/lookup')};
      renderVocab(state);
    }
  })();
}

function renderHeader(state) {
  const {token, root, head, posEl, lemmaEl} = state;
  root.setAttribute('aria-label', `查词：${token.s}`);
  head.replaceChildren();
  const word = node('span', 'news-card-word', token.s);
  word.lang = 'ja';
  head.append(word);
  let behind = word; // what the number goes right behind
  if (token.r && token.r !== token.s) {
    const reading = node('span', 'news-card-reading', token.r);
    reading.lang = 'ja';
    head.append(reading);
    behind = reading;
  }
  const accent = accentText(token);
  if (accent) {
    const number = node('span', 'news-card-accent', accent);
    number.title = `音调 ${accent}`;
    behind.append(number);
  }
  posEl.textContent = POS[token.p] || token.p || '未知词性';
  const hasLemma = !!token.l && token.l !== token.s;
  if (hasLemma) {
    const parts = ['原形：'];
    const form = node('span', 'news-card-lemma-word', token.l);
    form.lang = 'ja';
    parts.push(form);
    if (token.lr && token.lr !== token.l) {
      const lr = node('span', 'news-card-lemma-reading', `（${token.lr}）`);
      lr.lang = 'ja';
      parts.push(lr);
    }
    lemmaEl.replaceChildren(...parts);
    lemmaEl.hidden = false;
  } else {
    lemmaEl.replaceChildren();
    lemmaEl.hidden = true;
  }
}

function renderExpandBar(state) {
  const {expandBar, tokens, start, end, history} = state;
  if (!Array.isArray(tokens)) {
    expandBar.hidden = true;
    expandBar.replaceChildren();
    return;
  }
  const buttons = [];
  const canGrow = (end - start + 1) < MAX_EXPAND_TOKENS;
  if (canGrow && start > 0 && canExpandToken(tokens[start - 1])) {
    const prev = tokens[start - 1];
    const btn = node('button', 'news-card-expand-btn', `← +${shortLabel(prev.s)}`);
    btn.type = 'button';
    btn.setAttribute('data-dir', 'left');
    btn.setAttribute('aria-label', `向左合并「${prev.s}」`);
    btn.addEventListener('click', () => applyRange(state, start - 1, end, true));
    buttons.push(btn);
  }
  if (canGrow && end < tokens.length - 1 && canExpandToken(tokens[end + 1])) {
    const next = tokens[end + 1];
    const btn = node('button', 'news-card-expand-btn', `+${shortLabel(next.s)} →`);
    btn.type = 'button';
    btn.setAttribute('data-dir', 'right');
    btn.setAttribute('aria-label', `向右合并「${next.s}」`);
    btn.addEventListener('click', () => applyRange(state, start, end + 1, true));
    buttons.push(btn);
  }
  if (history.length > 0) {
    const btn = node('button', 'news-card-expand-btn is-undo', '↩ 撤销');
    btn.type = 'button';
    btn.setAttribute('data-dir', 'undo');
    btn.setAttribute('aria-label', '撤销上一步合并');
    btn.addEventListener('click', () => {
      const prevRange = state.history.pop();
      if (prevRange) applyRange(state, prevRange[0], prevRange[1], false);
    });
    buttons.push(btn);
  }
  expandBar.replaceChildren(...buttons);
  expandBar.hidden = buttons.length === 0;
}

function scheduleLookups(state, delay = LOOKUP_DELAY) {
  clearTimeout(state.timer);
  const cancelSeq = state.inflightSeq;
  state.inflightSeq = 0;
  state.glossPending = false;
  state.glossDone = false;
  state.rankPending = false;
  state.pendingRank = false;
  state.controller.abort();
  state.vocabController.abort();
  state.rankController.abort();
  if (cancelSeq) cancelRemoteLookup(cancelSeq);
  const seq = ++lookupSeq;
  state.seq = seq;
  state.meaning.replaceChildren(meaningSkeleton());
  state.vocab = {phase: 'hidden', candidates: [], bestId: null, ranking: false, error: null};
  renderVocab(state);
  state.timer = setTimeout(() => {
    if (current !== state || state.seq !== seq) return;
    lookupGloss(state, state.meaning, seq);
    lookupVocab(state, false, seq);
  }, delay);
}

function applyRange(state, nextStart, nextEnd, recordHistory) {
  if (current !== state || !Array.isArray(state.tokens)) return;
  if (recordHistory) state.history.push([state.start, state.end]);
  state.start = nextStart;
  state.end = nextEnd;
  state.token = mergeTokens(state.tokens, nextStart, nextEnd);
  renderHeader(state);
  renderExpandBar(state);
  paintMergeHighlight(state);
  scheduleLookups(state, EXPAND_LOOKUP_DELAY);
}

export function showWordCard(tokenEl, token, sentenceId, index, sentenceText = '', tokens = null) {
  closeWordCard({immediate: true});
  const root = node('div', 'news-card');
  root.setAttribute('role', 'dialog');
  root.lang = 'zh-CN';

  const head = node('div', 'news-card-head');
  const closeButton = node('button', 'news-card-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭');
  closeButton.addEventListener('click', closeWordCard);
  const posEl = node('div', 'news-card-pos');
  const lemmaEl = node('div', 'news-card-lemma');
  lemmaEl.hidden = true;
  const expandBar = node('div', 'news-card-expand');
  expandBar.setAttribute('role', 'group');
  expandBar.setAttribute('aria-label', '调整查词范围');
  expandBar.hidden = true;
  const meaning = node('div', 'news-card-meaning');
  meaning.setAttribute('aria-live', 'polite');
  const vocabBox = node('div', 'news-card-vocab');
  vocabBox.hidden = true;
  const vocabLive = node('div', 'news-sr-only');
  vocabLive.setAttribute('aria-live', 'polite');
  const role = node('button', 'news-card-role', '分析整句');
  role.type = 'button';
  role.addEventListener('click', () => {
    closeWordCard();
    document.dispatchEvent(new CustomEvent('jlpt:select-sentence', {detail: {sentenceId}}));
  });
  root.append(closeButton, head, posEl, lemmaEl, expandBar, meaning, vocabBox, vocabLive, role);
  layer.append(root);

  const validTokens = Array.isArray(tokens) && index >= 0 && index < tokens.length ? tokens : null;
  const state = current = {
    root,
    tokenEl,
    token,
    tokens: validTokens,
    originIndex: index,
    start: index,
    end: index,
    history: [],
    sentenceId,
    index,
    sentenceText: typeof sentenceText === 'string' ? sentenceText : '',
    controller: new AbortController(),
    vocabController: new AbortController(),
    rankController: new AbortController(),
    timer: 0,
    seq: 0,
    inflightSeq: 0,
    glossPending: false,
    glossDone: false,
    rankPending: false,
    pendingRank: false,
    scroll: [scrollX, scrollY],
    head,
    posEl,
    lemmaEl,
    expandBar,
    meaning,
    vocabBox,
    vocabLive,
    vocab: {phase: 'hidden', candidates: [], bestId: null, ranking: false, error: null},
  };
  renderHeader(state);
  renderExpandBar(state);
  paintMergeHighlight(state);
  scheduleLookups(state);
}

// Called after the page was re-wrapped: moves an open card to its word's new piece.
export function anchorWordCard() {
  if (current) {
    paintMergeHighlight(current);
    place(current);
  }
}

// `into`: the shadow root's layer (ui.mjs) the card is put in.
export function mountWordCard(into) {
  layer = into;
  // A press anywhere but the card or another word closes it (a word tap replaces it instead).
  document.addEventListener('pointerdown', event => {
    if (!current || event.composedPath().includes(current.root)) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.jlpt-word')) return;
    closeWordCard();
  }, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeWordCard(); });
  window.addEventListener('resize', () => { if (current) place(current); });
  // Only a real move counts: a scroll event that arrives late for a scroll made before the card
  // opened leaves it alone.
  window.addEventListener('scroll', () => {
    if (current && (scrollX !== current.scroll[0] || scrollY !== current.scroll[1])) closeWordCard();
  }, {passive: true});
}
