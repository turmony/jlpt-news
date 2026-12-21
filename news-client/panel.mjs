// The analysis panel on the news page: what a sentence (or a part of it) means, then a Gemini-style
// conversation about it. It lives in the <jlpt-news> shadow root's layer and listens to reader.mjs's
// events on document:
//   jlpt:select-sentence {sentenceId}            analyse the whole sentence
//   jlpt:select-part {sentenceId, start, end}    analyse that part (the word card may name another sentence)
//
// State: {sentenceId, start, end, analysisText, analysis, history: [{q, a}]}. start/end are null for the
// whole sentence; analysisText is the last done.analysis_text of the current selection, sent back with
// every question; analysis is 'running' | 'done' | 'failed'.
//   another sentence            -> history cleared, new analysis
//   another part, same sentence -> new analysis, history kept
//   close (button, drag down)   -> everything cleared, streams aborted, the reader's selection removed
// Every new analysis aborts the analysis and the answer in progress; a new question aborts the previous
// answer. The sentence and the analysis always go with a question: one asked while the analysis is still
// running waits on screen and is sent when the analysis ends (with its analysis_text, or with none if
// it failed). Each stream also carries its own number and draws nothing once it is not the current one.
// The sentence goes to the server as its paragraph text and its words (Marker.sentence).
//
// Layout (ui.css): a column floating over the right 35% of wide landscape screens, otherwise a bottom
// sheet whose handle drags it up to full screen or down to close. The layer gets panel-open / panel-wide
// / panel-full / panel-dragging so the dock can keep out of the way.
import {clientInfo, errorLine, NewsFailure, postJSON, progressLine, streamSSE} from './api.mjs';
import {articleContextFor, paragraphFor} from './preanalyze.mjs';
import {clearSelection} from './reader.mjs';

export const MAX_ROUNDS = 6;
// The server's limits (server/news.py): longer texts are cut here, so one long answer cannot get every
// later question rejected, and a very long paragraph is sent as the stretch around the sentence.
const MAX_HISTORY_TEXT = 4000;
const MAX_ANALYSIS = 20000;
const WIDE = matchMedia('(min-width: 900px) and (orientation: landscape)');
const COARSE = matchMedia('(pointer: coarse)');
const OPEN_PX = 60;  // upward drag on the handle that opens the sheet to full screen
const CLOSE_PX = 80; // downward drag that closes it (or, from full screen, returns it to half height)
const SVG_NS = 'http://www.w3.org/2000/svg';

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function svg(className, viewBox, build) {
  const el = document.createElementNS(SVG_NS, 'svg');
  if (className) el.setAttribute('class', className);
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('focusable', 'false');
  build(el);
  return el;
}

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

let sparkleSeq = 0;
function sparkleIcon() {
  const gid = `jlpt-sp-${++sparkleSeq}`;
  return svg('news-chat-sparkle', '0 0 24 24', root => {
    const defs = svgEl('defs', {});
    const grad = svgEl('linearGradient', {id: gid, x1: '0%', y1: '0%', x2: '100%', y2: '100%'});
    grad.append(
      svgEl('stop', {offset: '0%', 'stop-color': 'var(--chat-sparkle-1)'}),
      svgEl('stop', {offset: '100%', 'stop-color': 'var(--chat-sparkle-2)'}),
    );
    defs.append(grad);
    root.append(
      defs,
      svgEl('path', {
        d: 'M12 2C12.8 7.5 16.5 11.2 22 12C16.5 12.8 12.8 16.5 12 22C11.2 16.5 7.5 12.8 2 12C7.5 11.2 11.2 7.5 12 2Z',
        fill: `url(#${gid})`,
      }),
    );
  });
}

