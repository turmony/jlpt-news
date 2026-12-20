import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {findPython} from '../../scripts/run-python.mjs';

const require = createRequire(import.meta.url);
const {webkit} = require('playwright');

// The 47NEWS and news.jp entries of the default site table decide which elements are marked.
// The pages here keep the structure of real 47リポーターズ article pages (text replaced by placeholders);
// see tests/server/news_site/47news-*.html and tests/server/news_site/newsjp-*.html.
const sites = JSON.parse(execFileSync(findPython(), ['-I', '-c',
  'import json,sys;sys.path.insert(0,".");from server.news_sites import DEFAULT_SITES;print(json.dumps(DEFAULT_SITES))'],
{cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'}));

const PAGES = {
  '47news-full.html': {
    origin: 'https://www.47news.jp',
    path: '/12012955.html',
    bodyTag: 'DIV',
    minChars: 150,
    hasReadMoreOutsideBody: false,
  },
  '47news-excerpt.html': {
    origin: 'https://www.47news.jp',
    path: '/15405688.html',
    bodyTag: 'P',
    minChars: 50,
    hasReadMoreOutsideBody: true,
  },
  'newsjp-desktop.html': {
    origin: 'https://news.jp',
    path: '/i/1501132696831820564',
    bodyTag: 'DIV',
    minChars: 150,
    hasReadMoreOutsideBody: false,
  },
  'newsjp-mobile.html': {
    origin: 'https://news.jp',
    path: '/i/1501132696831820564',
    bodyTag: 'DIV',
    minChars: 150,
    hasReadMoreOutsideBody: false,
  },
};

for (const [file, spec] of Object.entries(PAGES)) {
  test(`the 47NEWS / news.jp site entry finds the headline and only the body in ${file}`, async () => {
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
          chars: el.textContent.trim().length,
          inLogo: !!el.closest('header, h1.logo_img'),
          hasRelated: !!el.querySelector('.relation_items, .related_posts, .postTags, .unitModule, .main__copyrightOwner'),
          hasReadMore: !!el.querySelector('.item_btn'),
        };
      }), matching[0].parts);
      const [head, body] = found;
      assert.ok(head && body, JSON.stringify(found));
      assert.equal(head.tag, 'H1');
      assert.equal(head.inLogo, false);
      assert.ok(head.chars > 10);
      assert.equal(body.tag, spec.bodyTag);
      assert.ok(body.chars >= spec.minChars, `unexpected body length: ${body.chars}`);
      assert.equal(body.hasRelated, false);
      assert.equal(body.hasReadMore, false);
      if (spec.hasReadMoreOutsideBody) {
        const readMoreHref = await page.evaluate(() => document.querySelector('#detail_area a.item_btn')?.getAttribute('href') || '');
        assert.match(readMoreHref, /^https:\/\/news\.jp\/i\/\d+/);
      }
    } finally { await browser.close(); }
  });
}
