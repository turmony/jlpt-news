// The whole-sentence analysis panel on the news page: translation, optional long-sentence
// breakdown (core skeleton + 2–5 semantic chunks), optional single core grammar item (with
// Kanzen N4–N1 sync), and a Gemini-style follow-up conversation about the sentence.
// Listens to jlpt:select-sentence {sentenceId} on document; header offers ‹ 上一句 / 下一句 ›
// navigation in reading order.
//
// State: {sentenceId, analysisText, analysis, history: [{q, a}]}.
//   another sentence            -> history cleared, new analysis
//   close (button, drag down)   -> everything cleared, streams aborted, the reader's selection removed
// Every new analysis aborts the analysis and the answer in progress; a new question aborts the previous
// answer. The sentence and the analysis always go with a question: one asked while the analysis is still
// running waits on screen and is sent when the analysis ends (with its analysis_text, or with none if
// it failed). Each stream also carries its own number and draws nothing once it is not the current one.
//
// Layout (ui.css): a column floating over the right 35% of wide landscape screens, otherwise a bottom
// sheet whose handle drags it up to full screen or down to close. The layer gets panel-open / panel-wide
// / panel-full / panel-dragging so the dock can keep out of the way.
import {clientInfo, errorLine, NewsFailure, postJSON, progressLine, streamSSE} from './api.mjs';
import {bindSheetDrag, hideAnimated, node, roundNode, scriptBug, sendIcon, showAnimated, stopIcon} from './chat-ui.mjs';
import {articleContextFor, orderedSentenceIds, paragraphFor} from './preanalyze.mjs';
import {clearSelection} from './reader.mjs';
import {alignBreakdownChunks} from './breakdown.mjs';

export const MAX_ROUNDS = 6;
// The server's limits (server/news.py): longer texts are cut here, so one long answer cannot get every
// later question rejected, and a very long paragraph is sent as the stretch around the sentence.
const MAX_HISTORY_TEXT = 4000;
const MAX_ANALYSIS = 20000;
const WIDE = matchMedia('(min-width: 900px) and (orientation: landscape)');
const COARSE = matchMedia('(pointer: coarse)');
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');

function section(name, label) {
  const element = node('section', `news-panel-section ${name}`);
  if (label) element.append(node('h3', '', label));
  return element;
}

const cut = (text, limit) => (text.length > limit ? text.slice(0, limit) : text);

function clientTzOffsetMin() {
  const offset = -new Date().getTimezoneOffset();
  return Number.isInteger(offset) ? offset : 480;
}

