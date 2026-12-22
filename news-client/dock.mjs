// The small round button at the bottom right: shows how marking the page is going and opens a
// menu with the model every news request uses (「模型：××」, a list of the models CodeBuddy
// offers; choosing one is saved on the server), the 外观 switch (follow the page / light / dark,
// theme.mjs), the error lines and 重新分词. Lives in the
// <jlpt-news> shadow root's layer.
import {clientInfo, errorLine, getJSON, NewsFailure, postJSON} from './api.mjs';
import {chatIcon} from './chat-ui.mjs';
import {getThemeMode, onThemeMode, setThemeMode} from './theme.mjs';

const LABELS = {tokenizing: '分词中…', ready: '就绪', error: '出错'};

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

const failure = (error, path) => error instanceof NewsFailure ? error.info : clientInfo(`脚本出错：${error?.message || error}`, path);

const DEFAULT_PROVIDERS = [
  {id: 'codebuddy', label: 'CodeBuddy'},
];

const EFFORT_LABELS = {
  off: '关闭',
  on: '开启',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
};

// The provider switcher (shown only when >1 provider exists) + 「模型：××」 + 「思考强度/模式」 section.
function modelRow({onModelsLoaded, onSettingsChange} = {}) {
  const row = node('div', 'news-model-row');
  const providerGroup = node('div', 'news-provider');
  providerGroup.setAttribute('role', 'group');
  providerGroup.setAttribute('aria-label', '模型来源');
  const button = node('button', 'news-model', '模型：未选择');
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  const panel = node('div', 'news-model-panel');
  panel.hidden = true;
  const list = node('ul', 'news-model-list');
  panel.append(list);
  const problem = node('div', 'news-model-problem');
  const thinkingBox = node('div', 'news-thinking-box');
  thinkingBox.hidden = true;
  const thinkingLabel = node('div', 'news-thinking-label', '思考强度');
  const thinkingGroup = node('div', 'news-thinking');
  thinkingGroup.setAttribute('role', 'group');
  thinkingBox.append(thinkingLabel, thinkingGroup);
  row.append(providerGroup, button, panel, problem, thinkingBox);

  let provider = 'codebuddy';
  let providers = DEFAULT_PROVIDERS;
  let models = [];
  let selected = null;
  let effort = null;
  let effortsMap = {};
  let loadSeq = 0;

  const showProvider = () => {
    for (const option of providerGroup.children) {
      option.setAttribute('aria-pressed', String(option.dataset.provider === provider));
    }
  };

  function renderProviders(nextProviders) {
    providers = nextProviders;
    const multiple = providers.length > 1;
    providerGroup.hidden = !multiple;
    if (!multiple) {
      providerGroup.replaceChildren();
      return;
    }
    providerGroup.replaceChildren(...providers.map(item => {
      const option = node('button', 'news-provider-option', item.label || item.id);
      option.type = 'button';
      option.dataset.provider = item.id;
      option.addEventListener('click', () => pickProvider(item.id));
      return option;
    }));
    showProvider();
  }

  const showLabel = () => {
    const found = models.find(model => model.id === selected);
    button.textContent = !selected ? '模型：未选择' : found ? `模型：${found.name || found.id}` : `模型：${selected}（不可用）`;
  };

  function renderThinking() {
    const found = models.find(model => model.id === selected);
    const thinking = found?.thinking;
    if (!thinking || thinking.mode === 'none') {
      thinkingBox.hidden = true;
      thinkingGroup.replaceChildren();
      return;
    }
    const title = thinking.mode === 'levels' ? '思考强度' : '思考模式';
    thinkingBox.hidden = false;
    thinkingLabel.textContent = title;
    thinkingGroup.setAttribute('aria-label', title);
    const options = Array.isArray(thinking.options) ? thinking.options : [];
    if (thinking.mode === 'fixed') {
      const level = options[0] || thinking.default || 'high';
      const fixed = node('div', 'news-thinking-fixed', `固定开启（${level}，不支持关闭）`);
      fixed.setAttribute('aria-disabled', 'true');
      thinkingGroup.className = 'news-thinking-static';
      thinkingGroup.replaceChildren(fixed);
      return;
    }
    thinkingGroup.className = 'news-thinking';
    const current = (effort && options.includes(effort))
      ? effort
      : (effortsMap[selected] && options.includes(effortsMap[selected]))
        ? effortsMap[selected]
        : thinking.default;
    thinkingGroup.replaceChildren(...options.map(opt => {
      const option = node('button', 'news-thinking-option', EFFORT_LABELS[opt] || opt);
      option.type = 'button';
      option.dataset.effort = opt;
      option.setAttribute('aria-pressed', String(opt === current));
      option.addEventListener('click', () => pickEffort(opt));
      return option;
    }));
  }

  function renderList() {
    list.replaceChildren(...models.map(model => {
      const item = node('li');
      const choose = node('button', '', model.name || model.id);
      choose.type = 'button';
      if (model.id === selected) choose.setAttribute('aria-current', 'true');
      choose.addEventListener('click', () => pick(model.id));
      item.append(choose);
      return item;
    }));
  }

  function setOpen(open) {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  }

  async function pick(id) {
    problem.replaceChildren();
    try {
      const result = await postJSON('/api/news/settings', {model: id});
      selected = result.selected;
      effort = result.effort ?? null;
      showLabel();
      renderList();
      renderThinking();
      setOpen(false);
      onSettingsChange?.({kind: 'model', provider, selected, effort});
    } catch (error) {
      problem.replaceChildren(errorLine(failure(error, '/api/news/settings'), () => pick(id)));
    }
  }

  async function pickEffort(nextEffort) {
    if (nextEffort === effort && !problem.childElementCount) return;
    const prev = effort;
    const seq = ++loadSeq;
    effort = nextEffort;
    renderThinking();
    problem.replaceChildren();
    try {
      const result = await postJSON('/api/news/settings', {effort: nextEffort});
      if (seq !== loadSeq) return;
      effort = result.effort ?? nextEffort;
      if (selected) effortsMap[selected] = effort;
      renderThinking();
      onSettingsChange?.({kind: 'effort', provider, selected, effort});
    } catch (error) {
      if (seq !== loadSeq) return;
      effort = prev;
      renderThinking();
      problem.replaceChildren(errorLine(failure(error, '/api/news/settings'), () => pickEffort(nextEffort)));
    }
  }

  async function pickProvider(nextId) {
    if (nextId === provider && !problem.childElementCount) return;
    const prev = provider;
    const seq = ++loadSeq;
    loading = null;
    provider = nextId;
    showProvider();
    problem.replaceChildren();
    try {
      const result = await postJSON('/api/news/settings', {provider: nextId});
      if (seq !== loadSeq) return;
      provider = result.provider || nextId;
      models = [];
      selected = result.selected ?? null;
      effort = result.effort ?? null;
      effortsMap = {};
      showProvider();
      showLabel();
      renderList();
      renderThinking();
      await load(true);
      onSettingsChange?.({kind: 'provider', provider, selected, effort});
    } catch (error) {
      if (seq !== loadSeq) return;
      provider = prev;
      showProvider();
      setOpen(true);
      problem.replaceChildren(errorLine(failure(error, '/api/news/settings'), () => pickProvider(nextId)));
    }
  }

  // One request at a time: opening the menu and then the list right away asks once.
  let loading = null;
  function load(force = false) {
    if (loading && !force) return loading;
    const seq = ++loadSeq;
    problem.replaceChildren();
    const current = getJSON('/api/news/models').then(data => {
      if (seq !== loadSeq) return;
      if (Array.isArray(data.providers) && data.providers.length) renderProviders(data.providers);
      if (typeof data.provider === 'string' && data.provider) provider = data.provider;
      showProvider();
      models = data.models || [];
      selected = data.selected || null;
      effort = data.effort ?? null;
      effortsMap = (data.efforts && typeof data.efforts === 'object') ? {...data.efforts} : {};
      showLabel();
      renderList();
      renderThinking();
      onModelsLoaded?.({provider, models, selected, effort, analysis: data.analysis || null});
    }, error => {
      if (seq !== loadSeq) return;
      models = [];
      effort = null;
      renderList();
      renderThinking();
      showLabel();
      setOpen(true);
      problem.replaceChildren(errorLine(failure(error, '/api/news/models'), () => load(true)));
    }).finally(() => {
      if (loading === current) loading = null;
    });
    loading = current;
    return current;
  }

  renderProviders(providers);

  button.addEventListener('click', () => {
    const open = panel.hidden;
    setOpen(open);
    if (open) load();
  });
  return {row, load, close: () => setOpen(false)};
}

