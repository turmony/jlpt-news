// Full-article background sentence pre-analysis controller for the news page.
// Collects visible sentences from Marker in reading order, talks to /api/news/preanalyze/*,
// and keeps the dock pill & menu synced via lightweight polling while a task runs.
import {clientInfo, NewsFailure, postJSON} from './api.mjs';

export const MAX_PARAGRAPH = 4000;
const MAX_PARAGRAPHS = 200;
const MAX_SENTENCES = 300;
const MAX_CHARS = 30000;
const MAX_TITLE = 80;
const DEFAULT_POLL_MS = 2000;

// The paragraph, or for one over the server's limit the stretch of it around the sentence.
// Shared by panel.mjs and preanalyze.mjs so cache keys always match byte-for-byte.
export function paragraphFor(paragraph, sentence) {
  if (paragraph.length <= MAX_PARAGRAPH) return paragraph;
  const at = Math.max(0, paragraph.indexOf(sentence));
  const room = Math.max(0, MAX_PARAGRAPH - sentence.length);
  const start = Math.max(0, Math.min(at - Math.floor(room / 2), paragraph.length - MAX_PARAGRAPH));
  return paragraph.slice(start, start + MAX_PARAGRAPH);
}

function failureInfo(error, path) {
  if (error instanceof NewsFailure) return error.info;
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

function orderedSentences(marker) {
  if (!marker) return [];
  const ordered = [];
  const seenIds = new Set();
  const roots = Array.isArray(marker.roots) ? marker.roots : [];
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue;
    for (const span of root.querySelectorAll('.jlpt-t')) {
      const id = Number(span.dataset?.s);
      if (!Number.isFinite(id) || seenIds.has(id)) continue;
      const rec = typeof marker.sentence === 'function' ? marker.sentence(id) : marker.sentences?.get?.(id);
      if (rec) {
        seenIds.add(id);
        ordered.push(rec);
      }
    }
  }
  if (!ordered.length && marker.sentences && typeof marker.sentences.values === 'function') {
    for (const rec of marker.sentences.values()) {
      if (rec && !seenIds.has(rec.id)) {
        seenIds.add(rec.id);
        ordered.push(rec);
      }
    }
  }
  return ordered;
}

// Ordered IDs of analyzable (tappable) sentences in reading order, used by panel prev/next navigation.
export function orderedSentenceIds(marker) {
  const ids = [];
  for (const rec of orderedSentences(marker)) {
    if (!rec || !Array.isArray(rec.tokens) || !rec.tokens.length) continue;
    if (!rec.tokens.some(token => token && token.t)) continue;
    ids.push(rec.id);
  }
  return ids;
}

function articleTitle(marker) {
  const firstRoot = Array.isArray(marker?.roots) ? marker.roots[0] : null;
  const raw = (firstRoot?.textContent || (typeof document !== 'undefined' ? document.title : '') || '').trim();
  return raw.replace(/\s+/g, ' ').slice(0, MAX_TITLE);
}

// Collects the deduplicated, tappable sentences of the current article within server payload caps.
export function collectArticlePayload(marker) {
  const sentences = orderedSentences(marker);
  const paragraphs = [];
  const paraIndex = new Map();
  const items = [];
  const seenPairs = new Set();
  let totalChars = 0;

  for (const rec of sentences) {
    if (!rec || !Array.isArray(rec.tokens) || !rec.tokens.length) continue;
    if (!rec.tokens.some(token => token && token.t)) continue;
    const sent = rec.tokens.map(token => token.s || '').join('');
    if (!sent || sent.length > MAX_PARAGRAPH) continue;
    const rawPara = typeof rec.paragraph === 'string' && rec.paragraph ? rec.paragraph : sent;
    const para = paragraphFor(rawPara, sent);
    if (!para || !para.includes(sent)) continue;

    const pairKey = `${para}\0${sent}`;
    if (seenPairs.has(pairKey)) continue;

    let idx = paraIndex.get(para);
    if (idx === undefined) {
      if (paragraphs.length >= MAX_PARAGRAPHS || totalChars + para.length > MAX_CHARS) break;
      idx = paragraphs.length;
      paragraphs.push(para);
      paraIndex.set(para, idx);
      totalChars += para.length;
    }
    if (items.length >= MAX_SENTENCES) break;
    seenPairs.add(pairKey);
    items.push({p: idx, s: sent});
  }

  return {
    title: articleTitle(marker),
    paragraphs,
    items,
  };
}

// Returns `{paragraphs, paragraph_index}` matching `collectArticlePayload(marker)` byte-for-byte
// so interactive /analyze and /ask requests share the exact same article context & cache key.
export function articleContextFor(marker, sentence) {
  if (!marker || !sentence || !Array.isArray(sentence.tokens) || !sentence.tokens.length) return null;
  const sent = sentence.tokens.map(token => token.s || '').join('');
  if (!sent) return null;
  const rawPara = typeof sentence.paragraph === 'string' && sentence.paragraph ? sentence.paragraph : sent;
  const para = paragraphFor(rawPara, sent);
  const payload = collectArticlePayload(marker);
  if (!payload.paragraphs.length) return null;
  let paragraphIndex = -1;
  for (const item of payload.items) {
    if (item.s === sent && payload.paragraphs[item.p] === para) {
      paragraphIndex = item.p;
      break;
    }
  }
  if (paragraphIndex < 0) paragraphIndex = payload.paragraphs.indexOf(para);
  if (paragraphIndex < 0) return null;
  return {
    paragraphs: payload.paragraphs,
    paragraph_index: paragraphIndex,
  };
}

