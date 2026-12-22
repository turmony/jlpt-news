import test from 'node:test';
import assert from 'node:assert/strict';
import {configure} from '../../news-client/api.mjs';
import {closeWordCard, EXPAND_LOOKUP_DELAY, LOOKUP_DELAY, mountWordCard, showWordCard} from '../../news-client/wordcard.mjs';

// Minimal DOM harness for wordcard.mjs (runs in Node without jsdom/browser).
class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = '';
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.lang = '';
    this.title = '';
    this._text = '';
    this.isConnected = true;
    this.offsetWidth = 280;
    this.offsetHeight = 140;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v);
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  click() {
    if (this.disabled) return;
    for (const fn of this.listeners.get('click') || []) fn({target: this});
  }
  append(...items) {
    if (this._text && this.children.length === 0) {
      this.children.push(this._text);
      this._text = '';
    }
    for (const item of items) {
      if (item && item._isFrag) {
        this.append(...item.children);
      } else if (item instanceof FakeNode) {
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
  getClientRects() { return [{left: 20, top: 40, right: 60, bottom: 60}]; }
  getBoundingClientRect() { return {left: 20, top: 40, right: 60, bottom: 60}; }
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

const realFetch = globalThis.fetch;
let layer;
let tokenEl;
let dispatched;

function setupDom() {
  layer = new FakeNode('div');
  tokenEl = new FakeNode('span');
  dispatched = [];
  globalThis.Element = FakeNode;
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
  };
  globalThis.scrollX = 0;
  globalThis.scrollY = 0;
  globalThis.window = {innerHeight: 800, addEventListener() {}};
  globalThis.document = {
    documentElement: {clientWidth: 390},
    createElement: tag => new FakeNode(tag),
    createDocumentFragment: () => ({_isFrag: true, children: [], append(...xs) { this.children.push(...xs); }}),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    dispatchEvent(evt) { dispatched.push(evt); return true; },
  };
  mountWordCard(layer);
  configure({base: 'https://news.test'});
}

test.beforeEach(setupDom);
test.afterEach(() => {
  closeWordCard();
  globalThis.fetch = realFetch;
  delete globalThis.document;
  delete globalThis.window;
  delete globalThis.Element;
});

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
const flush = (ms = EXPAND_LOOKUP_DELAY + 40) => new Promise(r => setTimeout(r, ms));

test('single unseen match: add to mistakes and undo in place', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([String(url).replace('https://news.test', ''), body]);
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '绝望'});
    if (url.endsWith('/api/news/vocab/lookup')) {
      return jsonRes({
        configured: true,
        candidates: [{
          id: 'id-zetsubou', level: 'N1', word: '絶望', reading: 'ぜつぼう', pos: '名', brief: '绝望',
          state: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 0},
        }],
      });
    }
    if (url.endsWith('/api/news/vocab/forget')) {
      return jsonRes({
        note_guid: 'id-zetsubou', ignored: false,
        state: {status: 1, lapse_count: 1, streak: 0, last_reviewed_at: 100, last_scored_at: 100, updated_at: 100},
        undo: {note_guid: 'id-zetsubou', target_log_id: 'log-1', action_updated_at: 100,
          prev: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null}},
      });
    }
    if (url.endsWith('/api/news/vocab/undo')) {
      return jsonRes({
        note_guid: 'id-zetsubou', ignored: false,
        state: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 101},
      });
    }
    throw new Error('unexpected ' + url);
  };

  showWordCard(tokenEl, {s: '絶望', r: 'ぜつぼう', l: '絶望', p: '名詞'}, 1, 0, '絶望した。');
  await flush();

  const btn = layer.find(n => n.className.includes('news-vocab-btn'));
  assert.ok(btn, 'add button shown');
  assert.equal(btn.textContent, '加入错词 · N1');

  btn.click();
  await flush(30);
  const doneText = layer.find(n => n.className === 'news-vocab-done-text');
  const undoBtn = layer.find(n => n.className === 'news-vocab-undo');
  assert.match(doneText.textContent, /已加入错词 · N1 ✕1/);
  assert.ok(undoBtn, 'undo button rendered');

  undoBtn.click();
  await flush(30);
  const restoredBtn = layer.find(n => n.className.includes('news-vocab-btn'));
  assert.equal(restoredBtn.textContent, '加入错词 · N1');
  assert.deepEqual(calls.map(c => c[0]), ['/api/news/gloss', '/api/news/vocab/lookup', '/api/news/vocab/forget', '/api/news/vocab/undo']);
});

