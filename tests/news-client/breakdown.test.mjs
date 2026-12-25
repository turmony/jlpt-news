import test from 'node:test';
import assert from 'node:assert/strict';

import {alignBreakdownChunks} from '../../news-client/breakdown.mjs';

test('alignBreakdownChunks numbers matched chunks in reading order and cycles 5 colors', () => {
  const sentence = '台風は強い勢力で島に接近するおそれがあり、気象庁は早めの備えを呼びかけています。';
  const res = alignBreakdownChunks(sentence, [
    {phrase: '気象庁は', role: '主语', note: '气象厅'},
    {phrase: '強い勢力で', role: '状态', note: '以强劲势力'},
    {phrase: '島に接近するおそれがあり', role: '原因', note: '有接近岛屿的可能'},
    {phrase: '早めの備えを', role: '宾语', note: '尽早准备'},
    {phrase: '呼びかけています', role: '谓语', note: '呼吁'},
    {phrase: '台風は', role: '主题', note: '台风'},
  ]);

  assert.equal(res.hasInline, true);
  assert.equal(res.spans.length, 6);
  assert.deepEqual(
    res.spans.map(s => [s.num, s.color, sentence.slice(s.start, s.end)]),
    [
      [1, 0, '台風は'],
      [2, 1, '強い勢力で'],
      [3, 2, '島に接近するおそれがあり'],
      [4, 3, '気象庁は'],
      [5, 4, '早めの備えを'],
      [6, 0, '呼びかけています'],
    ],
  );
  // Spans are strictly non-overlapping and sorted ascending.
  for (let i = 1; i < res.spans.length; i++) {
    assert.ok(res.spans[i].start >= res.spans[i - 1].end);
  }
});

test('alignBreakdownChunks strips outer quotes/ellipsis and tolerates spaces', () => {
  const sentence = '政府は新たな 経済対策を打ち出した。';
  const res = alignBreakdownChunks(sentence, [
    {phrase: '「政府は」', role: '主语', note: '政府'},
    {phrase: '新たな経済対策を…', role: '宾语', note: '新的经济对策'},
  ]);

  assert.equal(res.hasInline, true);
  assert.deepEqual(
    res.spans.map(s => sentence.slice(s.start, s.end)),
    ['政府は', '新たな 経済対策を'],
  );
});

test('alignBreakdownChunks avoids overlapping spans and places unmatched chunks at the end', () => {
  const sentence = '台風は強い勢力で接近する。';
  const res = alignBreakdownChunks(sentence, [
    {phrase: '存在しない表現', role: '补充', note: '原文未出现'},
    {phrase: '強い勢力で', role: '状态', note: '以强劲势力'},
    {phrase: '強い勢力', role: '重叠项', note: '与已匹配区间重叠'},
  ]);

  assert.equal(res.hasInline, true);
  assert.equal(res.spans.length, 1);
  assert.equal(res.items.length, 3);
  assert.deepEqual(
    res.items.map(i => ({num: i.num, matched: i.matched, phrase: i.phrase})),
    [
      {num: 1, matched: true, phrase: '強い勢力で'},
      {num: 2, matched: false, phrase: '存在しない表現'},
      {num: 3, matched: false, phrase: '強い勢力'},
    ],
  );
});

test('alignBreakdownChunks reports hasInline=false when no chunks match', () => {
  const res = alignBreakdownChunks('短い文。', [
    {phrase: '別の文', role: '说明', note: '不匹配'},
  ]);
  assert.equal(res.hasInline, false);
  assert.equal(res.spans.length, 0);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].num, 1);
  assert.equal(res.items[0].matched, false);
});
