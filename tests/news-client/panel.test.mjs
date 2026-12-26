import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM + browser stubs installed BEFORE importing panel.mjs (which reads matchMedia at load).
let wideMatches = false;
let coarseMatches = false;
globalThis.matchMedia = query => ({
  get matches() { return query.includes('coarse') ? coarseMatches : wideMatches; },
  addEventListener() {},
});
globalThis.requestAnimationFrame = fn => fn();

const {configure} = await import('../../news-client/api.mjs');
const {mountPanel} = await import('../../news-client/panel.mjs');

class ClassList {
  constructor(el) { this.el = el; }
  _parts() { return this.el.className ? this.el.className.trim().split(/\s+/).filter(Boolean) : []; }
  _save(parts) { this.el.className = parts.join(' '); }
  contains(cls) { return this._parts().includes(cls); }
  add(...items) {
    const parts = this._parts();
    for (const item of items) if (!parts.includes(item)) parts.push(item);
    this._save(parts);
  }
  remove(...items) { this._save(this._parts().filter(p => !items.includes(p))); }
  toggle(cls, force) {
    const has = this.contains(cls);
    const next = force === undefined ? !has : Boolean(force);
    if (next && !has) this.add(cls);
    else if (!next && has) this.remove(cls);
    return next;
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = '';
    this.classList = new ClassList(this);
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = {removeProperty() {}, setProperty() {}};
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.lang = '';
    this.value = '';
    this._text = '';
    this.isConnected = true;
    this.offsetWidth = 100;
    this.scrollTop = 0;
    this.scrollHeight = 400;
    this.clientHeight = 300;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  setAttribute(k, v) {
    if (k === 'class') this.className = String(v);
    this.attrs.set(k, String(v));
  }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    const evt = {type: 'click', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
    this.dispatchEvent(evt);
    if (!evt.defaultPrevented && this.tagName === 'BUTTON' && this.type === 'submit') {
      let p = this.parentNode;
      while (p && p.tagName !== 'FORM') p = p.parentNode;
      if (p) p.requestSubmit();
    }
  }
  requestSubmit() {
    this.dispatchEvent({type: 'submit', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }});
  }
  append(...items) {
    for (const item of items) {
      if (item instanceof FakeNode) {
        item.parentNode = this;
        this.children.push(item);
      } else if (item !== undefined && item !== null) {
        this.children.push(String(item));
      }
    }
  }
  insertBefore(item, ref) {
    if (item instanceof FakeNode) item.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, item);
    else this.children.push(item);
  }
  replaceChildren(...items) {
    this.children = [];
    this._text = '';
    this.append(...items);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  querySelector(sel) {
    const cls = sel.match(/\.([a-z0-9_-]+)/i)?.[1];
    return this.find(n => (cls ? n.classList.contains(cls) : false));
  }
  getBoundingClientRect() { return {top: 400, bottom: 800, height: 400}; }
  findAll(pred, out = []) {
    for (const c of this.children) {
      if (c instanceof FakeNode) {
        if (pred(c)) out.push(c);
        c.findAll(pred, out);
      }
    }
    return out;
  }
  find(pred) { return this.findAll(pred)[0] || null; }
}

function makeSSEStream() {
  let ctrl;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(c) { ctrl = c; },
  });
  return {
    response(job = 'job-1') {
      return new Response(stream, {
        status: 200,
        headers: {'content-type': 'text/event-stream', 'X-News-Job': job},
      });
    },
    push(event, data, id) {
      const idLine = id !== undefined ? `id: ${id}\n` : '';
      ctrl.enqueue(encoder.encode(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    close() { try { ctrl.close(); } catch {} },
  };
}

const realFetch = globalThis.fetch;
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const docListeners = new Map();
let layer;
let panelApi;
let copied;

const SENTENCE = {
  id: 's1',
  paragraph: '台風は強い勢力で島に接近するおそれがあります。',
  tokens: [{s: '台風', t: true}, {s: 'は', t: true}, {s: '強い', t: true}, {s: '勢力', t: true}, {s: 'で', t: true}],
  spans: [],
};
const SENTENCE_2 = {
  id: 's2',
  paragraph: '早めの備えを呼びかけています。',
  tokens: [{s: '早め', t: true}, {s: 'の', t: true}, {s: '備え', t: true}],
  spans: [],
};

function setupDom() {
  wideMatches = false;
  coarseMatches = false;
  docListeners.clear();
  copied = [];
  layer = new FakeNode('div');
  globalThis.innerHeight = 800;
  globalThis.window = {innerHeight: 800, scrollBy() {}};
  globalThis.document = {
    documentElement: {dataset: {}},
    body: new FakeNode('body'),
    activeElement: null,
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) || []) fn(event);
      return true;
    },
    querySelectorAll: () => [],
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async writeText(text) { copied.push(text); },
      },
    },
  });
  configure({base: 'https://news.test'});
  const sentenceMap = new Map([['s1', SENTENCE], ['s2', SENTENCE_2]]);
  panelApi = mountPanel(layer, {
    sentences: sentenceMap,
    sentence: id => sentenceMap.get(id) || null,
  });
}