const THEMES = [['auto', '跟随页面'], ['light', '浅色'], ['dark', '深色']];

// The 「外观」 row: three buttons in a segmented control; the pressed one is the current mode.
function themeRow() {
  const row = node('div', 'news-theme');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', '外观');
  const buttons = THEMES.map(([mode, label]) => {
    const button = node('button', 'news-theme-option', label);
    button.type = 'button';
    button.dataset.mode = mode;
    button.addEventListener('click', () => setThemeMode(mode));
    return button;
  });
  const show = mode => { for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.mode === mode)); };
  onThemeMode(show);
  show(getThemeMode());
  row.append(...buttons);
  return row;
}

function formatCredit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0 && value > 0) return '<0.01';
  return Number(rounded.toFixed(2)).toString();
}

function analysisModelControl({onSettingsChange, requestModels} = {}) {
  const box = node('div', 'news-analysis-model-box');
  const button = node('button', 'news-analysis-model', '分析模型：跟随日常模型');
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  const panel = node('div', 'news-analysis-model-panel');
  panel.hidden = true;
  const list = node('ul', 'news-analysis-model-list');
  panel.append(list);
  const problem = node('div', 'news-analysis-model-problem');
  const thinkingBox = node('div', 'news-analysis-thinking-box');
  thinkingBox.hidden = true;
  const thinkingLabel = node('div', 'news-analysis-thinking-label', '思考强度');
  const thinkingGroup = node('div', 'news-analysis-thinking');
  thinkingGroup.setAttribute('role', 'group');
  thinkingBox.append(thinkingLabel, thinkingGroup);
  box.append(button, panel, problem, thinkingBox);

  let models = [];
  let followDefault = true;
  let selected = null;
  let effort = null;
  let effortsMap = {};
  let saveSeq = 0;

  const showLabel = () => {
    if (followDefault || !selected) {
      button.textContent = '分析模型：跟随日常模型';
      return;
    }
    const found = models.find(model => model.id === selected);
    button.textContent = found ? `分析模型：${found.name || found.id}` : `分析模型：${selected}（不可用）`;
  };

  function renderThinking() {
    if (followDefault || !selected) {
      thinkingBox.hidden = true;
      thinkingGroup.replaceChildren();
      return;
    }
    const found = models.find(model => model.id === selected);
    const thinking = found?.thinking;
    if (!thinking || thinking.mode === 'none') {
      thinkingBox.hidden = true;
      thinkingGroup.replaceChildren();
      return;
    }
    const title = thinking.mode === 'levels' ? '思考强度' : '思考模式';
    thinkingBox.hidden = false;
    thinkingLabel.textContent = title;
    thinkingGroup.setAttribute('aria-label', `分析${title}`);
    const options = Array.isArray(thinking.options) ? thinking.options : [];
    if (thinking.mode === 'fixed') {
      const level = options[0] || thinking.default || 'high';
      const fixed = node('div', 'news-analysis-thinking-fixed', `固定开启（${level}，不支持关闭）`);
      fixed.setAttribute('aria-disabled', 'true');
      thinkingGroup.className = 'news-analysis-thinking-static';
      thinkingGroup.replaceChildren(fixed);
      return;
    }
    thinkingGroup.className = 'news-analysis-thinking';
    const current = (effort && options.includes(effort))
      ? effort
      : (effortsMap[selected] && options.includes(effortsMap[selected]))
        ? effortsMap[selected]
        : thinking.default;
    thinkingGroup.replaceChildren(...options.map(opt => {
      const option = node('button', 'news-analysis-thinking-option', EFFORT_LABELS[opt] || opt);
      option.type = 'button';
      option.dataset.effort = opt;
      option.setAttribute('aria-pressed', String(opt === current));
      option.addEventListener('click', () => pickEffort(opt));
      return option;
    }));
  }

  function renderList() {
    const items = [];
    const followLi = node('li');
    const followBtn = node('button', '', '跟随日常模型');
    followBtn.type = 'button';
    followBtn.dataset.followDefault = 'true';
    if (followDefault) followBtn.setAttribute('aria-current', 'true');
    followBtn.addEventListener('click', () => pick(null));
    followLi.append(followBtn);
    items.push(followLi);

    for (const model of models) {
      const item = node('li');
      const choose = node('button', '', model.name || model.id);
      choose.type = 'button';
      if (!followDefault && model.id === selected) choose.setAttribute('aria-current', 'true');
      choose.addEventListener('click', () => pick(model.id));
      item.append(choose);
      items.push(item);
    }
    list.replaceChildren(...items);
  }

  function setOpen(open) {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  }

  async function pick(id) {
    const seq = ++saveSeq;
    problem.replaceChildren();
    try {
      const result = await postJSON('/api/news/settings', {scope: 'analysis', model: id});
      if (seq !== saveSeq) return;
      followDefault = Boolean(result.follow_default);
      selected = result.selected ?? null;
      effort = result.effort ?? null;
      showLabel();
      renderList();
      renderThinking();
      setOpen(false);
      onSettingsChange?.();
    } catch (error) {
      if (seq !== saveSeq) return;
      problem.replaceChildren(errorLine(failure(error, '/api/news/settings'), () => pick(id)));
    }
  }

  async function pickEffort(nextEffort) {
    if (followDefault || !selected) return;
    if (nextEffort === effort && !problem.childElementCount) return;
    const prev = effort;
    const seq = ++saveSeq;
    effort = nextEffort;
    renderThinking();
    problem.replaceChildren();
    try {
      const result = await postJSON('/api/news/settings', {scope: 'analysis', effort: nextEffort});
      if (seq !== saveSeq) return;
      effort = result.effort ?? nextEffort;
      if (selected) effortsMap[selected] = effort;
      renderThinking();
      onSettingsChange?.();
    } catch (error) {
      if (seq !== saveSeq) return;
      effort = prev;
      renderThinking();
      problem.replaceChildren(errorLine(failure(error, '/api/news/settings'), () => pickEffort(nextEffort)));
    }
  }

  function sync({models: nextModels, analysis} = {}) {
    if (Array.isArray(nextModels)) models = nextModels;
    if (analysis && typeof analysis === 'object') {
      followDefault = analysis.follow_default !== false && !analysis.selected;
      selected = analysis.selected ?? null;
      effort = analysis.effort ?? null;
      effortsMap = (analysis.efforts && typeof analysis.efforts === 'object') ? {...analysis.efforts} : {};
    }
    showLabel();
    renderList();
    renderThinking();
  }

  button.addEventListener('click', () => {
    const open = panel.hidden;
    setOpen(open);
    if (open && !models.length) requestModels?.();
  });

  renderList();
  return {
    box,
    sync,
    isFollowingDefault: () => followDefault,
    close: () => setOpen(false),
  };
}

