import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM + browser stubs installed BEFORE importing chat.mjs / panel.mjs.
let wideMatches = false;
let coarseMatches = false;
globalThis.matchMedia = query => ({
  get matches() { return query.includes('coarse') ? coarseMatches : wideMatches; },
  addEventListener() {},
  removeEventListener() {},
});
globalThis.requestAnimationFrame = fn => fn();

const {configure} = await import('../../news-client/api.mjs');
const {collectArticleText, MAX_CHAT_ROUNDS, mountArticleChat} = await import('../../news-client/chat.mjs');
const {mountPanel} = await import('../../news-client/panel.mjs');
const {mountDock} = await import('../../news-client/dock.mjs');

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
    this.focused = false;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  focus() { this.focused = true; }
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
    response(job = 'chat-job-1') {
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
let copied;

function makeMarker() {
  const s1 = {id: 1, paragraph: '（窓）春の風と散歩道', tokens: [{s: '春', t: true}, {s: 'の', t: true}, {s: '風', t: true}], spans: []};
  const s2 = {id: 2, paragraph: '近所の公園を歩くと、桜のつぼみが膨らんでいた。', tokens: [{s: '近所', t: true}, {s: 'の', t: true}, {s: '公園', t: true}], spans: []};
  const map = new Map([[1, s1], [2, s2]]);
  const spans = [{dataset: {s: '1'}}, {dataset: {s: '2'}}];
  return {
    roots: [{textContent: '（窓）春の風と散歩道', querySelectorAll: () => spans}],
    sentences: map,
    sentence: id => map.get(id),
  };
}

function setupDom() {
  wideMatches = false;
  coarseMatches = false;
  docListeners.clear();
  copied = [];
  layer = new FakeNode('div');
  globalThis.innerHeight = 800;
  globalThis.window = {innerHeight: 800, scrollBy() {}};
  globalThis.document = {
    title: '朝日新聞テスト記事',
    documentElement: {dataset: {}},
    body: new FakeNode('body'),
    activeElement: null,
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event);
      return true;
    },
    querySelector: () => null,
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
}

test.beforeEach(setupDom);
test.afterEach(() => {
  globalThis.fetch = realFetch;
  if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);
  else delete globalThis.navigator;
  delete globalThis.document;
  delete globalThis.window;
});

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
function typeInput(input, value) {
  input.value = value;
  input.dispatchEvent({type: 'input', defaultPrevented: false, preventDefault() {}});
}

test('collectArticleText uses tokenized payload when ready and falls back to DOM roots before tokenizing', () => {
  const ready = collectArticleText(makeMarker());
  assert.equal(ready.title, '（窓）春の風と散歩道');
  assert.deepEqual(ready.paragraphs, [
    '（窓）春の風と散歩道',
    '近所の公園を歩くと、桜のつぼみが膨らんでいた。',
  ]);

  const untokenizedMarker = {
    roots: [
      {textContent: '見出しテキスト'},
      {textContent: '第一段落。\n第二段落。'},
    ],
    sentences: new Map(),
    sentence: () => null,
  };
  const fallback = collectArticleText(untokenizedMarker);
  assert.equal(fallback.title, '見出しテキスト');
  assert.deepEqual(fallback.paragraphs, ['見出しテキスト', '第一段落。', '第二段落。']);
});

