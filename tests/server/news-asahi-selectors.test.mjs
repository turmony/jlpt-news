import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {findPython} from '../../scripts/run-python.mjs';

const require = createRequire(import.meta.url);
const {webkit} = require('playwright');

// The Asahi entries (www.asahi.com and digital.asahi.com, desktop and mobile /sp/) decide which
// elements are marked. The pages here keep the structure of real Asahi & 連載「窓」 article pages
// (text replaced by placeholders); see tests/server/news_site/asahi-*.html.
const sites = JSON.parse(execFileSync(findPython(), ['-I', '-c',
  'import json,sys;sys.path.insert(0,".");from server.news_sites import DEFAULT_SITES;print(json.dumps(DEFAULT_SITES))'],
{cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'}));

const PAGES = {
  'asahi-mado-desktop.html': {
    origin: 'https://www.asahi.com',
    path: '/articles/ASVDJ35BRVDJTIPE012M.html',
    paragraphs: 4,
    hasMadoHeading: true,
  },
  'asahi-mado-mobile.html': {
    origin: 'https://www.asahi.com',
    path: '/sp/articles/ASVDJ35BRVDJTIPE012M.html',
    paragraphs: 4,
    hasMadoHeading: true,
  },
  'asahi-digital-mado-mobile.html': {
    origin: 'https://digital.asahi.com',
    path: '/sp/articles/ASVDJ35BRVDJTIPE012M.html',
    paragraphs: 4,
    hasMadoHeading: true,
  },
  'asahi-desktop-free.html': {
    origin: 'https://www.asahi.com',
    path: '/articles/ASVDN4DS4VDNUDCB007M.html',
    paragraphs: 3,
    hasMadoHeading: false,
  },
};

for (const [file, spec] of Object.entries(PAGES)) {
  test(`the Asahi site entry finds the headline and only the body in ${file}`, async () => {
    const matching = sites.filter(site => site.origin === spec.origin && new RegExp(site.path).test(spec.path));
    assert.equal(matching.length, 1);
    const html = await readFile(new URL(`./news_site/${file}`, import.meta.url), 'utf8');
    const browser = await webkit.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      const found = await page.evaluate(parts => parts.map(selector => {
        const el = document.querySelector(selector);
        return el && {
          tag: el.tagName,
          inMain: !!el.closest('main#main'),
          inLogo: !!el.closest('header, h1 a'),
          paragraphs: [...el.children].filter(c => c.tagName === 'P' && c.textContent.trim().length > 0).length,
          chars: el.textContent.trim().length,
          hasTime: !!el.querySelector('time'),
          hasBox: !!el.querySelector('.ArticleNoteBox, [data-paywall-area]'),
          inWidget: !!el.closest('[x-component-name], .notPrint'),
          hasMadoHeading: [...el.children].some(c => c.tagName === 'H2' && c.textContent.includes('窓')),
        };
      }), matching[0].parts);
      const [head, body] = found;
      assert.ok(head && body, JSON.stringify(found));
      assert.equal(head.tag, 'H1');
      assert.equal(head.inMain, true);
      assert.equal(head.inLogo, false);
      assert.equal(body.tag, 'DIV');
      assert.equal(body.inMain, true);
      assert.equal(body.inWidget, false);
      assert.equal(body.paragraphs, spec.paragraphs);
      assert.ok(body.chars >= 150, `the body is the article text, not metadata: ${body.chars} characters`);
      assert.equal(body.hasTime, false);
      assert.equal(body.hasBox, false);
      assert.equal(body.hasMadoHeading, spec.hasMadoHeading);
    } finally { await browser.close(); }
  });
}