test('ignored word stays read-only and out-of-dict word shows notice', async () => {
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '释义'});
    if (url.endsWith('/api/news/vocab/lookup')) {
      return jsonRes({
        configured: true,
        candidates: [{
          id: 'id-ig', level: 'N2', word: '失う', reading: 'うしなう', pos: '他動1', brief: '失去',
          state: {status: 3, lapse_count: 2, streak: 0, last_reviewed_at: 10, last_scored_at: 10, updated_at: 10},
        }],
      });
    }
    throw new Error('should not mutate ignored word');
  };

  showWordCard(tokenEl, {s: '失う', r: 'うしなう', l: '失う', p: '動詞'}, 1, 0, '失う。');
  await flush();
  assert.equal(layer.find(n => n.className.includes('news-vocab-btn')), null);
  assert.match(layer.find(n => n.className === 'news-vocab-muted').textContent, /已忽略 · N2/);

  // Out of dictionary
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '冤罪'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: true, candidates: []});
    throw new Error('unexpected');
  };
  showWordCard(tokenEl, {s: '冤罪', r: 'えんざい', l: '冤罪', p: '名詞'}, 1, 0, '冤罪。');
  await flush();
  assert.equal(layer.find(n => n.className === 'news-vocab-muted').textContent, '不在 N5–N1 词库中');
});

test('multi-candidate list renders immediately and promotes best sentence match', async () => {
  let resolveRank;
  const rankPromise = new Promise(r => { resolveRank = r; });
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '缺乏'});
    if (url.endsWith('/api/news/vocab/lookup')) {
      return jsonRes({
        configured: true,
        candidates: [
          {id: 'c1', level: 'N5', word: '掛ける', reading: 'かける', pos: '他動2', brief: '挂；打电话',
            state: {status: 2, lapse_count: 0, streak: 0, last_reviewed_at: 1, last_scored_at: null, updated_at: 1}},
          {id: 'c2', level: 'N2', word: '欠ける', reading: 'かける', pos: '自動2', brief: '缺少，欠缺',
            state: {status: 1, lapse_count: 2, streak: 1, last_reviewed_at: 2, last_scored_at: 2, updated_at: 2}},
        ],
      });
    }
    if (url.endsWith('/api/news/vocab/rank')) {
      return rankPromise;
    }
    throw new Error('unexpected ' + url);
  };

  showWordCard(tokenEl, {s: 'かける', ob: 'かける', r: 'かける', l: '掛ける', p: '動詞'}, 1, 0, '責任感にかける発言だ。');
  await flush();

  // Before rank returns, both candidates are visible in rule order.
  let items = layer.findAll(n => n.tagName === 'LI' && n.className.includes('news-vocab-item'));
  assert.equal(items.length, 2);
  assert.equal(items[0].find(n => n.className === 'news-vocab-word').textContent, '掛ける');
  assert.equal(items[0].find(n => n.className.includes('news-vocab-pick')).textContent, '改为错词');
  assert.equal(items[1].find(n => n.className.includes('news-vocab-pick')).textContent, '再记忘');

  // After rank completes, 欠ける moves to #1 with 最贴合本句 badge.
  resolveRank(jsonRes({best_id: 'c2', order: ['c2', 'c1']}));
  await flush(30);
  items = layer.findAll(n => n.tagName === 'LI' && n.className.includes('news-vocab-item'));
  assert.equal(items[0].find(n => n.className === 'news-vocab-word').textContent, '欠ける');
  assert.ok(items[0].find(n => n.className === 'news-vocab-best'), 'best badge shown on top candidate');
});