function preanalyzeSection(preanalyzer, {analysisModel = null} = {}) {
  const box = node('div', 'news-preanalyze');
  const head = node('div', 'news-preanalyze-head');
  const title = node('span', 'news-preanalyze-title', '全篇预分析');
  const count = node('span', 'news-preanalyze-count');
  head.append(title, count);

  const meta = node('div', 'news-preanalyze-meta', '等待分词完成…');
  const creditsRow = node('div', 'news-preanalyze-credits');
  creditsRow.hidden = true;
  const creditsRemain = node('span', 'news-preanalyze-credit-remain');
  const creditsUsed = node('span', 'news-preanalyze-credit-used');
  creditsRow.append(creditsRemain, creditsUsed);

  const bar = node('div', 'news-preanalyze-bar');
  bar.hidden = true;
  const fill = node('div', 'news-preanalyze-fill');
  bar.append(fill);

  const lockBox = node('div', 'news-preanalyze-lock');
  lockBox.hidden = true;
  const lockText = node('p', 'news-preanalyze-lock-text');
  const cancelOtherBtn = node('button', 'news-preanalyze-cancel-other', '取消该任务');
  cancelOtherBtn.type = 'button';
  lockBox.append(lockText, cancelOtherBtn);

  const actions = node('div', 'news-preanalyze-actions');
  const actionBtn = node('button', 'news-preanalyze-btn', '等待分词完成…');
  actionBtn.type = 'button';
  actionBtn.disabled = true;

  const restartBtn = node('button', 'news-preanalyze-restart', '重新预分析');
  restartBtn.type = 'button';
  restartBtn.hidden = true;
  actions.append(actionBtn, restartBtn);

  const problem = node('div', 'news-preanalyze-problem');
  box.append(...[head, analysisModel?.box, meta, creditsRow, bar, lockBox, actions, problem].filter(Boolean));

  let current = preanalyzer.getState();
  let mode = 'idle'; // 'idle' | 'running' | 'retry' | 'done' | 'locked' | 'disabled'

  actionBtn.addEventListener('click', () => {
    if (actionBtn.disabled) return;
    if (mode === 'running') {
      preanalyzer.cancel(current.task?.id);
    } else if (mode === 'retry') {
      preanalyzer.retry();
    } else if (mode === 'idle') {
      preanalyzer.start();
    }
  });

  restartBtn.addEventListener('click', () => {
    if (restartBtn.disabled || restartBtn.hidden) return;
    preanalyzer.restart?.();
  });

  cancelOtherBtn.addEventListener('click', () => {
    if (cancelOtherBtn.disabled) return;
    preanalyzer.cancel(current.task?.id);
  });

  function renderCredits(credits, sameTask, otherRunning) {
    const hasRemain = Boolean(credits && typeof credits.available === 'number' && Number.isFinite(credits.available));
    const remainText = hasRemain ? `总积分剩余：${formatCredit(credits.available)}` : '';

    let usedText = '';
    const activeTask = sameTask || otherRunning;
    if (activeTask) {
      const label = activeTask.status === 'running'
        ? (sameTask ? '本次已耗' : '当前任务已耗')
        : '本次消耗';
      if (activeTask.credit_known) {
        usedText = `${label}：${formatCredit(activeTask.credit_used)}`;
      } else if (activeTask.status === 'running' || (sameTask && sameTask.status === 'done' && activeTask.credit_unmeasured_calls === 0)) {
        usedText = `${label}：0`;
      }
    }

    creditsRemain.textContent = remainText;
    creditsRemain.hidden = !remainText;
    creditsUsed.textContent = usedText;
    creditsUsed.hidden = !usedText;
    creditsRow.hidden = !remainText && !usedText;
  }

  function render(state) {
    current = state;
    const {markerState, total, cached, credits, task, busy, error} = state;
    const sameTask = task && task.same_article ? task : null;
    const otherRunning = task && !task.same_article && task.status === 'running' ? task : null;
    const sameRunning = sameTask && sameTask.status === 'running';
    const allCached = total > 0 && cached >= total;

    // Progress bar & summary
    bar.hidden = true;
    fill.className = 'news-preanalyze-fill';
    lockBox.hidden = true;
    count.textContent = total > 0 ? `${sameRunning ? sameTask.completed : cached}/${total}` : '';
    renderCredits(credits, sameTask, otherRunning);

    if (otherRunning) {
      lockBox.hidden = false;
      const name = otherRunning.title ? `《${otherRunning.title}》` : '另一篇文章';
      lockText.textContent = `正在预分析 ${name}（${otherRunning.completed}/${otherRunning.total}）`;
      cancelOtherBtn.disabled = busy;
      cancelOtherBtn.textContent = busy ? '正在取消…' : '取消该任务';
    }

    if (markerState === 'tokenizing') {
      meta.textContent = '等待分词完成后可预分析全篇';
      mode = 'disabled';
      actionBtn.className = 'news-preanalyze-btn';
      actionBtn.textContent = '等待分词完成…';
      actionBtn.disabled = true;
    } else if (total === 0) {
      meta.textContent = '当前页面没有可预分析的句子';
      mode = 'disabled';
      actionBtn.className = 'news-preanalyze-btn';
      actionBtn.textContent = '无可分析句子';
      actionBtn.disabled = true;
    } else if (sameRunning) {
      const pct = Math.max(0, Math.min(100, Math.round((sameTask.completed / Math.max(1, sameTask.total)) * 100)));
      bar.hidden = false;
      fill.style.width = `${pct}%`;
      const parts = [`正在预分析 ${sameTask.completed}/${sameTask.total} 句`];
      if (sameTask.failed > 0) parts.push(`失败 ${sameTask.failed}`);
      if (sameTask.throttled) parts.push('已降速');
      meta.textContent = parts.join(' · ');
      mode = 'running';
      actionBtn.className = 'news-preanalyze-btn is-cancel';
      actionBtn.textContent = busy ? '正在取消…' : '取消预分析';
      actionBtn.disabled = busy;
    } else if (allCached) {
      bar.hidden = false;
      fill.style.width = '100%';
      fill.classList.add('is-done');
      meta.textContent = `全篇 ${total} 句均已缓存，阅读时可秒开`;
      mode = 'done';
      actionBtn.className = 'news-preanalyze-btn is-done';
      actionBtn.textContent = `全篇已缓存（${total}/${total}）`;
      actionBtn.disabled = true;
    } else if (otherRunning) {
      meta.textContent = cached > 0
        ? `本篇已缓存 ${cached}/${total} 句，需等待或先取消另一篇任务`
        : `本篇共 ${total} 句，需等待或先取消另一篇任务`;
      mode = 'locked';
      actionBtn.className = 'news-preanalyze-btn';
      actionBtn.textContent = cached > 0 ? `预分析剩余 ${total - cached} 句` : `预分析全篇（${total} 句）`;
      actionBtn.disabled = true;
    } else if (sameTask && sameTask.status === 'done' && sameTask.failed > 0) {
      const remaining = total - cached;
      const pct = Math.max(0, Math.min(100, Math.round((cached / Math.max(1, total)) * 100)));
      bar.hidden = false;
      fill.style.width = `${pct}%`;
      fill.classList.add('is-warn');
      meta.textContent = `已完成 ${cached}/${total} 句，${sameTask.failed} 句失败`;
      mode = 'retry';
      actionBtn.className = 'news-preanalyze-btn is-primary';
      actionBtn.textContent = busy ? '正在启动…' : `重试失败的 ${remaining} 句`;
      actionBtn.disabled = busy;
    } else if (sameTask && sameTask.status === 'failed') {
      const remaining = total - cached;
      meta.textContent = `预分析已中止（已缓存 ${cached}/${total} 句）`;
      mode = 'idle';
      actionBtn.className = 'news-preanalyze-btn is-primary';
      actionBtn.textContent = busy ? '正在启动…' : (cached > 0 ? `继续预分析剩余 ${remaining} 句` : `重新预分析全篇（${total} 句）`);
      actionBtn.disabled = busy;
    } else if (sameTask && sameTask.status === 'cancelled') {
      const remaining = total - cached;
      meta.textContent = `已取消（已缓存 ${cached}/${total} 句）`;
      mode = 'idle';
      actionBtn.className = 'news-preanalyze-btn is-primary';
      actionBtn.textContent = busy ? '正在启动…' : (cached > 0 ? `预分析剩余 ${remaining} 句` : `预分析全篇（${total} 句）`);
      actionBtn.disabled = busy;
    } else {
      const remaining = total - cached;
      meta.textContent = cached > 0 ? `已缓存 ${cached}/${total} 句` : `共 ${total} 句，点击后后台逐句预分析`;
      mode = 'idle';
      actionBtn.className = 'news-preanalyze-btn is-primary';
      actionBtn.textContent = busy ? '正在启动…' : (cached > 0 ? `预分析剩余 ${remaining} 句` : `预分析全篇（${total} 句）`);
      actionBtn.disabled = busy;
    }

    const canRestart = markerState === 'ready' && total > 0 && cached > 0 && !sameRunning && !otherRunning;
    restartBtn.hidden = !canRestart;
    restartBtn.disabled = busy || !canRestart;
    restartBtn.textContent = busy ? '正在启动…' : (allCached ? '重新预分析' : '重新预分析全篇');

    // Error display: action error takes priority, otherwise show same-article task failure reason.
    const shownError = error || (sameTask && !sameRunning && (sameTask.status === 'failed' || sameTask.failed > 0) ? sameTask.error : null);
    if (shownError) {
      const retryCb = shownError.retryable && !otherRunning && !sameRunning
        ? () => (mode === 'retry' ? preanalyzer.retry() : preanalyzer.start())
        : null;
      problem.replaceChildren(errorLine(shownError, retryCb));
    } else {
      problem.replaceChildren();
    }
  }

  render(current);
  return {box, render};
}

