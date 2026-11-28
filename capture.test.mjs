import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { extractCandidateBlock, capture, CAPTURE_PROTOCOL } from './capture.mjs';

const OPEN = '<candidate-pool>';
const CLOSE = '</candidate-pool>';

function wrap(inner) {
  return `这是一段模型输出正文。\n${OPEN}${inner}${CLOSE}\n正文结束。`;
}

test('(a) 无协议块返回空数组', () => {
  assert.deepEqual(extractCandidateBlock('这只是一段普通输出，没有任何协议块。'), []);
  assert.deepEqual(extractCandidateBlock(`${OPEN}只有开标签没有闭标签`), []);
});

test('(b) 有块且 JSON 合法返回解析数组', () => {
  const r = extractCandidateBlock(wrap('[{"text":"候选一","tags":["好句","语音"]}]'));
  assert.equal(r.length, 1);
  assert.equal(r[0].text, '候选一');
  assert.deepEqual(r[0].tags, ['好句', '语音']);
});

test('(c) 超长 text 被截断到 200 码元，换行被替换为空格', () => {
  const long = '甲'.repeat(250);
  const out = wrap(JSON.stringify([
    { text: long, tags: [] },
    { text: '第一行\r\n第二行\n第三行', tags: [] },
  ]));
  const r = extractCandidateBlock(out);
  assert.equal(r[0].text.length, 200);
  assert.equal(r[0].text, long.slice(0, 200));
  assert.equal(r[1].text, '第一行 第二行 第三行');
  assert.equal(r[1].text.includes('\r'), false);
  assert.equal(r[1].text.includes('\n'), false);
});

test('(d) 非法 JSON / 非数组返回空数组且不抛异常，主输出不受影响', () => {
  assert.deepEqual(extractCandidateBlock(wrap('{not json}')), []);
  assert.deepEqual(extractCandidateBlock(wrap('{"text":"x"}')), []);
  assert.deepEqual(extractCandidateBlock(wrap('null')), []);
  const out = wrap('{not json}');
  const before = out;
  assert.deepEqual(extractCandidateBlock(out), []);
  assert.equal(out, before, '提取函数不得改写传入的输出文本');
});

test('(e) 一个输出里多条条目都能提取', () => {
  const out = wrap(JSON.stringify([
    { text: '一', tags: ['x'] },
    { text: '二', tags: ['y'] },
    { text: '三', tags: ['z'] },
  ]));
  const r = extractCandidateBlock(out);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((item) => item.text), ['一', '二', '三']);
  assert.deepEqual(r.map((item) => item.tags), [['x'], ['y'], ['z']]);
});

test('trim 后为空的条目被丢弃', () => {
  const out = wrap(JSON.stringify([
    { text: '   \r\n  ', tags: [] },
    { text: '', tags: [] },
    { text: '  有效  ', tags: [] },
  ]));
  const r = extractCandidateBlock(out);
  assert.equal(r.length, 1);
  assert.equal(r[0].text, '有效');
});

test('标签大小写敏感，块前后空白被容忍', () => {
  const out = `正文  ${OPEN} \n [{"text":"x"}] \n ${CLOSE}  尾`;
  assert.equal(extractCandidateBlock(out).length, 1);
  assert.deepEqual(
    extractCandidateBlock('<CANDIDATE-POOL>[{"text":"x"}]</CANDIDATE-POOL>'),
    [],
  );
});

test('CAPTURE_PROTOCOL 是包含标签与字段说明的字符串常量', () => {
  assert.equal(typeof CAPTURE_PROTOCOL, 'string');
  assert.ok(CAPTURE_PROTOCOL.includes(OPEN));
  assert.ok(CAPTURE_PROTOCOL.includes(CLOSE));
  assert.ok(CAPTURE_PROTOCOL.includes('text'));
  assert.ok(CAPTURE_PROTOCOL.includes('tags'));
});

test('capture 把条目按 appendOrBump(dir,text,options) 写入临时目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-test-'));
  const now = '2026-11-28T01:00:00.000Z';
  const out = wrap(JSON.stringify([
    { text: '捕获句一', tags: ['a'] },
    { text: '捕获句二', tags: ['b'] },
  ]));
  const results = capture(out, { dir, now });
  assert.equal(results.length, 2);
  assert.equal(results[0].action, 'append');

  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  assert.ok(files.length >= 1);
  const rows = files.flatMap((file) =>
    fs.readFileSync(path.join(dir, file), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
  assert.deepEqual(rows.map((row) => row.text), ['捕获句一', '捕获句二']);
  assert.deepEqual(rows[0].tags, ['a']);
  assert.deepEqual(rows[1].tags, ['b']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('capture 无协议块时返回空数组且不写 jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-empty-'));
  const r = capture('普通输出', { dir, now: '2026-11-28T01:00:00.000Z' });
  assert.deepEqual(r, []);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
