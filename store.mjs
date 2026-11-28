import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ARCHIVE_FILE = 'candidate-pool-archive.jsonl';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function normalize(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\s]+/gu, '');
}

function makeId(norm) {
  return crypto.createHash('sha256').update(norm).digest('hex');
}

// 固定 +8h 偏移取北京时间自然日，不依赖 ICU 时区数据。
function dayFileName(now) {
  const d = new Date(new Date(now).getTime() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}.jsonl`;
}

function listJsonlFiles(dir, includeArchive) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && (includeArchive || n !== ARCHIVE_FILE))
    .sort()
    .map((n) => path.join(dir, n));
}

function parseFile(file) {
  const rows = [];
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      // 跳过损坏行，保持读取容错
    }
  }
  return rows;
}

function readRows(files) {
  const rows = [];
  for (const f of files) rows.push(...parseFile(f));
  return rows;
}

export function loadPool(dir) {
  return readRows(listJsonlFiles(dir, false));
}

export function loadAll(dir) {
  return readRows(listJsonlFiles(dir, true));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8' });
  fs.renameSync(tmp, file);
}

function serialize(rows) {
  return rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
}

function backupInto(dir) {
  ensureDir(dir);
  const bdir = path.join(dir, `.bak-${stamp()}`);
  fs.mkdirSync(bdir, { recursive: true });
  const paths = [];
  for (const f of listJsonlFiles(dir, true)) {
    const dest = path.join(bdir, path.basename(f));
    fs.copyFileSync(f, dest);
    paths.push(dest);
  }
  return paths;
}

export function backup(dir) {
  return backupInto(dir);
}

function normalizeTags(tags) {
  return Array.isArray(tags) ? tags.slice() : [];
}

function mergeTags(oldTags, newTags) {
  const out = normalizeTags(oldTags);
  for (const t of normalizeTags(newTags)) {
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export function appendOrBump(dir, text, options = {}) {
  const { tags, now } = options;
  const at = now ?? new Date().toISOString();
  const norm = normalize(text);
  const id = makeId(norm);
  ensureDir(dir);

  const files = listJsonlFiles(dir, false);
  let hit = null;
  for (const f of files) {
    const rows = parseFile(f);
    const idx = rows.findIndex((r) => r && r.id === id);
    if (idx !== -1) {
      hit = { file: f, rows, idx };
      break;
    }
  }

  if (hit) {
    backupInto(dir);
    const row = hit.rows[hit.idx];
    const updated = {
      ...row,
      freq: (Number(row.freq) || 1) + 1,
      lastSeenAt: at,
      tags: mergeTags(row.tags, tags),
    };
    hit.rows[hit.idx] = updated;
    atomicWrite(hit.file, serialize(hit.rows));
    return { id, file: hit.file, action: 'bump', freq: updated.freq, row: updated };
  }

  const file = path.join(dir, dayFileName(at));
  const row = {
    id,
    text: String(text),
    freq: 1,
    createdAt: at,
    lastSeenAt: at,
    tags: normalizeTags(tags),
  };
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { encoding: 'utf8' });
  return { id, file, action: 'append', freq: 1, row };
}

export function archiveRows(dir, rows) {
  const targets = Array.isArray(rows) ? rows : [rows];
  const ids = new Set(targets.map((r) => r && r.id).filter(Boolean));
  ensureDir(dir);

  const archivePath = path.join(dir, ARCHIVE_FILE);
  for (const r of targets) {
    if (r && r.id) {
      fs.appendFileSync(archivePath, JSON.stringify(r) + '\n', { encoding: 'utf8' });
    }
  }

  const removedFrom = [];
  if (ids.size > 0) {
    backupInto(dir);
    for (const f of listJsonlFiles(dir, false)) {
      const before = parseFile(f);
      const after = before.filter((r) => !ids.has(r && r.id));
      if (after.length !== before.length) {
        atomicWrite(f, serialize(after));
        removedFrom.push(f);
      }
    }
  }

  return {
    archived: targets.filter((r) => r && r.id).length,
    archiveFile: archivePath,
    removedFrom,
  };
}
