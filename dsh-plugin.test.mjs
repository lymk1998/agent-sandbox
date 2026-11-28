// 集成测试：用 mock ctx 验证 dsh-plugin.apply 的四环接线（注入/捕获/工具/定时）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

function tmpWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'candpool-int-'));
  const workspace = path.join(base, 'ws');
  const dir = path.join(workspace, 'dfy-voice', 'candidate-pool');
  fs.mkdirSync(dir, { recursive: true });
  return { base, workspace, dir };
}

function makeCtx(agents) {
  const handlers = {}, sessionHandlers = {}, registeredTools = [], topEffects = [], vars = {}, contexts = [];
  let sessionsChild;
  const ctx = {
    tools: { register: (t) => { registeredTools.push(t); return () => {}; } },
    on: (name, fn) => { (handlers[name] ||= []).push(fn); return () => {}; },
    get: (service) => {
      if (service === 'agents') return { list: () => agents };
      if (service === 'sessions') return {};
      return undefined;
    },
    inject: (deps, fn) => {
      if (deps.includes('sessions')) {
        // 真实 cordis：子作用域 ready 时 effect 回调会执行，里面注册 session/event 监听。
        sessionsChild = {
          effect: (f) => { f(); return () => {}; },
          on: (name, fn) => { (sessionHandlers[name] ||= []).push(fn); return () => {}; },
        };
        fn(sessionsChild);
      }
      return { await: async () => {} };
    },
    // 顶层 effect 只登记 teardown 回调，apply 返回后由宿主决定何时触发；测试里 teardown() 手动触发。
    effect: (f) => { topEffects.push(f); return () => {}; },
  };
  const emit = (name, payload) => { for (const fn of handlers[name] || []) fn(payload); };
  const emitSession = (name, ...args) => { for (const fn of sessionHandlers[name] || []) fn(...args); };
  const teardown = () => { for (const f of topEffects) f(); };
  return { ctx, emit, emitSession, registeredTools, topEffects, vars, contexts, teardown };
}

function makeAgent(workspace, vars, contexts) {
  const prompt = {
    variable: (name, getter) => { vars[name] = getter; return () => {}; },
    context: (cfg) => { contexts.push(cfg); return () => {}; },
  };
  return { session: { header: { cwd: workspace, origin: 'user' } }, ctx: { systemPrompt: prompt } };
}

test('apply 挂载注入 + 注册工具 + 捕获钩子 + 淡忘定时，teardown 干净', async () => {
  const { base, workspace, dir } = tmpWorkspace();
  const prev = {
    W: process.env.CANDIDATE_POOL_WORKSPACE,
    D: process.env.CANDIDATE_POOL_DIR,
    WS: process.env.CANDIDATE_POOL_WORKSPACES,
  };
  process.env.CANDIDATE_POOL_WORKSPACE = workspace;
  process.env.CANDIDATE_POOL_DIR = dir;
  process.env.CANDIDATE_POOL_WORKSPACES = workspace;
  try {
    const { apply } = await import('./dsh-plugin.mjs');
    const agent = {}; // 稍后填
    const harness = makeCtx([]);
    await apply(harness.ctx, {});

    // (1) 注入层：模拟 agent/created，提示词变量/上下文应挂上
    const a = makeAgent(workspace, harness.vars, harness.contexts);
    harness.emit('agent/created', { agent: a });
    assert.equal(typeof harness.vars.candidate_pool_high, 'function', 'candidate_pool_high 变量应挂上');
    assert.equal(harness.contexts.length, 1, '应挂一个 context');
    assert.equal(harness.contexts[0].name, 'workspace:candidate-pool');
    assert.equal(harness.contexts[0].order, 141);

    // 空池时也注入捕获协议（打破死锁：无协议→无沉淀→永远空）
    const injectedEmpty = harness.vars.candidate_pool_high();
    assert.ok(injectedEmpty.length > 0, '空池注入文本应非空');
    assert.ok(injectedEmpty.includes('<candidate-pool>'), '空池仍应含捕获协议块');

    // (2) 工具层：注册了 candidate_pool_search
    assert.equal(harness.registeredTools.length, 1);
    assert.equal(harness.registeredTools[0].name, 'candidate_pool_search');

    // (3) 捕获层：会话事件序列 → 协议块写进池子
    // 宿主把所有 turn 事件打包成单一 session/event(session, event)，event.type 才是具体类型。
    const session = { header: { cwd: workspace, origin: 'user' }, id: 'S1' };
    harness.emitSession('session/event', session, { type: 'turn/start', data: { turn: 5 } });
    harness.emitSession('session/event', session, { type: 'user/message', data: { source: { kind: 'user' } } });
    harness.emitSession('session/event', session, {
      type: 'assistant/message',
      data: {
        turn: 5, interrupted: false,
        message: { content: [
          { type: 'text', text: '这是回答正文' },
          { type: 'text', text: '<candidate-pool>[{"text":"新记忆点ABC","tags":["测试"]}]</candidate-pool>' },
        ] },
      },
    });
    harness.emitSession('session/event', session, { type: 'turn/end', data: { turn: 5 } });

    // 池子文件应含该候选（按北京时间当天命名）
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl') && !f.includes('archive'));
    assert.ok(files.length >= 1, `应落一个日期 jsonl；dir=${dir} 实际=${fs.readdirSync(dir).join(',')} workspaces=${process.env.CANDIDATE_POOL_WORKSPACES}`);
    const allText = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    assert.ok(allText.includes('新记忆点ABC'), '候选正文应写入池子');
    assert.ok(!allText.includes('这是回答正文'), '非协议块正文不应写入');

    // (4) 注入刷新：写入后同一动态 getter 应能取到新候选（坐实动态 getter）
    const injected = harness.vars.candidate_pool_high();
    assert.ok(injected.includes('新记忆点ABC'), '注入应反映刚写入的候选');
    assert.ok(injected.includes('每轮回复末尾'), '注入应带捕获协议');

    // (5) 工具 execute：检索命中
    const out = await harness.registeredTools[0].execute({ query: '新记忆点' });
    assert.equal(out.tool, 'candidate_pool_search');
    assert.equal(out.result.needXingxi, false);
    assert.ok(out.result.hits.length >= 1, '应命中刚写入的候选');
    // 池内零命中给转星汐信号
    const out2 = await harness.registeredTools[0].execute({ query: '全然不存在的东西XYZ' });
    assert.equal(out2.result.needXingxi, true);

    // (6) teardown 不抛
    harness.teardown();
  } finally {
    for (const [k, v] of Object.entries({ CANDIDATE_POOL_WORKSPACE: prev.W, CANDIDATE_POOL_DIR: prev.D, CANDIDATE_POOL_WORKSPACES: prev.WS })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
