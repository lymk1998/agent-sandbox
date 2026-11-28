// Task 6 · 后台淡忘任务：重算权重 → 写回 weight → 归档待淡忘行。
// 只读写候选池日期 jsonl；归档文件 candidate-pool-archive.jsonl 只由 store.archiveRows 写。
// 铁律 WARN-2：先 recompute 再 shouldRetire，绝不拿无 weight 的原始行判定（否则超30天高频行误淡忘）。
import fs from 'node:fs';
import path from 'node:path';
import { loadPool, archiveRows, backup } from './store.mjs';
import { recompute, shouldRetire } from './weigh.mjs';

const ARCHIVE_FILE = 'candidate-pool-archive.jsonl';

// 自己实现原子替换（store.atomicWrite 未导出）：.tmp 再 renameSync，无 BOM UTF-8。
function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8' });
  fs.renameSync(tmp, file);
}

// 活跃池日期 jsonl（排除归档、排除 .bak-/tmp 等），与 store.listJsonlFiles(dir,false) 口径一致。
function listActiveJsonl(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && n !== ARCHIVE_FILE)
    .sort()
    .map((n) => path.join(dir, n));
}

// 写回 weight：逐行 parse → 按 id 更新 weight → 原子替换；损坏行保留原始文本行。
// 返回 { written, damagedByFile }：written=成功写回 weight 的行数；damagedByFile=Map<file, 原始损坏行文本[]>。
function writeBackWeights(dir, files, weightById) {
  const damagedByFile = new Map();
  let written = 0;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      throw e;
    }
    const damaged = [];
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) {
        // 空行不写入（serialize 口径），直接跳过。
        continue;
      }
      let row;
      try {
        row = JSON.parse(t);
      } catch {
        // 损坏行：保留原始文本行，不丢弃。
        damaged.push(t);
        out.push(t);
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        // 非对象（如数组/标量）原样保留文本，避免破坏结构。
        out.push(t);
        continue;
      }
      if (row && row.id && weightById.has(row.id)) {
        row.weight = weightById.get(row.id);
        written += 1;
      }
      out.push(JSON.stringify(row));
    }
    if (damaged.length) damagedByFile.set(file, damaged);
    const next = out.length ? out.join('\n') + '\n' : '';
    atomicWrite(file, next);
  }
  return { written, damagedByFile };
}

// archiveRows 内部 parseFile 会跳过损坏行；归档删除时若重写了同一文件，损坏行会被丢。
// 这里在归档之后把损坏行补回，兑现"不永久丢弃"的承诺。
function restoreDamagedLines(damagedByFile) {
  for (const [file, lines] of damagedByFile) {
    if (!lines.length || !fs.existsSync(file)) continue;
    const cur = fs.readFileSync(file, 'utf8');
    const curLines = cur.split(/\r?\n/).map((l) => l.trim());
    const missing = lines.filter((l) => !curLines.includes(l.trim()));
    if (missing.length) {
      const base = cur.endsWith('\n') ? cur : cur + '\n';
      atomicWrite(file, base + missing.join('\n') + '\n');
    }
  }
}

// 入口：runRetire({dir, now}) → { scanned, archived, written, ... }
export function runRetire({ dir, now } = {}) {
  const at = now ?? Date.now();
  // 1) 写前备份（archiveRows 内部还会再备份一次，属正常）。
  backup(dir);

  // 2) 读活跃池（排除归档）→ 重算权重（带 weight 的新对象数组）。
  const rows = loadPool(dir);
  const weighted = recompute(rows, { now: at });
  const weightById = new Map();
  for (const r of weighted) {
    if (r && r.id) weightById.set(r.id, r.weight);
  }

  // 3) 写回 weight 到活跃池日期文件（保留损坏行、原子替换、无 BOM）。
  const files = listActiveJsonl(dir);
  const { written, damagedByFile } = writeBackWeights(dir, files, weightById);

  // 4) 用带 weight 的对象筛出待淡忘行（铁律 WARN-2）。
  const retirees = weighted.filter((r) => shouldRetire(r, { now: at }));

  // 5) 归档：archiveRows 追加归档并按 id 从源文件删除（内部再次备份）。
  let archived = 0;
  let removedFrom = [];
  let archiveFile = path.join(dir, ARCHIVE_FILE);
  if (retirees.length) {
    const result = archiveRows(dir, retirees);
    archived = result.archived;
    removedFrom = result.removedFrom;
    archiveFile = result.archiveFile;
  }

  // 6) 补回可能被 archiveRows 重写丢掉的损坏行。
  restoreDamagedLines(damagedByFile);

  return {
    scanned: rows.length,
    archived,
    written,
    retirees: retirees.length,
    files: files.length,
    archiveFile,
    removedFrom,
  };
}