test.beforeEach(setupDom);
test.afterEach(() => {
  panelApi?.close();
  globalThis.fetch = realFetch;
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
  else delete globalThis.navigator;
  delete globalThis.document;
  delete globalThis.window;
});

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
const selectSentence = () => globalThis.document.dispatchEvent({type: 'jlpt:select-sentence', detail: {sentenceId: 's1'}});

function typeInput(input, value) {
  input.value = value;
  input.dispatchEvent({type: 'input', defaultPrevented: false, preventDefault() {}});
}

test('Gemini-style chat markup: clean bubbles without prefixes, sparkle icon, hidden answer until delta, and copy action', async () => {
  const streams = {analyze: makeSSEStream(), ask: makeSSEStream()};
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/news/analyze')) return streams.analyze.response('a1');
    if (String(url).endsWith('/api/news/ask')) return streams.ask.response('q1');
    return new Response('{}', {status: 200});
  };

  selectSentence();
  streams.analyze.push('translation', {text: '台风以强劲势力接近。'}, 1);
  streams.analyze.push('chunk', {phrase: '強い勢力で', role: '状态', note: '以强劲势力。'}, 2);
  streams.analyze.push('done', {analysis_text: '<analysis/>'}, 3);
  streams.analyze.close();
  await tick();

  const fieldWrap = layer.find(n => n.classList.contains('news-ask-field'));
  const input = layer.find(n => n.classList.contains('news-ask-input'));
  const send = layer.find(n => n.classList.contains('news-ask-send'));

  assert.equal(input.tagName, 'TEXTAREA');
  assert.equal(send.dataset.mode, 'send');
  assert.equal(send.disabled, true);

  typeInput(input, '为什么用 で？');
  assert.equal(fieldWrap.dataset.replicatedValue, '为什么用 で？');
  assert.equal(send.disabled, false);

  send.click();
  await tick();

  const round = layer.find(n => n.classList.contains('news-chat-round'));
  const qNode = round.find(n => n.classList.contains('news-chat-q'));
  const aNode = round.find(n => n.classList.contains('news-chat-a'));
  const sparkle = round.find(n => n.classList.contains('news-chat-sparkle'));
  const actions = round.find(n => n.classList.contains('news-chat-actions'));

  assert.equal(qNode.textContent, '为什么用 で？');
  assert.ok(sparkle, 'sparkle SVG present');
  assert.equal(aNode.hidden, true, 'answer container stays hidden before first delta');
  assert.equal(actions.hidden, true, 'copy action hidden while generating');
  assert.equal(send.dataset.mode, 'stop');
  assert.equal(send.disabled, false);

  streams.ask.push('delta', {text: '表示状态'}, 1);
  await tick();
  assert.equal(aNode.hidden, false);
  assert.equal(round.classList.contains('is-streaming'), true);
  assert.equal(aNode.textContent, '表示状态');

  streams.ask.push('delta', {text: '或方式。'}, 2);
  streams.ask.push('done', {}, 3);
  streams.ask.close();
  await tick();

  assert.equal(aNode.textContent, '表示状态或方式。');
  assert.equal(round.classList.contains('is-pending'), false);
  assert.equal(round.classList.contains('is-streaming'), false);
  assert.equal(actions.hidden, false);
  assert.equal(send.dataset.mode, 'send');
  assert.equal(send.disabled, true);

  // Copy button copies plain answer text and sets data-copied + status tip.
  const copyBtn = round.find(n => n.classList.contains('news-chat-copy'));
  const copyTip = round.find(n => n.classList.contains('news-chat-copy-tip'));
  copyBtn.click();
  await tick();
  assert.deepEqual(copied, ['表示状态或方式。']);
  assert.equal(copyBtn.hasAttribute('data-copied'), true);
  assert.match(copyTip.textContent, /^已复制/);
});

