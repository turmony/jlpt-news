import test from 'node:test';
import assert from 'node:assert/strict';

import {configure} from '../../news-client/api.mjs';
import {articleContextFor, collectArticlePayload, createPreanalyzer, paragraphFor} from '../../news-client/preanalyze.mjs';
import {mountDock} from '../../news-client/dock.mjs';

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
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this._text = '';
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
    for (const fn of this.listeners.get('click') || []) fn({type: 'click'});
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

const tick = (ms = 25) => new Promise(r => setTimeout(r, ms));
const realFetch = globalThis.fetch;

function makeDoc() {
  const listeners = new Map();
  return {
    title: 'ニュース記事',
    hidden: false,
    documentElement: {dataset: {}},
    createElement: tag => new FakeNode(tag),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({type});
    },
  };
}

function makeMarker() {
  const s1 = {id: 1, paragraph: '台風は強い勢力で接近。', tokens: [{s: '台風', t: true}, {s: 'は', t: true}, {s: '強い', t: true}, {s: '勢力', t: true}, {s: 'で', t: true}, {s: '接近', t: true}, {s: '。', t: false}]};
  const s2 = {id: 2, paragraph: '2026/12/21', tokens: [{s: '2026', t: false}, {s: '/', t: false}, {s: '12', t: false}, {s: '/', t: false}, {s: '21', t: false}]};
  const s3 = {id: 3, paragraph: '気象庁が警戒を呼びかけた。雨が強まる見込み。', tokens: [{s: '気象庁', t: true}, {s: 'が', t: true}, {s: '警戒', t: true}, {s: 'を', t: true}, {s: '呼びかけた', t: true}, {s: '。', t: false}]};
  const s4 = {id: 4, paragraph: '気象庁が警戒を呼びかけた。雨が強まる見込み。', tokens: [{s: '雨', t: true}, {s: 'が', t: true}, {s: '強まる', t: true}, {s: '見込み', t: true}, {s: '。', t: false}]};
  const map = new Map([[1, s1], [2, s2], [3, s3], [4, s4]]);
  const spans = [{dataset: {s: '1'}}, {dataset: {s: '2'}}, {dataset: {s: '3'}}, {dataset: {s: '4'}}];
  return {
    roots: [{textContent: '台風は強い勢力で接近。', querySelectorAll: () => spans}],
    sentences: map,
    sentence: id => map.get(id),
  };
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
  delete globalThis.document;
});

test('collectArticlePayload preserves order, skips untappable sentences, deduplicates and slices >4000-char paragraphs', () => {
  globalThis.document = makeDoc();
  const marker = makeMarker();
  const payload = collectArticlePayload(marker);
  assert.equal(payload.title, '台風は強い勢力で接近。');
  assert.deepEqual(payload.paragraphs, [
    '台風は強い勢力で接近。',
    '気象庁が警戒を呼びかけた。雨が強まる見込み。',
  ]);
  assert.deepEqual(payload.items, [
    {p: 0, s: '台風は強い勢力で接近。'},
    {p: 1, s: '気象庁が警戒を呼びかけた。'},
    {p: 1, s: '雨が強まる見込み。'},
  ]);

  const longPara = 'あ'.repeat(2500) + '対象の文。' + 'い'.repeat(2500);
  const sliced = paragraphFor(longPara, '対象の文。');
  assert.equal(sliced.length, 4000);
  assert.ok(sliced.includes('対象の文。'));

  // articleContextFor matches collectArticlePayload paragraphs and index byte-for-byte.
  const ctx0 = articleContextFor(marker, marker.sentence(1));
  assert.deepEqual(ctx0, {paragraphs: payload.paragraphs, paragraph_index: 0});
  const ctx1 = articleContextFor(marker, marker.sentence(4));
  assert.deepEqual(ctx1, {paragraphs: payload.paragraphs, paragraph_index: 1});
});