function grammarFailureInfo(error, path) {
  if (error instanceof NewsFailure) return error.info;
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

export function mountPanel(layer, marker, {onOpen = null} = {}) {
  // ---- Skeleton ----
  const root = node('div', 'news-panel');
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '句子分析');
  root.lang = 'zh-CN';
  const head = node('div', 'news-panel-head news-sentence-head');
  const handle = node('div', 'news-panel-handle');
  handle.setAttribute('aria-hidden', 'true');
  const nav = node('div', 'news-panel-nav');
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', '切换句子');
  const prevButton = node('button', 'news-panel-nav-btn', '‹ 上一句');
  prevButton.type = 'button';
  prevButton.setAttribute('aria-label', '上一句');
  prevButton.disabled = true;
  const nextButton = node('button', 'news-panel-nav-btn', '下一句 ›');
  nextButton.type = 'button';
  nextButton.setAttribute('aria-label', '下一句');
  nextButton.disabled = true;
  nav.append(prevButton, nextButton);
  const closeButton = node('button', 'news-panel-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭');
  head.append(handle, nav, closeButton);
  const body = node('div', 'news-panel-body');
  const chat = section('news-panel-chat', '追问');
  const chatList = node('div', 'news-chat');
  chat.append(chatList);
  chat.hidden = true;

  // Gemini-style floating capsule composer with auto-growing multiline textarea + Send/Stop button.
  const form = node('form', 'news-ask');
  const composer = node('div', 'news-ask-box');
  const fieldWrap = node('div', 'news-ask-field');
  fieldWrap.dataset.replicatedValue = '';
  const inputId = 'jlpt-news-ask-input';
  const inputLabel = node('label', 'news-sr-only', '追问');
  inputLabel.setAttribute('for', inputId);
  const input = node('textarea', 'news-ask-input');
  input.id = inputId;
  input.rows = 1;
  input.placeholder = '想问什么…';
  input.maxLength = 500;
  input.enterKeyHint = COARSE.matches ? 'enter' : 'send';
  fieldWrap.append(input);
  const send = node('button', 'news-ask-send');
  send.type = 'button';
  send.dataset.mode = 'send';
  send.setAttribute('aria-label', '发送');
  send.append(sendIcon(), stopIcon());
  composer.append(inputLabel, fieldWrap, send);
  form.append(composer);
  const grammarLive = node('div', 'news-sr-only');
  grammarLive.setAttribute('aria-live', 'polite');
  root.append(head, body, form, grammarLive);
  layer.append(root);

  let state = null;
  let analysisRun = 0;         // number of the current analysis stream
  let analyzing = null;        // its AbortController
  let grammarSyncAbort = null; // AbortController for batch grammar state sync
  let askRun = 0;              // number of the current answer stream
  let asking = null;           // its AbortController
  let activeAsk = null;        // {question, round, reply, text, answer, slot, actions, stopTag}
  let pending = null;          // the round element of a question not yet answered (or failed)
  let queued = null;           // a question waiting for the running analysis to end
  let followScroll = true;

  const isNearBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight <= 48;
  body.addEventListener('scroll', () => { followScroll = isNearBottom(); }, {passive: true});
  const scrollChatToBottom = (force = false) => {
    if (force) followScroll = true;
    if (!followScroll) return;
    body.scrollTop = body.scrollHeight;
  };

  const syncFieldSize = () => {
    fieldWrap.dataset.replicatedValue = input.value;
  };

  const syncSendButton = () => {
    const busy = Boolean(asking || queued !== null);
    if (busy) {
      send.dataset.mode = 'stop';
      send.disabled = false;
      send.setAttribute('aria-label', '停止生成');
    } else {
      send.dataset.mode = 'send';
      send.disabled = !input.value.trim();
      send.setAttribute('aria-label', '发送');
    }
  };
  syncSendButton();

  function neighborSentenceId(delta) {
    if (!state) return null;
    const ids = orderedSentenceIds(marker);
    const idx = ids.indexOf(state.sentenceId);
    if (idx < 0) return null;
    const nextIdx = idx + delta;
    return nextIdx >= 0 && nextIdx < ids.length ? ids[nextIdx] : null;
  }

  function syncNavButtons() {
    const prevId = neighborSentenceId(-1);
    const nextId = neighborSentenceId(1);
    const hasNav = prevId !== null || nextId !== null;
    nav.hidden = !hasNav;
    prevButton.disabled = prevId === null;
    nextButton.disabled = nextId === null;
  }
  syncNavButtons();

  function stepSentence(delta) {
    const targetId = neighborSentenceId(delta);
    if (targetId === null) return;
    document.dispatchEvent(new CustomEvent('jlpt:select-sentence', {detail: {sentenceId: targetId}}));
  }

  prevButton.addEventListener('click', () => stepSentence(-1));
  nextButton.addEventListener('click', () => stepSentence(1));

  input.addEventListener('input', () => {
    syncFieldSize();
    syncSendButton();
  });

  // IME-safe Enter-to-submit on desktop/hardware keyboards; touch devices keep newline + Send button.
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || COARSE.matches) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submitQuestion();
  });

  send.addEventListener('click', () => {
    if (send.dataset.mode === 'stop') stopByUser();
    else submitQuestion();
  });

  const layout = (forceOpen = null) => {
    const open = forceOpen !== null ? forceOpen : (!root.hidden && !root.hasAttribute?.('data-closing'));
    layer.classList.toggle('panel-open', open);
    layer.classList.toggle('panel-wide', open && WIDE.matches);
    layer.classList.toggle('panel-full', open && root.classList.contains('is-full'));
    // While the sheet is open the page gets room below its end (main.mjs PAGE_CSS), so the last
    // sentences can still be scrolled above the sheet.
    if (open && !WIDE.matches) document.documentElement.dataset.jlptPanel = 'sheet';
    else delete document.documentElement.dataset.jlptPanel;
  };

  // What every request about the current sentence carries.
  function selectionBody() {
    const {sentenceId} = state;
    const sentence = marker.sentence(sentenceId);
    const tokens = sentence.tokens.map(token => token.s);
    const body = {paragraph: paragraphFor(sentence.paragraph, tokens.join('')), tokens, start: null, end: null};
    const ctx = articleContextFor(marker, sentence);
    if (ctx) {
      body.paragraphs = ctx.paragraphs;
      body.paragraph_index = ctx.paragraph_index;
    }
    return body;
  }

  // ---- Analysis ----
  function originalBlock(sentence) {
    const block = section('news-panel-original', '原文');
    const text = node('p', 'news-panel-sentence', sentence.tokens.map(token => token.s).join(''));
    text.lang = 'ja';
    block.append(text);
    return block;
  }

  function announceGrammar(message) {
    grammarLive.textContent = '';
    grammarLive.textContent = message;
  }

  function grammarItem(data, run, kanzenMap, extraMap, getSentenceCtx) {
    const item = node('li', 'news-grammar-item');
    const kanzen = data.source === 'kanzen' && data.kanzen && data.kanzen.key ? data.kanzen : null;
    const extra = !kanzen && data.extra && data.extra.key ? data.extra : null;
    if (kanzen) item.dataset.kanzen = kanzen.key;
    if (extra) item.dataset.extraGrammar = extra.key;
    const line = node('div', 'news-grammar-line');
    const row = node('button', 'news-grammar-row');
    row.type = 'button';
    row.setAttribute('aria-expanded', 'false');
    const formText = node('span', 'news-grammar-form', data.form || '');
    formText.lang = 'ja';
    const levelEl = node('span', kanzen ? 'news-grammar-level is-kanzen' : 'news-grammar-level', data.level || '');
    if (kanzen) levelEl.title = `新完全掌握 ${kanzen.level} · ${kanzen.code}`;
    row.append(formText, levelEl, node('span', 'news-grammar-brief', data.brief || ''));
    line.append(row);

    const detail = node('div', 'news-grammar-detail');
    detail.hidden = true;
    if (kanzen && kanzen.heading) detail.append(node('p', 'news-grammar-source', `新完全掌握 ${kanzen.level} · ${kanzen.heading}`));
    if (data.connection) detail.append(node('p', '', `接续：${data.connection}`));
    if (data.usage) detail.append(node('p', '', `本句用法：${data.usage}`));
    if (data.confusable) detail.append(node('p', '', `易混淆：${data.confusable}`));
    row.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      row.setAttribute('aria-expanded', String(!detail.hidden));
    });

    if (kanzen && kanzen.sync_configured) {
      const actions = node('span', 'news-grammar-actions');
      const errSlot = node('div', 'news-grammar-sync-err');
      errSlot.hidden = true;
      const gState = {
        key: kanzen.key,
        count: typeof kanzen.forget_count === 'number' ? kanzen.forget_count : 0,
        busy: false,
        undo: null,
        error: null,
      };
      const isLive = () => run === analysisRun && state !== null;

      const renderActions = () => {
        if (gState.undo) {
          const badge = node('span', 'news-grammar-forgotten', `已忘 ✕${gState.count}`);
          const undoBtn = node('button', 'news-grammar-undo', gState.busy ? '…' : '撤销');
          undoBtn.type = 'button';
          undoBtn.disabled = gState.busy;
          undoBtn.setAttribute('aria-label', `撤销 ${data.form || kanzen.key} 遗忘标记`);
          undoBtn.addEventListener('click', commitUndo);
          actions.replaceChildren(badge, undoBtn);
        } else {
          const label = gState.busy ? '…' : (gState.count > 0 ? `忘了 ${gState.count}` : '忘了');
          const btn = node('button', gState.count > 0 ? 'news-grammar-forget has-count' : 'news-grammar-forget', label);
          btn.type = 'button';
          btn.disabled = gState.busy;
          btn.setAttribute('aria-label', `标记 ${data.form || kanzen.key} 忘了`);
          btn.addEventListener('click', commitForget);
          actions.replaceChildren(btn);
        }
        if (gState.error) {
          errSlot.hidden = false;
          errSlot.replaceChildren(errorLine(gState.error, () => (gState.undo ? commitUndo() : commitForget())));
        } else {
          errSlot.hidden = true;
          errSlot.replaceChildren();
        }
      };

      async function commitForget() {
        if (!isLive() || gState.busy) return;
        gState.busy = true;
        gState.error = null;
        renderActions();
        try {
          const res = await postJSON('/api/news/grammar/forget', {key: gState.key, tz_offset_min: clientTzOffsetMin()});
          if (!isLive()) return;
          gState.count = typeof res?.state?.forget_count === 'number' ? res.state.forget_count : (gState.count + 1);
          gState.undo = res?.undo || null;
          announceGrammar(`已标记 ${data.form || gState.key} 忘了，累计 ${gState.count} 次`);
        } catch (error) {
          if (!isLive()) return;
          gState.error = grammarFailureInfo(error, '/api/news/grammar/forget');
          announceGrammar(`标记忘了失败：${gState.error.reason}`);
        } finally {
          if (isLive()) {
            gState.busy = false;
            renderActions();
          }
        }
      }

      async function commitUndo() {
        if (!isLive() || gState.busy || !gState.undo) return;
        gState.busy = true;
        gState.error = null;
        renderActions();
        try {
          const res = await postJSON('/api/news/grammar/undo', gState.undo);
          if (!isLive()) return;
          gState.count = typeof res?.state?.forget_count === 'number' ? res.state.forget_count : Math.max(0, gState.count - 1);
          gState.undo = null;
          announceGrammar(`已撤销 ${data.form || gState.key} 的遗忘标记`);
        } catch (error) {
          if (!isLive()) return;
          gState.error = grammarFailureInfo(error, '/api/news/grammar/undo');
          announceGrammar(`撤销失败：${gState.error.reason}`);
        } finally {
          if (isLive()) {
            gState.busy = false;
            renderActions();
          }
        }
      }

      renderActions();
      line.append(actions);
      item.append(line, errSlot, detail);
      if (kanzenMap) {
        if (!kanzenMap.has(kanzen.key)) kanzenMap.set(kanzen.key, []);
        kanzenMap.get(kanzen.key).push(st => {
          if (gState.busy || gState.undo) return;
          if (typeof st?.forget_count === 'number') {
            gState.count = st.forget_count;
            renderActions();
          }
        });
      }
      return item;
    }

    if (extra && extra.sync_configured) {
      const actions = node('span', 'news-grammar-actions');
      const errSlot = node('div', 'news-grammar-sync-err');
      errSlot.hidden = true;
      const eState = {
        key: extra.key,
        saved: Boolean(extra.saved),
        hasSentence: Boolean(extra.has_sentence),
        exampleCount: typeof extra.example_count === 'number' ? extra.example_count : 0,
        busy: false,
        undo: null,
        error: null,
      };
      const isLive = () => run === analysisRun && state !== null;

      const renderActions = () => {
        if (eState.undo) {
          const badgeText = eState.undo.action === 'remove_example' ? '已加例句' : '已保存';
          const badge = node('span', 'news-grammar-saved', badgeText);
          const undoBtn = node('button', 'news-grammar-undo', eState.busy ? '…' : '撤销');
          undoBtn.type = 'button';
          undoBtn.disabled = eState.busy;
          undoBtn.setAttribute('aria-label', `撤销保存 ${data.form || extra.key}`);
          undoBtn.addEventListener('click', commitExtraUndo);
          actions.replaceChildren(badge, undoBtn);
        } else if (eState.saved && eState.hasSentence) {
          const badge = node('span', 'news-grammar-saved', '已保存');
          actions.replaceChildren(badge);
        } else if (eState.saved && !eState.hasSentence) {
          const badge = node('span', 'news-grammar-saved-subtle', '已保存');
          const btn = node('button', 'news-grammar-save is-append', eState.busy ? '…' : '+加例句');
          btn.type = 'button';
          btn.disabled = eState.busy;
          btn.setAttribute('aria-label', `为 ${data.form || extra.key} 追加本句例句`);
          btn.addEventListener('click', commitExtraSave);
          actions.replaceChildren(badge, btn);
        } else {
          const btn = node('button', 'news-grammar-save', eState.busy ? '…' : '保存');
          btn.type = 'button';
          btn.disabled = eState.busy;
          btn.setAttribute('aria-label', `保存拓展语法 ${data.form || extra.key}`);
          btn.addEventListener('click', commitExtraSave);
          actions.replaceChildren(btn);
        }
        if (eState.error) {
          errSlot.hidden = false;
          errSlot.replaceChildren(errorLine(eState.error, () => (eState.undo ? commitExtraUndo() : commitExtraSave())));
        } else {
          errSlot.hidden = true;
          errSlot.replaceChildren();
        }
      };

      async function commitExtraSave() {
        if (!isLive() || eState.busy) return;
        const ctx = getSentenceCtx ? getSentenceCtx() : {sentence: '', translation: ''};
        if (!ctx.sentence) return;
        eState.busy = true;
        eState.error = null;
        renderActions();
        try {
          const res = await postJSON('/api/news/grammar/extra/save', {
            form: data.form || '',
            level: data.level || '',
            brief: data.brief || '',
            connection: data.connection || '',
            sentence: ctx.sentence,
            translation: ctx.translation || '',
            tz_offset_min: clientTzOffsetMin(),
          });
          if (!isLive()) return;
          if (res?.state) {
            eState.saved = Boolean(res.state.saved);
            eState.hasSentence = Boolean(res.state.has_sentence);
            eState.exampleCount = typeof res.state.example_count === 'number' ? res.state.example_count : eState.exampleCount;
          } else {
            eState.saved = true;
            eState.hasSentence = true;
          }
          eState.undo = res?.undo || null;
          announceGrammar(
            res?.action === 'append_example'
              ? `已为 ${data.form || eState.key} 追加本句例句`
              : `已保存拓展语法 ${data.form || eState.key}`
          );
        } catch (error) {
          if (!isLive()) return;
          eState.error = grammarFailureInfo(error, '/api/news/grammar/extra/save');
          announceGrammar(`保存拓展语法失败：${eState.error.reason}`);
        } finally {
          if (isLive()) {
            eState.busy = false;
            renderActions();
          }
        }
      }

      async function commitExtraUndo() {
        if (!isLive() || eState.busy || !eState.undo) return;
        eState.busy = true;
        eState.error = null;
        renderActions();
        try {
          const res = await postJSON('/api/news/grammar/extra/undo', eState.undo);
          if (!isLive()) return;
          if (res?.state) {
            eState.saved = Boolean(res.state.saved);
            eState.hasSentence = Boolean(res.state.has_sentence);
            eState.exampleCount = typeof res.state.example_count === 'number' ? res.state.example_count : 0;
          } else {
            eState.saved = eState.undo.action === 'remove_example';
            eState.hasSentence = false;
          }
          eState.undo = null;
          announceGrammar(`已撤销 ${data.form || eState.key} 的保存`);
        } catch (error) {
          if (!isLive()) return;
          eState.error = grammarFailureInfo(error, '/api/news/grammar/extra/undo');
          announceGrammar(`撤销保存失败：${eState.error.reason}`);
        } finally {
          if (isLive()) {
            eState.busy = false;
            renderActions();
          }
        }
      }

      renderActions();
      line.append(actions);
      item.append(line, errSlot, detail);
      if (extraMap) {
        if (!extraMap.has(extra.key)) extraMap.set(extra.key, []);
        extraMap.get(extra.key).push(st => {
          if (eState.busy || eState.undo || !st) return;
          eState.saved = Boolean(st.saved);
          eState.hasSentence = Boolean(st.has_sentence);
          if (typeof st.example_count === 'number') eState.exampleCount = st.example_count;
          renderActions();
        });
      }
      return item;
    }

    item.append(line, detail);
    return item;
  }

  function setAnalysis(value) {
    if (state) state.analysis = value;
    if (value) root.dataset.analysis = value;
    else delete root.dataset.analysis;
  }

  function createBreakdownView(sentenceText) {
    const breakdown = section('news-panel-breakdown', '句式拆解');
    breakdown.hidden = true;
    const skeletonBox = node('div', 'news-skeleton');
    skeletonBox.hidden = true;
    const lineEl = node('p', 'news-ul-sentence');
    lineEl.lang = 'ja';
    lineEl.hidden = true;
    const noteList = node('ol', 'news-ul-notes');
    noteList.setAttribute('role', 'list');
    breakdown.append(skeletonBox, lineEl, noteList);

    const rawChunks = [];
    const spanMap = new Map();
    const noteMap = new Map();
    let activeId = null;

    function syncActive() {
      for (const [id, spanEl] of spanMap) {
        const isActive = activeId === id;
        spanEl.classList.toggle('is-active', isActive);
        spanEl.setAttribute('aria-pressed', String(isActive));
      }
      for (const [id, {li, row}] of noteMap) {
        const isActive = activeId === id;
        li.classList.toggle('is-active', isActive);
        if (row.tagName === 'BUTTON') row.setAttribute('aria-pressed', String(isActive));
      }
    }

    function toggleActive(id) {
      activeId = activeId === id ? null : id;
      syncActive();
    }

    function render() {
      const {items, spans, hasInline} = alignBreakdownChunks(sentenceText, rawChunks);
      if (activeId !== null && !items.some(i => i.id === activeId)) activeId = null;
      spanMap.clear();
      noteMap.clear();

      if (hasInline) {
        const nodes = [];
        let pos = 0;
        for (const item of spans) {
          if (item.start > pos) nodes.push(sentenceText.slice(pos, item.start));
          const spanEl = node('span', 'news-ul-span');
          spanEl.dataset.color = String(item.color);
          spanEl.dataset.chunkId = String(item.id);
          spanEl.setAttribute('role', 'button');
          spanEl.setAttribute('tabindex', '0');
          spanEl.setAttribute('aria-pressed', 'false');
          spanEl.addEventListener('click', () => toggleActive(item.id));
          spanEl.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              toggleActive(item.id);
            } else if (event.key === ' ') {
              event.preventDefault();
            }
          });
          spanEl.addEventListener('keyup', event => {
            if (event.key === ' ') toggleActive(item.id);
          });
          const badge = node('span', 'news-ul-num', String(item.num));
          badge.setAttribute('aria-hidden', 'true');
          spanEl.append(badge, sentenceText.slice(item.start, item.end));
          spanMap.set(item.id, spanEl);
          nodes.push(spanEl);
          pos = item.end;
        }
        if (pos < sentenceText.length) nodes.push(sentenceText.slice(pos));
        lineEl.replaceChildren(...nodes);
        lineEl.hidden = false;
      } else {
        lineEl.replaceChildren();
        lineEl.hidden = true;
      }

      const rows = items.map(item => {
        const li = node('li', 'news-ul-note-item');
        li.dataset.color = String(item.color);
        const row = node(item.matched ? 'button' : 'div', item.matched ? 'news-ul-note-row' : 'news-ul-note-row is-static');
        if (item.matched) {
          row.type = 'button';
          row.setAttribute('aria-pressed', 'false');
          row.addEventListener('click', () => toggleActive(item.id));
        }
        const badge = node('span', 'news-ul-num', String(item.num));
        row.append(badge);
        const content = node('div', 'news-ul-note-content');
        const head = node('div', 'news-ul-note-head');
        if (item.role) head.append(node('span', 'news-ul-note-role', item.role));
        if (!item.matched && item.phrase) {
          const phraseEl = node('span', 'news-ul-note-phrase', item.phrase);
          phraseEl.lang = 'ja';
          head.append(phraseEl);
        }
        if (head.children.length) content.append(head);
        if (item.note) content.append(node('p', 'news-ul-note-text', item.note));
        row.append(content);
        li.append(row);
        noteMap.set(item.id, {li, row});
        return li;
      });
      noteList.replaceChildren(...rows);
      syncActive();
      if (items.length) breakdown.hidden = false;
    }

    return {
      block: breakdown,
      setSkeleton(data) {
        const jp = (data.jp || '').trim();
        const zh = (data.zh || '').trim();
        if (!jp && !zh) return;
        skeletonBox.replaceChildren();
        skeletonBox.append(node('span', 'news-skeleton-tag', '主干'));
        const content = node('div', 'news-skeleton-body');
        if (jp) {
          const jpEl = node('span', 'news-skeleton-jp', jp);
          jpEl.lang = 'ja';
          content.append(jpEl);
        }
        if (zh) content.append(node('span', 'news-skeleton-zh', zh));
        skeletonBox.append(content);
        skeletonBox.hidden = false;
        breakdown.hidden = false;
      },
      addChunk(data) {
        if (!data.phrase && !data.role && !data.note) return;
        rawChunks.push(data);
        render();
      },
    };
  }

  function analyze() {
    analyzing?.abort();
    grammarSyncAbort?.abort();
    grammarSyncAbort = null;
    stopAsking();
    const run = ++analysisRun;
    const controller = analyzing = new AbortController();
    const current = () => run === analysisRun && !controller.signal.aborted;
    const kanzenMap = new Map();
    const extraMap = new Map();
    const {sentenceId} = state;
    state.analysisText = '';
    setAnalysis('running');

    const sentence = marker.sentence(sentenceId);
    const currentSentenceText = sentence.tokens.map(token => token.s).join('');
    let currentTranslationText = '';
    const getSentenceCtx = () => ({sentence: currentSentenceText, translation: currentTranslationText});
    const translation = section('news-panel-translation', '译文');
    translation.hidden = true;
    const breakdown = createBreakdownView(currentSentenceText);
    const grammar = section('news-panel-grammar', '核心语法');
    grammar.hidden = true;
    const list = node('ul', 'news-grammar');
    grammar.append(list);
    const extra = section('news-panel-extra', '其他内容');
    extra.hidden = true;
    const status = node('div', 'news-panel-status');
    const progress = progressLine('正在发送…');
    status.append(progress);
    body.replaceChildren(originalBlock(sentence), translation, breakdown.block, grammar, extra, status, chat);
    body.scrollTop = 0;

    const handlers = {
      progress(data) { progress.textContent = data.text; },
      translation(data) {
        currentTranslationText = (data.text || '').trim();
        translation.querySelector('.news-translation')?.remove();
        translation.append(node('p', 'news-translation', data.text || ''));
        translation.hidden = false;
      },
      skeleton(data) {
        breakdown.setSkeleton(data);
      },
      chunk(data) {
        breakdown.addChunk(data);
      },
      grammar(data) {
        // Keep at most 1 core grammar item.
        if (list.children.length >= 1) return;
        list.append(grammarItem(data, run, kanzenMap, extraMap, getSentenceCtx));
        grammar.hidden = false;
      },
      extra(data) {
        extra.querySelector('.news-extra-text')?.remove();
        extra.append(node('p', 'news-extra-text', data.text || ''));
        extra.hidden = false;
      },
      done(data) {
        state.analysisText = typeof data.analysis_text === 'string' ? data.analysis_text : '';
        status.replaceChildren();
        setAnalysis('done');
        analyzing = null;
        if (kanzenMap.size > 0 || extraMap.size > 0) {
          const syncCtrl = grammarSyncAbort = new AbortController();
          if (kanzenMap.size > 0) {
            postJSON('/api/news/grammar/states', {keys: [...kanzenMap.keys()]}, {signal: syncCtrl.signal})
              .then(res => {
                if (syncCtrl.signal.aborted || run !== analysisRun || !res?.configured) return;
                const statesObj = res.states || {};
                for (const [k, updaters] of kanzenMap.entries()) {
                  for (const update of updaters) update(statesObj[k]);
                }
              })
              .catch(() => {});
          }
          if (extraMap.size > 0) {
            const queryItems = [...extraMap.keys()].map(k => ({key: k, sentence: currentSentenceText}));
            postJSON('/api/news/grammar/extra/states', {items: queryItems}, {signal: syncCtrl.signal})
              .then(res => {
                if (syncCtrl.signal.aborted || run !== analysisRun || !res?.configured) return;
                const statesObj = res.states || {};
                for (const [k, updaters] of extraMap.entries()) {
                  for (const update of updaters) update(statesObj[k]);
                }
              })
              .catch(() => {});
          }
        }
        sendQueued();
      },
      error(data) {
        status.replaceChildren(errorLine(data, retryAnalysis));
        setAnalysis('failed');
        analyzing = null;
        sendQueued();
      },
    };
    streamSSE('/api/news/analyze', selectionBody(), {
      signal: controller.signal,
      onEvent(name, data) {
        if (current()) handlers[name]?.(data);
      },
    }).catch(error => {
      if (current()) handlers.error(scriptBug(error, '/api/news/analyze'));
    });
  }

  function retryAnalysis() {
    if (state && marker.sentence(state.sentenceId)) analyze();
  }

  // ---- Questions (Gemini-style conversation) ----
  function renderChat() {
    chatList.replaceChildren(...state.history.map(({q, a, stopped}) => {
      const {round, stopTag} = roundNode(q, a);
      if (stopped) stopTag.hidden = false;
      return round;
    }));
    chat.hidden = !state.history.length;
  }

  function stopAsking() {
    asking?.abort();
    asking = null;
    activeAsk = null;
    queued = null;
    askRun++;
    pending?.remove();
    pending = null;
    if (state) chat.hidden = !state.history.length;
    syncSendButton();
  }

  // User tapped the Stop button while queued or streaming.
  function stopByUser() {
    if (queued !== null) {
      const unsent = queued;
      stopAsking();
      if (!input.value.trim()) {
        input.value = unsent;
        syncFieldSize();
        syncSendButton();
      }
      return;
    }
    if (!asking || !activeAsk) return;
    const snap = activeAsk;
    asking.abort();
    asking = null;
    activeAsk = null;
    askRun++;
    if (snap.reply.trim()) {
      state.history.push({q: snap.question, a: snap.reply, stopped: true});
      snap.round.classList.remove('is-pending', 'is-streaming');
      snap.slot.remove();
      snap.actions.hidden = false;
      snap.stopTag.hidden = false;
      pending = null;
    } else {
      pending?.remove();
      pending = null;
      if (state) chat.hidden = !state.history.length;
      if (!input.value.trim()) {
        input.value = snap.question;
        syncFieldSize();
      }
    }
    syncSendButton();
  }

  // Shows the question at once; it is sent when the running analysis ends (sendQueued).
  function queue(question) {
    stopAsking();
    const {round, content} = roundNode(question);
    round.classList.add('is-pending');
    const slot = node('div', 'news-chat-slot');
    slot.append(progressLine('分析完成后发送…'));
    content.append(slot);
    pending = round;
    queued = question;
    chatList.append(round);
    chat.hidden = false;
    syncSendButton();
    scrollChatToBottom(true);
  }

  function sendQueued() {
    if (queued !== null && state) ask(queued);
  }

  function ask(question) {
    stopAsking(); // also drops a failed round still on screen: what is shown is what the model is sent
    if (!marker.sentence(state.sentenceId)) return;
    const run = askRun;
    const controller = asking = new AbortController();
    const live = () => run === askRun && !controller.signal.aborted;
    const analysis = cut(state.analysisText, MAX_ANALYSIS);
    const history = state.history.slice(-MAX_ROUNDS).map(({q, a}) => ({q: cut(q, MAX_HISTORY_TEXT), a: cut(a, MAX_HISTORY_TEXT)}));
    const {round, content, answer, text, actions, stopTag} = roundNode(question);
    round.classList.add('is-pending');
    const slot = node('div', 'news-chat-slot');
    const progress = progressLine('正在发送…');
    slot.append(progress);
    content.append(slot);
    pending = round;
    const currentAsk = activeAsk = {question, round, reply: '', text, answer, slot, actions, stopTag};
    chatList.append(round);
    chat.hidden = false;
    syncSendButton();
    scrollChatToBottom(true);
    const finish = () => {
      asking = null;
      if (activeAsk === currentAsk) activeAsk = null;
      syncSendButton();
    };
    const handlers = {
      progress(data) { progress.textContent = data.text; },
      delta(data) {
        currentAsk.reply += data.text || '';
        if (currentAsk.reply) {
          answer.hidden = false;
          round.classList.add('is-streaming');
          text.textContent = currentAsk.reply;
          progress.remove();
          scrollChatToBottom(false);
        }
      },
      done() {
        state.history.push({q: question, a: currentAsk.reply});
        round.classList.remove('is-pending', 'is-streaming');
        slot.remove();
        actions.hidden = !currentAsk.reply.trim();
        pending = null;
        finish();
        scrollChatToBottom(false);
      },
      error(data) {
        round.classList.remove('is-streaming');
        round.classList.add('is-error');
        if (!currentAsk.reply) answer.hidden = true;
        slot.replaceChildren(errorLine(data, () => { if (state && pending === round) ask(question); }));
        finish();
        scrollChatToBottom(false);
      },
    };
    streamSSE('/api/news/ask', {...selectionBody(), analysis, history, question}, {
      signal: controller.signal,
      onEvent(name, data) {
        if (live()) handlers[name]?.(data);
      },
    }).catch(error => {
      if (live()) handlers.error(scriptBug(error, '/api/news/ask'));
    });
  }

  function submitQuestion() {
    const question = input.value.trim();
    if (!state || !question || asking || queued !== null) return;
    input.value = '';
    syncFieldSize();
    if (state.analysis === 'running') queue(question);
    else ask(question);
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    submitQuestion();
  });

  // ---- Opening and closing ----
  function select(sentenceId) {
    const sentence = marker.sentence(sentenceId);
    if (!sentence) return;
    const same = state && state.sentenceId === sentenceId;
    if (same && state.analysis !== 'failed') return show(false);
    stopAsking();
    state = {sentenceId, analysisText: '', analysis: null, history: []};
    renderChat();
    syncNavButtons();
    show(true);
    analyze();
  }

  function show(switched) {
    const opening = root.hidden || root.hasAttribute?.('data-closing');
    if (opening) onOpen?.();
    showAnimated(root);
    layout(true);
    if (opening || switched) reveal();
  }

  // Keeps the selected sentence visible (above the bottom sheet on mobile, or inside the viewport
  // on wide landscape) when opening the panel or stepping to prev/next sentence.
  function reveal() {
    if (!state) return;
    const pieces = marker.sentence(state.sentenceId)?.spans?.flat().filter(span => span.isConnected) || [];
    const rects = pieces.flatMap(span => [...span.getClientRects()]);
    if (!rects.length) return;
    const top = Math.min(...rects.map(rect => rect.top));
    const bottom = Math.max(...rects.map(rect => rect.bottom));
    const limit = WIDE.matches ? window.innerHeight - 16 : root.getBoundingClientRect().top - 16;
    let delta = 0;
    if (bottom > limit) delta = bottom - limit;
    if (top - delta < 16) delta = top - 16;
    if (delta) {
      window.scrollBy({top: delta, left: 0, behavior: REDUCED.matches ? 'auto' : 'smooth'});
    }
  }

  function closePanel({immediate = false} = {}) {
    analysisRun++;
    analyzing?.abort();
    analyzing = null;
    grammarSyncAbort?.abort();
    grammarSyncAbort = null;
    stopAsking();
    state = null;
    setAnalysis(null);
    syncNavButtons();
    body.replaceChildren();
    chatList.replaceChildren();
    chat.hidden = true;
    input.value = '';
    syncFieldSize();
    syncSendButton();
    root.classList.remove('is-full', 'is-dragging');
    root.style.removeProperty('--sheet-height');
    layer.classList.remove('panel-dragging');
    hideAnimated(root, {immediate});
    layout(false);
    clearSelection();
  }

  closeButton.addEventListener('click', () => closePanel());
  document.addEventListener('jlpt:select-sentence', event => select(event.detail?.sentenceId));

  // ---- Bottom sheet: drag the handle up to full screen, down to half height or closed ----
  bindSheetDrag(root, handle, layer, {wide: WIDE, onClose: closePanel, onLayout: layout});
  WIDE.addEventListener?.('change', () => {
    if (root.hidden) return;
    root.classList.remove('is-full');
    layout();
  });

  return {close: closePanel};
}
