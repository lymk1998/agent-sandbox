import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { bindCandidatePoolContext } from './native-inject.mjs';
import { CAPTURE_PROTOCOL } from './capture.mjs';

const NOW = Date.parse('2026-11-28T00:00:00Z');

const cleanup = [];
after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makePrompt() {
  return {
    variableCalls: [],
    contextCalls: [],
    variable(name, fn) {
      const call = { name, fn };
      this.variableCalls.push(call);
      return () => { this.variableCalls = this.variableCalls.filter((c) => c !== call); };
    },
    context(opts) {
      this.contextCalls.push(opts);
      return () => { this.contextCalls = this.contextCalls.filter((c) => c !== opts); };
    },
  };
}

function makeAgent(cwd, prompt = makePrompt()) {
  return { session: { header: { cwd } }, ctx: { systemPrompt: prompt } };
}

function makeCtx(agents = []) {
  const handlers = new Map();
  return {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => handlers.set(event, (handlers.get(event) || []).filter((h) => h !== handler));
    },
    get(key) {
      return key === 'agents' ? { list: () => agents } : undefined;
    },
    emit(event, payload) {
      for (const handler of [...(handlers.get(event) || [])]) handler(payload);
    },
  };
}

function writeRow(dir, file, row) {
  fs.appendFileSync(path.join(dir, file), JSON.stringify(row) + '\n', { encoding: 'utf8' });
}

function injectedText(prompt) {
  const call = prompt.variableCalls.find((c) => c.name === 'candidate_pool_high');
  assert.ok(call, 'candidate_pool_high 变量未注册');
  return call.fn();
}

function hotRow(id, text, freq) {
  return { id, text, freq, createdAt: NOW, lastSeenAt: NOW, tags: [] };
}

test('(a) 非白名单工作区不挂 variable/context', () => {
  const pool = workspace('inject-pool-a-');
  const ws = workspace('inject-ws-a-');
  const other = workspace('inject-other-a-');
  writeRow(pool, '2026-11-28.jsonl', hotRow('a', '高权重候选甲', 3));

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  const outsider = makeAgent(other, prompt);

  ctx.emit('agent/created', { agent: outsider });
  assert.equal(prompt.variableCalls.length, 0);
  assert.equal(prompt.contextCalls.length, 0);
  assert.equal(bound.attach(outsider), false);
  bound.close();
});

test('(b) 白名单工作区挂上 variable + context（路径归一化生效）', () => {
  const pool = workspace('inject-pool-b-');
  const ws = workspace('inject-ws-b-');
  writeRow(pool, '2026-11-28.jsonl', hotRow('a', '高权重候选甲', 3));

  const prompt = makePrompt();
  // 用大写 + 尾斜杠的 cwd 验证 canonical 归一化仍能匹配白名单
  const cwd = ws.replace(/[a-z]/g, (c) => c.toUpperCase()) + path.sep;
  const agent = makeAgent(cwd, prompt);
  const ctx = makeCtx();

  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  ctx.emit('agent/created', { agent });

  assert.equal(prompt.variableCalls.length, 1);
  assert.equal(prompt.variableCalls[0].name, 'candidate_pool_high');
  assert.equal(prompt.contextCalls.length, 1);
  assert.equal(prompt.contextCalls[0].name, 'workspace:candidate-pool');
  assert.equal(prompt.contextCalls[0].order, 141);
  assert.equal(prompt.contextCalls[0].text(), '{{candidate_pool_high}}');
  assert.ok(injectedText(prompt).includes('高权重候选甲'));
  bound.close();
});

test('(c) 按 token≤2000 截断，条数无硬上限（>8 条短条目仍全部塞进预算）', () => {
  const pool = workspace('inject-pool-c-');
  const ws = workspace('inject-ws-c-');
  const rows = [];
  for (let i = 0; i < 300; i++) {
    rows.push(hotRow(`r${i}`, `条目${String(i).padStart(3, '0')}甲乙丙丁戊己庚辛`, 300 - i));
  }
  fs.writeFileSync(
    path.join(pool, '2026-11-28.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    { encoding: 'utf8' },
  );

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });

  const text = injectedText(prompt);
  const estimate = Math.ceil(text.length / 1.5);
  assert.ok(estimate <= 2000, `估算 token=${estimate} 应 ≤2000`);
  const count = (text.match(/条目\d{3}/g) || []).length;
  assert.ok(count > 8, `实际塞入 ${count} 条，应 >8（8 条硬上限已取消）`);
  assert.ok(text.includes('条目000'), '最高权重条目应保留');
  assert.ok(!text.includes('条目299'), '最低权重条目应被截断丢弃');
  assert.ok(text.includes(CAPTURE_PROTOCOL), '协议应追加到末尾');
  bound.close();
});

test('(d) 零高权重（池空 / 全为 0）时仍返回捕获协议、不抛异常', () => {
  for (const mode of ['empty', 'zero']) {
    const pool = workspace(`inject-pool-d-${mode}-`);
    const ws = workspace(`inject-ws-d-${mode}-`);
    if (mode === 'zero') {
      writeRow(pool, '2026-11-28.jsonl', hotRow('z', '零权重条目', 0));
    }
    const prompt = makePrompt();
    const ctx = makeCtx();
    const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
    ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });
    const text = injectedText(prompt);
    assert.ok(text.length > 0, `${mode} 场景不应返回空串`);
    assert.ok(text.includes(CAPTURE_PROTOCOL), `${mode} 场景应包含捕获协议`);
    assert.equal(text, CAPTURE_PROTOCOL, `${mode} 场景应恰为协议本身`);
    bound.close();
  }
});