test('dock pre-analysis lifecycle: status, start, polling progress, done, partial retry and cross-article lock cancel', async () => {
  globalThis.document = makeDoc();
  configure({base: 'https://news.test'});
  const marker = makeMarker();
  const calls = [];
  let mode = 'idle';
  let pollCount = 0;

  globalThis.fetch = async (url, init) => {
    const path = String(url).replace('https://news.test', '');
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push([path, body]);
    const json = obj => new Response(JSON.stringify(obj), {status: 200, headers: {'content-type': 'application/json'}});

    if (path === '/api/news/models') {
      return json({provider: 'codebuddy', providers: [{id: 'codebuddy', label: 'CodeBuddy'}], models: [{id: 'm1', name: 'M1', thinking: {mode: 'none', options: [], default: null}}], selected: 'm1', effort: null, efforts: {}});
    }
    if (path === '/api/news/preanalyze/status') {
      if (mode === 'idle') {
        return json({article_id: 'a1', total: 3, cached: 0, model_ready: true, model_error: null, credits: {available: 820, total: 820, used: 0, scope: 'global'}, task: null});
      }
      if (mode === 'running') {
        pollCount++;
        if (pollCount === 1) {
          return json({article_id: 'a1', total: 3, cached: 2, model_ready: true, credits: {available: 819.92, total: 819.92, used: 0, scope: 'global'}, task: {id: 't1', article_id: 'a1', same_article: true, status: 'running', total: 3, completed: 2, failed: 0, throttled: true, credit_used: 0.08, credit_known: true}});
        }
        mode = 'partial-fail';
        return json({
          article_id: 'a1', total: 3, cached: 2, model_ready: true, credits: {available: 819.92, total: 819.92, used: 0, scope: 'global'},
          task: {
            id: 't1', article_id: 'a1', same_article: true, status: 'done', total: 3, completed: 2, failed: 1, retryable_failed: 1,
            credit_used: 0.11, credit_known: true,
            error: {stage: 'format', stage_label: '解析结果', location: '预分析', reason: '回复不符合分析模板', retryable: true, request_id: 'n-1', time: '12:00:00'},
          },
        });
      }
      if (mode === 'locked') {
        return json({
          article_id: 'a1', total: 3, cached: 0, model_ready: true, credits: {available: 819.5, total: 819.5, used: 0, scope: 'global'},
          task: {id: 'other-99', article_id: 'other', same_article: false, title: '另一篇新闻', status: 'running', total: 10, completed: 4, failed: 0, credit_used: 0.25, credit_known: true},
        });
      }
      return json({article_id: 'a1', total: 3, cached: 3, model_ready: true, credits: {available: 819.85, total: 819.85, used: 0, scope: 'global'}, task: {id: 't2', article_id: 'a1', same_article: true, status: 'done', total: 3, completed: 3, failed: 0, credit_used: 0.15, credit_known: true}});
    }
    if (path === '/api/news/preanalyze/start') {
      if (body?.force) {
        mode = 'done';
        return json({article_id: 'a1', total: 3, cached: 3, model_ready: true, credits: {available: 819.7, total: 819.7, used: 0, scope: 'global'}, task: {id: 't3', article_id: 'a1', same_article: true, status: 'done', total: 3, completed: 3, failed: 0, credit_used: 0.15, credit_known: true}});
      }
      mode = 'running';
      return json({article_id: 'a1', total: 3, cached: 1, model_ready: true, credits: {available: 820, total: 820, used: 0, scope: 'global'}, task: {id: 't1', article_id: 'a1', same_article: true, status: 'running', total: 3, completed: 1, failed: 0, credit_used: 0.04, credit_known: true}});
    }
    if (path === '/api/news/preanalyze/retry') {
      mode = 'done';
      return json({article_id: 'a1', total: 3, cached: 3, model_ready: true, credits: {available: 819.85, total: 819.85, used: 0, scope: 'global'}, task: {id: 't2', article_id: 'a1', same_article: true, status: 'done', total: 3, completed: 3, failed: 0, credit_used: 0.15, credit_known: true}});
    }
    if (path === '/api/news/preanalyze/cancel') {
      mode = 'idle';
      return json({article_id: 'a1', total: 3, cached: 0, model_ready: true, task: null});
    }
    return json({});
  };

  const layer = new FakeNode('div');
  let dock;
  const preanalyzer = createPreanalyzer(marker, {onChange: state => dock?.setPreanalyze(state), pollMs: 25});
  dock = mountDock(layer, {onRetokenize: () => {}, preanalyzer});
  const pill = layer.find(n => n.classList.contains('news-dock-button'));
  const actionBtn = layer.find(n => n.classList.contains('news-preanalyze-btn'));
  const restartBtn = layer.find(n => n.classList.contains('news-preanalyze-restart'));
  const creditsRow = layer.find(n => n.classList.contains('news-preanalyze-credits'));
  const creditRemain = layer.find(n => n.classList.contains('news-preanalyze-credit-remain'));
  const creditUsed = layer.find(n => n.classList.contains('news-preanalyze-credit-used'));
  const lockBox = layer.find(n => n.classList.contains('news-preanalyze-lock'));
  const cancelOther = layer.find(n => n.classList.contains('news-preanalyze-cancel-other'));

  // 1) Tokenizing -> Ready auto-fetches status and shows total remaining credits.
  dock.setStatus({state: 'ready', errors: []});
  preanalyzer.setMarkerState('ready');
  await tick(30);
  assert.equal(pill.textContent, '就绪');
  assert.equal(actionBtn.textContent, '预分析全篇（3 句）');
  assert.equal(actionBtn.disabled, false);
  assert.equal(restartBtn.hidden, true);
  assert.equal(creditsRow.hidden, false);
  assert.equal(creditRemain.textContent, '总积分剩余：820');
  assert.equal(creditUsed.hidden, true);

  // 2) Click start -> shows progress and live credit usage, polls until partial failure -> shows retry + restart buttons.
  actionBtn.click();
  await tick(15);
  assert.equal(pill.textContent, '预分析 1/3');
  assert.equal(pill.dataset.state, 'preanalyzing');
  assert.equal(actionBtn.textContent, '取消预分析');
  assert.equal(restartBtn.hidden, true);
  assert.equal(creditUsed.textContent, '本次已耗：0.04');

  await tick(80);
  assert.equal(pill.textContent, '预分析 2/3');
  assert.equal(pill.dataset.state, 'warn');
  assert.equal(actionBtn.textContent, '重试失败的 1 句');
  assert.equal(restartBtn.hidden, false);
  assert.equal(restartBtn.textContent, '重新预分析全篇');
  assert.equal(creditUsed.textContent, '本次消耗：0.11');

  // 3) Click retry -> reaches 3/3 cached -> pill shows 已预分析 and 重新预分析 is available.
  actionBtn.click();
  await tick(30);
  assert.equal(pill.textContent, '已预分析');
  assert.equal(actionBtn.textContent, '全篇已缓存（3/3）');
  assert.equal(actionBtn.disabled, true);
  assert.equal(restartBtn.hidden, false);
  assert.equal(restartBtn.textContent, '重新预分析');
  assert.equal(creditRemain.textContent, '总积分剩余：819.85');
  assert.equal(creditUsed.textContent, '本次消耗：0.15');

  // 3b) Clicking 重新预分析 sends force: true to /api/news/preanalyze/start.
  restartBtn.click();
  await tick(30);
  const forceCall = calls.find(([p, b]) => p === '/api/news/preanalyze/start' && b?.force === true);
  assert.ok(forceCall, 'restart button sends force=true');
  assert.equal(creditRemain.textContent, '总积分剩余：819.7');

  // 4) Another article running -> lock box with independent 取消该任务 button, then unlocks on cancel.
  mode = 'locked';
  await preanalyzer.refresh();
  assert.equal(lockBox.hidden, false);
  assert.match(lockBox.textContent, /另一篇新闻/);
  assert.equal(actionBtn.disabled, true);
  assert.equal(restartBtn.hidden, true);
  assert.equal(creditUsed.textContent, '当前任务已耗：0.25');
  assert.equal(pill.textContent, '就绪');

  cancelOther.click();
  await tick(30);
  const cancelCall = calls.find(([p]) => p === '/api/news/preanalyze/cancel');
  assert.equal(cancelCall[1].task_id, 'other-99');
  assert.equal(lockBox.hidden, true);
  assert.equal(actionBtn.disabled, false);

  // 5) Visibility change triggers refresh when returning to foreground.
  const beforeCount = calls.filter(([p]) => p === '/api/news/preanalyze/status').length;
  globalThis.document.hidden = true;
  globalThis.document.dispatch('visibilitychange');
  globalThis.document.hidden = false;
  globalThis.document.dispatch('visibilitychange');
  await tick(30);
  assert.ok(calls.filter(([p]) => p === '/api/news/preanalyze/status').length > beforeCount);

  preanalyzer.destroy();
});