test('full-article chat starts blank, streams plain text replies, supports copy, and forwards multi-turn history', async () => {
  const calls = [];
  const streams = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([String(url).replace('https://news.test', ''), body]);
    const s = makeSSEStream();
    streams.push(s);
    return s.response(`chat-${streams.length}`);
  };

  const chat = mountArticleChat(layer, makeMarker());
  const root = layer.find(n => n.classList.contains('news-article-chat'));
  const chatList = root.find(n => n.classList.contains('news-chat'));
  const clearBtn = root.find(n => n.classList.contains('news-article-chat-clear'));
  const input = root.find(n => n.classList.contains('news-ask-input'));
  const send = root.find(n => n.classList.contains('news-ask-send'));

  assert.equal(root.hidden, true);
  assert.equal(chatList.children.length, 0, 'starts completely blank with no preset chips');
  assert.equal(clearBtn.hidden, true);
  assert.equal(send.disabled, true);

  chat.open();
  assert.equal(root.hidden, false);
  assert.equal(layer.classList.contains('panel-open'), true);
  assert.equal(globalThis.document.documentElement.dataset.jlptPanel, 'sheet');

  // Turn 1
  typeInput(input, '这篇文章主要写了什么？');
  assert.equal(send.disabled, false);
  send.click();
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/news/chat');
  assert.equal(calls[0][1].title, '（窓）春の風と散歩道');
  assert.deepEqual(calls[0][1].paragraphs, [
    '（窓）春の風と散歩道',
    '近所の公園を歩くと、桜のつぼみが膨らんでいた。',
  ]);
  assert.deepEqual(calls[0][1].history, []);
  assert.equal(calls[0][1].question, '这篇文章主要写了什么？');
  assert.equal(send.dataset.mode, 'stop');
  assert.equal(clearBtn.hidden, false);

  streams[0].push('delta', {text: '写了春天散步时'}, 1);
  streams[0].push('delta', {text: '看到樱花花苞。'}, 2);
  streams[0].push('done', {}, 3);
  streams[0].close();
  await tick();

  const round1 = root.find(n => n.classList.contains('news-chat-round'));
  assert.equal(round1.find(n => n.classList.contains('news-chat-a')).textContent, '写了春天散步时看到樱花花苞。');
  assert.equal(send.dataset.mode, 'send');
  assert.equal(send.disabled, true);

  // Copy button works
  round1.find(n => n.classList.contains('news-chat-copy')).click();
  await tick();
  assert.deepEqual(copied, ['写了春天散步时看到樱花花苞。']);

  // Turn 2 forwards Turn 1 in history
  typeInput(input, '继续聊聊氛围');
  send.click();
  await tick();
  assert.deepEqual(calls[1][1].history, [
    {q: '这篇文章主要写了什么？', a: '写了春天散步时看到樱花花苞。'},
  ]);
  streams[1].push('delta', {text: '轻松平和。'}, 1);
  streams[1].push('done', {}, 2);
  streams[1].close();
  await tick();

  assert.equal(MAX_CHAT_ROUNDS, 12);
  chat.destroy();
});

test('IME-safe Enter submit and Stop button mid-stream / pre-delta', async () => {
  const streams = [];
  const cancelled = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith('/api/news/cancel')) {
      cancelled.push(body.job);
      return new Response('{}', {status: 200});
    }
    const s = makeSSEStream();
    streams.push({stream: s, body});
    return s.response(`c-${streams.length}`);
  };

  const chat = mountArticleChat(layer, makeMarker());
  chat.open();
  const root = layer.find(n => n.classList.contains('news-article-chat'));
  const input = root.find(n => n.classList.contains('news-ask-input'));
  const send = root.find(n => n.classList.contains('news-ask-send'));

  typeInput(input, 'テスト質問');
  // Composing / keyCode 229 must NOT submit
  const compEvt = {type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false, keyCode: 229, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(compEvt);
  assert.equal(compEvt.defaultPrevented, false);
  assert.equal(streams.length, 0);

  // Plain Enter on desktop submits
  const enterEvt = {type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }};
  input.dispatchEvent(enterEvt);
  await tick();
  assert.equal(enterEvt.defaultPrevented, true);
  assert.equal(streams.length, 1);

  // Stop before first delta -> removes bubble and restores input
  send.click();
  await tick();
  assert.equal(root.findAll(n => n.classList.contains('news-chat-round')).length, 0);
  assert.equal(input.value, 'テスト質問');
  assert.deepEqual(cancelled, ['c-1']);

  // Submit again, stream partial text, then Stop -> preserves partial reply with 已停止生成
  send.click();
  await tick();
  streams[1].stream.push('delta', {text: '部分回答'}, 1);
  await tick();
  send.click();
  await tick();

  const round = root.find(n => n.classList.contains('news-chat-round'));
  assert.equal(round.find(n => n.classList.contains('news-chat-a')).textContent, '部分回答');
  assert.equal(round.find(n => n.classList.contains('news-chat-stopped')).hidden, false);
  assert.deepEqual(cancelled, ['c-1', 'c-2']);

  chat.destroy();
});