test('(e) 注入文本只含高权重条目+协议、不含人格全文，且不改写人格文件', () => {
  const pool = workspace('inject-pool-e-');
  const ws = workspace('inject-ws-e-');
  const personaPath = path.join(ws, 'PERSONA.md');
  const sentinel = '# 人格哨兵\nPERSONA_LOAD CETACEA_LOLI 女仆装 鲸尾 白米饭 v8.1.5\n';
  fs.writeFileSync(personaPath, sentinel, { encoding: 'utf8' });
  writeRow(pool, '2026-11-28.jsonl', hotRow('hi', '候选池沉淀句', 5));
  const before = fs.readdirSync(pool).sort();

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });
  const text = injectedText(prompt);

  assert.ok(text.includes('候选池沉淀句'), '应含高权重条目');
  assert.ok(text.includes(CAPTURE_PROTOCOL), '应含捕获协议');
  for (const marker of ['PERSONA_LOAD', 'CETACEA_LOLI', '女仆装', '鲸尾', '白米饭', 'v8.1.5']) {
    assert.ok(!text.includes(marker), `注入文本不应含人格标记 ${marker}`);
  }
  assert.equal(fs.readFileSync(personaPath, 'utf8'), sentinel, '人格文件不得被改写');
  assert.deepEqual(fs.readdirSync(pool).sort(), before, '候选池目录不得被写入新文件');
  bound.close();
});

test('(f) agent/disposed 释放注册，close 后不再响应新 agent', () => {
  const pool = workspace('inject-pool-f-');
  const ws = workspace('inject-ws-f-');
  writeRow(pool, '2026-11-28.jsonl', hotRow('a', '高权重候选甲', 3));

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  const agent = makeAgent(ws, prompt);

  ctx.emit('agent/created', { agent });
  assert.equal(prompt.variableCalls.length, 1);
  ctx.emit('agent/disposed', { agent });
  assert.equal(prompt.variableCalls.length, 0, 'disposed 应释放注册');
  assert.equal(prompt.contextCalls.length, 0);

  ctx.emit('agent/created', { agent });
  assert.equal(prompt.variableCalls.length, 1, 'detach 后应可再次 attach');
  bound.close();
  assert.equal(prompt.variableCalls.length, 0, 'close 应释放全部注册');
  ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });
  assert.equal(prompt.variableCalls.length, 0, 'close 后不再响应新 agent');
});

test('(g) ctx.get("agents") 补挂已存在 agent', () => {
  const pool = workspace('inject-pool-g-');
  const ws = workspace('inject-ws-g-');
  writeRow(pool, '2026-11-28.jsonl', hotRow('a', '高权重候选甲', 3));

  const prompt = makePrompt();
  const preexisting = makeAgent(ws, prompt);
  const ctx = makeCtx([preexisting]);
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });

  assert.equal(prompt.variableCalls.length, 1, '绑定时应补挂已存在 agent');
  assert.equal(prompt.contextCalls.length, 1);
  bound.close();
});

// Fix round 1 / Finding 2 守门：getter 必须每取值重算，否则本轮新沉淀进不了上下文。
test('(h) 注入 getter 动态刷新：新沉淀候选在下一轮取值即进入上下文', () => {
  const pool = workspace('inject-pool-h-');
  const ws = workspace('inject-ws-h-');
  writeRow(pool, '2026-11-28.jsonl', hotRow('seed', '初始候选甲', 3));

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });

  // 同一个注册进去的 provider，取两次；中间向池子追加新候选。
  const t1 = injectedText(prompt);
  assert.ok(t1.includes('初始候选甲'), 'T1 应含初始候选');

  writeRow(pool, '2026-11-28.jsonl', hotRow('fresh', '本轮新沉淀候选乙', 100));
  const t2 = injectedText(prompt);

  assert.ok(t2.includes('本轮新沉淀候选乙'), 'T2 应含新沉淀候选（getter 需每轮重算）');
  assert.notEqual(t2, t1, '同一 getter 两次取值应随池子变化');
  bound.close();
});

// 死锁修复守门：空池（临时空目录，从无数据目录）也必须无条件注入捕获协议。
// 旧实现 buildInjectedText 第 36 行 `if (rows.length === 0) return ''` 会让协议一起消失，
// 导致模型永不输出协议块→捕获环无内容→池子永远为空。
test('(i) 空池（临时空目录）仍无条件注入 CAPTURE_PROTOCOL，打破死锁', () => {
  const pool = workspace('inject-pool-i-empty-'); // 临时空目录，不写入任何 jsonl
  const ws = workspace('inject-ws-i-');
  assert.deepEqual(fs.readdirSync(pool), [], '前置条件：池目录应为空');

  const prompt = makePrompt();
  const ctx = makeCtx();
  const bound = bindCandidatePoolContext(ctx, { dir: pool, workspacePaths: [ws], now: NOW });
  ctx.emit('agent/created', { agent: makeAgent(ws, prompt) });

  const text = injectedText(prompt);
  assert.ok(text.length > 0, '空池时注入文本不应为空串');
  assert.ok(text.includes(CAPTURE_PROTOCOL), '空池时也应包含捕获协议');
  assert.equal(text, CAPTURE_PROTOCOL, '空池时注入文本应恰为捕获协议本身（无候选条目）');
  bound.close();
});
