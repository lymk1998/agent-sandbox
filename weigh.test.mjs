import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recompute, shouldRetire, DEFAULT_SIGNAL_BOOST, isSpeculative, isAging } from './weigh.mjs';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const DAY = 86400000;
const daysAgo = (d) => NOW - d * DAY;

test('(a) freq 越高 weight 越高', () => {
  const rows = [
    { id: 'low', text: 'a', freq: 1, createdAt: daysAgo(100), lastSeenAt: daysAgo(0), tags: [] },
    { id: 'high', text: 'b', freq: 5, createdAt: daysAgo(100), lastSeenAt: daysAgo(0), tags: [] },
  ];
  const out = recompute(rows, { now: NOW });
  assert.ok(out[1].weight > out[0].weight, `high=${out[1].weight} low=${out[0].weight}`);
  assert.equal(rows[0].weight, undefined, '原数组不应被写入 weight');
  assert.notEqual(out[0], rows[0], '应返回新对象');
  assert.equal(out[0].id, rows[0].id, '保留原字段 id');
  assert.equal(out[0].text, rows[0].text, '保留原字段 text');
});

test('(b) 距今 14 天的同类项 weight 约为今天的一半（±0.01）', () => {
  const rows = [
    { id: 'today', text: 'x', freq: 1, createdAt: daysAgo(200), lastSeenAt: daysAgo(0), tags: [] },
    { id: 'd14', text: 'x', freq: 1, createdAt: daysAgo(200), lastSeenAt: daysAgo(14), tags: [] },
  ];
  const out = recompute(rows, { now: NOW });
  const ratio = out[1].weight / out[0].weight;
  assert.ok(Math.abs(ratio - 0.5) <= 0.01, `ratio=${ratio}`);
});

test('(c) 内容信号加分生效', () => {
  const base = { text: 'x', freq: 1, createdAt: daysAgo(10), lastSeenAt: daysAgo(0) };
  const rows = [
    { ...base, id: 'plain', tags: [] },
    { ...base, id: 'sig', tags: ['preference'] },
  ];
  const out = recompute(rows, { now: NOW });
  const diff = out[1].weight - out[0].weight;
  assert.ok(out[1].weight > out[0].weight);
  assert.ok(Math.abs(diff - DEFAULT_SIGNAL_BOOST) < 1e-9, `diff=${diff}`);
});

test('(d) 仅 weight<0.2 且 >30 天未提才淡忘，只满足其一不淡忘', () => {
  const low = { id: 'l', weight: 0.1, lastSeenAt: daysAgo(31) };
  const recent = { id: 'r', weight: 0.1, lastSeenAt: daysAgo(29) };
  const high = { id: 'h', weight: 0.3, lastSeenAt: daysAgo(31) };
  assert.equal(shouldRetire(low, { now: NOW, threshold: 0.2, days: 30 }), true);
  assert.equal(shouldRetire(recent, { now: NOW, threshold: 0.2, days: 30 }), false);
  assert.equal(shouldRetire(high, { now: NOW, threshold: 0.2, days: 30 }), false);
});

test('(e) 边界 weight===0.2 与 days===30 均不淡忘', () => {
  const w02 = { id: 'w', weight: 0.2, lastSeenAt: daysAgo(31) };
  const d30 = { id: 'd', weight: 0.1, lastSeenAt: daysAgo(30) };
  assert.equal(shouldRetire(w02, { now: NOW, threshold: 0.2, days: 30 }), false);
  assert.equal(shouldRetire(d30, { now: NOW, threshold: 0.2, days: 30 }), false);
});

// 回归：真实 appendOrBump 写出的 lastSeenAt 是 ISO 字符串，不是数字时间戳。
// daysSince 必须归一化，否则 now - ISO 字符串 = NaN，导致 T4 注入全空、T6 淡忘失效。
test('(f) ISO 字符串 lastSeenAt 与等价数字时间戳算出相同 weight（防 NaN）', () => {
  const iso = new Date(daysAgo(14)).toISOString();
  const rows = [
    { id: 'iso', text: 'x', freq: 2, createdAt: daysAgo(100), lastSeenAt: iso, tags: [] },
    { id: 'num', text: 'x', freq: 2, createdAt: daysAgo(100), lastSeenAt: daysAgo(14), tags: [] },
  ];
  const out = recompute(rows, { now: NOW });
  assert.ok(Number.isFinite(out[0].weight), `ISO weight 不能是 NaN: ${out[0].weight}`);
  assert.ok(Math.abs(out[0].weight - out[1].weight) < 1e-9, `ISO=${out[0].weight} num=${out[1].weight}`);
  assert.equal(out[0].weight, out[1].weight);
});

test('(g) ISO 字符串 lastSeenAt 的 shouldRetire 正确判定（防 NaN 恒 false）', () => {
  const oldIso = new Date(daysAgo(31)).toISOString();
  const low = { id: 'l', weight: 0.1, lastSeenAt: oldIso };
  const high = { id: 'h', weight: 0.3, lastSeenAt: oldIso };
  assert.equal(shouldRetire(low, { now: NOW, threshold: 0.2, days: 30 }), true);
  assert.equal(shouldRetire(high, { now: NOW, threshold: 0.2, days: 30 }), false);
});

// 可靠记忆改造 T1：防揣测判定——命中 preference/emotion 强信号标签即为「猜你想听」。
test('(h) isSpeculative 只对强信号标签为真', () => {
  assert.equal(isSpeculative(['preference']), true);
  assert.equal(isSpeculative(['emotion']), true);
  assert.equal(isSpeculative(['tag', 'preference']), true);
  assert.equal(isSpeculative(['tag']), false);
  assert.equal(isSpeculative([]), false);
  assert.equal(isSpeculative(undefined), false);
  assert.equal(isSpeculative('preference'), false, '非数组不误判');
});

// 可靠记忆改造 T1：时效判定——距最近命中超过 days（默认 7 天，半个半衰期）即标「已衰减」。
test('(i) isAging 以 7 天为界（>7 真，<=7 假），兼容 ISO 字符串', () => {
  assert.equal(isAging({ lastSeenAt: daysAgo(8) }, { now: NOW }), true);
  assert.equal(isAging({ lastSeenAt: daysAgo(6) }, { now: NOW }), false);
  assert.equal(isAging({ lastSeenAt: daysAgo(7) }, { now: NOW }), false, '边界 7 天不标');
  assert.equal(isAging({ lastSeenAt: new Date(daysAgo(9)).toISOString() }, { now: NOW }), true, 'ISO 字符串兼容');
  assert.equal(isAging({ lastSeenAt: daysAgo(9) }, { now: NOW, days: 14 }), false, '自定义阈值');
});
