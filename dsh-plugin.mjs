// dsh-candidate-pool：短期候选池记忆插件。
// 四环联动：每轮收尾捕获候选 → 权重注入人格上下文 → 检索链 → 23:45 淡忘归档。
// 注入层 native-inject.mjs 只拼候选池高权重 + 捕获协议，不重复拼人格内核 v8.1.5（宿主每轮已注入）。
// 捕获钩子走只读 session/event，不 append，规避 session append 重入坑（dsh-session/index.ts:960-961）。
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { resolveCandidatePaths } from './runtime-paths.mjs';
import { bindCandidatePoolContext } from './native-inject.mjs';
import { createNativeToolDefinitions } from './tool-definitions.mjs';
import { capture, CAPTURE_PROTOCOL } from './capture.mjs';
import { runRetire } from './retire.mjs';

export const name = 'candidate-pool';
export const inject = ['tools'];

function optionalService(ctx, service) {
  try { return ctx?.get?.(service); } catch { return undefined; }
}

// session 唯一键：兼容宿主不同版本字段。
const sessionId = (s) => s?.id ?? s?.header?.id ?? s?.header?.sessionId ?? s?.path ?? String(s);

// 北京时间（Asia/Shanghai，UTC+8）的自然日与钟点，用于 23:45 淡忘判定。
function beijingParts(now) {
  const d = new Date(new Date(now).getTime() + 8 * 3600 * 1000);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

export async function apply(ctx, config = {}) {
  const { dir, workspacePaths } = resolveCandidatePaths();
  const disposers = [];
  let disposed = false;
  let sessionsFiber;

  // 1) 注入层：在匹配工作区的 agent 上临时挂候选池上下文（动态 getter，每轮重算）。
  const bound = bindCandidatePoolContext(ctx, { dir, workspacePaths });
  disposers.push(() => bound.close());

  // 2) 工具层：candidate_pool_search（池内零命中给 needXingxi，由模型转星汐）。
  for (const tool of createNativeToolDefinitions({ dir })) disposers.push(ctx.tools.register(tool));

  // 3) 捕获层：只读钩子拿模型本轮最终文本，收尾时把 <candidate-pool> 块写进池子。
  //    仿宿主 lib/notifications-Byu3rRfH.js 的 TurnAttention：turn/start 开、user/message 定源、
  //    assistant/message 累积文本块、turn/end 提交。只处理真实用户轮、过滤 subagent。
  const open = new Map();
  const inWorkspace = (session) => {
    const cwd = session?.header?.cwd;
    if (!cwd) return false;
    const canon = path.resolve(String(cwd)).toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '');
    return workspacePaths.some((w) => {
      const cw = path.resolve(String(w)).toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '');
      return cw === canon || canon.startsWith(cw + '/');
    });
  };
  const onSessionEvent = (session, event) => {
    if (disposed || !inWorkspace(session) || session?.header?.origin === 'subagent') return;
    const id = sessionId(session);
    try {
      if (event.type === 'turn/start') {
        open.set(id, { turn: event.data?.turn, source: void 0, texts: [] });
        return;
      }
      const t = open.get(id);
      if (!t) return;
      if (event.type === 'user/message') {
        const kind = event.data?.source?.kind;
        if (kind === 'user' || kind === 'schedule') t.source = kind;
        return;
      }
      if (event.type === 'assistant/message' && t.source === 'user'
          && event.data?.turn === t.turn && !event.data?.interrupted) {
        const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
        for (const block of blocks) if (block?.type === 'text' && typeof block.text === 'string') t.texts.push(block.text);
        return;
      }
      if (event.type === 'turn/end' && event.data?.turn === t.turn) {
        const output = t.texts.join('\n');
        open.delete(id);
        if (!output || !output.includes('<candidate-pool>')) return;
        try { capture(output, { dir, now: Date.now() }); }
        catch { /* 写池失败不阻断会话 */ }
      }
    } catch { /* 单条事件异常不影响后续 */ }
  };

  if (typeof ctx.inject === 'function') {
    sessionsFiber = ctx.inject(['sessions'], (child) => {
      child.effect(() => {
        const events = child.on('session/event', (session, event) => onSessionEvent(session, event));
        const gone = child.on('session/disposed', (session) => open.delete(sessionId(session)));
        return () => { events?.(); gone?.(); };
      }, 'Candidate pool capture');
    });
    if (optionalService(ctx, 'sessions')) {
      try { await sessionsFiber.await(); } catch { /* sessions 服务不可用时仅禁用捕获 */ }
    }
  }

  // 4) 淡忘定时：每 30 分钟检查一次，北京时间 23:45-23:50 之间每天跑一次 runRetire（本身幂等）。
  let lastRetireDay = '';
  const retireTicker = setInterval(() => {
    if (disposed) return;
    try {
      const { day, hour, minute } = beijingParts(Date.now());
      if (hour === 23 && minute >= 45 && minute < 50 && lastRetireDay !== day) {
        lastRetireDay = day;
        runRetire({ dir, now: Date.now() });
      }
    } catch { /* 单次失败等下一次 */ }
  }, 30 * 60 * 1000);
  retireTicker.unref?.();
  disposers.push(() => clearInterval(retireTicker));

  const teardown = () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.reverse()) { try { dispose?.(); } catch {} }
  };
  ctx.effect?.(() => teardown);
}

export default { name, inject, apply };
