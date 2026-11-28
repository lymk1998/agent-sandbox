import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendOrBump } from './store.mjs';
import { search } from './retrieve.mjs';

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'retrieve-test-'));
}

test('(a) 池内关键词命中返回条目且 needXingxi=false', () => {
  const dir = makeDir();
  appendOrBump(dir, '主人喜欢吃白米饭', { tags: ['food'] });
  const res = search('白米饭', { dir });
  assert.equal(res.needXingxi, false);
  assert.ok(Array.isArray(res.hits));
  assert.equal(res.hits.length, 1);
  assert.match(res.hits[0].text, /白米饭/);
});

test('(b) 池内无命中 needXingxi=true', () => {
  const dir = makeDir();
  appendOrBump(dir, '主人喜欢吃白米饭', { tags: ['food'] });
  const res = search('完全不相干的关键词xyz', { dir });
  assert.equal(res.needXingxi, true);
  assert.deepEqual(res.hits, []);
});

test('(c) 低权重条目也能被检出（不设权重门槛）', () => {
  const dir = makeDir();
  appendOrBump(dir, '低权重记忆片段alpha', { tags: [] });
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
  for (const name of files) {
    const p = path.join(dir, name);
    const rows = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
    for (const r of rows) r.weight = -999;
    fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8' });
  }
  const res = search('低权重记忆片段alpha', { dir });
  assert.equal(res.needXingxi, false);
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].weight, -999);
});

test('(d) limit 生效（命中多条时最多返回 limit 条）', () => {
  const dir = makeDir();
  for (let i = 0; i < 5; i++) appendOrBump(dir, `共同关键词命中样例 number ${i}`, { tags: [] });
  const res = search('共同关键词', { dir, limit: 2 });
  assert.equal(res.needXingxi, false);
  assert.equal(res.hits.length, 2);
});

test('(e) 空 query 返回 {hits:[], needXingxi:false} 且不报错', () => {
  const dir = makeDir();
  appendOrBump(dir, '任意内容', { tags: [] });
  const res = search('', { dir });
  assert.deepEqual(res, { hits: [], needXingxi: false });
});
