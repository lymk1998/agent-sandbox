// 候选池权重引擎（纯函数模块）。
// 公式：weight = freq * Math.exp(-lambda * daysSince(lastSeenAt)) + signalBoost
// λ 默认 ln2/14（14 天减半）；signalBoost 命中 preference/emotion 时给固定小加分。

export const DEFAULT_LAMBDA = Math.log(2) / 14;
export const DEFAULT_THRESHOLD = 0.2;
export const DEFAULT_RETIRE_DAYS = 30;
export const DEFAULT_SIGNAL_BOOST = 0.1;

const DAY_MS = 86400000;
const STRONG_SIGNALS = new Set(['preference', 'emotion']);

// 时间归一化：真实 appendOrBump 写出的 lastSeenAt/now 是 ISO 字符串，
// 测试/调用方可传数字时间戳。两种都支持，否则 now - ISO字符串 = NaN，
// 会让 T4 注入全空、T6 淡忘失效。
function toMs(value) {
  return typeof value === 'string' ? Date.parse(value) : Number(value);
}

function daysSince(lastSeenAt, now) {
  return (toMs(now) - toMs(lastSeenAt)) / DAY_MS;
}

function boostFor(tags) {
  if (!Array.isArray(tags)) return 0;
  return tags.some((t) => STRONG_SIGNALS.has(t)) ? DEFAULT_SIGNAL_BOOST : 0;
}

// 返回新对象数组，保留原字段，不修改输入。
export function recompute(rows, options = {}) {
  const now = options.now ?? Date.now();
  const lambda = options.lambda ?? DEFAULT_LAMBDA;
  const signalBoost = options.signalBoost ?? DEFAULT_SIGNAL_BOOST;

  return rows.map((row) => {
    const days = daysSince(row.lastSeenAt, now);
    // 命中强信号才加分；signalBoost 参数即加分值（默认 0.1，传 0 关闭）。
    const s = boostFor(row.tags) > 0 ? signalBoost : 0;
    const weight = row.freq * Math.exp(-lambda * days) + s;
    return { ...row, weight };
  });
}

// 淡忘双条件：weight < threshold && daysSince(lastSeenAt) > days（严格小于/严格大于）。
export function shouldRetire(row, options = {}) {
  const now = options.now ?? Date.now();
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const days = options.days ?? DEFAULT_RETIRE_DAYS;
  const weight = row.weight ?? 0;
  return weight < threshold && daysSince(row.lastSeenAt, now) > days;
}