test('unconfigured vocab keeps vocab block hidden', async () => {
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '释义'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: false, candidates: []});
    throw new Error('unexpected');
  };
  showWordCard(tokenEl, {s: '絶望', r: 'ぜつぼう', l: '絶望', p: '名詞'}, 1, 0, '絶望。');
  await flush();
  const vocabBox = layer.find(n => n.className === 'news-card-vocab');
  assert.equal(vocabBox.hidden, true);
});

test('word card expands left/right across neighbor tokens, undoes, looks up merged word, and passes merged range to analysis', async () => {
  const glossCalls = [];
  const vocabCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/api/news/gloss')) {
      glossCalls.push(body);
      return jsonRes({meaning: `${body.lemma}的释义`});
    }
    if (url.endsWith('/api/news/vocab/lookup')) {
      vocabCalls.push(body);
      if (body.lemma === '経済産業省') {
        return jsonRes({
          configured: true,
          candidates: [{
            id: 'id-meti', level: 'N1', word: '経済産業省', reading: 'けいざいさんぎょうしょう', pos: '名', brief: '经济产业省',
            state: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 0},
          }],
        });
      }
      return jsonRes({configured: true, candidates: []});
    }
    throw new Error('unexpected ' + url);
  };

  const tokens = [
    {s: '、', r: '', l: '、', p: '補助記号', t: false},
    {s: '経済', r: 'けいざい', l: '経済', p: '名詞', t: true},
    {s: '産業', r: 'さんぎょう', l: '産業', p: '名詞', t: true, a: '0'},
    {s: '省', r: 'しょう', l: '省', p: '接尾辞', t: true},
    {s: '。', r: '', l: '。', p: '補助記号', t: false},
  ];

  // Tap 産業 (index 2): offers both ← +経済 and +省 →, no undo yet.
  showWordCard(tokenEl, tokens[2], 7, 2, '、経済産業省。', tokens);
  await flush();

  let btns = layer.findAll(n => n.className.includes('news-card-expand-btn'));
  assert.deepEqual(btns.map(b => b.textContent), ['← +経済', '+省 →']);
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '産業');
  assert.equal(glossCalls.at(-1).lemma, '産業');

  // Rapid double-expand (left then right within debounce window) skips intermediate gloss call!
  btns[0].click(); // -> 経済産業 [1..2]
  btns = layer.findAll(n => n.className.includes('news-card-expand-btn'));
  // Left boundary is punctuation 、, so left expand stops cleanly!
  assert.deepEqual(btns.map(b => b.textContent), ['+省 →', '↩ 撤销']);
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '経済産業');
  assert.equal(layer.find(n => n.className === 'news-card-accent'), null, 'pitch accent cleared on merged span');

  btns[0].click(); // -> 経済産業省 [1..3]
  await flush();

  btns = layer.findAll(n => n.className.includes('news-card-expand-btn'));
  // Both left (、) and right (。) are punctuation: only undo remains.
  assert.deepEqual(btns.map(b => b.textContent), ['↩ 撤销']);
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '経済産業省');
  assert.equal(layer.find(n => n.className === 'news-card-reading').textContent, 'けいざいさんぎょうしょう');
  assert.equal(layer.find(n => n.className === 'news-card-meaning').textContent, '経済産業省的释义');
  assert.deepEqual(glossCalls.map(c => c.lemma), ['産業', '経済産業省']);
  assert.equal(vocabCalls.at(-1).lemma, '経済産業省');
  assert.equal(layer.find(n => n.className.includes('news-vocab-btn')).textContent, '加入错词 · N1');

  // Undo steps back to 経済産業 [1..2], then 「分析整句」 dispatches jlpt:select-sentence {sentenceId: 7}.
  btns[0].click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '経済産業');

  const roleBtn = layer.find(n => n.className === 'news-card-role');
  assert.equal(roleBtn.textContent, '分析整句');
  roleBtn.click();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'jlpt:select-sentence');
  assert.deepEqual(dispatched[0].detail, {sentenceId: 7});
});

