import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE_URL = new URL('./store.mjs', import.meta.url).href;

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-pool-test-'));
}

function clean(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('(a) 空目录 loadPool 返回 []', async () => {
  const dir = makeDir();
  try {
    const { loadPool } = await import(STORE_URL);
    assert.deepStrictEqual(loadPool(dir), []);
  } finally {
    clean(dir);
  }
});

test('(b) 写入一条后读回字段完整', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump, loadAll } = await import(STORE_URL);
    const now = '2026-11-28T08:00:00.000Z';
    appendOrBump(dir, '白米饭真好吃', { tags: ['food', 'daily'], now });
    const rows = loadAll(dir);
    assert.strictEqual(rows.length, 1);
    const row = rows[0];
    assert.match(row.id, /^[0-9a-f]{64}$/);
    assert.strictEqual(row.text, '白米饭真好吃');
    assert.strictEqual(row.freq, 1);
    assert.strictEqual(row.createdAt, now);
    assert.strictEqual(row.lastSeenAt, now);
    assert.deepStrictEqual(row.tags, ['food', 'daily']);
  } finally {
    clean(dir);
  }
});

test('(c) 同文本再次写入 freq=2 且 lastSeenAt 更新、不产生第二行', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump, loadAll } = await import(STORE_URL);
    const now1 = '2026-11-28T08:00:00.000Z';
    const now2 = '2026-11-28T09:30:00.000Z';
    appendOrBump(dir, '同一个文本', { tags: ['x'], now: now1 });
    appendOrBump(dir, '同一个文本', { tags: ['x'], now: now2 });
    const rows = loadAll(dir);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].freq, 2);
    assert.strictEqual(rows[0].lastSeenAt, now2);
    assert.strictEqual(rows[0].createdAt, now1);
  } finally {
    clean(dir);
  }
});

test('(d) 不同文本产生两条', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump, loadAll } = await import(STORE_URL);
    const now = '2026-11-28T08:00:00.000Z';
    appendOrBump(dir, '文本甲', { tags: [], now });
    appendOrBump(dir, '文本乙', { tags: [], now });
    const rows = loadAll(dir);
    assert.strictEqual(rows.length, 2);
    assert.notStrictEqual(rows[0].id, rows[1].id);
  } finally {
    clean(dir);
  }
});

test('(e) 写出的文件首字节非 EF BB BF（无 BOM）', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump } = await import(STORE_URL);
    appendOrBump(dir, '无 BOM 检查', { now: '2026-11-28T08:00:00.000Z' });
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && !f.startsWith('candidate-pool-archive'));
    assert.ok(files.length > 0, '应至少有一个 jsonl 数据文件');
    const buf = fs.readFileSync(path.join(dir, files[0]));
    assert.notDeepStrictEqual(buf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  } finally {
    clean(dir);
  }
});

test('(f) 归档把行移入 archive 且源文件不再含该行', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump, loadAll, archiveRows } = await import(STORE_URL);
    const now = '2026-11-28T08:00:00.000Z';
    appendOrBump(dir, '保留行', { now });
    appendOrBump(dir, '归档行', { now });
    const rows = loadAll(dir);
    const target = rows.find((r) => r.text === '归档行');
    assert.ok(target, '应找到待归档行');

    archiveRows(dir, [target]);

    const archivePath = path.join(dir, 'candidate-pool-archive.jsonl');
    assert.ok(fs.existsSync(archivePath), '应生成 archive 文件');
    const archiveText = fs.readFileSync(archivePath, 'utf8');
    assert.ok(archiveText.includes(target.id), 'archive 应含该行 id');

    const sourceFiles = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && f !== 'candidate-pool-archive.jsonl');
    for (const f of sourceFiles) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.ok(!text.includes(target.id), `源文件 ${f} 不应含归档行 id`);
    }

    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('.bak-'));
    assert.ok(backups.length > 0, '重写前应生成 .bak- 备份目录');
  } finally {
    clean(dir);
  }
});

test('(g) now=2026-11-27T20:00:00.000Z（北京时间 11-28 04:00）落盘文件名为 2026-11-28.jsonl', async () => {
  const dir = makeDir();
  try {
    const { appendOrBump, loadAll } = await import(STORE_URL);
    appendOrBump(dir, '跨日边界行', { now: '2026-11-27T20:00:00.000Z' });
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && !f.startsWith('candidate-pool-archive'));
    assert.ok(files.includes('2026-11-28.jsonl'), '应写入北京时间自然日 2026-11-28.jsonl');
    assert.ok(!files.includes('2026-11-27.jsonl'), '不应写入 UTC 日期 2026-11-27.jsonl');
    assert.strictEqual(loadAll(dir).length, 1);
  } finally {
    clean(dir);
  }
});
