// Full-article conversation drawer: shares the responsive right-column / mobile bottom-sheet
// layout with panel.mjs (mutually exclusive), keeps conversation history in page memory across
// hide/switch until explicitly cleared or refreshed, and streams replies from POST /api/news/chat
// with the entire news article as context.
import {clientInfo, errorLine, progressLine, streamSSE} from './api.mjs';
import {bindSheetDrag, hideAnimated, node, roundNode, scriptBug, sendIcon, showAnimated, stopIcon} from './chat-ui.mjs';
import {blocksOf, findParts} from './marks.mjs';
import {collectArticlePayload} from './preanalyze.mjs';

export const MAX_CHAT_ROUNDS = 12;
const MAX_CHAT_HISTORY_TEXT = 8000;
const MAX_CHAT_QUESTION = 2000;
const MAX_CHAT_PARAGRAPHS = 200;
const MAX_CHAT_CHARS = 30000;
const MAX_CHAT_TITLE = 200;
const WIDE = matchMedia('(min-width: 900px) and (orientation: landscape)');
const COARSE = matchMedia('(pointer: coarse)');

const cut = (text, limit) => (text.length > limit ? text.slice(0, limit) : text);

function extractTitle(roots) {
  const first = Array.isArray(roots) ? roots[0] : null;
  const raw = (first?.textContent || (typeof document !== 'undefined' ? document.title : '') || '').trim();
  return raw.replace(/\s+/g, ' ').slice(0, MAX_CHAT_TITLE);
}

// Collect full article title + paragraphs: prefers Marker's tokenized payload when ready,
// and falls back directly to DOM blocks so users can chat immediately before tokenizing finishes.
export function collectArticleText(marker, site = null) {
  const payload = collectArticlePayload(marker);
  if (payload.paragraphs.length > 0) {
    return {
      title: (payload.title || '').slice(0, MAX_CHAT_TITLE),
      paragraphs: payload.paragraphs.slice(0, MAX_CHAT_PARAGRAPHS),
    };
  }
  const roots = Array.isArray(marker?.roots) && marker.roots.length
    ? marker.roots
    : (site && typeof document?.querySelector === 'function' ? findParts(site).roots : []);
  const paragraphs = [];
  let totalChars = 0;
  const canWalk = typeof document?.createTreeWalker === 'function'
    && typeof NodeFilter !== 'undefined'
    && typeof Node !== 'undefined';

  for (const root of roots) {
    if (!root) continue;
    const rawBlocks = canWalk ? blocksOf(root).map(b => b.text) : [root.textContent || ''];
    for (const block of rawBlocks) {
      for (const piece of String(block || '').split('\n')) {
        const text = piece.trim();
        if (!text) continue;
        if (paragraphs.length >= MAX_CHAT_PARAGRAPHS || totalChars >= MAX_CHAT_CHARS) break;
        const allowed = MAX_CHAT_CHARS - totalChars;
        const clipped = text.length > allowed ? text.slice(0, allowed) : text;
        if (!clipped) break;
        paragraphs.push(clipped);
        totalChars += clipped.length;
      }
      if (paragraphs.length >= MAX_CHAT_PARAGRAPHS || totalChars >= MAX_CHAT_CHARS) break;
    }
    if (paragraphs.length >= MAX_CHAT_PARAGRAPHS || totalChars >= MAX_CHAT_CHARS) break;
  }
  return {
    title: extractTitle(roots),
    paragraphs,
  };
}