test('word card merge preserves inflected compound lemma and reading', async () => {
  const glossCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/api/news/gloss')) {
      glossCalls.push(body);
      return jsonRes({meaning: '承担'});
    }
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: false, candidates: []});
    throw new Error('unexpected ' + url);
  };
  const tokens = [
    {s: '引き', r: 'ひき', l: '引く', p: '動詞', t: true},
    {s: '受け', r: 'うけ', l: '受ける', lr: 'うける', p: '動詞', t: true},
  ];
  showWordCard(tokenEl, tokens[0], 1, 0, '引き受け', tokens);
  await flush();
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '引き受け');
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：引き受ける（ひきうける）');
  const {lemma, reading, pos} = glossCalls.at(-1);
  assert.deepEqual({lemma, reading, pos}, {lemma: '引き受ける', reading: 'ひきうける', pos: '動詞'});
});

test('single inflected word and te/ta/passive/negated expansions always show dictionary base form and reading', async () => {
  const glossCalls = [];
  const vocabCalls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/api/news/gloss')) {
      glossCalls.push(body);
      return jsonRes({meaning: `${body.lemma}的释义`});
    }
    if (url.endsWith('/api/news/vocab/lookup')) {
      vocabCalls.push(body);
      return jsonRes({configured: false, candidates: []});
    }
    throw new Error('unexpected ' + url);
  };

  const glossBase = call => ({lemma: call.lemma, reading: call.reading, pos: call.pos});

  // 1) Single inflected verb token (買っ from 買って): shows 原形：買う（かう） and queries gloss with lemma reading.
  const teTokens = [
    {s: '買っ', r: 'かっ', l: '買う', lr: 'かう', p: '動詞', a: '0', t: true},
    {s: 'て', r: 'て', l: 'て', p: '助詞', t: true},
  ];
  showWordCard(tokenEl, teTokens[0], 1, 0, '買って', teTokens);
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：買う（かう）');
  assert.deepEqual(glossBase(glossCalls.at(-1)), {lemma: '買う', reading: 'かう', pos: '動詞'});

  // 2) Expanding right across て (買って): keeps 原形：買う（かう）, accent [0], and queries 買う instead of 買って.
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '買って');
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：買う（かう）');
  assert.equal(layer.find(n => n.className === 'news-card-accent').textContent, '[0]');
  assert.deepEqual(glossBase(glossCalls.at(-1)), {lemma: '買う', reading: 'かう', pos: '動詞'});
  assert.equal(vocabCalls.at(-1).lemma, '買う');

  // 3) Expanding across た on kana-written verb (とまっ + た -> とまった): keeps 原形：止まる（とまる） and ob: とまる.
  const taTokens = [
    {s: 'とまっ', r: 'とまっ', l: '止まる', ob: 'とまる', lr: 'とまる', p: '動詞', a: '0', t: true},
    {s: 'た', r: 'た', l: 'た', p: '助動詞', t: true},
  ];
  showWordCard(tokenEl, taTokens[0], 2, 0, 'とまった', taTokens);
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, 'とまった[0]');
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：止まる（とまる）');
  assert.equal(glossCalls.at(-1).lemma, '止まる');
  assert.equal(vocabCalls.at(-1).orth_base, 'とまる');

  // 4) Compound verb + ta-form (疲れ + 切っ + た -> 疲れ切った): strips た and gives 原形：疲れ切る（つかれきる）.
  const compTa = [
    {s: '疲れ', r: 'つかれ', l: '疲れる', lr: 'つかれる', p: '動詞', t: true},
    {s: '切っ', r: 'きっ', l: '切る', lr: 'きる', p: '動詞', t: true},
    {s: 'た', r: 'た', l: 'た', p: '助動詞', t: true},
  ];
  showWordCard(tokenEl, compTa[0], 3, 0, '疲れ切った', compTa);
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '疲れ切った');
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：疲れ切る（つかれきる）');
  assert.deepEqual(glossBase(glossCalls.at(-1)), {lemma: '疲れ切る', reading: 'つかれきる', pos: '動詞'});

  // 5) Negated i-adjective + ta-form (面白く + なかっ + た -> 面白くなかった): gives 原形：面白い（おもしろい）.
  const negAdj = [
    {s: '面白く', r: 'おもしろく', l: '面白い', lr: 'おもしろい', p: '形容詞', a: '4', t: true},
    {s: 'なかっ', r: 'なかっ', l: '無い', ob: 'ない', lr: 'ない', p: '形容詞', t: true},
    {s: 'た', r: 'た', l: 'た', p: '助動詞', t: true},
  ];
  showWordCard(tokenEl, negAdj[0], 4, 0, '面白くなかった', negAdj);
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  await flush();
  assert.equal(layer.find(n => n.className === 'news-card-word').textContent, '面白くなかった');
  assert.equal(layer.find(n => n.className === 'news-card-lemma').textContent, '原形：面白い（おもしろい）');
  assert.deepEqual(glossBase(glossCalls.at(-1)), {lemma: '面白い', reading: 'おもしろい', pos: '形容詞'});
});

