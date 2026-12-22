// Gestures on the words marks.mjs wrapped on the news page, and the selected sentence.
// Pointer Events, so touch, pen and mouse behave alike:
//   tap a word                          -> word card (wordcard.mjs); punctuation and digits do nothing
//   press 100 ms..380 ms in a sentence  -> sentence gently charges warm yellow (.jlpt-holding)
//   hold reaches 380 ms                 -> locks .jlpt-sel with confirm flash and fires
//                                          jlpt:select-sentence {sentenceId}
//   drag > 10 px before 380 ms          -> cancels press & charge cleanly so page scrolls natively
// Listens to jlpt:select-sentence (whoever fires it, e.g. word card or panel prev/next) and keeps
// .jlpt-sel in sync across re-renders.
import {anchorWordCard, closeWordCard, showWordCard} from './wordcard.mjs';

export const HOLD_FEEDBACK_MS = 100;
export const LONG_PRESS_MS = 380;
export const MOVE_TOLERANCE_PX = 10;

let marker = null;
let roots = () => [];
let selection = null; // {sentenceId}
let press = null;     // {pointerId, x, y, el, sentenceId, index, fired, moved, holdTimer, fireTimer}
let flashTimer = 0;

// {sentenceId} or null.
export function currentSelection() {
  return selection && marker?.sentence(selection.sentenceId) ? {...selection} : null;
}

// Removes the highlight; fires nothing.
export function clearSelection() {
  selection = null;
  paint();
}

// ---- Selection & press feedback state ----
function clearClass(name) {
  for (const element of document.querySelectorAll(`.${name}`)) element.classList.remove(name);
}

function setWordPress(sentenceId, index, on) {
  clearClass('jlpt-press');
  if (!on) return;
  const found = marker?.sentence(sentenceId);
  const pieces = found?.spans?.[index];
  if (pieces) {
    for (const span of pieces) span.classList.add('jlpt-press');
  }
}

function setSentenceHolding(sentenceId, on) {
  clearClass('jlpt-holding');
  if (!on) return;
  const found = marker?.sentence(sentenceId);
  if (!found) return;
  for (const pieces of found.spans) {
    for (const span of pieces) span.classList.add('jlpt-holding');
  }
}

function highlight(sentenceId, flash = false) {
  clearTimeout(flashTimer);
  clearClass('jlpt-sel');
  clearClass('jlpt-sel-flash');
  const found = sentenceId == null ? null : marker.sentence(sentenceId);
  if (!found) return;
  for (const pieces of found.spans) {
    for (const span of pieces) {
      span.classList.add('jlpt-sel');
      if (flash) span.classList.add('jlpt-sel-flash');
    }
  }
  if (flash) {
    flashTimer = setTimeout(() => clearClass('jlpt-sel-flash'), 280);
  }
}

function paint(flash = false) {
  highlight(selection ? selection.sentenceId : null, flash);
}

const fire = (name, detail) => document.dispatchEvent(new CustomEvent(name, {detail}));

function onSelectSentence(event) {
  const id = event.detail?.sentenceId;
  if (!marker.sentence(id)) return;
  const changed = !selection || selection.sentenceId !== id;
  selection = {sentenceId: id};
  setSentenceHolding(null, false);
  setWordPress(null, null, false);
  paint(changed && Boolean(event.detail?.flash));
}

// ---- Gestures ----
const elementOf = target => (target instanceof Element ? target : target?.parentElement || null);
const inRoots = target => {
  const el = elementOf(target);
  return !!el && roots().some(root => root.contains(el));
};
// The marked piece under `target`, if it is inside one of the parts.
function tokenOf(target) {
  const el = elementOf(target)?.closest('.jlpt-t');
  return el && inRoots(el) ? el : null;
}

function endPress() {
  if (press) {
    clearTimeout(press.holdTimer);
    clearTimeout(press.fireTimer);
  }
  press = null;
  setWordPress(null, null, false);
  setSentenceHolding(null, false);
}

function onPointerDown(event) {
  if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  endPress();
  const el = tokenOf(event.target);
  if (!el) return;
  const sentenceId = Number(el.dataset.s);
  if (!marker.sentence(sentenceId)) return;
  const index = Number(el.dataset.i);
  const state = press = {
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    el,
    sentenceId,
    index,
    fired: false,
    moved: false,
    holdTimer: 0,
    fireTimer: 0,
  };
  if (el.classList.contains('jlpt-word')) setWordPress(sentenceId, index, true);
  state.holdTimer = setTimeout(() => {
    if (press !== state || state.moved || state.fired) return;
    setWordPress(null, null, false);
    setSentenceHolding(sentenceId, true);
  }, HOLD_FEEDBACK_MS);
  state.fireTimer = setTimeout(() => {
    if (press !== state || state.moved) return;
    state.fired = true;
    setWordPress(null, null, false);
    setSentenceHolding(null, false);
    closeWordCard();
    fire('jlpt:select-sentence', {sentenceId, flash: true});
  }, LONG_PRESS_MS);
}

function onPointerMove(event) {
  if (!press || event.pointerId !== press.pointerId) return;
  if (event.pointerType === 'mouse' && event.buttons === 0) return endPress();
  if (!press.fired && !press.moved && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_TOLERANCE_PX) {
    press.moved = true;
    clearTimeout(press.holdTimer);
    clearTimeout(press.fireTimer);
    setWordPress(null, null, false);
    setSentenceHolding(null, false);
  }
}

function onPointerUp(event) {
  if (!press || event.pointerId !== press.pointerId) return;
  const state = press;
  endPress();
  if (state.moved || state.fired) return;
  const found = marker.sentence(state.sentenceId);
  if (!found) return;
  // A re-render between press and release replaced the piece: use the word's new one.
  const el = state.el.isConnected ? state.el : found.spans[state.index]?.find(span => span.isConnected);
  if (!el || !el.classList.contains('jlpt-word')) return;
  const sentenceText = found.tokens.map(t => t.s).join('');
  showWordCard(el, found.tokens[state.index], state.sentenceId, state.index, sentenceText, found.tokens);
}

function onPointerCancel(event) {
  if (!press || event.pointerId !== press.pointerId) return;
  endPress();
}

// `roots()` gives the article parts now on the page (they may be replaced by a re-render).
// Listeners sit on the document, so parts that come and go keep working.
export function mountReader(theMarker, getRoots) {
  marker = theMarker;
  roots = getRoots;
  marker.onRewrap(() => {
    paint();
    anchorWordCard();
  });
  document.addEventListener('jlpt:select-sentence', onSelectSentence);
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', onPointerCancel);
  // A word inside a link is looked up, not followed; the rest of the link still works. Capture on
  // window runs before the site's own handlers.
  window.addEventListener('click', event => { if (tokenOf(event.target)) event.preventDefault(); }, true);
  // No system text-selection menu on the marked parts.
  document.addEventListener('contextmenu', event => { if (inRoots(event.target)) event.preventDefault(); });
  document.addEventListener('selectstart', event => { if (inRoots(event.target)) event.preventDefault(); });
}