function sendIcon() {
  return svg('news-icon-send', '0 0 24 24', root => {
    root.append(svgEl('path', {
      d: 'M12 19V5M5 12l7-7 7 7',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2.2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
  });
}

function stopIcon() {
  return svg('news-icon-stop', '0 0 24 24', root => {
    root.append(svgEl('rect', {x: '6.5', y: '6.5', width: '11', height: '11', rx: '2.5', fill: 'currentColor'}));
  });
}

function copyIcon() {
  return svg('news-icon-copy', '0 0 24 24', root => {
    root.append(
      svgEl('rect', {
        x: '9', y: '9', width: '11', height: '11', rx: '2',
        fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8',
      }),
      svgEl('path', {
        d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
        fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round',
      }),
    );
  });
}

function checkIcon() {
  return svg('news-icon-check', '0 0 24 24', root => {
    root.append(svgEl('path', {
      d: 'M5 12.5l4.5 4.5L19 7.5',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2.1',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }));
  });
}

function legacyCopy(text) {
  const previousFocus = document.activeElement;
  const field = Object.assign(document.createElement('textarea'), {value: text});
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
    previousFocus?.focus?.({preventScroll: true});
  }
}

const copyTimers = new WeakMap();
let lastCopyMessage = '';

async function copyAnswer(button, tip, getText) {
  const text = (getText() || '').trim();
  if (!text) return;
  let ok = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      ok = true;
    } else {
      ok = legacyCopy(text);
    }
  } catch {
    try { ok = legacyCopy(text); } catch { ok = false; }
  }
  clearTimeout(copyTimers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? '已复制' : '复制失败';
  if (message === lastCopyMessage) message += '\u00A0';
  lastCopyMessage = message;
  tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => { tip.textContent = message; });
  copyTimers.set(button, setTimeout(() => {
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    tip.textContent = '';
  }, 1800));
}

function section(name, label) {
  const element = node('section', `news-panel-section ${name}`);
  if (label) element.append(node('h3', '', label));
  return element;
}

const cut = (text, limit) => text.length > limit ? text.slice(0, limit) : text;

function clientTzOffsetMin() {
  const offset = -new Date().getTimezoneOffset();
  return Number.isInteger(offset) ? offset : 480;
}

function grammarFailureInfo(error, path) {
  if (error instanceof NewsFailure) return error.info;
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

// A failure of the script's own code (streamSSE rejects when a handler throws).
function scriptBug(error, path) {
  console.error(error);
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

function particleItem(data) {
  const item = node('li', 'news-particle-item');
  const head = node('div', 'news-particle-head');
  const phraseEl = node('span', 'news-particle-phrase');
  phraseEl.lang = 'ja';
  const phrase = data.phrase || '';
  const mark = data.mark || '';
  if (phrase && mark) {
    const idx = phrase.lastIndexOf(mark);
    if (idx >= 0) {
      if (idx > 0) phraseEl.append(phrase.slice(0, idx));
      phraseEl.append(node('mark', 'news-particle-mark', mark));
      if (idx + mark.length < phrase.length) phraseEl.append(phrase.slice(idx + mark.length));
    } else {
      phraseEl.append(phrase, ' ', node('mark', 'news-particle-mark', mark));
    }
  } else if (mark) {
    phraseEl.append(node('mark', 'news-particle-mark', mark));
  } else {
    phraseEl.textContent = phrase;
  }
  head.append(phraseEl);
  if (data.role) head.append(node('span', 'news-particle-role', data.role));
  item.append(head);
  if (data.usage) item.append(node('p', 'news-particle-usage', data.usage));
  return item;
}

function voiceItem(data) {
  const item = node('li', 'news-voice-item');
  const head = node('div', 'news-voice-head');
  if (data.phrase) {
    const phraseEl = node('span', 'news-voice-phrase', data.phrase);
    phraseEl.lang = 'ja';
    head.append(phraseEl);
  }
  if (data.category) head.append(node('span', 'news-voice-cat', data.category));
  item.append(head);
  if (data.usage) item.append(node('p', 'news-voice-usage', data.usage));
  return item;
}

export function mountPanel(layer, marker) {
  // ---- Skeleton ----
  const root = node('div', 'news-panel');
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '句子分析');
  root.lang = 'zh-CN';
  const head = node('div', 'news-panel-head');
  const handle = node('div', 'news-panel-handle');
  handle.setAttribute('aria-hidden', 'true');
  const closeButton = node('button', 'news-panel-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭');
  head.append(handle, closeButton);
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
  let analysisRun = 0;   // number of the current analysis stream
  let analyzing = null;  // its AbortController
  let grammarSyncAbort = null; // AbortController for batch grammar state sync
  let askRun = 0;        // number of the current answer stream
  let asking = null;     // its AbortController
  let activeAsk = null;  // {question, round, reply, text, answer, slot, actions, stopTag}
  let pending = null;    // the round element of a question not yet answered (or failed)
  let queued = null;     // a question waiting for the running analysis to end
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

  const layout = () => {
    const open = !root.hidden;
    layer.classList.toggle('panel-open', open);
    layer.classList.toggle('panel-wide', open && WIDE.matches);
    layer.classList.toggle('panel-full', open && root.classList.contains('is-full'));
    // While the sheet is open the page gets room below its end (main.mjs PAGE_CSS), so the last
    // sentences can still be scrolled above the sheet.
    if (open && !WIDE.matches) document.documentElement.dataset.jlptPanel = 'sheet';
    else delete document.documentElement.dataset.jlptPanel;
  };

  // What every request about the current selection carries.
  function selectionBody() {
    const {sentenceId, start, end} = state;
    const sentence = marker.sentence(sentenceId);
    const tokens = sentence.tokens.map(token => token.s);
    const body = {paragraph: paragraphFor(sentence.paragraph, tokens.join('')), tokens, start, end};
    const ctx = articleContextFor(marker, sentence);
    if (ctx) {
      body.paragraphs = ctx.paragraphs;
      body.paragraph_index = ctx.paragraph_index;
    }
    return body;
  }

  // ---- Analysis ----
  function originalBlock(sentence, start, end) {
    const block = section('news-panel-original', '原文');
    const text = node('p', 'news-panel-sentence');
    text.lang = 'ja';
    const words = sentence.tokens.map(token => token.s);
    if (start == null) text.textContent = words.join('');
    else text.append(words.slice(0, start).join(''), node('mark', 'news-panel-part', words.slice(start, end + 1).join('')), words.slice(end + 1).join(''));
    block.append(text);
    return block;
  }

  function announceGrammar(message) {
    grammarLive.textContent = '';
    grammarLive.textContent = message;
  }

  function grammarItem(data, run, kanzenMap) {
    const item = node('li', 'news-grammar-item');
    item.dataset.related = String(Boolean(data.related));
    const kanzen = data.source === 'kanzen' && data.kanzen && data.kanzen.key ? data.kanzen : null;
    if (kanzen) item.dataset.kanzen = kanzen.key;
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

    item.append(line, detail);
    return item;
  }

  function setAnalysis(value) {
    if (state) state.analysis = value;
    if (value) root.dataset.analysis = value;
    else delete root.dataset.analysis;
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
    const {sentenceId, start, end} = state;
    state.analysisText = '';
    setAnalysis('running');

    const sentence = marker.sentence(sentenceId);
    const selection = start == null ? null : section('news-panel-selection');
    if (selection) selection.hidden = true;
    const translation = section('news-panel-translation', '译文');
    translation.hidden = true;
    const particles = section('news-panel-particles', '助词');
    particles.hidden = true;
    const particleList = node('ul', 'news-particles');
    particles.append(particleList);
    const voices = section('news-panel-voices', '语态');
    voices.hidden = true;
    const voiceList = node('ul', 'news-voices');
    voices.append(voiceList);
    const grammar = section('news-panel-grammar', '语法');
    grammar.hidden = true;
    const list = node('ul', 'news-grammar');
    grammar.append(list);
    const extra = section('news-panel-extra', '其他内容');
    extra.hidden = true;
    const status = node('div', 'news-panel-status');
    const progress = progressLine('正在发送…');
    status.append(progress);
    body.replaceChildren(...[originalBlock(sentence, start, end), selection, translation, particles, voices, grammar, extra, status, chat].filter(Boolean));

    const handlers = {
      progress(data) { progress.textContent = data.text; },
      selection(data) {
        if (!selection) return; // the template has no selection for a whole sentence
        const top = node('p', 'news-selection-head');
        const text = node('span', 'news-selection-text', sentence.tokens.slice(start, end + 1).map(token => token.s).join(''));
        const reading = node('span', 'news-selection-reading', data.reading || '');
        text.lang = reading.lang = 'ja';
        top.append(text, reading);
        selection.replaceChildren(top, node('p', 'news-selection-role', data.role || ''), node('p', 'news-selection-meaning', `本句中：${data.meaning || ''}`));
        selection.hidden = false;
      },
      translation(data) {
        translation.querySelector('.news-translation')?.remove();
        translation.append(node('p', 'news-translation', data.text || ''));
        translation.hidden = false;
      },
      particle(data) {
        particleList.append(particleItem(data));
        particles.hidden = false;
      },
      voice(data) {
        voiceList.append(voiceItem(data));
        voices.hidden = false;
      },
      grammar(data) {
        // Keep at most 1 core grammar item (prefer a related item if one arrives).
        if (list.children.length >= 1) {
          const existing = list.children[0];
          if (!data.related || existing?.dataset?.related === 'true') return;
          kanzenMap.clear();
          list.replaceChildren(grammarItem(data, run, kanzenMap));
          grammar.hidden = false;
          return;
        }
        list.append(grammarItem(data, run, kanzenMap));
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
        if (kanzenMap.size > 0) {
          const syncCtrl = grammarSyncAbort = new AbortController();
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
  function roundNode(question, initialAnswer = '') {
    const round = node('div', 'news-chat-round');
    const qRow = node('div', 'news-chat-q-row');
    qRow.append(node('div', 'news-chat-q', question));

    const replyWrap = node('div', 'news-chat-reply');
    const avatar = node('div', 'news-chat-avatar');
    avatar.append(sparkleIcon());
    const content = node('div', 'news-chat-body');
    const answer = node('div', 'news-chat-a');
    const text = node('span', 'news-chat-text', initialAnswer);
    answer.append(text);
    answer.hidden = !initialAnswer;

    const actions = node('div', 'news-chat-actions');
    const copyWrap = node('span', 'news-chat-copy-wrap');
    const copyBtn = node('button', 'news-chat-copy');
    copyBtn.type = 'button';
    copyBtn.setAttribute('aria-label', '复制回答');
    copyBtn.append(copyIcon(), checkIcon());
    const copyTip = node('span', 'news-chat-copy-tip');
    copyTip.setAttribute('role', 'status');
    copyBtn.addEventListener('click', () => copyAnswer(copyBtn, copyTip, () => text.textContent));
    copyWrap.append(copyBtn, copyTip);
    const stopTag = node('span', 'news-chat-stopped', '已停止生成');
    stopTag.hidden = true;
    actions.append(copyWrap, stopTag);
    actions.hidden = !initialAnswer;

    content.append(answer, actions);
    replyWrap.append(avatar, content);
    round.append(qRow, replyWrap);
    return {round, content, answer, text, actions, stopTag};
  }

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
  function select(sentenceId, start, end) {
    const sentence = marker.sentence(sentenceId);
    if (!sentence) return;
    if (start != null && !(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < sentence.tokens.length)) return;
    const same = state && state.sentenceId === sentenceId;
    if (same && state.start === start && state.end === end && state.analysis !== 'failed') return show();
    if (same) {
      state.start = start;
      state.end = end;
    } else {
      stopAsking();
      state = {sentenceId, start, end, analysisText: '', analysis: null, history: []};
      renderChat();
    }
    show();
    analyze();
  }

  function show() {
    const opening = root.hidden;
    root.hidden = false;
    layout();
    if (opening && !WIDE.matches) reveal();
  }

  // Scrolls just enough to keep the selected sentence above a freshly opened bottom sheet (its start
  // wins when the sentence is taller than the space left).
  function reveal() {
    const pieces = marker.sentence(state.sentenceId)?.spans.flat().filter(span => span.isConnected) || [];
    const rects = pieces.flatMap(span => [...span.getClientRects()]);
    if (!rects.length) return;
    const top = Math.min(...rects.map(rect => rect.top));
    const bottom = Math.max(...rects.map(rect => rect.bottom));
    const sheetTop = root.getBoundingClientRect().top;
    let delta = 0;
    if (bottom > sheetTop - 16) delta = bottom - (sheetTop - 16);
    if (top - delta < 8) delta = top - 8;
    if (delta) window.scrollBy(0, delta);
  }

  function closePanel() {
    analysisRun++;
    analyzing?.abort();
    analyzing = null;
    grammarSyncAbort?.abort();
    grammarSyncAbort = null;
    stopAsking();
    state = null;
    setAnalysis(null);
    body.replaceChildren();
    chatList.replaceChildren();
    chat.hidden = true;
    input.value = '';
    syncFieldSize();
    syncSendButton();
    root.hidden = true;
    root.classList.remove('is-full', 'is-dragging');
    root.style.removeProperty('--sheet-height');
    layer.classList.remove('panel-dragging');
    layout();
    clearSelection();
  }

  closeButton.addEventListener('click', closePanel);
  document.addEventListener('jlpt:select-sentence', event => select(event.detail?.sentenceId, null, null));
  document.addEventListener('jlpt:select-part', event => {
    const {sentenceId, start, end} = event.detail || {};
    if (Number.isInteger(start)) select(sentenceId, start, end);
  });

  // ---- Bottom sheet: drag the handle up to full screen, down to half height or closed ----
  let sheetDrag = null; // {pointerId, y, height, full}
  const dragging = on => {
    root.classList.toggle('is-dragging', on);
    layer.classList.toggle('panel-dragging', on);
  };

  handle.addEventListener('pointerdown', event => {
    if (WIDE.matches || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    sheetDrag = {pointerId: event.pointerId, y: event.clientY, height: root.getBoundingClientRect().height, full: root.classList.contains('is-full')};
    dragging(true);
  });
  document.addEventListener('pointermove', event => {
    if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
    event.preventDefault();
    const height = Math.max(0, Math.min(innerHeight, sheetDrag.height - (event.clientY - sheetDrag.y)));
    root.style.setProperty('--sheet-height', `${height}px`);
  });
  function endSheetDrag(event, cancelled) {
    if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
    const {y, height, full} = sheetDrag;
    sheetDrag = null;
    dragging(false);
    root.style.removeProperty('--sheet-height');
    if (cancelled) return;
    const moved = event.clientY - y;
    if (!full && moved <= -OPEN_PX) root.classList.add('is-full');
    else if (moved >= CLOSE_PX && (!full || height - moved < innerHeight * 0.35)) return closePanel();
    else if (full && moved >= CLOSE_PX) root.classList.remove('is-full');
    layout();
  }
  document.addEventListener('pointerup', event => endSheetDrag(event, false));
  document.addEventListener('pointercancel', event => endSheetDrag(event, true));
  WIDE.addEventListener?.('change', () => {
    root.classList.remove('is-full');
    layout();
  });

  return {close: closePanel};
}