test('inflected single vocab match explicitly shows matched dictionary word in button, done bar, and ignored state', async () => {
  const inflectedToken = {s: '面白く', r: 'おもしろく', l: '面白い', lr: 'おもしろい', p: '形容詞', a: '4', t: true};
  const makeCandidate = (status, lapse_count = 0) => ({
    id: 'id-omoshiroi', level: 'N5', word: '面白い', reading: 'おもしろい', pos: 'イ形', brief: '有趣',
    state: {status, lapse_count, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 10},
  });

  // 1) Unseen -> click forget -> done bar also names 面白い
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '有趣；好玩'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: true, candidates: [makeCandidate(0, 0)]});
    if (url.endsWith('/api/news/vocab/forget')) {
      return jsonRes({
        note_guid: 'id-omoshiroi', ignored: false,
        state: {status: 1, lapse_count: 1, streak: 0, last_reviewed_at: 100, last_scored_at: 100, updated_at: 100},
        undo: {note_guid: 'id-omoshiroi', target_log_id: 'log-o1', action_updated_at: 100,
          prev: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null}},
      });
    }
    throw new Error('unexpected ' + url);
  };
  showWordCard(tokenEl, inflectedToken, 1, 0, '面白くない。');
  await flush();
  let btn = layer.find(n => n.className.includes('news-vocab-btn'));
  assert.equal(btn.textContent, '加入错词 · 面白い · N5');
  btn.click();
  await flush(30);
  assert.equal(layer.find(n => n.className === 'news-vocab-done-text').textContent, '已加入错词 · 面白い · N5 ✕1');

  // 2) Mastered -> shows 面白い · N5
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '有趣；好玩'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: true, candidates: [makeCandidate(2, 0)]});
    throw new Error('unexpected ' + url);
  };
  showWordCard(tokenEl, inflectedToken, 1, 0, '面白くない。');
  await flush();
  btn = layer.find(n => n.className.includes('news-vocab-btn'));
  assert.equal(btn.textContent, '已掌握 (面白い · N5) · 改为错词');

  // 3) Mistake -> shows 面白い · N5 and done bar shows 已再记忘 · 面白い · N5
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '有趣；好玩'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: true, candidates: [makeCandidate(1, 2)]});
    if (url.endsWith('/api/news/vocab/forget')) {
      return jsonRes({
        note_guid: 'id-omoshiroi', ignored: false,
        state: {status: 1, lapse_count: 3, streak: 0, last_reviewed_at: 200, last_scored_at: 200, updated_at: 200},
        undo: {note_guid: 'id-omoshiroi', target_log_id: 'log-o2', action_updated_at: 200,
          prev: {status: 1, lapse_count: 2, streak: 0, last_reviewed_at: 100, last_scored_at: 100}},
      });
    }
    throw new Error('unexpected ' + url);
  };
  showWordCard(tokenEl, inflectedToken, 1, 0, '面白くない。');
  await flush();
  btn = layer.find(n => n.className.includes('news-vocab-btn'));
  assert.equal(btn.textContent, '已在错词 (面白い · N5 ✕2) · 再记一次忘');
  btn.click();
  await flush(30);
  assert.equal(layer.find(n => n.className === 'news-vocab-done-text').textContent, '已再记忘 · 面白い · N5 ✕3');

  // 4) Ignored -> shows 面白い · N5
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/news/gloss')) return jsonRes({meaning: '有趣；好玩'});
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: true, candidates: [makeCandidate(3, 0)]});
    throw new Error('unexpected ' + url);
  };
  showWordCard(tokenEl, inflectedToken, 1, 0, '面白くない。');
  await flush();
  assert.equal(layer.find(n => n.className === 'news-vocab-muted').textContent, '已忽略 · 面白い · N5（忽略池，不修改）');
});

