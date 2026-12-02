// 候选池注入层：在匹配工作区的 agent 上临时挂一段上下文 = 高权重候选条目 + 捕获协议。
// 人格内核 v8.1.5 由宿主每轮注入，本模块不重复拼人格全文（裁决8）。
// 结构完全仿 dfy-voice/douyin-agent/package/native-persona-context.mjs:6-30。
//
// 可靠记忆改造（2026-11-29）：每条注入候选附 [源:对话沉淀]（来源粗标，精查走
// whale_pal_memory 回原文）、过半衰期附 [已衰减]（时效）、preference/emotion 强信号
// 不进高权重（防揣测，仍留池可查）。标记计入 1000 token 预算；空池也无条件注入捕获协议，
// 保证「每轮写候选 → 下轮注入」闭环不被切断。
import path from 'node:path';
import { loadAll } from './store.mjs';
import { recompute, isSpeculative, isAging } from './weigh.mjs';
import { CAPTURE_PROTOCOL } from './capture.mjs';

const MAX_TOKENS = 1000;
const estimateTokens = (text) => Math.ceil(text.length / 1.5);

const canonical = (value) => typeof value === 'string'
  ? path.resolve(value).toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '')
  : '';

// 读全量（含归档）→ 算权重 → 只取有效正权重（>0，NaN/0 丢弃）→ 降序。
// 本层不改 weigh.mjs 的阈值，只排序+按 token 截断。
function highWeightRows(dir, now) {
  let rows;
  try {
    rows = loadAll(dir);
  } catch {
    return [];
  }
  const weighted = recompute(rows, { now });
  return weighted
    .filter((row) => Number.isFinite(row.weight) && row.weight > 0)
    .filter((row) => !isSpeculative(row.tags)) // 可靠记忆·防揣测：强信号候选不进高权重，仍留池可查
    .slice()
    .sort((a, b) => b.weight - a.weight);
}

// 高到低依次塞入，累计将超 1000 token 就停止（超的那条不塞）；条数无硬上限。
// 预算按"条目文本 + 换行 + 协议"整体估算，含协议的总长也 ≤1000 token。
// CAPTURE_PROTOCOL 无条件注入：池空时只返回协议，打破"空池→无协议→无沉淀→永远空"死锁。
function buildInjectedText(dir, now) {
  const rows = highWeightRows(dir, now);
  let current = '';
  for (const row of rows) {
    let text = String(row.text ?? '');
    if (!text) continue;
    // 可靠记忆·来源/时效标记：来源常驻粗标，过半衰期附 [已衰减]；标记计入 token 预算。
    text = `[源:对话沉淀] ${isAging(row, { now }) ? '[已衰减] ' : ''}${text}`;
    const candidate = current ? `${current}\n${text}` : text;
    const withProtocol = `${candidate}\n${CAPTURE_PROTOCOL}`;
    if (estimateTokens(withProtocol) > MAX_TOKENS) break;
    current = candidate;
  }
  return current ? `${current}\n${CAPTURE_PROTOCOL}` : CAPTURE_PROTOCOL;
}

export function bindCandidatePoolContext(ctx, { dir, workspacePaths, now } = {}) {
  const workspaces = new Set((Array.isArray(workspacePaths) ? workspacePaths : []).map(canonical));
  const attached = new Map(), listeners = [];
  const attach = (agent) => {
    if (attached.has(agent) || !workspaces.has(canonical(agent?.session?.header?.cwd))) return false;
    const prompt = agent.ctx?.systemPrompt;
    if (!prompt?.variable || !prompt?.context) return false;
    const disposers = [];
    try {
      // 动态 getter：宿主每轮 assemble 重新求值，池子新沉淀/freq bump/衰减即时反映（Finding 1）。
      // buildInjectedText → highWeightRows 已 try/catch 兜住 loadAll 失败返回 ''，provider 不会抛。
      // now 传入固定值时保持确定性可测；未传时 getter 内取 Date.now()，让时间衰减随真实时间刷新。
      disposers.push(prompt.variable('candidate_pool_high', () => buildInjectedText(dir, now ?? Date.now())));
      disposers.push(prompt.context({ name: 'workspace:candidate-pool', order: 141, text: () => '{{candidate_pool_high}}' }));
      attached.set(agent, disposers);
      return true;
    } catch (error) { for (const dispose of disposers.reverse()) dispose?.(); throw error; }
  };
  const detach = (agent) => { for (const dispose of (attached.get(agent) || []).reverse()) dispose?.(); attached.delete(agent); };
  try {
    if (typeof ctx?.on === 'function') {
      listeners.push(ctx.on('agent/created', ({ agent }) => attach(agent)));
      listeners.push(ctx.on('agent/disposed', ({ agent }) => detach(agent)));
    }
    let agents; try { agents = ctx?.get?.('agents'); } catch {}
    for (const agent of agents?.list?.() || []) attach(agent);
  } catch (error) { for (const off of listeners.reverse()) off?.(); for (const agent of [...attached.keys()]) detach(agent); throw error; }
  return { attach, close() { for (const off of listeners.reverse()) off?.(); for (const agent of [...attached.keys()]) detach(agent); } };
}
