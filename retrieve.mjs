// Task 5 · 检索层：先查候选池（含低权重、含归档），无命中只给信号，不在本模块读星汐。
import { loadAll } from './store.mjs';

// 命中返回上限；报告契约中写明取 8。
const DEFAULT_LIMIT = 8;

export function search(query, options = {}) {
  const { dir, limit = DEFAULT_LIMIT } = options;
  const raw = typeof query === 'string' ? query : String(query ?? '');
  const qLower = raw.trim().toLowerCase();

  // 空 query 不报错、不触发查星汐。
  if (qLower === '') return { hits: [], needXingxi: false };

  const rows = loadAll(dir);
  const hits = [];
  for (const row of rows) {
    const text = String(row?.text ?? '').toLowerCase();
    if (text.includes(qLower)) hits.push(row);
  }

  // 按 weight 降序，无 weight 当 0；不设权重门槛，低权重也照常检出。
  hits.sort((a, b) => (Number(b?.weight) || 0) - (Number(a?.weight) || 0));

  const capped = Number.isFinite(limit) && limit >= 0 ? hits.slice(0, limit) : hits;
  return { hits: capped, needXingxi: hits.length === 0 };
}