// -> {setStatus({state, errors}), setPreanalyze(state), setChatOpen(open)}
export function mountDock(layer, {onRetokenize, preanalyzer = null, onToggleChat = null}) {
  const dock = node('div', 'news-dock');
  const menu = node('div', 'news-dock-menu');
  menu.hidden = true;
  let model;
  const analysisModel = preanalyzer
    ? analysisModelControl({
      onSettingsChange: () => preanalyzer?.onSettingsChanged?.(),
      requestModels: () => model?.load(),
    })
    : null;
  model = modelRow({
    onModelsLoaded: data => analysisModel?.sync(data),
    onSettingsChange: ({kind} = {}) => {
      if (!analysisModel || kind === 'provider' || analysisModel.isFollowingDefault()) {
        preanalyzer?.onSettingsChanged?.();
      }
    },
  });
  const preanalyzeUi = preanalyzer ? preanalyzeSection(preanalyzer, {analysisModel}) : null;
  const errors = node('div', 'news-dock-errors');
  const retokenize = node('button', 'news-dock-action', '重新分词');
  retokenize.type = 'button';
  retokenize.addEventListener('click', () => onRetokenize());
  menu.append(...[model.row, themeRow(), preanalyzeUi?.box, errors, retokenize].filter(Boolean));
  const bar = node('div', 'news-dock-bar');
  let chatButton = null;
  if (onToggleChat) {
    chatButton = node('button', 'news-dock-chat');
    chatButton.type = 'button';
    chatButton.setAttribute('aria-expanded', 'false');
    chatButton.setAttribute('aria-label', '全文对话');
    chatButton.append(chatIcon(), node('span', '', '全文对话'));
    chatButton.addEventListener('click', () => {
      if (!menu.hidden) setMenuOpen(false);
      onToggleChat();
    });
    bar.append(chatButton);
  }
  const button = node('button', 'news-dock-button');
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  bar.append(button);

  let markerStatus = {state: 'tokenizing', errors: []};
  let preanalyzeState = preanalyzer ? preanalyzer.getState() : null;

  function renderButton() {
    const {state} = markerStatus;
    if (state !== 'ready' || !preanalyzeState) {
      button.textContent = LABELS[state] || state;
      button.dataset.state = state;
      return;
    }
    const {total, cached, task} = preanalyzeState;
    const sameTask = task && task.same_article ? task : null;
    if (sameTask && sameTask.status === 'running') {
      button.textContent = `预分析 ${sameTask.completed}/${sameTask.total}`;
      button.dataset.state = 'preanalyzing';
    } else if (total > 0 && cached >= total) {
      button.textContent = '已预分析';
      button.dataset.state = 'ready';
    } else if (sameTask && ((sameTask.status === 'done' && sameTask.failed > 0) || sameTask.status === 'failed')) {
      button.textContent = `预分析 ${cached}/${total}`;
      button.dataset.state = 'warn';
    } else {
      button.textContent = LABELS[state] || state;
      button.dataset.state = state;
    }
  }

  function setMenuOpen(open) {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) {
      model.load();
      preanalyzer?.onMenuOpen?.();
    } else {
      model.close();
      analysisModel?.close();
    }
  }

  button.addEventListener('click', () => setMenuOpen(menu.hidden));
  // Tapping outside the dock (e.g. a word on the page to look it up) or pressing Escape closes the menu.
  document.addEventListener('pointerdown', event => {
    if (!menu.hidden && !event.composedPath().includes(dock)) setMenuOpen(false);
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) setMenuOpen(false);
  });
  dock.append(menu, bar);
  layer.append(dock);
  renderButton();

  return {
    setStatus({state, errors: list}) {
      markerStatus = {state, errors: list};
      renderButton();
      errors.replaceChildren(...list.map(info => errorLine(info, onRetokenize)));
    },
    setPreanalyze(nextState) {
      preanalyzeState = nextState;
      preanalyzeUi?.render(nextState);
      renderButton();
    },
    setChatOpen(open) {
      chatButton?.setAttribute('aria-expanded', String(Boolean(open)));
    },
  };
}
