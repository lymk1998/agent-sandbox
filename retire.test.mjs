// Task 6 · 后台淡忘任务 retire.mjs 的失败测试（TDD RED 先行）。
// 只操作 fs.mkdtempSync 临时目录，绝不污染真实池 dfy-voice/candidate-pool/。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RETIRE_URL = new URL('./retire.mjs', import.meta.url).href;
const NOW = Date.parse('2026-01-01T00:00:00Z');
const DAY = 86400000;
const daysAgo = (d) => NOW - d * DAY;
const LAMBDA = Math.log(2) / 14;

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'retire-test-'));
}
function clean(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function writeFile(dir, name, rows) {
  const text = rows.length
    ? rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'
    : '';
  fs.writeFileSync(path.join(dir, name), text, { encoding: 'utf8' });
}
const archivePath = (dir) => path.join(dir, 'candidate-pool-archive.jsonl');
function archiveText(dir) {
  return fs.existsSync(archivePath(dir)) ? fs.readFileSync(archivePath(dir), 'utf8') : '';
}
function archiveLineCount(dir) {
  return archiveText(dir).trim().split(/\r?\n/).filter(Boolean).length;
}
// lastSeenAt 用毫秒数字，与 weigh.test.mjs 的 daysAgo() 口径一致。
function row(id, freq, days, tags = []) {
  return {
    id,
    text: `text-${id}`,
    freq,
    createdAt: daysAgo(days + 10),
    lastSeenAt: daysAgo(days),
    tags,
  };
}

// (a) 无待淡忘行时归档文件不变（不被创建/不被写入）。
// 关键：超 30 天的高频行若被直接拿原始无 weight 行判 shouldRetire 会被误淡忘——本例守住铁律 WARN-2。
test('(a) 无待淡忘行时归档文件不被创建（超30天高频行不误淡忘）', async () => {
  const dir = makeDir();
  try {
    writeFile(dir, '2026-01-01.jsonl', [row('hot-old', 5, 40)]);
    const { runRetire } = await import(RETIRE_URL);
    const stats = runRetire({ dir, now: NOW });
    assert.equal(stats.archived, 0, '超30天高频行不应被淡忘');
    assert.equal(fs.existsSync(archivePath(dir)), false, '无待淡忘行不应创建归档文件');
  } finally {
    clean(dir);
  }
});

// (b) 命中淡忘条件的行移入 archive、源文件删除该行。
test('(b) 命中淡忘条件的行移入 archive 且源文件删除该行', async () => {
  const dir = makeDir();
  try {
    const cold = row('cold-old', 1, 40);
    writeFile(dir, '2026-01-01.jsonl', [cold]);
    const { runRetire } = await import(RETIRE_URL);
    runRetire({ dir, now: NOW });
    assert.ok(archiveText(dir).includes(cold.id), 'archive 应含该行 id');
    const src = fs.readFileSync(path.join(dir, '2026-01-01.jsonl'), 'utf8');
    assert.ok(!src.includes(cold.id), '源文件不应再含该行 id');
  } finally {
    clean(dir);
  }
});

// (c) 归档文件不存在时创建且无 BOM（首字节不是 EF BB BF）。
test('(c) 归档文件不存在时创建且无 BOM', async () => {
  const dir = makeDir();
  try {
    assert.equal(fs.existsSync(archivePath(dir)), false, '前置条件：归档原本不存在');
    writeFile(dir, '2026-01-01.jsonl', [row('cold-old', 1, 40)]);
    const { runRetire } = await import(RETIRE_URL);
    runRetire({ dir, now: NOW });
    assert.equal(fs.existsSync(archivePath(dir)), true, '应创建归档文件');
    const buf = fs.readFileSync(archivePath(dir));
    assert.notDeepStrictEqual(buf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  } finally {
    clean(dir);
  }
});

// (d) 重算后 weight 字段写回源文件（保留行的 weight 被持久化）。
test('(d) 重算后 weight 写回源文件（保留行 weight 被持久化）', async () => {
  const dir = makeDir();
  try {
    const keep = row('keep', 5, 2);
    assert.equal(keep.weight, undefined, '前置条件：原始行无 weight');
    writeFile(dir, '2026-01-01.jsonl', [keep]);
    const { runRetire } = await import(RETIRE_URL);
    const stats = runRetire({ dir, now: NOW });
    const src = fs.readFileSync(path.join(dir, '2026-01-01.jsonl'), 'utf8');
    const persisted = src.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((r) => r.id === 'keep');
    assert.ok(persisted, '保留行应仍存在');
    assert.equal(typeof persisted.weight, 'number', 'weight 应写回为数字');
    const expected = keep.freq * Math.exp(-LAMBDA * 2);
    assert.ok(Math.abs(persisted.weight - expected) < 1e-9, `weight=${persisted.weight} expected=${expected}`);
    assert.ok(stats.written >= 1, '统计应含写回行数');
  } finally {
    clean(dir);
  }
});

// (e) 重复跑两次、第二次无新增归档（幂等）。
test('(e) 重复跑两次第二次无新增归档（幂等）', async () => {
  const dir = makeDir();
  try {
    writeFile(dir, '2026-01-01.jsonl', [row('cold-old', 1, 40), row('keep', 5, 2)]);
    const { runRetire } = await import(RETIRE_URL);
    const first = runRetire({ dir, now: NOW });
    const firstLines = archiveLineCount(dir);
    const second = runRetire({ dir, now: NOW });
    const secondLines = archiveLineCount(dir);
    assert.equal(first.archived, 1, '第一次应归档 1 行');
    assert.equal(second.archived, 0, '第二次应无新增归档');
    assert.equal(secondLines, firstLines, '归档文件行数不应增加');
  } finally {
    clean(dir);
  }
});
