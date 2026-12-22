// Entry point of the main script. The userscript loader runs the bundle with the free variable
// JLPT_NEWS = {base, sites, debug}.
import {configure} from './api.mjs';
import {configureDebug, debug} from './debug.mjs';
import {mountUi, injectPageStyle} from './ui.mjs';
import {mountTheme} from './theme.mjs';
import {mountDock} from './dock.mjs';
import {Marker, whenTouchable} from './marks.mjs';
import {mountLoupe} from './loupe.mjs';
import {createPreanalyzer} from './preanalyze.mjs';
import {mountReader} from './reader.mjs';
import {mountWordCard} from './wordcard.mjs';
import {mountPanel} from './panel.mjs';
import {mountArticleChat} from './chat.mjs';

// The page's own DOM cannot be styled from the shadow root: the selected sentence (.jlpt-sel, pale
// yellow) and the selected part (.jlpt-part, deeper yellow) are styled from the page's <head>; grey while
// lifting the finger would cancel the selection (.jlpt-cancel).
// While the bottom sheet is open (panel.mjs) the page can scroll its end above the sheet.
const PAGE_CSS = parts => `${parts} { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none }
.jlpt-t { -webkit-tap-highlight-color: transparent }
.jlpt-sel { background: #fff3b0; touch-action: none }
.jlpt-part { background: #ffd54f }
.jlpt-card-merge { background: rgba(26, 115, 232, 0.22); border-radius: 3px }
.jlpt-sel.jlpt-cancel { background: #e0e0e0 }
.jlpt-part.jlpt-cancel { background: #bdbdbd }
html[data-jlpt-panel="sheet"] { padding-bottom: calc(55vh + 48px) }`;

const STATES = {tokenizing: '分词中', ready: '就绪', error: '出错'};

// One overlay line per change of the dock status, plus the error lines; '已标出 N 个词' once, after
// the first pass that wrapped words (or ended without any).
function statusLogger(marker) {
  let last = '';
  let counted = false;
  return ({state, errors}) => {
    const html = document.documentElement.dataset;
    const line = `状态: ${STATES[state] || state} 词数 ${html.jlptWords ?? '-'} 重包 ${html.jlptRewraps ?? '-'}`;
    const key = line + errors.map(info => info.reason).join('|');
    if (key === last) return;
    last = key;
    debug(line, state === 'error' ? 'error' : state === 'ready' ? 'ok' : undefined);
    for (const info of errors) debug(`${info.stage_label}失败${info.location ? `（${info.location}）` : ''}：${info.reason}`, 'error');
    if (!counted && marker.marked && (Number(html.jlptWords) > 0 || state !== 'tokenizing')) {
      counted = true;
      debug(`已标出 ${html.jlptWords} 个词`, 'ok');
    }
  };
}

configureDebug(JLPT_NEWS.debug);
debug('主脚本已运行');
const site = JLPT_NEWS.sites.find(s => s.origin === location.origin && new RegExp(s.path).test(location.pathname));
if (!site) {
  debug(`当前页面路径不匹配 (${location.pathname})`, 'warn');
} else {
  debug(`站点已匹配: ${site.name}`, 'ok');
  configure({base: JLPT_NEWS.base});
  const {layer} = mountUi();
  mountTheme(layer);
  let marker;
  let dock;
  let preanalyzer;
  let panel;
  let articleChat;
  marker = new Marker(site, {
    onStatus: status => {
      dock?.setStatus(status);
      preanalyzer?.setMarkerState(status.state);
      logStatus(status);
    },
  });
  const logStatus = statusLogger(marker); // onStatus is first called by marker.start()
  preanalyzer = createPreanalyzer(marker, {onChange: state => dock?.setPreanalyze(state)});
  dock = mountDock(layer, {
    onRetokenize: () => marker.retokenize(),
    preanalyzer,
    onToggleChat: () => articleChat?.toggle(),
  });
  mountWordCard(layer);
  mountLoupe(layer);
  panel = mountPanel(layer, marker, {onOpen: () => articleChat?.hide()});
  articleChat = mountArticleChat(layer, marker, {
    site,
    onOpen: () => panel?.close(),
    onVisibilityChange: open => dock?.setChatOpen(open),
  });
  mountReader(marker, () => marker.roots);
  // The page itself is left alone until `load`, or until it is parsed for a site with wrap: 'parsed' (see marks.mjs); the style goes in with the marks.
  const style = () => injectPageStyle(PAGE_CSS(site.parts.join(', ')));
  const early = site.wrap === 'parsed';
  if (early || document.readyState === 'complete') {
    whenTouchable(site, () => { style(); debug(early ? '页面解析完成' : '页面 load 完成（主脚本运行前）'); });
  } else {
    addEventListener('load', () => { style(); debug('页面 load 完成'); }, {once: true});
  }
  marker.start();
  document.documentElement.dataset.jlptNews = 'ready';
}
