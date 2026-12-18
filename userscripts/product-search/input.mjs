export const fields = {
  name: '商品名称，如无线鼠标',
  brand: '品牌，如罗技',
  model: '型号，如 M650',
  specification: '规格、尺寸、颜色或容量',
  keywords: '其他搜索关键词',
};
export const inputSchema = {
  type: 'object',
  properties: {
    ...Object.fromEntries(Object.entries(fields).map(([key, description]) =>
      [key, { type: 'string', description, minLength: 1, maxLength: 200 }])),
    limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
  },
  anyOf: Object.keys(fields).map(key => ({ required: [key] })),
  additionalProperties: false,
};

export function parseInput(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('请传入商品信息对象');
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(inputSchema.properties, key)) throw new Error(`不支持的参数：${key}`);
  }
  const terms = [];
  for (const key of Object.keys(fields)) {
    if (params[key] === undefined) continue;
    if (typeof params[key] !== 'string' || params[key].length > 200) throw new Error(`${key} 需要 200 字以内的文本`);
    const term = params[key].trim().replace(/\s+/g, ' ');
    if (term && !terms.includes(term)) terms.push(term);
  }
  if (!terms.length) throw new Error('请至少提供商品名称、品牌、型号、规格或关键词之一');
  const limit = params.limit === undefined ? 5 : params.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('limit 需要 1 至 20 的整数');
  return { query: terms.join(' '), limit };
}
