// Shared Gemini-style chat UI primitives (icons, copy button, Q&A rounds, bottom-sheet drag)
// reused by panel.mjs (sentence analysis follow-up) and chat.mjs (full-article conversation).
import {clientInfo} from './api.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function svg(className, viewBox, build) {
  const el = typeof document.createElementNS === 'function'
    ? document.createElementNS(SVG_NS, 'svg')
    : document.createElement('svg');
  if (className) el.setAttribute('class', className);
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('focusable', 'false');
  build(el);
  return el;
}

export function svgEl(tag, attrs) {
  const el = typeof document.createElementNS === 'function'
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

let sparkleSeq = 0;
export function sparkleIcon() {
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

export function sendIcon() {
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

export function stopIcon() {
  return svg('news-icon-stop', '0 0 24 24', root => {
    root.append(svgEl('rect', {x: '6.5', y: '6.5', width: '11', height: '11', rx: '2.5', fill: 'currentColor'}));
  });
}

export function copyIcon() {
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

export function checkIcon() {
  return svg('news-icon-check', '0 0 24 24', root => {
    root.append(svgEl('path', {
      d: 'M5 12.5l4.5 4.5L19 7.5',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2.1',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }));
  });
}

export function chatIcon() {
  return svg('news-icon-chat', '0 0 24 24', root => {
    root.append(svgEl('path', {
      d: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.9',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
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

export async function copyAnswer(button, tip, getText) {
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

export function roundNode(question, initialAnswer = '') {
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

// A failure of the script's own code (streamSSE rejects when a handler throws).
export function scriptBug(error, path) {
  console.error(error);
  return clientInfo(`脚本出错：${error?.message || error}`, path);
}

// Bottom sheet drag gesture: drag handle up to full screen, down to half height or close.
export function bindSheetDrag(root, handle, layer, {wide, openPx = 60, closePx = 80, onClose, onLayout}) {
  let sheetDrag = null; // {pointerId, y, height, full}
  const dragging = on => {
    root.classList.toggle('is-dragging', on);
    layer.classList.toggle('panel-dragging', on);
  };

  const onPointerDown = event => {
    if (wide.matches || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    sheetDrag = {
      pointerId: event.pointerId,
      y: event.clientY,
      height: root.getBoundingClientRect().height,
      full: root.classList.contains('is-full'),
    };
    dragging(true);
  };
  const onPointerMove = event => {
    if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
    event.preventDefault();
    const height = Math.max(0, Math.min(innerHeight, sheetDrag.height - (event.clientY - sheetDrag.y)));
    root.style.setProperty('--sheet-height', `${height}px`);
  };
  const endSheetDrag = (event, cancelled) => {
    if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
    const {y, height, full} = sheetDrag;
    sheetDrag = null;
    dragging(false);
    root.style.removeProperty('--sheet-height');
    if (cancelled) return;
    const moved = event.clientY - y;
    if (!full && moved <= -openPx) root.classList.add('is-full');
    else if (moved >= closePx && (!full || height - moved < innerHeight * 0.35)) return onClose();
    else if (full && moved >= closePx) root.classList.remove('is-full');
    onLayout();
  };
  const onPointerUp = event => endSheetDrag(event, false);
  const onPointerCancel = event => endSheetDrag(event, true);

  handle.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', onPointerCancel);

  return () => {
    document.removeEventListener?.('pointermove', onPointerMove);
    document.removeEventListener?.('pointerup', onPointerUp);
    document.removeEventListener?.('pointercancel', onPointerCancel);
  };
}

// ---- Material 3 entry/exit animation helpers (@starting-style + allow-discrete fallback) ----
let discreteDisplaySupport;
function canTransitionDisplay() {
  if (discreteDisplaySupport !== undefined) return discreteDisplaySupport;
  if (typeof window === 'undefined' || !window.CSS?.supports?.('transition-behavior', 'allow-discrete')
      || !document?.body || typeof getComputedStyle !== 'function') {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  discreteDisplaySupport = getComputedStyle(probe).display === 'block';
  probe.remove();
  return discreteDisplaySupport;
}

export function showAnimated(el) {
  if (!el) return;
  el.removeAttribute?.('data-closing');
  el.hidden = false;
}

export function hideAnimated(el, {immediate = false} = {}) {
  if (!el) return;
  if (immediate || canTransitionDisplay() || typeof el.getAnimations !== 'function') {
    el.removeAttribute?.('data-closing');
    el.hidden = true;
    return;
  }
  el.setAttribute('data-closing', '');
  const animations = el.getAnimations();
  if (!animations.length) {
    el.removeAttribute('data-closing');
    el.hidden = true;
    return;
  }
  Promise.race([
    Promise.allSettled(animations.map(a => a.finished)),
    new Promise(r => setTimeout(r, 320)),
  ]).then(() => {
    if (el.hasAttribute('data-closing')) {
      el.removeAttribute('data-closing');
      el.hidden = true;
    }
  });
}

export function removeAnimated(el, {immediate = false} = {}) {
  if (!el) return;
  if (immediate || typeof el.getAnimations !== 'function') {
    el.remove();
    return;
  }
  el.setAttribute('data-closing', '');
  const animations = el.getAnimations();
  if (!animations.length) {
    el.remove();
    return;
  }
  Promise.race([
    Promise.allSettled(animations.map(a => a.finished)),
    new Promise(r => setTimeout(r, 240)),
  ]).then(() => el.remove());
}