function payloadSignature(payload) {
  if (!payload || !payload.items.length) return '';
  return `${payload.paragraphs.length}:${payload.items.length}:${payload.items[0].s}:${payload.items[payload.items.length - 1].s}`;
}

export function createPreanalyzer(marker, {onChange, pollMs = DEFAULT_POLL_MS} = {}) {
  let markerState = 'tokenizing';
  let payload = {title: '', paragraphs: [], items: []};
  let lastSig = '';
  let snapshot = null;
  let busy = false;
  let actionError = null;
  let pollTimer = null;
  let reqSeq = 0;
  let destroyed = false;

  const isDocHidden = () => typeof document !== 'undefined' && Boolean(document.hidden);

  function getState() {
    const total = payload.items.length;
    const task = snapshot?.task || null;
    const cached = typeof snapshot?.cached === 'number' ? Math.min(snapshot.cached, total) : 0;
    return {
      markerState,
      total,
      cached,
      snapshot,
      credits: snapshot?.credits || null,
      task,
      busy,
      error: actionError,
    };
  }

  function emit() {
    if (!destroyed) onChange?.(getState());
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function syncPolling() {
    stopPolling();
    if (destroyed || isDocHidden()) return;
    if (snapshot?.task?.status === 'running') {
      pollTimer = setTimeout(() => {
        pollTimer = null;
        refresh({silent: true});
      }, pollMs);
    }
  }

  function requestBody(extra = {}) {
    if (!payload.items.length) return {...extra};
    return {
      title: payload.title,
      paragraphs: payload.paragraphs,
      items: payload.items,
      ...extra,
    };
  }

  async function refresh({silent = true, refreshCredits = false} = {}) {
    if (destroyed) return null;
    if (markerState === 'ready') {
      payload = collectArticlePayload(marker);
    }
    const seq = ++reqSeq;
    try {
      const extra = refreshCredits ? {refresh_credits: true} : {};
      const data = await postJSON('/api/news/preanalyze/status', requestBody(extra));
      if (destroyed || seq !== reqSeq) return null;
      snapshot = data;
      if (!silent) actionError = null;
      syncPolling();
      emit();
      return data;
    } catch (error) {
      if (destroyed || seq !== reqSeq) return null;
      if (!silent) {
        actionError = failureInfo(error, '/api/news/preanalyze/status');
      }
      // Keep polling with backoff if a task was already running and a single poll blipped.
      syncPolling();
      emit();
      return null;
    }
  }

  async function runAction(path, extra = {}) {
    if (destroyed || busy) return null;
    if (markerState === 'ready') {
      payload = collectArticlePayload(marker);
    }
    busy = true;
    actionError = null;
    emit();
    const seq = ++reqSeq;
    try {
      const data = await postJSON(path, requestBody(extra));
      if (destroyed) return null;
      if (seq === reqSeq) {
        snapshot = data;
      }
      busy = false;
      syncPolling();
      emit();
      return data;
    } catch (error) {
      if (destroyed) return null;
      busy = false;
      actionError = failureInfo(error, path);
      emit();
      // Sync live server state after failure (e.g. single-article lock triggered on another tab).
      refresh({silent: true});
      return null;
    }
  }

  function start() {
    if (markerState !== 'ready') return Promise.resolve(null);
    payload = collectArticlePayload(marker);
    if (!payload.items.length) return Promise.resolve(null);
    return runAction('/api/news/preanalyze/start');
  }

  function restart() {
    if (markerState !== 'ready') return Promise.resolve(null);
    payload = collectArticlePayload(marker);
    if (!payload.items.length) return Promise.resolve(null);
    return runAction('/api/news/preanalyze/start', {force: true});
  }

  function retry() {
    if (markerState !== 'ready') return Promise.resolve(null);
    payload = collectArticlePayload(marker);
    const taskId = snapshot?.task?.same_article ? snapshot.task.id : undefined;
    return runAction('/api/news/preanalyze/retry', taskId ? {task_id: taskId} : {});
  }

  function cancel(taskId) {
    return runAction('/api/news/preanalyze/cancel', taskId ? {task_id: taskId} : {});
  }

  function setMarkerState(nextState) {
    markerState = nextState;
    if (nextState === 'ready') {
      payload = collectArticlePayload(marker);
      const sig = payloadSignature(payload);
      const changed = sig !== lastSig;
      lastSig = sig;
      emit();
      if (changed && payload.items.length) {
        refresh({silent: true});
      }
      return;
    }
    if (nextState === 'tokenizing') {
      lastSig = '';
    }
    emit();
  }

  function onMenuOpen() {
    if (markerState === 'ready') {
      payload = collectArticlePayload(marker);
      refresh({silent: true, refreshCredits: true});
    } else {
      refresh({silent: true, refreshCredits: true});
    }
  }

  function onSettingsChanged() {
    actionError = null;
    refresh({silent: true});
  }

  function onVisibilityChange() {
    if (destroyed) return;
    if (isDocHidden()) {
      stopPolling();
      return;
    }
    if (snapshot?.task?.status === 'running' || (markerState === 'ready' && payload.items.length > 0)) {
      refresh({silent: true});
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return {
    getState,
    setMarkerState,
    refresh,
    start,
    restart,
    retry,
    cancel,
    onMenuOpen,
    onSettingsChanged,
    destroy() {
      destroyed = true;
      stopPolling();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    },
  };
}