export function mountArticleChat(layer, marker, {site = null, onOpen = null, onVisibilityChange = null} = {}) {
  const root = node('div', 'news-panel news-article-chat');
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '全文对话');
  root.lang = 'zh-CN';

  const head = node('div', 'news-panel-head news-article-chat-head');
  const handle = node('div', 'news-panel-handle');
  handle.setAttribute('aria-hidden', 'true');
  const title = node('h2', 'news-article-chat-title', '全文对话');
  const headActions = node('div', 'news-article-chat-actions');
  const clearButton = node('button', 'news-article-chat-clear', '清空');
  clearButton.type = 'button';
  clearButton.setAttribute('aria-label', '清空对话');
  clearButton.hidden = true;
  const closeButton = node('button', 'news-panel-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭');
  headActions.append(clearButton, closeButton);
  head.append(handle, title, headActions);

  const body = node('div', 'news-panel-body news-article-chat-body');
  const chatList = node('div', 'news-chat');
  chatList.setAttribute('role', 'log');
  chatList.setAttribute('aria-live', 'polite');
  body.append(chatList);

  const form = node('form', 'news-ask');
  const composer = node('div', 'news-ask-box');
  const fieldWrap = node('div', 'news-ask-field');
  fieldWrap.dataset.replicatedValue = '';
  const inputId = 'jlpt-news-article-chat-input';
  const inputLabel = node('label', 'news-sr-only', '输入消息');
  inputLabel.setAttribute('for', inputId);
  const input = node('textarea', 'news-ask-input');
  input.id = inputId;
  input.rows = 1;
  input.placeholder = '想聊点什么…';
  input.maxLength = MAX_CHAT_QUESTION;
  input.enterKeyHint = COARSE.matches ? 'enter' : 'send';
  fieldWrap.append(input);

  const send = node('button', 'news-ask-send');
  send.type = 'submit';
  send.dataset.mode = 'send';
  send.setAttribute('aria-label', '发送');
  send.append(sendIcon(), stopIcon());
  composer.append(inputLabel, fieldWrap, send);
  form.append(composer);

  root.append(head, body, form);
  layer.append(root);

  let history = [];
  let chatRun = 0;
  let asking = null;
  let activeChat = null; // {question, round, reply, text, answer, slot, actions, stopTag}
  let pending = null;    // current unfinished or failed round element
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

  const syncClearButton = () => {
    clearButton.hidden = history.length === 0 && !asking && !pending;
  };

  const syncSendButton = () => {
    const busy = Boolean(asking);
    if (busy) {
      send.type = 'button';
      send.dataset.mode = 'stop';
      send.disabled = false;
      send.setAttribute('aria-label', '停止生成');
    } else {
      send.type = 'submit';
      send.dataset.mode = 'send';
      send.disabled = !input.value.trim();
      send.setAttribute('aria-label', '发送');
    }
    syncClearButton();
  };
  syncSendButton();

  input.addEventListener('input', () => {
    syncFieldSize();
    syncSendButton();
  });

  // IME-safe Enter-to-submit on desktop; touch keyboards keep newline + Send button.
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || COARSE.matches) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submitQuestion();
  });

  send.addEventListener('click', event => {
    if (send.dataset.mode === 'stop') {
      event.preventDefault();
      stopByUser();
    }
  });

  form.addEventListener('submit', event => {
    event.preventDefault();
    submitQuestion();
  });

  const layout = (forceOpen = null) => {
    const open = forceOpen !== null ? forceOpen : (!root.hidden && !root.hasAttribute?.('data-closing'));
    layer.classList.toggle('panel-open', open);
    layer.classList.toggle('panel-wide', open && WIDE.matches);
    layer.classList.toggle('panel-full', open && root.classList.contains('is-full'));
    if (open && !WIDE.matches) document.documentElement.dataset.jlptPanel = 'sheet';
    else delete document.documentElement.dataset.jlptPanel;
  };

  function stopAsking() {
    asking?.abort();
    asking = null;
    activeChat = null;
    chatRun++;
    pending?.remove();
    pending = null;
    syncSendButton();
  }

  function stopByUser() {
    if (!asking || !activeChat) return;
    const snap = activeChat;
    asking.abort();
    asking = null;
    activeChat = null;
    chatRun++;
    if (snap.reply.trim()) {
      history.push({q: snap.question, a: snap.reply, stopped: true});
      snap.round.classList.remove('is-pending', 'is-streaming');
      snap.slot.remove();
      snap.actions.hidden = false;
      snap.stopTag.hidden = false;
      pending = null;
    } else {
      pending?.remove();
      pending = null;
      if (!input.value.trim()) {
        input.value = snap.question;
        syncFieldSize();
      }
    }
    syncSendButton();
  }

  function sendMessage(question) {
    stopAsking();
    const run = chatRun;
    const {round, content, answer, text, actions, stopTag} = roundNode(question);
    round.classList.add('is-pending');
    const slot = node('div', 'news-chat-slot');
    content.append(slot);
    pending = round;
    chatList.append(round);

    const article = collectArticleText(marker, site);
    if (!article.paragraphs.length) {
      round.classList.add('is-error');
      slot.replaceChildren(errorLine(
        clientInfo('当前页面尚未提取到新闻正文', '/api/news/chat'),
        () => { if (pending === round) sendMessage(question); },
      ));
      syncSendButton();
      scrollChatToBottom(true);
      return;
    }

    const controller = asking = new AbortController();
    const live = () => run === chatRun && !controller.signal.aborted;
    const payloadHistory = history.slice(-MAX_CHAT_ROUNDS).map(({q, a}) => ({
      q: cut(q, MAX_CHAT_HISTORY_TEXT),
      a: cut(a, MAX_CHAT_HISTORY_TEXT),
    }));

    const progress = progressLine('正在发送…');
    slot.append(progress);
    const currentChat = activeChat = {question, round, reply: '', text, answer, slot, actions, stopTag};
    syncSendButton();
    scrollChatToBottom(true);

    const finish = () => {
      asking = null;
      if (activeChat === currentChat) activeChat = null;
      syncSendButton();
    };

    const handlers = {
      progress(data) { progress.textContent = data.text; },
      delta(data) {
        currentChat.reply += data.text || '';
        if (currentChat.reply) {
          answer.hidden = false;
          round.classList.add('is-streaming');
          text.textContent = currentChat.reply;
          progress.remove();
          scrollChatToBottom(false);
        }
      },
      done() {
        history.push({q: question, a: currentChat.reply});
        round.classList.remove('is-pending', 'is-streaming');
        slot.remove();
        actions.hidden = !currentChat.reply.trim();
        pending = null;
        finish();
        scrollChatToBottom(false);
      },
      error(data) {
        round.classList.remove('is-streaming');
        round.classList.add('is-error');
        if (!currentChat.reply) answer.hidden = true;
        slot.replaceChildren(errorLine(data, () => { if (pending === round) sendMessage(question); }));
        finish();
        scrollChatToBottom(false);
      },
    };

    streamSSE('/api/news/chat', {
      title: article.title,
      paragraphs: article.paragraphs,
      history: payloadHistory,
      question,
    }, {
      signal: controller.signal,
      onEvent(name, data) {
        if (live()) handlers[name]?.(data);
      },
    }).catch(error => {
      if (live()) handlers.error(scriptBug(error, '/api/news/chat'));
    });
  }

  function submitQuestion() {
    const question = input.value.trim();
    if (!question || asking) return;
    input.value = '';
    syncFieldSize();
    sendMessage(question);
  }

  function open() {
    if (!root.hidden && !root.hasAttribute?.('data-closing')) {
      if (!COARSE.matches) input.focus?.({preventScroll: true});
      return;
    }
    onOpen?.();
    showAnimated(root);
    layout(true);
    onVisibilityChange?.(true);
    scrollChatToBottom(false);
    if (!COARSE.matches) input.focus?.({preventScroll: true});
  }

  function hide({immediate = false} = {}) {
    if (root.hidden || root.hasAttribute?.('data-closing')) return;
    root.classList.remove('is-full', 'is-dragging');
    root.style.removeProperty('--sheet-height');
    layer.classList.remove('panel-dragging');
    hideAnimated(root, {immediate});
    layout(false);
    onVisibilityChange?.(false);
  }

  function clear() {
    stopAsking();
    history = [];
    chatList.replaceChildren();
    syncSendButton();
  }

  function toggle() {
    if (root.hidden || root.hasAttribute?.('data-closing')) open();
    else hide();
  }

  clearButton.addEventListener('click', clear);
  closeButton.addEventListener('click', () => hide());

  const onKeyDown = event => {
    if (event.key === 'Escape' && !root.hidden) hide();
  };
  document.addEventListener('keydown', onKeyDown);

  const cleanupDrag = bindSheetDrag(root, handle, layer, {
    wide: WIDE,
    onClose: hide,
    onLayout: layout,
  });

  const onWideChange = () => {
    if (root.hidden) return;
    root.classList.remove('is-full');
    layout();
  };
  WIDE.addEventListener?.('change', onWideChange);

  return {
    open,
    hide,
    toggle,
    clear,
    isOpen: () => !root.hidden && !root.hasAttribute?.('data-closing'),
    destroy() {
      clear();
      hide({immediate: true});
      cleanupDrag();
      document.removeEventListener?.('keydown', onKeyDown);
      WIDE.removeEventListener?.('change', onWideChange);
      root.remove();
    },
  };
}