test('IME-safe Enter submission on desktop vs Shift+Enter / composing / touch', async () => {
  const askCalls = [];
  globalThis.fetch = async (url, init) => {
    const s = makeSSEStream();
    if (String(url).endsWith('/api/news/analyze')) {
      s.push('done', {analysis_text: '<analysis/>'}, 1);
      s.close();
      return s.response('a1');
    }
    askCalls.push(JSON.parse(init.body).question);
    s.push('delta', {text: 'OK'}, 1);
    s.push('done', {}, 2);
    s.close();
    return s.response('q1');
  };

  selectSentence();
  await tick();
  const input = layer.find(n => n.classList.contains('news-ask-input'));
  typeInput(input, 'テスト');

  // Composing Enter (IME confirmation) MUST NOT submit.
  const compEvt = {type: 'keydown', key: 'Enter', shiftKey: false, isComposing: true, keyCode: 229, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(compEvt);
  assert.equal(compEvt.defaultPrevented, false);
  assert.equal(askCalls.length, 0);

  // Shift+Enter MUST NOT submit.
  const shiftEvt = {type: 'keydown', key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(shiftEvt);
  assert.equal(shiftEvt.defaultPrevented, false);
  assert.equal(askCalls.length, 0);

  // Touch (coarse pointer) Enter MUST NOT submit.
  coarseMatches = true;
  const touchEvt = {type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(touchEvt);
  assert.equal(touchEvt.defaultPrevented, false);
  assert.equal(askCalls.length, 0);

  // Desktop plain Enter submits.
  coarseMatches = false;
  const okEvt = {type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(okEvt);
  await tick();
  assert.equal(okEvt.defaultPrevented, true);
  assert.deepEqual(askCalls, ['テスト']);
});

test('Stop button preserves partial reply with 已停止生成 and restores unsent queued question', async () => {
  const analyzeStream = makeSSEStream();
  const askStreams = [];
  const cancelJobs = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/api/news/analyze')) return analyzeStream.response('ana1');
    if (String(url).endsWith('/api/news/cancel')) {
      cancelJobs.push(JSON.parse(init.body).job);
      return new Response('{}', {status: 200});
    }
    const s = makeSSEStream();
    askStreams.push({stream: s, body: JSON.parse(init.body)});
    return s.response(`ask-${askStreams.length}`);
  };

  selectSentence();
  await tick();

  const input = layer.find(n => n.classList.contains('news-ask-input'));
  const send = layer.find(n => n.classList.contains('news-ask-send'));

  // 1) Queue a question while analysis is still running, then tap Stop -> restores into input.
  typeInput(input, '排队中的问题');
  send.click();
  await tick();
  assert.equal(send.dataset.mode, 'stop');
  assert.equal(layer.findAll(n => n.classList.contains('news-chat-round')).length, 1);

  send.click(); // Stop queued question
  await tick();
  assert.equal(layer.findAll(n => n.classList.contains('news-chat-round')).length, 0);
  assert.equal(input.value, '排队中的问题');
  assert.equal(send.dataset.mode, 'send');
  assert.equal(send.disabled, false);

  // Finish analysis now.
  analyzeStream.push('done', {analysis_text: '<analysis/>'}, 1);
  analyzeStream.close();
  await tick();

  // 2) Ask and stream partial text, then tap Stop -> keeps partial answer + 已停止生成 + history.
  send.click();
  await tick();
  askStreams[0].stream.push('delta', {text: '这是一半的回答'}, 1);
  await tick();

  send.click(); // Stop mid-stream
  await tick();

  const round = layer.find(n => n.classList.contains('news-chat-round'));
  const stopTag = round.find(n => n.classList.contains('news-chat-stopped'));
  const actions = round.find(n => n.classList.contains('news-chat-actions'));
  assert.equal(round.classList.contains('is-pending'), false);
  assert.equal(round.classList.contains('is-streaming'), false);
  assert.equal(stopTag.hidden, false);
  assert.equal(actions.hidden, false);
  assert.equal(send.dataset.mode, 'send');
  assert.deepEqual(cancelJobs, ['ask-1']);

  // Next question includes the stopped partial round in history.
  typeInput(input, '接着问');
  send.click();
  await tick();
  assert.deepEqual(askStreams[1].body.history, [{q: '排队中的问题', a: '这是一半的回答'}]);
  askStreams[1].stream.push('done', {}, 1);
  askStreams[1].stream.close();
});

test('smart auto-scroll follows streaming at bottom and pauses when user scrolls up', async () => {
  const analyzeStream = makeSSEStream();
  const askStream = makeSSEStream();
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/news/analyze')) return analyzeStream.response('a1');
    return askStream.response('q1');
  };

  selectSentence();
  analyzeStream.push('done', {analysis_text: '<analysis/>'}, 1);
  analyzeStream.close();
  await tick();

  const body = layer.find(n => n.classList.contains('news-panel-body'));
  const input = layer.find(n => n.classList.contains('news-ask-input'));
  const send = layer.find(n => n.classList.contains('news-ask-send'));

  body.scrollHeight = 500;
  body.clientHeight = 300;
  body.scrollTop = 200;

  typeInput(input, '问题');
  send.click();
  await tick();
  assert.equal(body.scrollTop, 500, 'force-scrolls to bottom on new question');

  // Stream grows while user stays at bottom -> keeps following.
  body.scrollHeight = 700;
  askStream.push('delta', {text: '第一段'}, 1);
  await tick();
  assert.equal(body.scrollTop, 700);

  // User scrolls up away from bottom (> 48px remaining) -> pauses auto-scroll.
  body.scrollTop = 120;
  body.dispatchEvent({type: 'scroll'});
  body.scrollHeight = 950;
  askStream.push('delta', {text: '第二段'}, 2);
  await tick();
  assert.equal(body.scrollTop, 120, 'does not hijack scroll when user scrolled up');

  // User scrolls back near bottom -> resumes following.
  body.scrollTop = 640; // 950 - 640 - 300 = 10 <= 48
  body.dispatchEvent({type: 'scroll'});
  body.scrollHeight = 1100;
  askStream.push('delta', {text: '第三段'}, 3);
  askStream.push('done', {}, 4);
  askStream.close();
  await tick();
  assert.equal(body.scrollTop, 1100, 'resumes auto-scroll once user returns near bottom');
});

test('Kanzen-matched grammar shows compact book view, caps at 1 grammar item, and syncs forget/undo', async () => {
  const analyzeStream = makeSSEStream();
  const grammarCalls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/news/analyze')) return analyzeStream.response('a1');
    const body = JSON.parse(init.body);
    grammarCalls.push([u.replace('https://news.test', ''), body]);
    if (u.endsWith('/api/news/grammar/states')) {
      return new Response(JSON.stringify({
        configured: true,
        states: {'N2:1-01-2': {forget_count: 2, remember_count: 1, remember_streak: 0, last_action: 'forgot'}},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (u.endsWith('/api/news/grammar/forget')) {
      return new Response(JSON.stringify({
        key: 'N2:1-01-2',
        state: {forget_count: 3, remember_count: 1, remember_streak: 0, last_action: 'forgot'},
        undo: {key: 'N2:1-01-2', at: '2026-12-20T22:30:00+08:00'},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (u.endsWith('/api/news/grammar/undo')) {
      return new Response(JSON.stringify({
        key: 'N2:1-01-2',
        state: {forget_count: 2, remember_count: 1, remember_streak: 0, last_action: 'forgot'},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return new Response('{}', {status: 200});
  };

  selectSentence();
  // Send two grammar items -> cap at 1 (first item kept).
  analyzeStream.push('grammar', {
    form: '〜にあたり',
    level: 'N2',
    brief: '在……之际',
    connection: '名・動辞書形 + に際して・にあたって',
    usage: '表示在开幕之际',
    confusable: '',
    source: 'kanzen',
    kanzen: {
      key: 'N2:1-01-2',
      level: 'N2',
      code: '1-01-2',
      heading: '1-01-2 ～に際して・～にあたって',
      forget_count: null,
      sync_configured: true,
    },
  }, 1);
  analyzeStream.push('grammar', {
    form: '〜おそれがある',
    level: 'N3',
    brief: '有…的可能',
    connection: '动辞书形+おそれがある',
    usage: '本句可能发生坏事',
    confusable: '〜かもしれない',
  }, 2);
  analyzeStream.push('done', {analysis_text: '<analysis/>'}, 3);
  analyzeStream.close();
  await tick(40);

  const items = layer.findAll(n => n.classList.contains('news-grammar-item'));
  assert.equal(items.length, 1);

  // Matched Kanzen item: shows book caption, compact 接续 + 本句用法, and hydrated 忘了 2 button.
  const hitDetailPs = items[0].find(n => n.classList.contains('news-grammar-detail')).findAll(n => n.tagName === 'P');
  assert.deepEqual(hitDetailPs.map(p => p.textContent), [
    '新完全掌握 N2 · 1-01-2 ～に際して・～にあたって',
    '接续：名・動辞書形 + に際して・にあたって',
    '本句用法：表示在开幕之际',
  ]);
  const forgetBtn = items[0].find(n => n.classList.contains('news-grammar-forget'));
  assert.ok(forgetBtn, 'forget button shown on matched Kanzen grammar');
  assert.equal(forgetBtn.textContent, '忘了 2');

  // Click 忘了 -> updates to 已忘 ✕3 + 撤销, then click 撤销 -> restores 忘了 2.
  forgetBtn.click();
  await tick(40);
  assert.equal(items[0].find(n => n.classList.contains('news-grammar-forgotten')).textContent, '已忘 ✕3');
  const undoBtn = items[0].find(n => n.classList.contains('news-grammar-undo'));
  assert.ok(undoBtn);

  undoBtn.click();
  await tick(40);
  assert.equal(items[0].find(n => n.classList.contains('news-grammar-forget')).textContent, '忘了 2');
  assert.deepEqual(grammarCalls.map(c => c[0]), ['/api/news/grammar/states', '/api/news/grammar/forget', '/api/news/grammar/undo']);
});

test('breakdown renders underlined sentence with translation below and numbered chunks without skeleton, and prev/next steps across sentences', async () => {
  const s1 = makeSSEStream();
  const s2 = makeSSEStream();
  let call = 0;
  globalThis.fetch = async () => (++call === 1 ? s1.response('a1') : s2.response('a2'));

  selectSentence();
  s1.push('translation', {text: '台风以强劲势力接近。'}, 1);
  s1.push('chunk', {phrase: '強い勢力で', role: '状态 → 接近する', note: '以强劲势力（で表示伴随状态）。'}, 2);
  s1.push('chunk', {phrase: '接近するおそれがある', role: '谓语核心', note: '有接近的可能。'}, 3);
  s1.push('grammar', {form: '〜おそれがある', level: 'N2', brief: '有…的可能', connection: '动辞书形+おそれがある', usage: '可能发生坏事', confusable: '〜かもしれない'}, 4);
  s1.push('done', {analysis_text: '<analysis/>'}, 5);
  s1.close();
  await tick(40);

  const body = layer.find(n => n.classList.contains('news-panel-body'));
  const visibleSections = body.children.filter(c => c instanceof FakeNode && c.tagName === 'SECTION' && !c.hidden);
  assert.deepEqual(
    visibleSections.map(s => s.find(n => n.tagName === 'H3')?.textContent),
    ['句式拆解', '核心语法'],
  );
  assert.equal(layer.find(n => n.classList.contains('news-panel-original')), null);
  assert.equal(layer.find(n => n.classList.contains('news-panel-translation')), null);
  assert.equal(layer.find(n => n.classList.contains('news-skeleton')), null);

  const card = layer.find(n => n.classList.contains('news-ul-card'));
  assert.ok(card && !card.hidden, 'sentence + translation card shown');
  const ulSentence = card.find(n => n.classList.contains('news-ul-sentence'));
  const ulTranslation = card.find(n => n.classList.contains('news-ul-translation'));
  assert.ok(ulSentence && !ulSentence.hidden, 'underlined sentence shown');
  assert.ok(ulTranslation && !ulTranslation.hidden, 'translation shown below underlined sentence');
  assert.equal(card.children.indexOf(ulSentence) < card.children.indexOf(ulTranslation), true, 'translation sits below underlined sentence');
  assert.equal(ulTranslation.textContent, '台风以强劲势力接近。');
  const ulSpans = ulSentence.findAll(n => n.classList.contains('news-ul-span'));
  assert.equal(ulSpans.length, 1);
  assert.equal(ulSpans[0].dataset.color, '0');
  assert.equal(ulSpans[0].find(n => n.classList.contains('news-ul-num')).textContent, '1');
  assert.equal(ulSpans[0].textContent, '1強い勢力で');

  const notes = layer.findAll(n => n.classList.contains('news-ul-note-item'));
  assert.equal(notes.length, 2);
  // Row 1 matched inline: shows numbered badge, role, and note without duplicating the phrase.
  assert.equal(notes[0].dataset.color, '0');
  assert.equal(notes[0].find(n => n.classList.contains('news-ul-num')).textContent, '1');
  assert.equal(notes[0].find(n => n.classList.contains('news-ul-note-role')).textContent, '状态 → 接近する');
  assert.equal(notes[0].find(n => n.classList.contains('news-ul-note-phrase')), null);
  assert.match(notes[0].find(n => n.classList.contains('news-ul-note-text')).textContent, /伴随状态/);

  // Row 2 did not appear in SENTENCE.tokens: keeps inline phrase so no information is lost.
  assert.equal(notes[1].dataset.color, '1');
  assert.equal(notes[1].find(n => n.classList.contains('news-ul-num')).textContent, '2');
  assert.equal(notes[1].find(n => n.classList.contains('news-ul-note-role')).textContent, '谓语核心');
  assert.equal(notes[1].find(n => n.classList.contains('news-ul-note-phrase')).textContent, '接近するおそれがある');
  assert.equal(notes[1].find(n => n.classList.contains('news-ul-note-text')).textContent, '有接近的可能。');
  assert.equal(notes[1].find(n => n.classList.contains('news-ul-note-row')).tagName, 'DIV');

  // Bidirectional click highlight between the underlined span and its numbered note row.
  const row1Btn = notes[0].find(n => n.classList.contains('news-ul-note-row'));
  assert.equal(row1Btn.tagName, 'BUTTON');
  ulSpans[0].click();
  assert.equal(ulSpans[0].classList.contains('is-active'), true);
  assert.equal(ulSpans[0].getAttribute('aria-pressed'), 'true');
  assert.equal(notes[0].classList.contains('is-active'), true);
  assert.equal(row1Btn.getAttribute('aria-pressed'), 'true');

  row1Btn.click();
  assert.equal(ulSpans[0].classList.contains('is-active'), false);
  assert.equal(ulSpans[0].getAttribute('aria-pressed'), 'false');
  assert.equal(notes[0].classList.contains('is-active'), false);
  assert.equal(row1Btn.getAttribute('aria-pressed'), 'false');

  // Prev is disabled on sentence 1; Next is enabled and steps to sentence 2.
  const [prevBtn, nextBtn] = layer.findAll(n => n.classList.contains('news-panel-nav-btn'));
  assert.equal(prevBtn.disabled, true);
  assert.equal(nextBtn.disabled, false);

  nextBtn.click();
  s2.push('translation', {text: '尽早做好准备。'}, 1);
  s2.push('chunk', {phrase: '早めの', role: '定语 → 備え', note: '尽早的。'}, 2);
  s2.push('done', {analysis_text: '<analysis/>'}, 3);
  s2.close();
  await tick(40);

  assert.equal(prevBtn.disabled, false);
  assert.equal(nextBtn.disabled, true);
  const visible2 = body.children.filter(c => c instanceof FakeNode && c.tagName === 'SECTION' && !c.hidden);
  assert.deepEqual(
    visible2.map(s => s.find(n => n.tagName === 'H3')?.textContent),
    ['句式拆解'],
  );
  assert.equal(layer.find(n => n.classList.contains('news-ul-sentence')).textContent, '1早めの備え');
  assert.equal(layer.find(n => n.classList.contains('news-ul-translation')).textContent, '尽早做好准备。');
});

test('unmatched extra grammar supports one-click save, undo, and cross-article example append', async () => {
  const s1 = makeSSEStream();
  const s2 = makeSSEStream();
  const calls = [];
  let analyzeCalls = 0;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/news/analyze')) return (++analyzeCalls === 1 ? s1.response('a1') : s2.response('a2'));
    const body = JSON.parse(init.body);
    calls.push([u.replace('https://news.test', ''), body]);
    if (u.endsWith('/api/news/grammar/extra/states')) {
      if (analyzeCalls === 1) {
        return new Response(JSON.stringify({
          configured: true,
          states: {'おそれがある': {saved: false, has_sentence: false, example_count: 0}},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
      return new Response(JSON.stringify({
        configured: true,
        states: {'おそれがある': {saved: true, has_sentence: false, example_count: 1}},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (u.endsWith('/api/news/grammar/extra/save')) {
      if (analyzeCalls === 1) {
        return new Response(JSON.stringify({
          key: 'おそれがある',
          action: 'create_item',
          state: {saved: true, has_sentence: true, example_count: 1},
          undo: {key: 'おそれがある', action: 'delete_item', sentence: body.sentence, added_at: '2026-12-22T18:00:00+08:00'},
        }), {status: 200, headers: {'content-type': 'application/json'}});
      }
      return new Response(JSON.stringify({
        key: 'おそれがある',
        action: 'append_example',
        state: {saved: true, has_sentence: true, example_count: 2},
        undo: {key: 'おそれがある', action: 'remove_example', sentence: body.sentence, added_at: '2026-12-22T18:05:00+08:00'},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (u.endsWith('/api/news/grammar/extra/undo')) {
      const removedOnly = body.action === 'remove_example';
      return new Response(JSON.stringify({
        key: 'おそれがある',
        state: {saved: removedOnly, has_sentence: false, example_count: removedOnly ? 1 : 0},
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return new Response('{}', {status: 200});
  };

  // Sentence 1: brand-new unmatched grammar -> 保存 -> 已保存 + 撤销 -> 撤销 back to 保存
  selectSentence();
  s1.push('translation', {text: '台风以强劲势力接近。'}, 1);
  s1.push('chunk', {phrase: '強い勢力で', role: '状态', note: '以强劲势力。'}, 2);
  s1.push('grammar', {
    form: '〜おそれがある',
    level: 'N2',
    brief: '有……的可能',
    connection: '動辞書形 + おそれがある',
    usage: '表示可能发生不好的事',
    extra: {key: 'おそれがある', saved: false, has_sentence: false, example_count: 0, sync_configured: true},
  }, 3);
  s1.push('done', {analysis_text: '<analysis/>'}, 4);
  s1.close();
  await tick(40);

  const item1 = layer.find(n => n.classList.contains('news-grammar-item'));
  const saveBtn1 = item1.find(n => n.classList.contains('news-grammar-save'));
  assert.ok(saveBtn1);
  assert.equal(saveBtn1.textContent, '保存');

  saveBtn1.click();
  await tick(40);
  assert.equal(item1.find(n => n.classList.contains('news-grammar-saved')).textContent, '已保存');
  const savePayload = calls.find(c => c[0] === '/api/news/grammar/extra/save')[1];
  assert.equal(savePayload.sentence, '台風は強い勢力で');
  assert.equal(savePayload.translation, '台风以强劲势力接近。');

  const undoBtn1 = item1.find(n => n.classList.contains('news-grammar-undo'));
  undoBtn1.click();
  await tick(40);
  assert.equal(item1.find(n => n.classList.contains('news-grammar-save')).textContent, '保存');

  // Sentence 2: same grammar already saved with another sentence -> 已保存 + +加例句 -> 已加例句 + 撤销
  const nextBtn = layer.findAll(n => n.classList.contains('news-panel-nav-btn'))[1];
  nextBtn.click();
  s2.push('translation', {text: '尽早做好准备。'}, 1);
  s2.push('chunk', {phrase: '早めの', role: '定语', note: '尽早的。'}, 2);
  s2.push('grammar', {
    form: '〜おそれがある',
    level: 'N2',
    brief: '有……的可能',
    connection: '動辞書形 + おそれがある',
    usage: '可能发生坏事',
    extra: {key: 'おそれがある', saved: false, has_sentence: false, example_count: 0, sync_configured: true},
  }, 3);
  s2.push('done', {analysis_text: '<analysis/>'}, 4);
  s2.close();
  await tick(40);

  const item2 = layer.find(n => n.classList.contains('news-grammar-item'));
  assert.equal(item2.find(n => n.classList.contains('news-grammar-saved-subtle')).textContent, '已保存');
  const appendBtn = item2.find(n => n.classList.contains('news-grammar-save'));
  assert.equal(appendBtn.textContent, '+加例句');

  appendBtn.click();
  await tick(40);
  assert.equal(item2.find(n => n.classList.contains('news-grammar-saved')).textContent, '已加例句');
  item2.find(n => n.classList.contains('news-grammar-undo')).click();
  await tick(40);
  assert.equal(item2.find(n => n.classList.contains('news-grammar-save')).textContent, '+加例句');
});
