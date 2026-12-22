// Gestures on the words marks.mjs wrapped on the news page, and the selected sentence.
// Pointer Events, so touch, pen and mouse behave alike:
//   tap a word                          -> word card (wordcard.mjs); punctuation and digits do nothing
//   press 380 ms anywhere in a sentence -> highlights the sentence and immediately fires
//                                          jlpt:select-sentence {sentenceId}
//   drag anywhere                       -> cancels the pending press so the page scrolls natively
// Moving more than 10 px before the 380 ms are up cancels the press. This module listens to
// jlpt:select-sentence (whoever fires it, e.g. word card or panel prev/next) and keeps .jlpt-sel
// in sync across re-renders.
import {anchorWordCard, closeWordCard, showWordCard} from './wordcard.mjs';

export const LONG_PRESS_MS = 380;
export const MOVE_TOLERANCE_PX = 10;

let marker = null;
let roots = () => [];
let selection = null; // {sentenceId}
let press = null;     // {pointerId, x, y, el, sentenceId, index, fired, moved, timer}

// {sentenceId} or null.
export function currentSelection() {
  return selection && marker?.sentence(selection.sentenceId) ? {...selection} : null;
}

// Removes the highlight; fires nothing.
export function clearSelection() {
  selection = null;
  paint();
}

// ---- Selection state ----
function highlight(sentenceId) {
  for (const element of document.querySelectorAll('.jlpt-sel')) element.classList.remove('jlpt-sel');
  const found = sentenceId == null ? null : marker.sentence(sentenceId);
  if (!found) return;
  for (const pieces of found.spans) {
    for (const span of pieces) span.classList.add('jlpt-sel');
  }
}

function paint() {
  highlight(selection ? selection.sentenceId : null);
}

const fire = (name, detail) => document.dispatchEvent(new CustomEvent(name, {detail}));

function onSelectSentence(event) {
  const id = event.detail?.sentenceId;
  if (!marker.sentence(id)) return;
  selection = {sentenceId: id};
  paint();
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
  if (press) clearTimeout(press.timer);
  press = null;
}

function onPointerDown(event) {
  if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  endPress();
  const el = tokenOf(event.target);
  if (!el) return;
  const sentenceId = Number(el.dataset.s);
  if (!marker.sentence(sentenceId)) return;
  const state = press = {
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    el,
    sentenceId,
    index: Number(el.dataset.i),
    fired: false,
    moved: false,
    timer: 0,
  };
  state.timer = setTimeout(() => {
    if (press !== state || state.moved) return;
    state.fired = true;
    closeWordCard();
    fire('jlpt:select-sentence', {sentenceId});
  }, LONG_PRESS_MS);
}

function onPointerMove(event) {
  if (!press || event.pointerId !== press.pointerId) return;
  if (event.pointerType === 'mouse' && event.buttons === 0) return endPress();
  if (!press.fired && !press.moved && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_TOLERANCE_PX) {
    press.moved = true;
    clearTimeout(press.timer);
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