test('word card renders shimmer skeleton while loading, sets directional placement, and highlights tapped word', async () => {
  const highlighted = new Set();
  const fakeSpan = {
    classList: {
      add(c) { highlighted.add(c); },
      remove(c) { highlighted.delete(c); },
    },
  };
  globalThis.document.querySelectorAll = sel => (sel === '.jlpt-t[data-s="5"][data-i="2"]' || sel === '.jlpt-card-merge' ? [fakeSpan] : []);

  let resolveGloss;
  globalThis.fetch = async url => {
    if (url.endsWith('/api/news/gloss')) return new Promise(r => { resolveGloss = r; });
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: false, candidates: []});
    if (url.endsWith('/api/news/cancel')) return jsonRes({});
    throw new Error('unexpected ' + url);
  };

  showWordCard(tokenEl, {s: '散歩', r: 'さんぽ', l: '散歩', p: '名詞'}, 5, 2, '散歩する。');
  const card = layer.find(n => n.className === 'news-card');
  assert.equal(highlighted.has('jlpt-card-merge'), true, 'single tapped word highlighted on open');
  assert.equal(card.dataset.placement, 'bottom');
  assert.ok(card.find(n => n.className === 'news-meaning-skeleton'), 'shimmer skeleton shown while loading');
  assert.equal(card.findAll(n => n.className.includes('news-skeleton-line')).length, 2);

  await flush();
  resolveGloss(jsonRes({meaning: '散步'}));
  await flush(30);
  assert.equal(card.find(n => n.className === 'news-meaning-skeleton'), null);
  assert.equal(card.find(n => n.className === 'news-card-meaning-text').textContent, '散步');

  closeWordCard();
  assert.equal(highlighted.has('jlpt-card-merge'), false, 'highlight cleared on close');
});

