// 候选池原生工具：模型主动检索池内记忆；池内零命中时返回信号，由模型转去星汐（xingxi_read）查。
import { search } from './retrieve.mjs';

export const NATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tool: { type: 'string' },
    result: { type: 'object', additionalProperties: true },
  },
  required: ['tool', 'result'],
};

export const TOOL_DEFINITIONS = [
  {
    name: 'candidate_pool_search',
    description: '检索短期候选池记忆。上下文或用户提及某段记忆、且不确定细节时先查这里；池内没有会给出 needXingxi=true，再转去星汐长期记忆库（xingxi_read）检索。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '要检索的关键词或短语（子串匹配，大小写不敏感）' },
        limit: { type: 'number', description: '最多返回条数，默认 8' },
      },
      required: ['query'],
    },
  },
];

export function nativeParameters(schema) {
  return {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties || {}).map(([key, field]) => {
      const { minLength, maxLength, minimum, maximum, ...supported } = field;
      return [key, supported];
    })),
  };
}

export function validateToolArguments(definition, args) {
  const schema = definition.parameters;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是对象。');
  for (const key of schema.required || []) {
    if (!(key in args)) throw new Error(`缺少必填参数：${key}`);
  }
  for (const [key, field] of Object.entries(schema.properties || {})) {
    if (!(key in args)) continue;
    const value = args[key];
    if (field.type === 'string' && typeof value !== 'string') throw new Error(`参数 ${key} 必须是字符串。`);
    if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`参数 ${key} 必须是有限数字。`);
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!(key in (schema.properties || {}))) throw new Error(`未知参数：${key}`);
    }
  }
}

export function renderNativeValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify({ tool: value.tool, ...value.result }, null, 2) }];
}

export function createNativeToolDefinitions({ dir } = {}) {
  return TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    parameters: nativeParameters(definition.parameters),
    timeoutMs: 90000,
    output: { schema: NATIVE_OUTPUT_SCHEMA, render: renderNativeValue },
    async execute(args, exec = {}) {
      validateToolArguments(definition, args);
      exec.signal?.throwIfAborted();
      const query = typeof args.query === 'string' ? args.query : '';
      const limit = Number.isFinite(args.limit) ? args.limit : 8;
      const { hits, needXingxi } = search(query, { dir, limit });
      const message = needXingxi
        ? '短期候选池内零命中。请转去星汐长期记忆库（xingxi_read）检索这段记忆。'
        : `短期候选池命中 ${hits.length} 条。`;
      return { tool: definition.name, result: { hits, needXingxi, message } };
    },
  }));
}