test('dock analysis model selector configures separate model/effort and avoids refreshing preanalyze on daily model switch', async () => {
  globalThis.document = makeDoc();
  configure({base: 'https://news.test'});
  const marker = makeMarker();
  const calls = [];
  let defaultModel = 'm1';
  let analysisSelected = null;
  let analysisEffort = null;
  const analysisEfforts = {};

  const MODELS = [
    {id: 'm1', name: 'Hy4 flash（免费）', thinking: {mode: 'none', options: [], default: null}},
    {id: 'm2', name: 'Auto（x0.15）', thinking: {mode: 'none', options: [], default: null}},
    {id: 'pro', name: 'Pro Max（x1.5）', thinking: {mode: 'levels', options: ['low', 'high'], default: 'low'}},
  ];

  globalThis.fetch = async (url, init) => {
    const path = String(url).replace('https://news.test', '');
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push([path, body]);
    const json = obj => new Response(JSON.stringify(obj), {status: 200, headers: {'content-type': 'application/json'}});

    if (path === '/api/news/models') {
      return json({
        provider: 'codebuddy',
        providers: [{id: 'codebuddy', label: 'CodeBuddy'}],
        models: MODELS,
        selected: defaultModel,
        effort: null,
        efforts: {},
        analysis: {
          follow_default: analysisSelected === null,
          selected: analysisSelected,
          effective: analysisSelected || defaultModel,
          effort: analysisSelected ? (analysisEffort || 'low') : null,
          efforts: {...analysisEfforts},
        },
      });
    }
    if (path === '/api/news/settings') {
      if (body.scope === 'analysis') {
        if ('model' in body) {
          analysisSelected = body.model;
          analysisEffort = analysisSelected ? (analysisEfforts[analysisSelected] || 'low') : null;
        }
        if (body.effort) {
          analysisEffort = body.effort;
          analysisEfforts[analysisSelected] = body.effort;
        }
        return json({
          scope: 'analysis',
          follow_default: analysisSelected === null,
          selected: analysisSelected,
          effective: analysisSelected || defaultModel,
          effort: analysisSelected ? analysisEffort : null,
        });
      }
      if (body.model) defaultModel = body.model;
      return json({selected: defaultModel, effort: null});
    }
    if (path === '/api/news/preanalyze/status') {
      const effective = analysisSelected || defaultModel;
      return json({
        article_id: 'a1',
        total: 3,
        cached: effective === 'pro' ? 3 : 0,
        model_ready: true,
        model: effective,
        effort: analysisSelected ? analysisEffort : null,
        task: null,
      });
    }
    return json({});
  };

  const layer = new FakeNode('div');
  let dock;
  const preanalyzer = createPreanalyzer(marker, {onChange: state => dock?.setPreanalyze(state), pollMs: 50});
  dock = mountDock(layer, {onRetokenize: () => {}, preanalyzer});

  const pill = layer.find(n => n.classList.contains('news-dock-button'));
  const defaultBtn = layer.find(n => n.classList.contains('news-model'));
  const defaultList = layer.find(n => n.classList.contains('news-model-list'));
  const analysisBtn = layer.find(n => n.classList.contains('news-analysis-model'));
  const analysisList = layer.find(n => n.classList.contains('news-analysis-model-list'));
  const analysisThinkingBox = layer.find(n => n.classList.contains('news-analysis-thinking-box'));

  dock.setStatus({state: 'ready', errors: []});
  preanalyzer.setMarkerState('ready');
  await tick(25);

  // Open dock menu -> loads models and syncs analysis model control.
  pill.click();
  await tick(25);
  assert.equal(defaultBtn.textContent, '模型：Hy4 flash（免费）');
  assert.equal(analysisBtn.textContent, '分析模型：跟随日常模型');
  assert.equal(analysisThinkingBox.hidden, true);

  // Select independent expensive model Pro Max for analysis.
  analysisBtn.click();
  const proOpt = analysisList.findAll(n => n.tagName === 'BUTTON').find(b => b.textContent === 'Pro Max（x1.5）');
  assert.ok(proOpt, 'analysis model list includes Pro Max');
  proOpt.click();
  await tick(30);

  const pickCall = calls.find(([p, b]) => p === '/api/news/settings' && b?.scope === 'analysis' && b?.model === 'pro');
  assert.ok(pickCall, 'posts scope=analysis model=pro');
  assert.equal(analysisBtn.textContent, '分析模型：Pro Max（x1.5）');
  assert.equal(analysisThinkingBox.hidden, false);
  assert.equal(pill.textContent, '已预分析');

  // Change analysis thinking effort to high.
  const highOpt = layer.find(n => n.classList.contains('news-analysis-thinking-option') && n.dataset.effort === 'high');
  assert.ok(highOpt);
  highOpt.click();
  await tick(30);
  const effortCall = calls.find(([p, b]) => p === '/api/news/settings' && b?.scope === 'analysis' && b?.effort === 'high');
  assert.ok(effortCall, 'posts scope=analysis effort=high');
  const highOptAfter = layer.find(n => n.classList.contains('news-analysis-thinking-option') && n.dataset.effort === 'high');
  assert.equal(highOptAfter.getAttribute('aria-pressed'), 'true');

  // Switching daily model to Auto does NOT trigger preanalyze status refresh while analysis model is independent.
  const statusCountBefore = calls.filter(([p]) => p === '/api/news/preanalyze/status').length;
  defaultBtn.click();
  const autoOpt = defaultList.findAll(n => n.tagName === 'BUTTON').find(b => b.textContent === 'Auto（x0.15）');
  autoOpt.click();
  await tick(30);
  assert.equal(defaultBtn.textContent, '模型：Auto（x0.15）');
  assert.equal(calls.filter(([p]) => p === '/api/news/preanalyze/status').length, statusCountBefore);

  // Switch analysis model back to 跟随日常模型 -> hides analysis thinking box & refreshes status.
  analysisBtn.click();
  const followOpt = analysisList.find(n => n.dataset?.followDefault === 'true');
  followOpt.click();
  await tick(30);
  const resetCall = calls.find(([p, b]) => p === '/api/news/settings' && b?.scope === 'analysis' && b?.model === null);
  assert.ok(resetCall, 'posts scope=analysis model=null');
  assert.equal(analysisBtn.textContent, '分析模型：跟随日常模型');
  assert.equal(analysisThinkingBox.hidden, true);
  assert.ok(calls.filter(([p]) => p === '/api/news/preanalyze/status').length > statusCountBefore);

  preanalyzer.destroy();
});
