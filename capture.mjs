// 候选池捕获层：从模型本轮输出文本提取 <candidate-pool> 协议块，写进独立 jsonl。
// 只依赖 T1 store.mjs 的 appendOrBump(dir, text, {tags, now})，不碰 session.append。
import { appendOrBump } from './store.mjs';

const OPEN = '<candidate-pool>';
const CLOSE = '</candidate-pool>';
// 非贪婪、大小写敏感；\s* 容忍标签内侧空白；g 允许一个输出里出现多个块并合并。
const BLOCK_RE = /<candidate-pool>\s*([\s\S]*?)\s*<\/candidate-pool>/g;

export const CAPTURE_PROTOCOL = [
  '每轮回复末尾请另起一段输出下面的协议块（只输出块，不要解释）：',
  '<candidate-pool>[{"text":"候选内容","tags":["标签1","标签2"]}]</candidate-pool>',
  '块内放 1-N 条候选，每条是一个对象：text 是候选正文（非空），tags 是字符串标签数组；没有候选时不要输出该块。',
].join('\n');

function cleanText(raw) {
  // \r\n、\r、\n 统一换成空格，再 trim；判空后用 slice(0,200) 按 UTF-16 码元截断。
  return String(raw).replace(/[\r\n]+/g, ' ').trim();
}

export function extractCandidateBlock(output) {
  const source = typeof output === 'string' ? output : '';
  const clean = [];

  for (const match of source.matchAll(BLOCK_RE)) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      // 块内 JSON 非法：跳过该块，不影响主输出，也不抛异常。
      continue;
    }
    if (!Array.isArray(parsed)) continue;

    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const text = cleanText(item.text ?? '').slice(0, 200);
      if (!text) continue; // trim 后为空的条目丢弃
      clean.push({
        text,
        tags: Array.isArray(item.tags) ? item.tags.slice() : [],
      });
    }
  }

  return clean;
}

export function capture(output, { dir, now } = {}) {
  const items = extractCandidateBlock(output);
  const results = [];
  for (const item of items) {
    results.push(appendOrBump(dir, item.text, { tags: item.tags, now }));
  }
  return results;
}