test('multi-step human-speed expand (a -> +b -> +c) cancels a, skips ab, and defers vocab/rank until gloss settles', async () => {
  const glossCalls = [];
  const vocabCalls = [];
  const cancelCalls = [];
  const rankCalls = [];
  let resolveGlossA;
  let resolveGlossABC;
  let glossABCPending = false;

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/api/news/cancel')) {
      cancelCalls.push(body);
      return jsonRes({});
    }
    if (url.endsWith('/api/news/gloss')) {
      glossCalls.push(body);
      if (body.lemma === 'あ') return new Promise(r => { resolveGlossA = r; });
      if (body.lemma === 'あいう') {
        glossABCPending = true;
        return new Promise(r => { resolveGlossABC = r; });
      }
      return jsonRes({meaning: `${body.lemma}的释义`});
    }
    if (url.endsWith('/api/news/vocab/lookup')) {
      vocabCalls.push(body);
      if (body.lemma === 'あいう') {
        return jsonRes({
          configured: true,
          candidates: [
            {id: 'c1', level: 'N2', word: 'あいう', reading: 'あいう', pos: '名', brief: '义1',
              state: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 0}},
            {id: 'c2', level: 'N1', word: 'あいう', reading: 'あいう', pos: '名', brief: '义2',
              state: {status: 0, lapse_count: 0, streak: 0, last_reviewed_at: null, last_scored_at: null, updated_at: 0}},
          ],
        });
      }
      return jsonRes({configured: true, candidates: []});
    }
    if (url.endsWith('/api/news/vocab/rank')) {
      assert.equal(glossABCPending, false, 'vocab/rank must wait until gloss finishes');
      rankCalls.push(body);
      return jsonRes({best_id: 'c2', order: ['c2', 'c1']});
    }
    throw new Error('unexpected ' + url);
  };

  const tokens = [
    {s: 'あ', r: 'あ', l: 'あ', p: '名詞', t: true},
    {s: 'い', r: 'い', l: 'い', p: '名詞', t: true},
    {s: 'う', r: 'う', l: 'う', p: '名詞', t: true},
  ];
  showWordCard(tokenEl, tokens[0], 1, 0, 'あいう', tokens);
  // Wait past LOOKUP_DELAY (150ms) so `a` is actually sent and in-flight.
  await flush(LOOKUP_DELAY + 60);
  assert.equal(glossCalls.length, 1);
  assert.equal(glossCalls[0].lemma, 'あ');
  assert.ok(glossCalls[0].cancel_key);
  const seqA = glossCalls[0].seq;

  // Tap +b at human pace (within EXPAND_LOOKUP_DELAY=400ms): cancels `a` immediately.
  layer.find(n => n.getAttribute('data-dir') === 'right').click();
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].cancel_key, glossCalls[0].cancel_key);
  assert.equal(cancelCalls[0].seq, seqA);

  // Tap +c 200ms later (still inside EXPAND_LOOKUP_DELAY): skips `ab` entirely!
  await flush(200);
  assert.deepEqual(glossCalls.map(c => c.lemma), ['あ']);
  layer.find(n => n.getAttribute('data-dir') === 'right').click();

  await flush(EXPAND_LOOKUP_DELAY + 50);
  assert.deepEqual(glossCalls.map(c => c.lemma), ['あ', 'あいう']);
  assert.deepEqual(vocabCalls.map(c => c.lemma), ['あ', 'あいう']);
  assert.ok(glossCalls[1].seq > seqA, 'expanded lookup gets a strictly newer seq');
  // Candidates are visible immediately while gloss(あいう) is still pending, and rank has NOT fired yet.
  assert.equal(layer.findAll(n => n.tagName === 'LI' && n.className.includes('news-vocab-item')).length, 2);
  assert.equal(rankCalls.length, 0);

  // Resolving gloss(あいう) triggers deferred vocab/rank with the same cancel_key & seq.
  glossABCPending = false;
  resolveGlossABC(jsonRes({meaning: '三字词'}));
  await flush(30);
  assert.equal(layer.find(n => n.className === 'news-card-meaning-text').textContent, '三字词');
  assert.equal(rankCalls.length, 1);
  assert.equal(rankCalls[0].cancel_key, glossCalls[1].cancel_key);
  assert.equal(rankCalls[0].seq, glossCalls[1].seq);
  assert.equal(layer.findAll(n => n.tagName === 'LI' && n.className.includes('news-vocab-item'))[0].find(n => n.className === 'news-vocab-best').textContent, '最贴合本句');

  // Closing after everything settled sends no extra /cancel call.
  closeWordCard();
  assert.equal(cancelCalls.length, 1);

  // Resolve stale promise cleanly.
  resolveGlossA?.(jsonRes({meaning: '过期'}));
});

test('closing word card while gloss is pending sends /api/news/cancel', async () => {
  const cancelCalls = [];
  let seqSent = 0;
  let resolveGloss;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/api/news/gloss')) {
      seqSent = body.seq;
      return new Promise(r => { resolveGloss = r; });
    }
    if (url.endsWith('/api/news/vocab/lookup')) return jsonRes({configured: false, candidates: []});
    if (url.endsWith('/api/news/cancel')) {
      cancelCalls.push(body);
      return jsonRes({});
    }
    throw new Error('unexpected ' + url);
  };
  showWordCard(tokenEl, {s: '散歩', r: 'さんぽ', l: '散歩', p: '名詞'}, 5, 2, '散歩する。');
  await flush(LOOKUP_DELAY + 50);
  assert.ok(seqSent > 0);
  closeWordCard();
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].seq, seqSent);
  resolveGloss(jsonRes({meaning: '散步'}));
});