test('mutual exclusion with sentence panel preserves chat history and background stream, while Clear resets', async () => {
  const analyzeStream = makeSSEStream();
  const chatStream = makeSSEStream();
  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/news/analyze')) return analyzeStream.response('ana-1');
    if (String(url).endsWith('/api/news/chat')) return chatStream.response('chat-1');
    return new Response('{}', {status: 200});
  };

  const marker = makeMarker();
  let panel;
  let chat;
  const dock = mountDock(layer, {onRetokenize() {}, onToggleChat: () => chat.toggle()});
  panel = mountPanel(layer, marker, {onOpen: () => chat.hide()});
  chat = mountArticleChat(layer, marker, {
    onOpen: () => panel.close(),
    onVisibilityChange: open => dock.setChatOpen(open),
  });

  const chatBtn = layer.find(n => n.classList.contains('news-dock-chat'));
  const chatRoot = layer.find(n => n.classList.contains('news-article-chat'));
  const panelRoot = layer.findAll(n => n.classList.contains('news-panel')).find(n => !n.classList.contains('news-article-chat'));
  assert.ok(chatBtn, 'dock chat button rendered');
  assert.equal(chatBtn.getAttribute('aria-expanded'), 'false');

  // Open chat via dock button and start a streaming question
  chatBtn.click();
  assert.equal(chatRoot.hidden, false);
  assert.equal(chatBtn.getAttribute('aria-expanded'), 'true');

  const input = chatRoot.find(n => n.classList.contains('news-ask-input'));
  const send = chatRoot.find(n => n.classList.contains('news-ask-send'));
  typeInput(input, '背景是什么？');
  send.click();
  await tick();

  // Switch to sentence analysis panel -> hides chat, opens sentence panel, keeps chat stream alive!
  globalThis.document.dispatchEvent({type: 'jlpt:select-sentence', detail: {sentenceId: 1}});
  await tick();
  assert.equal(chatRoot.hidden, true);
  assert.equal(chatBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(panelRoot.hidden, false);
  assert.equal(layer.classList.contains('panel-open'), true);

  // Chat finishes in background while hidden
  chatStream.push('delta', {text: '这是背景说明。'}, 1);
  chatStream.push('done', {}, 2);
  chatStream.close();
  await tick();

  // Toggle chat back open -> closes sentence panel and displays the completed reply!
  chatBtn.click();
  assert.equal(panelRoot.hidden, true);
  assert.equal(chatRoot.hidden, false);
  assert.equal(chatBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(chatRoot.find(n => n.classList.contains('news-chat-a')).textContent, '这是背景说明。');

  // Clear button resets history and hides itself
  const clearBtn = chatRoot.find(n => n.classList.contains('news-article-chat-clear'));
  assert.equal(clearBtn.hidden, false);
  clearBtn.click();
  assert.equal(chatRoot.findAll(n => n.classList.contains('news-chat-round')).length, 0);
  assert.equal(clearBtn.hidden, true);

  // Escape hides chat
  globalThis.document.dispatchEvent({type: 'keydown', key: 'Escape'});
  assert.equal(chatRoot.hidden, true);
  assert.equal(chatBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(layer.classList.contains('panel-open'), false);

  chat.destroy();
  panel.close();
});
